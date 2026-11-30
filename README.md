# MK License Server

A small, self-contained license backend using only Node.js built-in modules. It has no npm dependencies and does not modify or depend on a userscript.

## Security model

- `POST /issue` returns each generated license key **once**. Only an HMAC-SHA-256 identifier of the key is persisted.
- Device IDs are also stored only as HMAC-SHA-256 identifiers. Access tokens, the admin token, and `MK_LICENSE_SECRET` are never written to the data file.
- Activation is idempotent for an already-bound device. New devices are rejected after `maxDevices` is reached.
- Access tokens are HMAC-signed, include key/device bindings and a unique ID, and expire after a short TTL. Validation also rechecks the current key status, license expiry, and device binding.
- Admin credentials and token signatures use constant-time comparisons where practical.
- JSON bodies are size-limited and mutation writes are serialized and atomically renamed.
- Basic fixed-window IP rate limiting uses `request.socket.remoteAddress` only. `Forwarded`, `X-Forwarded-For`, and all other client-provided IP headers are deliberately ignored.
- The default listen address is loopback (`127.0.0.1`). Use HTTPS in production.

The JSON store is intended for a **single server process**. Do not run multiple processes against the same data file. Back up the data file and license secret together; changing `MK_LICENSE_SECRET` makes existing stored key/device identifiers and tokens unusable.

For deployments with ephemeral disks, configure Supabase persistence with `MK_SUPABASE_URL` and `MK_SUPABASE_SERVICE_ROLE_KEY`. The server restores the snapshot before listening and writes every mutation to Supabase before updating the local JSON cache. Startup and mutations fail closed if Supabase cannot be reached. Keep Row Level Security enabled and do not create public policies for `mk_license_store`; the service-role credential must remain only in backend environment variables.

## Requirements and files

- Node.js 20 or newer (no install or build step).
- `server.mjs`: server and CLI entry point.
- `test-license-server.mjs`: isolated end-to-end test.
- `license-data.json`: created on the first mutation, in this directory by default.

## Environment variables

| Variable | Required | Default | Purpose |
|---|---:|---:|---|
| `MK_LICENSE_SECRET` | Yes | none | HMAC key for stored identifiers and access tokens; minimum 32 UTF-8 bytes. Generate at least 32 random bytes and store it in a secret manager. |
| `MK_ADMIN_TOKEN` | Yes | none | Bearer credential for `/issue` and `/revoke`; minimum 16 UTF-8 bytes. Use at least 32 random bytes in production. |
| `HOST` | No | `127.0.0.1` | Listen interface. Keep loopback when using a local HTTPS reverse proxy. |
| `PORT` | No | `3000` | Listen port. `0` selects an ephemeral port. |
| `MK_TOKEN_TTL_SECONDS` | No | `300` | Access-token lifetime, from 30 through 3600 seconds. A token never outlives its license. |
| `MK_RATE_LIMIT_MAX` | No | `60` | Maximum non-health requests per direct peer IP per 60 seconds. |
| `MK_DATA_FILE` | No | `./license-data.json` beside `server.mjs` | Optional absolute/relative JSON data path, useful for isolated tests. |
| `MK_SUPABASE_URL` | For external persistence | none | Supabase project URL, without `/rest/v1`; required together with the service-role key. |
| `MK_SUPABASE_SERVICE_ROLE_KEY` | For external persistence | none | Backend-only Supabase service-role key. Never put this in the userscript or public files. |
| `MK_SUPABASE_TABLE` | No | `mk_license_store` | Supabase table used for the single JSON snapshot. |

Do not put real credentials in source, shell history, a repository, or this README. On Linux, generate values locally with Node and place them in a root-only environment file or secret manager, for example:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

Run that command separately for each variable. These commands generate new values; they do not retrieve existing ones.

## Local startup

Set the two required variables using your operating system's secure secret handling, then run:

```sh
node server.mjs
```

A startup line reports the selected host and port without reporting credentials. Unauthenticated health check:

```sh
curl http://127.0.0.1:3000/health
```

Response:

```json
{"status":"ok"}
```

## API

All request bodies must be `application/json`. Errors have this shape:

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable description"
  }
}
```

For the examples below, set `BASE_URL`, `MK_ADMIN_TOKEN`, `LICENSE_KEY`, `DEVICE_ID`, and `ACCESS_TOKEN` in the calling shell. `LICENSE_KEY` and `ACCESS_TOKEN` come from earlier responses. No example contains an active credential.

### Issue a license (admin)

`expiryDays` is measured from issuance, not first activation. Defaults: `expiryDays=365`, `maxDevices=1`.

```sh
curl -fsS -X POST "$BASE_URL/issue" \
  -H "Authorization: Bearer $MK_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"expiryDays":365,"maxDevices":1}'
```

Example response (HTTP 201; placeholders are not real values):

```json
{
  "key": "<new-key-returned-only-in-this-response>",
  "keyId": "<random-license-id>",
  "expiryDays": 365,
  "maxDevices": 1,
  "expiresAt": "<license-expiry-ISO-8601>",
  "status": "active"
}
```

There is deliberately no endpoint to retrieve or list plaintext keys later.

### Activate or reactivate a device

Use a stable, randomly generated installation ID that the client stores locally. Do not use an IP address as `deviceId`. The exact ID (apart from surrounding whitespace) must remain the same.

```sh
curl -fsS -X POST "$BASE_URL/activate" \
  -H "Content-Type: application/json" \
  --data "{\"key\":\"$LICENSE_KEY\",\"deviceId\":\"$DEVICE_ID\"}"
```

A successful response includes `token`, `tokenType`, `expiresIn`, `tokenExpiresAt`, `deviceCount`, `maxDevices`, and `licenseExpiresAt`. Repeating activation for the same device does not consume another slot. A different device over the limit receives HTTP 403 with code `DEVICE_LIMIT`.

### Validate and refresh an access token

```sh
curl -fsS -X POST "$BASE_URL/validate" \
  -H "Content-Type: application/json" \
  --data "{\"key\":\"$LICENSE_KEY\",\"deviceId\":\"$DEVICE_ID\",\"token\":\"$ACCESS_TOKEN\"}"
