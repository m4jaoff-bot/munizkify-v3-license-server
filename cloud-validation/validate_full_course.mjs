// Valida uma versão do Munizkify do Capítulo 1, Lição 1 até o fim do Nível 8 (Unidades 1–6).
// Qualquer falha encerra e reprova a tentativa; nenhum F5 ou clique de recuperação é executado.
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clamp = (value, max) => String(value ?? '').slice(0, max);

export function parseArgs(argv = process.argv.slice(2)) {
  const options = { port: 9223, startUnit: 1, startLesson: 1, endUnit: 6, stallMs: 90000, once: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--once') { options.once = true; continue; }
    const next = argv[index + 1];
    if (arg === '--port' && Number.isInteger(Number(next))) { options.port = Number(next); index++; }
    else if (arg === '--start-unit' && Number.isInteger(Number(next))) { options.startUnit = Number(next); index++; }
    else if (arg === '--start-lesson' && Number.isInteger(Number(next))) { options.startLesson = Number(next); index++; }
    else if (arg === '--end-unit' && Number.isInteger(Number(next))) { options.endUnit = Number(next); index++; }
    else if (arg === '--stall-ms' && Number.isFinite(Number(next))) { options.stallMs = Math.max(15000, Number(next)); index++; }
    else if (arg === '--run-id' && next) { options.runId = String(next).replace(/[^a-zA-Z0-9_.-]/g, '_'); index++; }
    else throw new Error('Argumento desconhecido ou incompleto: ' + arg);
  }
  if (options.startUnit < 1 || options.startLesson < 1 || options.endUnit < options.startUnit) throw new Error('Intervalo de curso inválido.');
  return options;
}

export function parsePosition(text) {
  const match = String(text || '').match(/Unidade\s+(\d+)\s*,\s*Li[çc][aã]o\s+(\d+)/i);
  return match ? { unit: Number(match[1]), lesson: Number(match[2]) } : null;
}

export function sanitize(value, depth = 0) {
  if (depth > 8) return '[truncated]';
  if (typeof value === 'string') return value.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]').slice(0, 20000);
  if (Array.isArray(value)) return value.slice(0, 500).map(item => sanitize(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (/password|passwd|secret|token|cookie|authorization|license.?key|service.?role|admin.?token/i.test(key)) output[key] = '[redacted]';
    else output[key] = sanitize(item, depth + 1);
  }
  return output;
}

export function requiredFailureEvent(acted) {
  const entries = Array.isArray(acted) ? acted : [];
  return entries.find(entry => /^(skip|skipany|guess)\|/i.test(String(entry)) && !/conversar|v[aá]\s+mais\s+longe|ai.?chat/i.test(String(entry))) || null;
}

export function isMeaningfulPlayerText(text) {
  return String(text || '').replace(/Ativar áudio|mudar para múltipla escolha/gi, '').trim().length >= 12;
}

export function courseIsComplete(cards, endUnit) {
  const required = (Array.isArray(cards) ? cards : []).filter(card => Number.isInteger(card.unit) && card.unit <= endUnit);
  for (let unit = 1; unit <= endUnit; unit++) {
    const unitCards = required.filter(card => card.unit === unit);
    if (!unitCards.length) return false;
    const total = Math.max(0, ...unitCards.map(card => Number(card.total) || 0));
    if (!total || new Set(unitCards.map(card => Number(card.total) || 0)).size !== 1) return false;
    if (unitCards.some(card => !Number.isInteger(card.lesson) || card.lesson < 1 || card.lesson > total)) return false;
    for (let lesson = 1; lesson <= total; lesson++) {
      const card = unitCards.find(item => item.lesson === lesson);
      if (!card || card.done !== true) return false;
    }
  }
  return true;
}

