import http from "node:http";
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_FILE = path.join(MODULE_DIRECTORY, "license-data.json");
const MAX_BODY_BYTES = 16 * 1024;
const ADMIN_HTML = fs.readFileSync(path.join(MODULE_DIRECTORY, "admin.html"), "utf8");
const CLIENT_USERSCRIPT_FILE = path.join(MODULE_DIRECTORY, "client.user.js");

class HttpError extends Error {
  constructor(status, code, message, { retryAfter } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function integerSetting(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

function safeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue), "utf8");
  const right = Buffer.from(String(rightValue), "utf8");

  // Hashing different-length inputs keeps the comparison itself fixed-length.
  if (left.length !== right.length) {
    const leftDigest = createHash("sha256").update(left).digest();
    const rightDigest = createHash("sha256").update(right).digest();
    timingSafeEqual(leftDigest, rightDigest);
    return false;
  }
  return timingSafeEqual(left, right);
}

function requiredString(value, name, maximumLength) {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > maximumLength
  ) {
    throw new HttpError(400, "INVALID_REQUEST", `${name} must be a non-empty string of at most ${maximumLength} characters`);
  }
  return value.trim();
}

function optionalString(value, name, maximumLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > maximumLength) {
    throw new HttpError(400, "INVALID_REQUEST", `${name} must be a string of at most ${maximumLength} characters`);
  }
  return value.trim();
}

function sendJson(response, status, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  response.end(body);
}

function sendAdminHtml(response) {
  const body = Buffer.from(ADMIN_HTML, "utf8");
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  });
  response.end(body);
}

async function readJsonBody(request) {
  const contentType = request.headers["content-type"] || "";
  if (!String(contentType).toLowerCase().startsWith("application/json")) {
    request.resume();
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }

  const declaredLength = Number(request.headers["content-length"] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    request.resume();
    throw new HttpError(413, "BODY_TOO_LARGE", "JSON request body is too large");
  }

  const chunks = [];
  let size = 0;
  let oversized = false;

  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      oversized = true;
      chunks.length = 0;
    } else if (!oversized) {
      chunks.push(chunk);
    }
  }

  if (oversized) {
    throw new HttpError(413, "BODY_TOO_LARGE", "JSON request body is too large");
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must be valid JSON");
  }

  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_REQUEST", "JSON request body must be an object");
  }
  return body;
}

function loadStore(dataFile) {
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  try {
    const parsed = JSON.parse(fs.readFileSync(dataFile, "utf8"));
    if (
      parsed === null ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.licenses)
    ) {
      throw new Error("Unsupported license data format");
    }
    return parsed;
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, licenses: [] };
    if (error instanceof SyntaxError) {
      throw new Error("License data file is not valid JSON; refusing to overwrite it");
    }
    throw error;
  }
}