```

A successful response has `valid: true` and a **fresh** `token` with a new expiry. Replace the old token with it. Revocation takes effect on the next validation even if the old token's own TTL has not elapsed.

### Revoke a license (admin)

```sh
curl -fsS -X POST "$BASE_URL/revoke" \
  -H "Authorization: Bearer $MK_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data "{\"key\":\"$LICENSE_KEY\"}"
```

Revocation is idempotent. Future activation and validation fail with HTTP 403 and code `KEY_REVOKED`. The request may use `{"keyId":"LICENSE_ID"}` instead of the plaintext key, which is useful for the admin dashboard.

### Pause or resume a license (admin)

```sh
curl -fsS -X POST "$BASE_URL/pause" \
  -H "Authorization: Bearer $MK_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data "{\"keyId\":\"LICENSE_ID\",\"paused\":true}"
```

Use `"paused":false` to resume. While paused, activation and validation fail with HTTP 403 and code `KEY_PAUSED`. Revocation remains permanent.

## Admin dashboard

Open `http://127.0.0.1:3000/admin` (or the equivalent HTTPS URL in production). Enter the admin token and select **Atualizar**. The token is kept only in a JavaScript variable in memory; it is not stored in localStorage, the URL, or the HTML. **Sair** clears it and removes the table.

The dashboard can generate a key with customer name/contact, expiry days and device limit; pause/resume a key by ID; and revoke a key by ID. It shows customer name, contact, masked ID, status, creation date, expiration, remaining time, devices and last seen. The full generated key is displayed only once after issuance and is never stored in the browser.

`GET /licenses` requires the same admin bearer token used for `/issue`, `/pause` and `/revoke`. It returns an array with only metadata: `id`, `createdAt`, `expiresAt`, `expiryDays`, `maxDevices`, `deviceCount`, `lastSeenAt`, `status`, `revokedAt`, `pausedAt`, `customerName`, `customerContact`, and `secondsRemaining`. It never returns plaintext keys, device IDs, key/device hashes, access tokens, or secrets. `/admin` only serves the interface; the data remains protected by `/licenses` authentication.

Run the admin regression test with:

```sh
node test-license-admin.mjs
```

## Userscript download

`GET /client.user.js` serves the obfuscated Munizkify V3 userscript for native Tampermonkey installation. It contains no backend admin token, license secret, Supabase credential, plaintext license key, or owner bypass.

## Production HTTPS setup

The server intentionally speaks plain HTTP to a trusted local reverse proxy. Do not expose that HTTP listener directly to the internet.

1. **Create a dedicated service user and protected storage.** Keep `server.mjs` and its data file together in a directory writable only by that service user. Restrict the environment file and data file (`chmod 600` on POSIX). Back up both the JSON file and `MK_LICENSE_SECRET` securely.
2. **Configure secrets.** For a systemd deployment, create `/etc/mk-license-server.env` through your secret manager with this variable structure (values intentionally omitted here):

   ```ini
   MK_LICENSE_SECRET=
   MK_ADMIN_TOKEN=
   MK_TOKEN_TTL_SECONDS=300
   MK_RATE_LIMIT_MAX=60
   ```

3. **Run behind loopback.** Example `/etc/systemd/system/mk-license-server.service`; adjust the installed path and Node executable:

   ```ini
   [Unit]
   Description=MK License Server
   After=network.target

   [Service]
   Type=simple
   User=mklicense
   Group=mklicense
   WorkingDirectory=/opt/mk-license-server
   Environment=HOST=127.0.0.1
   Environment=PORT=3000
   EnvironmentFile=/etc/mk-license-server.env
   ExecStart=/usr/bin/node /opt/mk-license-server/server.mjs
   Restart=on-failure
   NoNewPrivileges=true
   PrivateTmp=true
   ProtectSystem=strict
   ProtectHome=true
   ReadWritePaths=/opt/mk-license-server

   [Install]
   WantedBy=multi-user.target
   ```

   Then enable it with `systemctl daemon-reload && systemctl enable --now mk-license-server`.

4. **Terminate TLS at a reverse proxy.** Caddy example for automatic certificate provisioning and renewal:

   ```caddy
   license.example.com {
       reverse_proxy 127.0.0.1:3000
   }
   ```

   Replace the example domain with a real DNS name pointing to the server, allow inbound TCP 443, and keep TCP 3000 restricted to loopback. Alternatively use Nginx/Apache with a correctly configured certificate and the same loopback proxy target.

5. **Set client URLs to HTTPS.** Use `BASE_URL=https://license.example.com` for production API calls. Add HTTPS redirection at the proxy, monitor certificate renewal, and consider additional proxy-level rate limiting.

**Reverse-proxy rate-limit note:** the application sees the proxy's socket address (often `127.0.0.1`), not the original caller, and will not trust forwarded IP headers. At a shared proxy, apply per-client rate limits at the proxy using its trusted proxy configuration. The built-in limiter still protects the application at the direct-peer level.

## Tests

Run:

```sh
node test-license-server.mjs
```

The test starts a separate server process on an ephemeral loopback port with randomly generated **test-only** secret values. It uses a unique test JSON file, removes that file and temporary artifacts afterward, and does not print credentials or license keys. It verifies:

1. Admin issuance with expiry and `maxDevices`.
2. First-device activation and a short-lived signed token.
3. Same-device validation and a fresh token.
4. Second-device rejection when `maxDevices=1`.
5. Revoked-key rejection with a previously valid token.
6. Health/admin checks and hashed-only key/device persistence.

Any assertion failure exits nonzero. Use a separate data file for other manual tests so production data is not modified.
