import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { chromium } from 'playwright';

const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const OUT = path.join(ROOT, 'validation-runs');
fs.mkdirSync(OUT, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => { const line = `[${new Date().toISOString()}] ${message}`; console.log(line); fs.appendFileSync(path.join(OUT, 'cloud-runner.log'), line + '\n'); };

function cookiesFromEnv() {
  const cookies = JSON.parse(process.env.EFKTA_COOKIES_JSON || '[]');
  if (!Array.isArray(cookies) || !cookies.length) throw new Error('EFKTA_COOKIES_JSON ausente ou vazio.');
  return cookies.map(cookie => {
    const result = {
      name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path || '/',
      secure: Boolean(cookie.secure), httpOnly: Boolean(cookie.httpOnly)
    };
    if (cookie.expires && cookie.expires > 0) result.expires = cookie.expires;
    if (['Strict', 'Lax', 'None'].includes(cookie.sameSite)) result.sameSite = cookie.sameSite;
    return result;
  });
}

function gmBootstrap(licenseKey, deviceId) {
  const values = JSON.parse(localStorage.getItem('__mk_gm_values') || '{}');
  const save = () => localStorage.setItem('__mk_gm_values', JSON.stringify(values));
  window.unsafeWindow = window;
  window.GM_getValue = (key, fallback) => {
    if (key === 'mk_license') return licenseKey;
    if (key === 'mk_device_id') return deviceId;
    if (key === 'efekta_v17_turbo') return true;
    return Object.hasOwn(values, key) ? values[key] : fallback;
  };
  window.GM_setValue = (key, value) => { values[key] = value; save(); };
  window.GM_addStyle = css => { const style = document.createElement('style'); style.textContent = css; (document.head || document.documentElement).append(style); return style; };
  window.GM_setClipboard = text => { try { navigator.clipboard?.writeText(String(text)); } catch { } };
  window.GM_xmlhttpRequest = details => {
    let aborted = false;
    const timer = setTimeout(() => { aborted = true; details.ontimeout?.(new Error('timeout')); }, details.timeout || 30000);
    window.__mkGmXhr({ method: details.method || 'GET', url: details.url, headers: details.headers || {}, data: details.data, responseType: details.responseType || '' })
      .then(result => {
        clearTimeout(timer); if (aborted) return;
        const bytes = result.base64 ? Uint8Array.from(atob(result.base64), char => char.charCodeAt(0)) : null;
        let response = result.text;
        if (details.responseType === 'arraybuffer') response = bytes.buffer;
        else if (details.responseType === 'blob') response = new Blob([bytes], { type: result.contentType || 'application/octet-stream' });
        else if (details.responseType === 'json') { try { response = JSON.parse(result.text); } catch { response = null; } }
        details.onload?.({ status: result.status, response, responseText: result.text });
      })
      .catch(error => { clearTimeout(timer); if (!aborted) details.onerror?.(error); });
    return { abort() { aborted = true; clearTimeout(timer); details.onabort?.(); } };
  };
}

async function waitForPlayerFrame(page, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const frame = page.frames().find(item => /lesson-player\.study\.better\.efekta/i.test(item.url()));
    if (frame) return frame;
    await sleep(250);
  }
  throw new Error('Player da Lição 1 não foi criado dentro do tempo limite.');
}

async function logPlayerBoot(frame, label) {
  try {
    const data = await frame.evaluate(() => ({
      url: location.href, ready: document.readyState,
      scripts: Array.from(document.scripts).map(script => script.src || 'inline').filter(Boolean),
      resources: performance.getEntriesByType('resource').map(entry => ({ name: entry.name, duration: Math.round(entry.duration), size: entry.transferSize })).slice(-30),
      html: (document.body?.innerHTML || '').slice(0, 1200)
    }));
    log(label + ' ' + JSON.stringify(data));
  } catch (error) { log(label + '_ERROR ' + error.message); }
}