class CDP {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.contexts = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.onmessage = message => {
      const data = JSON.parse(message.data);
      if (data.method === 'Runtime.executionContextCreated') this.contexts.set(data.params.context.id, data.params.context);
      if (data.method === 'Runtime.executionContextDestroyed') this.contexts.delete(data.params.executionContextId);
      if (data.method === 'Runtime.executionContextsCleared') this.contexts.clear();
      if (data.id && this.pending.has(data.id)) {
        const pending = this.pending.get(data.id); this.pending.delete(data.id);
        data.error ? pending.reject(new Error(data.error.message)) : pending.resolve(data.result);
      }
    };
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout ao conectar no CDP.')), 8000);
      this.ws.onopen = () => { clearTimeout(timer); resolve(); };
      this.ws.onerror = error => { clearTimeout(timer); reject(error); };
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id; this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws?.close(); } catch { } }
}

const SNAPSHOT_EXPRESSION = `(function(){
  const unitMarkers=Array.from(document.querySelectorAll('[data-id^="unit-"][data-id$="-overview-btn"]'));
  const cards=Array.from(document.querySelectorAll('[data-id^="lesson-card-"]')).map(card=>{
    const link=card.querySelector('[role="link"]');
    const label=(link?.getAttribute('aria-label')||card.getAttribute('aria-label')||'');
    const preceding=unitMarkers.filter(marker=>(marker.compareDocumentPosition(card)&Node.DOCUMENT_POSITION_FOLLOWING)!==0);
    const unitMarker=preceding[preceding.length-1];
    const unitText=(card.innerText||'')+' '+label+' '+(unitMarker?.getAttribute('data-id')||'')+' '+(unitMarker?.innerText||unitMarker?.getAttribute('aria-label')||'');
    const fiberKey=Object.keys(card).find(key=>key.startsWith('__reactFiber'));
    let fiber=fiberKey?card[fiberKey]:null,progress='';
    for(let depth=0;fiber&&depth<14;depth++,fiber=fiber.return){
      const lesson=fiber.memoizedProps?.lesson;
      if(lesson&&typeof lesson==='object'){progress=String(lesson.progressState||'');break;}
    }
    return {label:label.slice(0,240),text:(card.innerText||'').replace(/\\s+/g,' ').trim().slice(0,240),unitText:unitText.slice(0,320),progress,done:/complete|done|finished|conclu|passed/i.test(progress+' '+label)};
  });
  const steps=Array.from(document.querySelectorAll('[role="button"],button')).map(el=>el.getAttribute('aria-label')||'').filter(label=>/^etapa\\s+\\d+/i.test(label)).slice(0,40);
  const media=Array.from(document.querySelectorAll('video,audio')).filter(el=>el.getClientRects().length).map(el=>({currentTime:el.currentTime,duration:el.duration,paused:el.paused,ended:el.ended}));
  return {
    href:location.href,origin:location.origin,
    body:(document.body?.innerText||'').slice(0,12000),
    mk:typeof __mkState==='function'?__mkState():null,
    tasks:typeof __mkTasks==='function'?__mkTasks():null,
    validation:typeof __mkValidation==='function'?__mkValidation():null,
    cards,steps,media,
    nextDisabled:document.querySelector('button.next-task-button')?.disabled??null,
    hasPlayerTask:!!document.querySelector('[data-qa="task"]')
  };
})()`;

async function getPage(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  return list.find(target => target.type === 'page' && /learn\.better\.efekta/i.test(target.url));
}

async function readSnapshot(port) {
  const page = await getPage(port);
  if (!page) return { pageMissing: true, href: '', contexts: [] };
  const cdp = new CDP(page.webSocketDebuggerUrl);
  try {
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await sleep(350);
    const contexts = [];
    for (const [id, context] of cdp.contexts) {
      if (!/learn\.better\.efekta|lesson-player\.study\.better\.efekta/i.test(context.origin || '')) continue;
      try {
        const response = await cdp.send('Runtime.evaluate', { contextId: id, expression: SNAPSHOT_EXPRESSION, returnByValue: true, timeout: 5000 });
        if (response.result?.value) contexts.push({ id, ...response.result.value });
      } catch (error) {
        contexts.push({ id, origin: context.origin, evaluateError: clamp(error.message, 300) });
      }
    }
    return { pageMissing: false, href: page.url, contexts };
  } finally { cdp.close(); }
}

