import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const serverFile = path.join(directory, "server.mjs");
const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
const dataFile = path.join(directory, `.test-license-persistence-${suffix}.json`);
const adminToken = randomBytes(24).toString("base64url");
const licenseSecret = randomBytes(32).toString("base64url");
const supabaseKey = randomBytes(32).toString("base64url");
let remoteStore = null;
let child;
let mock;

async function listenMock() {
  mock = http.createServer(async (request, response) => {
    if (request.headers.apikey !== supabaseKey || request.headers.authorization !== `Bearer ${supabaseKey}`) {
      response.writeHead(401, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    const url = new URL(request.url || "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/rest/v1/mk_license_store") {
      const body = JSON.stringify(remoteStore ? [{ data: remoteStore }] : []);
      response.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      response.end(body);
      return;
    }
    if (request.method === "POST" && url.pathname === "/rest/v1/mk_license_store" && url.searchParams.get("on_conflict") === "id") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      remoteStore = body.data;
      response.writeHead(201, { "Content-Length": "0" });
      response.end();
      return;
    }
    response.writeHead(404, { "Content-Length": "0" });
    response.end();
  });
  await new Promise((resolve, reject) => {
    mock.once("error", reject);
    mock.listen(0, "127.0.0.1", resolve);
  });
  return mock.address().port;
}

function startBackend(supabaseUrl) {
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
        MK_SUPABASE_URL: supabaseUrl,
        MK_SUPABASE_SERVICE_ROLE_KEY: supabaseKey,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let output = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Backend did not start within 10 seconds"));
    }, 10_000);
    function cleanup() {
      clearTimeout(timeout);
      child.stdout.off("data", onOutput);
      child.off("error", onError);
      child.off("exit", onExit);
    }
    function onError(error) { cleanup(); reject(error); }
    function onExit(code) { cleanup(); reject(new Error(`Backend exited before startup with code ${code}`)); }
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
        } catch {}
      }
    }
    child.stdout.on("data", onOutput);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function stopBackend() {
  if (!child || child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once("exit", resolve);
    child.kill("SIGTERM");
  });
}

async function call(port, route, { method = "GET", admin = false, body } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      Accept: "application/json",
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(admin ? { Authorization: `Bearer ${adminToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

try {
  const mockPort = await listenMock();
  const supabaseUrl = `http://127.0.0.1:${mockPort}`;
  let port = await startBackend(supabaseUrl);
  assert.deepEqual(remoteStore, { version: 1, licenses: [] });
  console.log("PASS initial empty snapshot is persisted remotely before listening");

  const issued = await call(port, "/issue", {
    method: "POST",
    admin: true,
    body: { customerName: "Persistência", customerContact: "teste", expiryDays: 30, maxDevices: 1 },
  });
  assert.equal(issued.status, 201);
  const key = issued.json.key;
  assert.ok(key);
  assert.equal(remoteStore.licenses.length, 1);
  console.log("PASS issued key is persisted remotely");

  await stopBackend();
  fs.rmSync(dataFile, { force: true });
  port = await startBackend(supabaseUrl);
  const restored = await call(port, "/licenses", { admin: true });
  assert.equal(restored.status, 200);
  assert.equal(restored.json.length, 1);
  assert.equal(restored.json[0].deviceCount, 0);
  console.log("PASS key survives deletion of the local JSON file and a restart");

  const activated = await call(port, "/activate", {
    method: "POST",
    body: { key, deviceId: "persistent-device" },
  });
  assert.equal(activated.status, 200);
  assert.equal(activated.json.deviceCount, 1);
  assert.ok(activated.json.token);
  console.log("PASS restored key can be activated");

  await stopBackend();
  fs.rmSync(dataFile, { force: true });
  port = await startBackend(supabaseUrl);
  const restoredDevice = await call(port, "/licenses", { admin: true });
  assert.equal(restoredDevice.json[0].deviceCount, 1);
  console.log("PASS device binding also survives another restart and local-file deletion");

  await stopBackend();
  mock.close();
  fs.rmSync(dataFile, { force: true });
  console.log("\nAll external persistence scenarios passed.");
} catch (error) {
  await stopBackend().catch(() => {});
  if (mock) mock.close();
  fs.rmSync(dataFile, { force: true });
  console.error(error);
  process.exitCode = 1;
}