async function openAndResetLesson(page) {
  await page.goto('https://learn.better.efekta.com/gap/ui/self-study', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(7000);
  if (!/lesson-view/.test(page.url())) {
    const card = page.locator('[aria-label^="Lição 1 de 4, Conversando sobre as músicas das quais você gosta"]').first();
    await card.waitFor({ state: 'visible', timeout: 45000 });
    await card.click();
  }
  await page.waitForURL(/lesson-view/, { timeout: 60000 });
  let frame = await waitForPlayerFrame(page);
  let initialBody = await frame.locator('body').innerText().catch(() => '');
  log('PLAYER_INICIAL ' + initialBody.replace(/\s+/g, ' ').slice(0, 1200));
  if (!/Unidade 1, Lição 1/i.test(initialBody)) {
    log('A lição aberta não é Unidade 1, Lição 1; voltando ao hub pela rota nativa.');
    const close = frame.locator('button.close-button,[aria-label="Fechar lição"],[aria-label="Close lesson"]').first();
    if (await close.isVisible().catch(() => false)) await close.click().catch(() => { });
    await page.goto('https://learn.better.efekta.com/gap/ui/self-study', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(5000);
    const card = page.locator('[aria-label^="Lição 1 de 4, Conversando sobre as músicas das quais você gosta"]').first();
    await card.waitFor({ state: 'visible', timeout: 45000 });
    await card.click();
    await page.waitForURL(/lesson-view/, { timeout: 60000 });
    frame = await waitForPlayerFrame(page);
    initialBody = await frame.locator('body').innerText().catch(() => '');
    log('PLAYER_L1 ' + initialBody.replace(/\s+/g, ' ').slice(0, 1200));
  }
  await sleep(20000);
  await logPlayerBoot(frame, 'BOOT_20S');
  const options = frame.locator('button.more-options,[aria-label="Mais opções"],[aria-label="More options"]').first();
  await options.waitFor({ state: 'visible', timeout: 45000 });
  await options.click();
  const restart = frame.getByRole('button', { name: /^(Recomeçar lição|Restart lesson)$/i }).last();
  await restart.waitFor({ state: 'visible', timeout: 10000 });
  await restart.click();
  const confirm = frame.getByRole('button', { name: /^(Recomeçar lição|Restart lesson)$/i }).last();
  await confirm.waitFor({ state: 'visible', timeout: 10000 });
  await confirm.click();
  await sleep(5000);
  const labels = await frame.locator('[aria-label^="Etapa "]').evaluateAll(elements => elements.map(element => element.getAttribute('aria-label')));
  if (!labels.length || labels.some(label => /conclu|complet/i.test(label || ''))) throw new Error('O recomeço nativo não deixou todas as etapas pendentes.');
  const body = await frame.locator('body').innerText();
  if (!/Unidade 1, Lição 1/i.test(body)) throw new Error('A posição inicial não é Unidade 1, Lição 1.');
  log('Recomeço nativo confirmado: Unidade 1, Lição 1, todas as etapas pendentes.');
}

async function installStudyCorsRoute(context) {
  await context.route('https://api.study.better.efekta.com/*', async route => {
    const request = route.request();
    const cors = {
      'Access-Control-Allow-Origin': 'https://lesson-player.study.better.efekta.com',
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization,Content-Type,Accept,X-EF-Correlation-Id'
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors, body: '' });
      return;
    }
    const response = await route.fetch();
    if (/open-lesson|study\/lesson\/command/.test(request.url())) log('API_RESPONSE ' + response.status() + ' ' + request.url());
    // A resposta nativa é encaminhada integralmente; somente os cabeçalhos CORS são acrescentados.
    await route.fulfill({ response, headers: { ...response.headers(), ...cors } });
  });
}