function normalizeCards(snapshot) {
  const cards = [];
  for (const context of snapshot.contexts || []) {
    for (const card of context.cards || []) {
      const position = parsePosition(card.unitText || card.label || card.text);
      const unitMatch = String(card.unitText || '').match(/unit-(\d+)/i);
      const unitLabelMatch = String(card.unitText || '').match(/UNIDADE\s+(\d+)/i);
      const unit = position?.unit || (unitMatch ? Number(unitMatch[1]) : unitLabelMatch ? Number(unitLabelMatch[1]) : null);
      const lessonMatch = String(card.label || card.text).match(/Li[çc][aã]o\s+(\d+)(?:\s+de\s+(\d+))?/i);
      const lesson = position?.lesson || (lessonMatch ? Number(lessonMatch[1]) : null);
      const total = lessonMatch?.[2] ? Number(lessonMatch[2]) : null;
      if (Number.isInteger(unit) && Number.isInteger(lesson)) cards.push({ unit, lesson, total, done: card.done === true, progress: card.progress || '', label: card.label });
    }
  }
  const unique = new Map();
  for (const card of cards) unique.set(`${card.unit}:${card.lesson}`, card);
  return [...unique.values()];
}

function positionOf(snapshot) {
  const player = snapshot.contexts.find(context => /lesson-player/i.test(context.origin || '') && context.body);
  return parsePosition(player?.body) || parsePosition(snapshot.contexts.find(context => /learn\.better/i.test(context.origin || ''))?.body);
}

function playerOf(snapshot) {
  return snapshot.contexts.find(context => /lesson-player/i.test(context.origin || '') && context.mk) || null;
}

function topOf(snapshot) {
  return snapshot.contexts.find(context => /learn\.better/i.test(context.origin || '') && context.mk) || null;
}

function progressSignature(snapshot) {
  const player = playerOf(snapshot), top = topOf(snapshot), position = positionOf(snapshot);
  return JSON.stringify({
    position,
    filled: player?.mk?.filled || 0,
    advanced: player?.mk?.advanced || 0,
    completed: player?.mk?.completed || 0,
    topAdvanced: top?.mk?.advanced || 0,
    tasks: (player?.tasks || []).filter(task => task.done).map(task => task.id),
    media: (player?.media || []).map(item => [Math.floor(item.currentTime || 0), item.paused, item.ended]),
    lastValidationEvent: player?.validation?.events?.at(-1) || null,
    message: player?.mk?.message || top?.mk?.message || ''
  });
}

function createRun(options) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runId = options.runId || `run-${stamp}-${process.pid}`;
  const directory = path.join(HERE, 'validation-runs', runId);
  fs.mkdirSync(directory, { recursive: true });
  const manifest = {
    runId, startedAt: new Date().toISOString(), status: 'RUNNING', approved: false,
    options: { ...options }, discoveredLessons: [], failure: null
  };
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return { runId, directory, manifest };
}

function appendEvent(run, type, data) {
  const event = { at: new Date().toISOString(), type, ...sanitize(data) };
  fs.appendFileSync(path.join(run.directory, 'events.jsonl'), JSON.stringify(event) + '\n');
}

function finish(run, status, details = {}) {
  run.manifest.status = status;
  run.manifest.approved = status === 'APPROVED';
  run.manifest.finishedAt = new Date().toISOString();
  Object.assign(run.manifest, sanitize(details));
  fs.writeFileSync(path.join(run.directory, 'summary.json'), JSON.stringify(run.manifest, null, 2));
  fs.writeFileSync(path.join(run.directory, 'manifest.json'), JSON.stringify(run.manifest, null, 2));
}

