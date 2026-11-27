import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const serverFile = path.join(directory, 'server.mjs');
const dataFile = path.join(directory, `.test-license-admin-${process.pid}-${randomBytes(6).toString('hex')}.json`);
const adminToken = randomBytes(24).toString('base64url');
const licenseSecret = randomBytes(32).toString('base64url');
let child;
let childStderr = '';

function startServer() {
  return new Promise((resolve, reject) => {
    child = spawn(process.execPath, [serverFile], {
      cwd: directory,
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', MK_LICENSE_SECRET: licenseSecret, MK_ADMIN_TOKEN: adminToken, MK_DATA_FILE: dataFile, MK_RATE_LIMIT_MAX: '1000' },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let output = '';
    const timeout = setTimeout(() => reject(new Error('Server did not start')), 10000);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { childStderr += chunk; });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      for (const line of output.split(/\r?\n/)) {
        try {
          const event = JSON.parse(line);
          if (event.event === 'listening' && event.port > 0) { clearTimeout(timeout); resolve(event.port); return; }
        } catch { }
      }
    });
    child.once('error', reject);
    child.once('exit', code => { if (code) reject(new Error(`Server exited ${code}`)); });
  });
}

function request(port, method, route, { body, admin = false, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Accept: 'application/json' };
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (admin) headers.Authorization = `Bearer ${adminToken}`;
    const outgoing = http.request({ host: '127.0.0.1', port, method, path: route, headers, timeout: 5000 }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (raw) return resolve({ status: incoming.statusCode, text });
        try { resolve({ status: incoming.statusCode, body: text ? JSON.parse(text) : null }); } catch (error) { reject(error); }
      });
    });
    outgoing.once('timeout', () => outgoing.destroy(new Error('Request timed out')));
    outgoing.once('error', reject);
    if (payload) outgoing.write(payload);
    outgoing.end();
  });
}

function stopServer() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
}

try {
  const port = await startServer();
  const denied = await request(port, 'GET', '/licenses');
  assert.equal(denied.status, 401);
  const issued = await request(port, 'POST', '/issue', { admin: true, body: { expiryDays: 30, maxDevices: 1, customerName: 'Cliente Teste', customerContact: 'cliente@example.test' } });
  assert.equal(issued.status, 201);
  assert.equal(issued.body.customerName, 'Cliente Teste');
  assert.equal(issued.body.customerContact, 'cliente@example.test');
  const listed = await request(port, 'GET', '/licenses', { admin: true });
  assert.equal(listed.status, 200);
  assert.equal(Array.isArray(listed.body), true);
  assert.equal(listed.body.length, 1);
  const item = listed.body[0];
  for (const key of ['id', 'createdAt', 'expiresAt', 'expiryDays', 'maxDevices', 'deviceCount', 'lastSeenAt', 'status', 'revokedAt', 'pausedAt', 'customerName', 'customerContact', 'secondsRemaining']) assert.ok(Object.hasOwn(item, key), `missing ${key}`);
  assert.equal(item.customerName, 'Cliente Teste');
  assert.equal(item.customerContact, 'cliente@example.test');
  assert.equal(item.deviceCount, 0);
  assert.ok(item.secondsRemaining > 0);
  const serialized = JSON.stringify(item);
  assert(!serialized.includes('keyHash'));
  assert(!serialized.includes('deviceHash'));
  assert(!serialized.includes(issued.body.key));
  assert(!serialized.includes(adminToken));
  assert(!serialized.includes(licenseSecret));
  const page = await request(port, 'GET', '/admin', { raw: true });
  assert.equal(page.status, 200);
  assert(page.text.includes('admin-token'));
  assert(page.text.includes('Gerar key'));
  assert(page.text.includes('Pausar'));
  assert(page.text.includes('Revogar'));
  assert(page.text.includes('textContent'));
  assert(!page.text.includes(adminToken));
  assert(!page.text.includes(licenseSecret));
  assert(!page.text.includes(issued.body.key));
  const paused = await request(port, 'POST', '/pause', { admin: true, body: { keyId: item.id, paused: true } });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.status, 'paused');
  const pausedActivation = await request(port, 'POST', '/activate', { body: { key: issued.body.key, deviceId: 'test-device' } });
  assert.equal(pausedActivation.status, 403);
  assert.equal(pausedActivation.body.error.code, 'KEY_PAUSED');
  const resumed = await request(port, 'POST', '/pause', { admin: true, body: { keyId: item.id, paused: false } });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.status, 'active');
  const activated = await request(port, 'POST', '/activate', { body: { key: issued.body.key, deviceId: 'test-device' } });
  assert.equal(activated.status, 200);
  assert.equal(activated.body.deviceCount, 1);
  const revoked = await request(port, 'POST', '/revoke', { admin: true, body: { keyId: item.id } });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.status, 'revoked');
  const revokedActivation = await request(port, 'POST', '/activate', { body: { key: issued.body.key, deviceId: 'test-device' } });
  assert.equal(revokedActivation.status, 403);
  assert.equal(revokedActivation.body.error.code, 'KEY_REVOKED');
  console.log('PASS /licenses requires admin and returns only license metadata');
  console.log('PASS /admin page has no embedded credentials and uses textContent');
  console.log('PASS pause blocks activation and resume restores it');
  console.log('PASS revoke by keyId blocks activation');
} catch (error) {
  console.error(`TEST FAILED: ${error.message}`);
  if (childStderr) console.error(`Server diagnostics: ${childStderr}`);
  process.exitCode = 1;
} finally {
  await stopServer();
  fs.rmSync(dataFile, { force: true });
}