async function main() {
  const licenseKey = process.env.MK_LICENSE_KEY;
  if (!licenseKey) throw new Error('MK_LICENSE_KEY ausente.');
  const candidate = fs.readFileSync(path.join(ROOT, 'munizkify-candidate.user.js'), 'utf8');
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--remote-debugging-port=9223', '--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--disable-web-security']
  });
  let validator, page;
  try {
    const context = await browser.newContext({
      viewport: { width: 1365, height: 900 }, locale: 'pt-BR', timezoneId: 'America/Cuiaba',
      permissions: ['microphone'], bypassCSP: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'
    });
    await context.addCookies(cookiesFromEnv());
    // Tokens exportados podem ser rotacionados ou ficar vinculados ao ambiente anterior.
    // Mantém SSO e força a emissão de credenciais novas dentro do runner.
    for (const name of ['efid_tokens', 'azid_token', 'catalyst_token']) await context.clearCookies({ name });
    log('Tokens EFEKTA antigos removidos; SSO preservado para renovação nativa.');
    await context.exposeBinding('__mkGmXhr', async (source, details) => {
      const url = new URL(details.url);
      const allowed = url.origin === 'https://editor-assets.ef.studio' || url.origin === 'https://munizkify-v3-license-server.onrender.com';
      if (!allowed) throw new Error('Origem GM_xmlhttpRequest não permitida: ' + url.origin);
      const response = await source.page.context().request.fetch(details.url, {
        method: details.method || 'GET', headers: details.headers || {}, data: details.data,
        timeout: 60000, failOnStatusCode: false
      });
      const body = await response.body();
      return { status: response.status(), base64: body.toString('base64'), text: body.toString('utf8'), contentType: response.headers()['content-type'] || '' };
    });
    page = await context.newPage();
    page.on('pageerror', error => log('PAGE_ERROR ' + error.message));
    page.on('request', request => {
      if (/open-lesson|study\/lesson\/command/.test(request.url())) {
        const headers = request.headers();
        log('OPEN_LESSON_HEADERS ' + JSON.stringify({ names: Object.keys(headers).sort(), origin: headers.origin || '', hasAuthorization: Boolean(headers.authorization), hasCookie: Boolean(headers.cookie), userAgent: headers['user-agent'] || '' }));
      }
    });
    page.on('requestfailed', request => log('REQUEST_FAILED ' + request.url() + ' ' + (request.failure()?.errorText || '')));
    page.on('response', async response => {
      if (response.status() < 400) return;
      log('HTTP_ERROR ' + response.status() + ' ' + response.url());
      if (/open-lesson|study\/lesson\/command/.test(response.url())) {
        const body = await response.text().catch(() => '');
        log('API_ERROR_BODY ' + body.slice(0, 2000));
      }
    });
    page.on('console', message => { if (['error', 'warning'].includes(message.type())) log('CONSOLE_' + message.type().toUpperCase() + ' ' + message.text().slice(0, 1200)); });
    await openAndResetLesson(page);

    await context.addInitScript({ content: `(${gmBootstrap.toString()})(${JSON.stringify(licenseKey)}, 'cloud-munizkify-validation-v1');\n${candidate}` });
    await page.goto(page.url(), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForURL(/lesson-view/, { timeout: 60000 });
    await sleep(1500);
    const frame = await waitForPlayerFrame(page);
    await frame.waitForFunction(() => document.body.innerText.includes('Unidade 1, Lição 1'), null, { timeout: 45000 });

    log('Iniciando validate_full_course.mjs no CDP da nuvem.');
    validator = spawn(process.execPath, [path.join(ROOT, 'validate_full_course.mjs'), '--port', '9223', '--start-unit', '1', '--start-lesson', '1', '--end-unit', '6'], {
      cwd: ROOT, env: { ...process.env, EFKTA_COOKIES_JSON: '', MK_LICENSE_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe']
    });
    validator.stdout.on('data', chunk => { process.stdout.write(chunk); fs.appendFileSync(path.join(OUT, 'validator-output.log'), chunk); });
    validator.stderr.on('data', chunk => { process.stderr.write(chunk); fs.appendFileSync(path.join(OUT, 'validator-output.log'), chunk); });
    const code = await new Promise(resolve => validator.on('exit', resolve));
    log('Validador encerrado com código ' + code + '.');
    process.exitCode = code || 0;
  } catch (error) {
    log('CLOUD_RUNNER_FAILURE ' + (error.stack || error.message));
    if (page) {
      try {
        const frames = [];
        for (const frame of page.frames()) {
          frames.push({ url: frame.url(), body: (await frame.locator('body').innerText().catch(() => '')).slice(0, 6000) });
        }
        fs.writeFileSync(path.join(OUT, 'failure-dom.json'), JSON.stringify({ pageUrl: page.url(), frames }, null, 2));
      } catch { }
    }
    process.exitCode = 1;
  } finally {
    if (validator && validator.exitCode === null) validator.kill('SIGTERM');
    await browser.close().catch(() => { });
  }
}

await main();