export async function runValidation(options) {
  const run = createRun(options);
  console.log(`RUN ${run.runId} | ${options.startUnit}.${options.startLesson} -> Unidade ${options.endUnit} | CDP ${options.port}`);
  let lastProgressAt = Date.now(), lastSignature = '', blankSince = 0, missingPlayerSince = 0, unrecognizedSince = new Map(), validationCursor = 0;
  const seenFailureEvents = new Set();
  let finished = false;

  const fail = (code, message, evidence = {}) => {
    if (finished) return;
    finished = true;
    const failure = { code, message, at: new Date().toISOString(), ...sanitize(evidence) };
    fs.writeFileSync(path.join(run.directory, 'failure.json'), JSON.stringify(failure, null, 2));
    appendEvent(run, 'FAILURE', failure);
    finish(run, 'FAILED', { failure });
    console.error(`REPROVADO ${code}: ${message}`);
  };

  try {
    while (!finished) {
      let snapshot;
      try { snapshot = await readSnapshot(options.port); }
      catch (error) { fail('CDP_ERROR', error.message); break; }
      const position = positionOf(snapshot), player = playerOf(snapshot), top = topOf(snapshot);
      const cards = normalizeCards(snapshot);
      if (cards.length) {
        const merged = new Map((run.manifest.discoveredLessons || []).map(card => [`${card.unit}:${card.lesson}`, card]));
        for (const card of cards) merged.set(`${card.unit}:${card.lesson}`, card);
        run.manifest.discoveredLessons = [...merged.values()];
        appendEvent(run, 'CARDS', { cards });
      }
      appendEvent(run, 'SNAPSHOT', {
        href: snapshot.href, position,
        player: player ? { mk: player.mk, validation: player.validation, nextDisabled: player.nextDisabled, steps: player.steps, media: player.media } : null,
        top: top ? { mk: top.mk } : null,
        pageMissing: snapshot.pageMissing
      });

      if (options.once) {
        finish(run, 'SNAPSHOT_ONLY', { snapshot: sanitize(snapshot) });
        console.log(JSON.stringify(sanitize(snapshot), null, 2));
        break;
      }
      if (snapshot.pageMissing) { fail('PAGE_MISSING', 'A aba EFEKTA não foi encontrada.'); break; }
      if (!run.manifest.cleanStartConfirmed) {
        if (!position || position.unit !== options.startUnit || position.lesson !== options.startLesson) {
          fail('CLEAN_START_REQUIRED', `Início obrigatório: ${options.startUnit}.${options.startLesson}; posição encontrada: ${position ? position.unit + '.' + position.lesson : 'desconhecida'}.`, { position, href: snapshot.href });
          break;
        }
        if ((player?.mk?.completed || 0) > 0 || (player?.mk?.filled || 0) > 0) {
          fail('DIRTY_START', 'A Lição 1 já contém respostas concluídas nesta tentativa; é necessário reinício real no servidor.', { mk: player.mk });
          break;
        }
        run.manifest.cleanStartConfirmed = true;
        run.manifest.build = player?.validation?.build || 'unknown';
        validationCursor = player?.validation?.events?.length || 0;
        run.manifest.cleanStartAt = new Date().toISOString();
        appendEvent(run, 'CLEAN_START_CONFIRMED', { position });
        console.log('INÍCIO LIMPO CONFIRMADO: ' + position.unit + '.' + position.lesson);
      }

      if (run.manifest.build && player?.validation?.build && player.validation.build !== run.manifest.build) {
        fail('BUILD_CHANGED', 'A versão mudou durante a execução válida.', { before: run.manifest.build, after: player.validation.build });
        break;
      }
      const validationEvents = player?.validation?.events || [];
      for (const event of validationEvents.slice(validationCursor)) {
        if (event.type === 'error') { fail('PLAYER_ERROR', event.message || 'Erro no solver.', { event }); break; }
        if (event.type === 'white-screen') { fail('WHITE_SCREEN', event.message || 'Tela branca detectada.', { event }); break; }
        if (event.type === 'required-skip') { fail('REQUIRED_TASK_BYPASSED', 'Atividade obrigatória foi pulada.', { event }); break; }
      }
      validationCursor = validationEvents.length;
      if (finished) break;
      if (player?.mk?.error) { fail('PLAYER_ERROR', player.mk.error, { mk: player.mk, body: player.body?.slice(0, 5000) }); break; }
      if (top?.mk?.error) { fail('CONTROLLER_ERROR', top.mk.error, { mk: top.mk }); break; }
      const failureEvent = requiredFailureEvent(player?.mk?.acted);
      if (failureEvent && !seenFailureEvents.has(failureEvent)) {
        seenFailureEvents.add(failureEvent);
        fail('REQUIRED_TASK_BYPASSED', 'Atividade obrigatória foi pulada, adivinhada ou não reconhecida: ' + failureEvent, { mk: player.mk });
        break;
      }
      if (player?.mk?.running === false) {
        fail('UNEXPECTED_PAUSE', player.mk.message || 'O player parou sem concluir o curso.', { mk: player.mk });
        break;
      }

      const lessonView = /lesson-view/i.test(snapshot.href) || snapshot.contexts.some(context => /lesson-view/i.test(context.href || ''));
      if (lessonView && !player) {
        if (!missingPlayerSince) missingPlayerSince = Date.now();
        if (Date.now() - missingPlayerSince > 20000) { fail('PLAYER_MISSING', 'O player ficou ausente por mais de 20 segundos.'); break; }
      } else missingPlayerSince = 0;

      if (player && !isMeaningfulPlayerText(player.body)) {
        if (!blankSince) blankSince = Date.now();
        if (Date.now() - blankSince > 5000) { fail('WHITE_SCREEN', 'Tela branca persistiu por mais de 5 segundos.', { mk: player.mk }); break; }
      } else blankSince = 0;

      const unrecognized = (player?.mk?.acted || []).filter(entry => /^unrec\|/i.test(String(entry)));
      for (const identity of unrecognized) {
        if (!unrecognizedSince.has(identity)) unrecognizedSince.set(identity, Date.now());
        if (Date.now() - unrecognizedSince.get(identity) > 15000) {
          fail('TASK_UNRECOGNIZED', 'A mesma tarefa permaneceu não reconhecida por mais de 15 segundos: ' + identity, { mk: player.mk });
          break;
        }
      }
      if (finished) break;

      const signature = progressSignature(snapshot);
      if (signature !== lastSignature) { lastSignature = signature; lastProgressAt = Date.now(); }
      const mediaPlaying = (player?.media || []).some(item => item.paused === false && !item.ended);
      const kokoroLoading = /Kokoro|carregando a voz|gerando a frase/i.test(player?.mk?.message || '');
      const stallLimit = kokoroLoading ? Math.max(options.stallMs, 240000) : mediaPlaying ? Math.max(options.stallMs, 180000) : options.stallMs;
      if (Date.now() - lastProgressAt > stallLimit) {
        fail('STALLED', `Sem progresso há mais de ${Math.round(stallLimit / 1000)} segundos.`, { position, mk: player?.mk, top: top?.mk });
        break;
      }

      if (courseIsComplete(run.manifest.discoveredLessons, options.endUnit)) {
        finished = true;
        appendEvent(run, 'APPROVED', { cards: run.manifest.discoveredLessons });
        finish(run, 'APPROVED', { completedAt: new Date().toISOString(), cards: run.manifest.discoveredLessons });
        console.log('APROVADO: percurso completo sem erros.');
        break;
      }
      await sleep(2000);
    }
  } catch (error) { fail('VALIDATOR_ERROR', error.stack || error.message); }
  if (!run.manifest.finishedAt) finish(run, 'FAILED', { failure: { code: 'UNKNOWN', message: 'Encerramento sem conclusão.' } });
  return run.manifest;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const options = parseArgs();
  const result = await runValidation(options);
  process.exitCode = result.approved ? 0 : 1;
}