export function createLicenseServer() {
  const secretText = process.env.MK_LICENSE_SECRET || "";
  const adminToken = process.env.MK_ADMIN_TOKEN || "";
  const secret = Buffer.from(secretText, "utf8");

  if (secret.length < 32) {
    throw new Error("MK_LICENSE_SECRET is required and must be at least 32 UTF-8 bytes");
  }
  if (Buffer.byteLength(adminToken, "utf8") < 16) {
    throw new Error("MK_ADMIN_TOKEN is required and must be at least 16 UTF-8 bytes");
  }

  const tokenTtlSeconds = integerSetting("MK_TOKEN_TTL_SECONDS", 300, 30, 3600);
  const rateLimitMaximum = integerSetting("MK_RATE_LIMIT_MAX", 60, 1, 100000);
  const dataFile = process.env.MK_DATA_FILE
    ? path.resolve(process.env.MK_DATA_FILE)
    : DEFAULT_DATA_FILE;
  let store = loadStore(dataFile);
  let mutationQueue = Promise.resolve();
  const rateBuckets = new Map();
  const supabaseUrl = String(process.env.MK_SUPABASE_URL || "").replace(/\/+$/, "");
  const supabaseKey = process.env.MK_SUPABASE_SERVICE_ROLE_KEY || "";
  const supabaseTable = process.env.MK_SUPABASE_TABLE || "mk_license_store";
  if (Boolean(supabaseUrl) !== Boolean(supabaseKey)) {
    throw new Error("MK_SUPABASE_URL and MK_SUPABASE_SERVICE_ROLE_KEY must be configured together");
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(supabaseTable)) {
    throw new Error("MK_SUPABASE_TABLE must be a simple SQL identifier");
  }
  const supabaseEnabled = Boolean(supabaseUrl && supabaseKey);

  function validatePersistentStore(parsed) {
    if (parsed === null || parsed?.version !== 1 || !Array.isArray(parsed.licenses)) {
      throw new Error("Supabase returned an unsupported license data format");
    }
    return parsed;
  }

  async function supabaseRequest(method, query, body) {
    const response = await fetch(`${supabaseUrl}/rest/v1/${supabaseTable}${query}`, {
      method,
      headers: {
        apikey: supabaseKey,
        Authorization: `Bearer ${supabaseKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(method === "POST" ? { Prefer: "resolution=merge-duplicates,return=minimal" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      await response.arrayBuffer().catch(() => {});
      throw new Error(`Supabase storage request failed with HTTP ${response.status}`);
    }
    if (response.status === 204) return null;
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  }

  async function savePersistentStore(value) {
    if (!supabaseEnabled) return;
    await supabaseRequest("POST", "?on_conflict=id", {
      id: 1,
      data: value,
      updated_at: new Date().toISOString(),
    });
  }

  async function restorePersistentStore() {
    if (!supabaseEnabled) return;
    const rows = await supabaseRequest("GET", "?id=eq.1&select=data");
    if (!Array.isArray(rows) || rows.length > 1) {
      throw new Error("Supabase returned an invalid license store response");
    }
    if (rows.length === 1) {
      store = validatePersistentStore(rows[0].data);
      return;
    }
    // First use: migrate the existing local snapshot, if any, to Supabase.
    await savePersistentStore(store);
  }

  const storeReady = restorePersistentStore();
  // Keep a rejection observable by start() without creating an unhandled rejection
  // when createLicenseServer() is used directly by an embedding test.
  storeReady.catch(() => {});

  function domainHash(domain, value) {
    return createHmac("sha256", secret)
      .update(`${domain}\0${value}`, "utf8")
      .digest("hex");
  }

  function sign(value) {
    return createHmac("sha256", secret).update(value, "utf8").digest("base64url");
  }

  function isAdmin(request) {
    const authorization = request.headers.authorization;
    if (typeof authorization !== "string" || !authorization.startsWith("Bearer ")) {
      return false;
    }
    return safeEqual(authorization.slice("Bearer ".length), adminToken);
  }

  function requireAdmin(request) {
    if (!isAdmin(request)) {
      throw new HttpError(401, "UNAUTHORIZED", "A valid admin bearer token is required");
    }
  }

  function findLicense(candidateStore, keyHash) {
    return candidateStore.licenses.find((license) =>
      typeof license.keyHash === "string" && safeEqual(license.keyHash, keyHash)
    );
  }

  function assertUsable(license) {
    if (!license) {
      throw new HttpError(403, "INVALID_KEY", "License key is not valid");
    }
    if (license.status === "revoked") {
      throw new HttpError(403, "KEY_REVOKED", "License key has been revoked");
    }
    if (license.status === "paused") {
      throw new HttpError(403, "KEY_PAUSED", "License key is paused");
    }
    if (license.status !== "active") {
      throw new HttpError(403, "KEY_INACTIVE", "License key is not active");
    }
    if (!Number.isFinite(Date.parse(license.expiresAt)) || Date.parse(license.expiresAt) <= Date.now()) {
      throw new HttpError(403, "KEY_EXPIRED", "License key has expired");
    }
  }

  function issueAccessToken(license, deviceHash) {
    const issuedAt = Math.floor(Date.now() / 1000);
    const licenseExpiry = Math.floor(Date.parse(license.expiresAt) / 1000);
    const expiresAt = Math.min(issuedAt + tokenTtlSeconds, licenseExpiry);
    if (expiresAt <= issuedAt) {
      throw new HttpError(403, "KEY_EXPIRED", "License key has expired");
    }

    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "MKAT" }), "utf8").toString("base64url");
    const payload = Buffer.from(JSON.stringify({
      v: 1,
      keyHash: license.keyHash,
      deviceHash,
      iat: issuedAt,
      exp: expiresAt,
      jti: randomUUID(),
    }), "utf8").toString("base64url");
    const unsigned = `${header}.${payload}`;

    return {
      token: `${unsigned}.${sign(unsigned)}`,
      expiresIn: expiresAt - issuedAt,
      tokenExpiresAt: new Date(expiresAt * 1000).toISOString(),
    };
  }

  function verifyAccessToken(token) {
    try {
      if (typeof token !== "string" || token.length > 8192) throw new Error("Invalid token");
      const segments = token.split(".");
      if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) {
        throw new Error("Invalid token");
      }

      const [headerSegment, payloadSegment, suppliedSignature] = segments;
      const unsigned = `${headerSegment}.${payloadSegment}`;
      const expectedSignature = Buffer.from(sign(unsigned), "base64url");
      const actualSignature = Buffer.from(suppliedSignature, "base64url");
      if (
        actualSignature.length !== expectedSignature.length ||
        !timingSafeEqual(actualSignature, expectedSignature)
      ) {
        throw new Error("Invalid token");
      }

      const header = JSON.parse(Buffer.from(headerSegment, "base64url").toString("utf8"));
      const payload = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8"));
      const now = Math.floor(Date.now() / 1000);
      if (
        header.alg !== "HS256" ||
        header.typ !== "MKAT" ||
        payload.v !== 1 ||
        typeof payload.keyHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(payload.keyHash) ||
        typeof payload.deviceHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(payload.deviceHash) ||
        typeof payload.jti !== "string" ||
        !Number.isInteger(payload.iat) ||
        !Number.isInteger(payload.exp) ||
        payload.iat > now + 30 ||
        payload.exp <= now ||
        payload.exp <= payload.iat ||
        payload.exp - payload.iat > tokenTtlSeconds
      ) {
        throw new Error("Invalid token");
      }
      return payload;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(401, "INVALID_TOKEN", "Access token is invalid or expired");
    }
  }

  async function updateStore(mutator) {
    const operation = mutationQueue.then(async () => {
      await storeReady;
      const next = JSON.parse(JSON.stringify(store));
      const result = mutator(next);
      // Persist remotely before the local cache. If Supabase is unavailable,
      // fail closed instead of acknowledging a license mutation that would be lost.
      await savePersistentStore(next);
      const serialized = `${JSON.stringify(next, null, 2)}\n`;
      const temporaryFile = `${dataFile}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;

      try {
        await fs.promises.writeFile(temporaryFile, serialized, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
        await fs.promises.rename(temporaryFile, dataFile);
        // Windows has limited chmod semantics; this is effective on POSIX hosts.
        await fs.promises.chmod(dataFile, 0o600).catch(() => {});
        store = next;
        return result;
      } finally {
        await fs.promises.unlink(temporaryFile).catch(() => {});
      }
    });

    mutationQueue = operation.catch(() => {});
    return operation;
  }

  function checkRateLimit(request) {
    const now = Date.now();
    if (rateBuckets.size > 5000) {
      for (const [address, bucket] of rateBuckets) {
        if (bucket.resetAt <= now) rateBuckets.delete(address);
      }
    }

    // Deliberately use only the direct socket peer. Forwarded/X-Forwarded-For
    // headers are client-controlled and are never consulted.
    const address = request.socket.remoteAddress || "unknown";
    let bucket = rateBuckets.get(address);
    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && rateBuckets.size >= 10000) {
        throw new HttpError(429, "RATE_LIMITED", "Too many requests");
      }
      bucket = { count: 0, resetAt: now + 60_000 };
      rateBuckets.set(address, bucket);
    }
    bucket.count += 1;
    if (bucket.count > rateLimitMaximum) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      throw new HttpError(429, "RATE_LIMITED", "Too many requests", { retryAfter });
    }
  }

  async function handleRequest(request, response) {
    try {
      const pathname = new URL(request.url || "/", "http://localhost").pathname;

      if (pathname === "/health" && request.method === "GET") {
        sendJson(response, 200, { status: "ok" });
        return;
      }

      if (pathname === "/client.user.js" && request.method === "GET") {
        const body = fs.readFileSync(CLIENT_USERSCRIPT_FILE);
        response.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Content-Length": body.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(body);
        return;
      }

      checkRateLimit(request);

      if (pathname === "/admin" && request.method === "GET") {
        sendAdminHtml(response);
        return;
      }

      if (pathname === "/licenses" && request.method === "GET") {
        requireAdmin(request);
        const now = Date.now();
        const result = store.licenses.map(license => {
          const secondsRemaining = Math.max(0, Math.floor((Date.parse(license.expiresAt) - now) / 1000));
          const lastSeenAt = license.devices.map(device => device.lastSeenAt).filter(Boolean).sort().at(-1) || null;
          return {
            id: license.id,
            createdAt: license.createdAt,
            expiresAt: license.expiresAt,
            expiryDays: license.expiryDays,
            maxDevices: license.maxDevices,
            deviceCount: license.devices.length,
            lastSeenAt,
            status: license.status,
            revokedAt: license.revokedAt,
            pausedAt: license.pausedAt || null,
            customerName: license.customerName || "",
            customerContact: license.customerContact || "",
            secondsRemaining,
          };
        });
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/issue" && request.method === "POST") {
        requireAdmin(request);
        const body = await readJsonBody(request);
        const expiryDays = body.expiryDays ?? 365;
        const maxDevices = body.maxDevices ?? 1;
        const customerName = optionalString(body.customerName, "customerName", 120);
        const customerContact = optionalString(body.customerContact, "customerContact", 160);
        if (!Number.isInteger(expiryDays) || expiryDays < 1 || expiryDays > 3650) {
          throw new HttpError(400, "INVALID_REQUEST", "expiryDays must be an integer from 1 through 3650");
        }
        if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 100) {
          throw new HttpError(400, "INVALID_REQUEST", "maxDevices must be an integer from 1 through 100");
        }

        const rawKey = `MK-${randomBytes(32).toString("base64url")}`;
        const keyHash = domainHash("license-key", rawKey);
        const result = await updateStore((next) => {
          if (findLicense(next, keyHash)) {
            throw new HttpError(409, "KEY_COLLISION", "Please retry key issuance");
          }
          const createdAt = new Date();
          const expiresAt = new Date(createdAt.getTime() + expiryDays * 86_400_000);
          const license = {
            id: randomUUID(),
            keyHash,
            createdAt: createdAt.toISOString(),
            expiresAt: expiresAt.toISOString(),
            expiryDays,
            maxDevices,
            status: "active",
            revokedAt: null,
            pausedAt: null,
            customerName,
            customerContact,
            devices: [],
          };
          next.licenses.push(license);
          return {
            key: rawKey,
            keyId: license.id,
            expiryDays,
            maxDevices,
            expiresAt: license.expiresAt,
            status: license.status,
            customerName,
            customerContact,
          };
        });
        sendJson(response, 201, result);
        return;
      }

      if (pathname === "/activate" && request.method === "POST") {
        const body = await readJsonBody(request);
        const rawKey = requiredString(body.key, "key", 512);
        const deviceId = requiredString(body.deviceId, "deviceId", 256);
        const keyHash = domainHash("license-key", rawKey);
        const deviceHash = domainHash("device-id", deviceId);

        const result = await updateStore((next) => {
          const license = findLicense(next, keyHash);
          assertUsable(license);
          let device = license.devices.find((candidate) => safeEqual(candidate.deviceHash, deviceHash));
          if (!device) {
            if (license.devices.length >= license.maxDevices) {
              throw new HttpError(403, "DEVICE_LIMIT", "License maximum device count has been reached");
            }
            device = { deviceHash, boundAt: new Date().toISOString(), lastSeenAt: null };
            license.devices.push(device);
          }
          device.lastSeenAt = new Date().toISOString();
          return {
            ...issueAccessToken(license, deviceHash),
            tokenType: "Bearer",
            deviceCount: license.devices.length,
            maxDevices: license.maxDevices,
            licenseExpiresAt: license.expiresAt,
          };
        });
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/validate" && request.method === "POST") {
        const body = await readJsonBody(request);
        const rawKey = requiredString(body.key, "key", 512);
        const deviceId = requiredString(body.deviceId, "deviceId", 256);
        const claims = verifyAccessToken(body.token);
        const keyHash = domainHash("license-key", rawKey);
        const deviceHash = domainHash("device-id", deviceId);

        const result = await updateStore((next) => {
          const license = findLicense(next, keyHash);
          assertUsable(license);
          if (!safeEqual(claims.keyHash, keyHash) || !safeEqual(claims.deviceHash, deviceHash)) {
            throw new HttpError(403, "TOKEN_BINDING_MISMATCH", "Access token does not match this key and device");
          }
          const device = license.devices.find((candidate) => safeEqual(candidate.deviceHash, deviceHash));
          if (!device) {
            throw new HttpError(403, "DEVICE_NOT_BOUND", "Device is not bound to this license");
          }
          device.lastSeenAt = new Date().toISOString();
          return {
            valid: true,
            ...issueAccessToken(license, deviceHash),
            tokenType: "Bearer",
            licenseExpiresAt: license.expiresAt,
          };
        });
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/pause" && request.method === "POST") {
        requireAdmin(request);
        const body = await readJsonBody(request);
        const keyId = requiredString(body.keyId, "keyId", 64);
        const paused = body.paused === undefined ? true : body.paused;
        if (typeof paused !== "boolean") throw new HttpError(400, "INVALID_REQUEST", "paused must be boolean");
        const result = await updateStore((next) => {
          const license = next.licenses.find(candidate => candidate.id === keyId);
          if (!license) throw new HttpError(404, "KEY_NOT_FOUND", "License key was not found");
          if (license.status === "revoked") throw new HttpError(403, "KEY_REVOKED", "License key has been revoked");
          license.status = paused ? "paused" : "active";
          license.pausedAt = paused ? (license.pausedAt || new Date().toISOString()) : null;
          return { keyId: license.id, status: license.status, pausedAt: license.pausedAt };
        });
        sendJson(response, 200, result);
        return;
      }

      if (pathname === "/revoke" && request.method === "POST") {
        requireAdmin(request);
        const body = await readJsonBody(request);
        const keyId = body.keyId === undefined ? null : requiredString(body.keyId, "keyId", 64);
        const rawKey = keyId ? null : requiredString(body.key, "key", 512);
        const keyHash = rawKey ? domainHash("license-key", rawKey) : null;
        const result = await updateStore((next) => {
          const license = keyId ? next.licenses.find(candidate => candidate.id === keyId) : findLicense(next, keyHash);
          if (!license) {
            throw new HttpError(404, "KEY_NOT_FOUND", "License key was not found");
          }
          if (license.status !== "revoked") {
            license.status = "revoked";
            license.revokedAt = new Date().toISOString();
          }
          return { revoked: true, keyId: license.id, status: license.status, revokedAt: license.revokedAt };
        });
        sendJson(response, 200, result);
        return;
      }

      request.resume();
      sendJson(response, 404, { error: { code: "NOT_FOUND", message: "Route not found" } });
    } catch (error) {
      request.resume();
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error instanceof HttpError) {
        const headers = error.retryAfter ? { "Retry-After": String(error.retryAfter) } : {};
        sendJson(response, error.status, {
          error: { code: error.code, message: error.message },
        }, headers);
        return;
      }
      // Do not log request bodies, keys, tokens, credentials, or error text that
      // might contain them.
      console.error("Internal request failure");
      sendJson(response, 500, {
        error: { code: "INTERNAL_ERROR", message: "Internal server error" },
      });
    }
  }

  const server = http.createServer((request, response) => {
    void handleRequest(request, response);
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  server.storeReady = storeReady;
  return server;
}

async function start() {
  const host = process.env.HOST || "127.0.0.1";
  const port = integerSetting("PORT", 3000, 0, 65535);
  const server = createLicenseServer();
  await server.storeReady;
  server.listen(port, host, () => {
    const address = server.address();
    console.log(JSON.stringify({
      event: "listening",
      host,
      port: typeof address === "object" && address ? address.port : port,
    }));
  });
  server.on("error", (error) => {
    console.error(`Server listener error: ${error.code || "unknown"}`);
    process.exitCode = 1;
  });

  function shutdown() {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await start();
  } catch (error) {
    console.error(`Startup failed: ${error.message}`);
    process.exitCode = 1;
  }
}
