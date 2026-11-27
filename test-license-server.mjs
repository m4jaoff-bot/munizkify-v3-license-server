import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const serverFile = path.join(directory, "server.mjs");
const testSuffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
const dataFile = path.join(directory, `.test-license-data-${testSuffix}.json`);
const adminToken = randomBytes(24).toString("base64url");
const licenseSecret = randomBytes(32).toString("base64url");
const firstDevice = "test-device-one";
const secondDevice = "test-device-two";
let child;
let childStderr = "";

function startServer() {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [serverFile], {
      cwd: directory,
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: "0",
        MK_LICENSE_SECRET: licenseSecret,
        MK_ADMIN_TOKEN: adminToken,
        MK_TOKEN_TTL_SECONDS: "60",
        MK_RATE_LIMIT_MAX: "1000",
        MK_DATA_FILE: dataFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let output = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Server did not start within 10 seconds"));
    }, 10_000);

    function cleanup() {
      clearTimeout(timeout);
      child.stdout.off("data", onOutput);
      child.off("error", onError);
      child.off("exit", onExit);
    }

    function onError(error) {
      cleanup();
      reject(error);
    }

    function onExit(code) {
      cleanup();
      reject(new Error(`Server exited before startup with code ${code}`));
    }

    function onOutput(chunk) {
      output += chunk.toString("utf8");
      let newline;
      while ((newline = output.indexOf("\n")) !== -1) {
        const line = output.slice(0, newline).trim();
        output = output.slice(newline + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          if (event.event === "listening" && Number.isInteger(event.port) && event.port > 0) {
            cleanup();
            resolve(event.port);
            return;
          }
        } catch {
          // Ignore non-JSON process output; no request data is logged by the server.
        }
      }
    }

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      childStderr += chunk;
    });
    child.stdout.on("data", onOutput);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function request(port, method, route, { body, admin = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { Accept: "application/json" };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    if (admin) headers.Authorization = `Bearer ${adminToken}`;

    const outgoing = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: route,
      headers,
      timeout: 5000,
    }, (incoming) => {
      const chunks = [];
      incoming.on("data", (chunk) => chunks.push(chunk));
      incoming.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: incoming.statusCode, body: text ? JSON.parse(text) : null });
        } catch (error) {
          reject(error);
        }
      });
    });
    outgoing.once("timeout", () => outgoing.destroy(new Error("Request timed out")));
    outgoing.once("error", reject);
    if (payload) outgoing.write(payload);
    outgoing.end();
  });
}

function stopServer() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

function removeTestArtifacts() {
  fs.rmSync(dataFile, { force: true });
  const prefix = `${path.basename(dataFile)}.`;
  for (const name of fs.readdirSync(directory)) {
    if (name.startsWith(prefix) && name.endsWith(".tmp")) {
      fs.rmSync(path.join(directory, name), { force: true });
    }
  }
}

async function run() {
  const port = await startServer();

  const health = await request(port, "GET", "/health");
  assert.equal(health.status, 200);
  assert.equal(health.body.status, "ok");
  console.log("PASS health endpoint on ephemeral port");

  const deniedIssue = await request(port, "POST", "/issue", {
    body: { expiryDays: 30, maxDevices: 1 },
  });
  assert.equal(deniedIssue.status, 401);
  assert.equal(deniedIssue.body.error.code, "UNAUTHORIZED");

  const issued = await request(port, "POST", "/issue", {
    admin: true,
    body: { expiryDays: 30, maxDevices: 1 },
  });
  assert.equal(issued.status, 201);
  assert.equal(typeof issued.body.key, "string");
  assert.ok(issued.body.key.startsWith("MK-"));
  assert.equal(issued.body.expiryDays, 30);
  assert.equal(issued.body.maxDevices, 1);
  assert.equal(issued.body.status, "active");
  const key = issued.body.key;
  console.log("PASS admin issue returns a new key, expiry, and maxDevices");

  const activated = await request(port, "POST", "/activate", {
    body: { key, deviceId: firstDevice },
  });
  assert.equal(activated.status, 200);
  assert.equal(typeof activated.body.token, "string");
  assert.equal(activated.body.deviceCount, 1);
  assert.ok(activated.body.expiresIn > 0 && activated.body.expiresIn <= 60);
  console.log("PASS first activation binds the device and returns a short-lived token");

  const validated = await request(port, "POST", "/validate", {
    body: { key, deviceId: firstDevice, token: activated.body.token },
  });
  assert.equal(validated.status, 200);
  assert.equal(validated.body.valid, true);
  assert.equal(typeof validated.body.token, "string");
  assert.notEqual(validated.body.token, activated.body.token);
  console.log("PASS same-device validation returns a fresh short-lived token");

  const secondActivation = await request(port, "POST", "/activate", {
    body: { key, deviceId: secondDevice },
  });
  assert.equal(secondActivation.status, 403);
  assert.equal(secondActivation.body.error.code, "DEVICE_LIMIT");
  console.log("PASS second-device activation is rejected with maxDevices=1");

  const revoked = await request(port, "POST", "/revoke", {
    admin: true,
    body: { key },
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.revoked, true);
  assert.equal(revoked.body.status, "revoked");

  const validateRevoked = await request(port, "POST", "/validate", {
    body: { key, deviceId: firstDevice, token: validated.body.token },
  });
  assert.equal(validateRevoked.status, 403);
  assert.equal(validateRevoked.body.error.code, "KEY_REVOKED");
  console.log("PASS revoked key is rejected even with a previously valid token");

  const persistedText = fs.readFileSync(dataFile, "utf8");
  assert.ok(!persistedText.includes(key), "Plaintext license key was persisted");
  assert.ok(!persistedText.includes(firstDevice), "Plaintext first device ID was persisted");
  assert.ok(!persistedText.includes(secondDevice), "Plaintext second device ID was persisted");
  assert.ok(!persistedText.includes(activated.body.token), "Access token was persisted");
  assert.ok(!persistedText.includes(adminToken), "Admin token was persisted");
  assert.ok(!persistedText.includes(licenseSecret), "HMAC secret was persisted");

  const persisted = JSON.parse(persistedText);
  assert.equal(persisted.licenses.length, 1);
  assert.match(persisted.licenses[0].keyHash, /^[a-f0-9]{64}$/);
  assert.equal(persisted.licenses[0].devices.length, 1);
  assert.match(persisted.licenses[0].devices[0].deviceHash, /^[a-f0-9]{64}$/);
  assert.equal(Object.hasOwn(persisted.licenses[0], "key"), false);
  assert.equal(Object.hasOwn(persisted.licenses[0].devices[0], "deviceId"), false);
  console.log("PASS persistence contains hashed key/device identifiers only");

  console.log("\nAll required license-server scenarios passed.");
}

try {
  await run();
} catch (error) {
  console.error(`TEST FAILED: ${error.message}`);
  if (childStderr) console.error(`Server diagnostics: ${childStderr}`);
  process.exitCode = 1;
} finally {
  await stopServer();
  removeTestArtifacts();
}
