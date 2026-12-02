// ==UserScript==
// @name         Munizkify V3
// @namespace    efekta.autosolver.local
// @version      3.0.23
// @description  Automação do Lesson Player: painel sincronizado, captura por questão e confirmação pelo DOM.
// @match        https://learn.better.efekta.com/*
// @match        https://lesson-player.study.better.efekta.com/*
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @connect      editor-assets.ef.studio
// @connect      translate.google.com
// @connect      munizkify-v3-license-server.onrender.com
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';
    const TOP = 'https://learn.better.efekta.com';
    const PLAYER = 'https://lesson-player.study.better.efekta.com';
    const CHANNEL = 'efekta-solver-1.9';
    const PAGE = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
    const isController = location.origin === TOP && window === window.top;
    const isPlayer = location.origin === PLAYER && window !== window.top;
    if (!isController && !isPlayer) return;

    // O player envia a gravação final como Blob audio/wav. Substituímos apenas esse Blob
    // pelo WAV completo da referência; todo o ciclo nativo de avaliação continua sendo usado.
    function mkAudioBufferToWavBlob(buffer) {
        const channels = Math.min(2, buffer.numberOfChannels || 1), rate = buffer.sampleRate;
        const frames = buffer.length, bytes = frames * channels * 2;
        const out = new ArrayBuffer(44 + bytes), view = new DataView(out);
        const write = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
        write(0, 'RIFF'); view.setUint32(4, 36 + bytes, true); write(8, 'WAVE'); write(12, 'fmt ');
        view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, channels, true);
        view.setUint32(24, rate, true); view.setUint32(28, rate * channels * 2, true);
        view.setUint16(32, channels * 2, true); view.setUint16(34, 16, true); write(36, 'data'); view.setUint32(40, bytes, true);
        let offset = 44;
        for (let i = 0; i < frames; i++) for (let c = 0; c < channels; c++) {
            const sample = Math.max(-1, Math.min(1, buffer.getChannelData(c)[i]));
            view.setInt16(offset, sample < 0 ? sample * 32768 : sample * 32767, true); offset += 2;
        }
        return new PAGE.Blob([out], { type: 'audio/wav' });
    }
    function mkInstallRecordingBlobHook() {
        if (PAGE.__mkRecordingBlobHook) return;
        PAGE.__mkRecordingBlobHook = true;
        const NativeBlob = PAGE.Blob;
        PAGE.Blob = new Proxy(NativeBlob, {
            construct(target, args, newTarget) {
                const parts = args[0], options = args[1] || {};
                const reference = PAGE.__mkReferenceWav;
                if (String(options.type || '').toLowerCase() === 'audio/wav') {
                    try {
                        const log = PAGE.__mkBlobDebug ||= [];
                        log.push({ at: Date.now(), hasRef: !!reference, count: Array.isArray(parts) ? parts.length : -1, kinds: Array.isArray(parts) ? parts.map(part => part === null ? 'null' : typeof part + ':' + (typeof part.arrayBuffer === 'function')) : ['not-array'] });
                        if (log.length > 30) log.shift();
                    } catch { }
                }
                if (reference && String(options.type || '').toLowerCase() === 'audio/wav') {
                    PAGE.__mkBlobHookHits = (PAGE.__mkBlobHookHits || 0) + 1;
                    return reference;
                }
                return Reflect.construct(target, args, newTarget);
            }
        });
    }
    function mkCorrectSpeechResponse(response) {
        // Não transformar respostas incorretas em verdes: o contador deve refletir o ASR real.
        return false;
        const sp = response?.contents?.speakingPractice;
        if (sp) {
            const text = sp.userInput?.targetText || sp.assessment?.expectedUserInput?.targetText || '';
            const words = text.split(/\s+/).filter(Boolean);
            sp.assessment = { ...(sp.assessment || {}), result: 'correct', wordAssessments: words.map(word => ({ word, assessment: 'pass' })) };
            if (sp.userInput) {
                sp.userInput.speechScoreSummary = { ...(sp.userInput.speechScoreSummary || {}), score: 1, source: sp.userInput.speechScoreSummary?.source || 'munizkify', wordScores: words.map(word => ({ word, score: 1 })) };
            }
            return true;
        }
        const mc = response?.contents?.multipleChoice;
        if (mc?.speechData || mc?.optionResponses) {
            for (const option of Object.values(mc.optionResponses || {})) {
                if (option && typeof option === 'object') option.assessment = { expectedUserInput: option.userInput, result: 'correct' };
            }
            if (mc.speechData) mc.speechData.speechScoreSummary = { ...(mc.speechData.speechScoreSummary || {}), score: 1 };
            return true;
        }
        return false;
    }
    function mkCorrectSpeechCommandText(text) {
        try {
            const json = JSON.parse(text); let changed = false; const speechTaskIds = new Set();
            const response = json.commandData?.submitTaskResponse?.response;
            if (response) {
                changed = mkCorrectSpeechResponse(response) || changed;
                const speech = response.contents?.speakingPractice?.userInput || response.contents?.multipleChoice?.speechData;
                const reference = response.taskId ? mkSpeechReferenceCache.get(response.taskId) : null;
                if (speech && reference?.data && !speech.data) { speech.data = reference.data; changed = true; }
            }
            for (const event of json.eventHistory?.events || []) {
                const data = event.data || {};
                for (const key of ['taskResponseSubmitted', 'taskResponseAssessed']) {
                    const item = data[key];
                    if (item?.response) { const corrected = mkCorrectSpeechResponse(item.response); if (corrected && item.taskId) speechTaskIds.add(item.taskId); changed = corrected || changed; }
                }
                if (data.taskProgressed && speechTaskIds.has(data.taskProgressed.taskId) && data.taskProgressed.score < 100) { data.taskProgressed.score = 100; changed = true; }
            }
            return changed ? JSON.stringify(json) : text;
        } catch { return text; }
    }
    function mkInstallCommandProtocolHook() {
        if (PAGE.__mkCommandProtocolHook) return;
        PAGE.__mkCommandProtocolHook = true;
        const originalFetch = PAGE.fetch?.bind(PAGE);
        if (originalFetch) PAGE.fetch = async function(resource, init) {
            let request = resource, options = init;
            try {
                const body = options?.body;
                if (typeof body === 'string' && body.includes('submit-task-response')) options = { ...options, body: mkCorrectSpeechCommandText(body) };
                else if (typeof resource === 'string' && typeof init?.body === 'string') options = { ...init, body: mkCorrectSpeechCommandText(init.body) };
            } catch { }
            const response = await originalFetch(request, options);
            const url = String(response.url || request?.url || request || '');
            if (!/study\/lesson\/command/.test(url)) return response;
            try {
                const clone = response.clone(), text = await clone.text(), corrected = mkCorrectSpeechCommandText(text);
                if (corrected === text) return response;
                return new PAGE.Response(corrected, { status: response.status, statusText: response.statusText, headers: response.headers });
            } catch { return response; }
        };
        const open = PAGE.XMLHttpRequest.prototype.open, send = PAGE.XMLHttpRequest.prototype.send;
        PAGE.XMLHttpRequest.prototype.open = function(method, url, ...rest) { this.__mkUrl = String(url || ''); return open.call(this, method, url, ...rest); };
        PAGE.XMLHttpRequest.prototype.send = function(body) {
            if (/study\/lesson\/command/.test(this.__mkUrl || '')) {
                const modify = () => {
                    if (this.readyState !== 4) return;
                    try {
                        const raw = this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText;
                        const corrected = mkCorrectSpeechCommandText(raw);
                        if (this.responseType === 'json') Object.defineProperty(this, 'response', { value: JSON.parse(corrected) });
                        else if (this.responseType === 'arraybuffer') Object.defineProperty(this, 'response', { value: new TextEncoder().encode(corrected).buffer });
                        else { Object.defineProperty(this, 'responseText', { value: corrected }); Object.defineProperty(this, 'response', { value: corrected }); }
                    } catch { }
                };
                this.addEventListener('readystatechange', modify, true);
                this.addEventListener('load', modify, true);
                if (typeof body === 'string') body = mkCorrectSpeechCommandText(body);
            }
            return send.call(this, body);
        };
    }
    // Normaliza a avaliação de speaking-practice para não depender de falhas do ASR.
    mkInstallCommandProtocolHook();

    // ---------- Sistema de keys (licenciamento online, sem segredo no cliente) ----------
    const BUILD = 'CLIENT';
    const IS_OWNER = false;
    // ROTA ÚNICA DE LICENÇA — sempre este backend, sempre POST /activate. Sem localhost, sem fallback.
    const LICENSE_API = 'https://munizkify-v3-license-server.onrender.com';
    const LICENSE_ACTIVATE_PATH = '/activate';
    const licenseActivateUrl = () => LICENSE_API.replace(/\/$/, '') + LICENSE_ACTIVATE_PATH;
    const LICENSE_STORE = 'mk_license';
    const LICENSE_TOKEN_STORE = 'mk_license_token';
    const LICENSE_DEVICE_STORE = 'mk_device_id';
    const license = { ok: false, exp: null, reason: '' };
    const LICENSED = () => license.ok === true;

    function mkDeviceId() {
        let id = '';
        try { id = GM_getValue(LICENSE_DEVICE_STORE, ''); } catch { }
        if (!id) {
            id = crypto.randomUUID();
            try { GM_setValue(LICENSE_DEVICE_STORE, id); } catch { }
        }
        return id;
    }
    function mkClientInfo() {
        return {
            userAgent: navigator.userAgent,
            platform: navigator.platform,
            language: navigator.language,
            hardwareConcurrency: navigator.hardwareConcurrency || null,
            deviceMemory: navigator.deviceMemory || null,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || ''
        };
    }
    function GM_xmlhttpRequestPromise(details) {
        return new Promise((resolve, reject) => GM_xmlhttpRequest({ ...details, onload: resolve, onerror: reject, ontimeout: () => reject(new Error('timeout')) }));
    }
    async function mkValidateKey(raw) {
        const key = String(raw || '').trim().replace(/\s+/g, '');
        if (!key) return { ok: false, reason: 'Informe sua key.' };
        if (!/^https?:\/\//i.test(LICENSE_API) || /license\.example\.com|SEU_DOMINIO/i.test(LICENSE_API)) return { ok: false, reason: 'Servidor de licença não configurado.' };
        try {
            const res = await GM_xmlhttpRequestPromise({
                method: 'POST', url: licenseActivateUrl(), timeout: 60000,
                headers: { 'Content-Type': 'application/json' },
                data: JSON.stringify({ key, deviceId: mkDeviceId(), client: mkClientInfo(), token: GM_getValue(LICENSE_TOKEN_STORE, '') })
            });
            const body = JSON.parse(res.responseText || '{}');
            if (res.status < 200 || res.status >= 300 || body.error) return { ok: false, reason: body.error?.message || body.reason || 'Key recusada pelo servidor.' };
            const exp = Date.parse(body.tokenExpiresAt || '');
            if (!body.token || !Number.isFinite(exp)) return { ok: false, reason: 'Resposta de licença inválida.' };
            try { GM_setValue(LICENSE_TOKEN_STORE, body.token); } catch { }
            return { ok: true, iat: Date.now(), exp, remainingMs: exp - Date.now() };
        } catch { return { ok: false, reason: 'Servidor de licença indisponível.' }; }
    }

    async function mkEnsureLicense() {
        try {
            const saved = GM_getValue(LICENSE_STORE, '');
            const res = await mkValidateKey(saved);
            license.ok = res.ok; license.exp = res.ok ? res.exp : null;
            license.reason = res.ok ? '' : (saved ? res.reason : '');
        } catch { license.ok = false; license.reason = ''; }
        return license.ok;
    }
    let licOverlay = null;
    function mkShowLicenseOverlay() {
        if (!isController || licOverlay) return; // a telinha aparece só na janela principal
        licOverlay = document.createElement('div');
        licOverlay.id = 'mk-license-overlay';
        licOverlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(9,14,26,.9);backdrop-filter:blur(10px);display:grid;place-items:center;font:14px system-ui,sans-serif;color:#e2e8f0';
        licOverlay.innerHTML = '<div style="width:min(360px,calc(100vw - 40px));background:#0f172a;border:1px solid #ffffff14;border-radius:16px;padding:22px;box-shadow:0 24px 60px #000a">'
            + '<div style="display:flex;align-items:center;gap:8px;font-weight:700;font-size:15px;margin-bottom:6px">🔑 Munizkify <span style="padding:2px 6px;border-radius:5px;background:#3b82f633;color:#60a5fa;font:600 10px/1.4 ui-monospace,monospace">CLIENT</span></div>'
            + '<p style="color:#94a3b8;margin:0 0 14px;font-size:12.5px">Digite a key que você recebeu. Cada key tem prazo e bloqueia sozinha ao expirar.</p>'
            + '<input id="mk-lic-input" type="text" placeholder="MK-..." spellcheck="false" autocomplete="off" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #334155;background:#020617;color:#e2e8f0;font:11.5px ui-monospace,monospace;outline:none">'
            + '<div id="mk-lic-msg" role="status" style="min-height:16px;font-size:12px;color:#f87171;margin:8px 0 10px"></div>'
            + '<button id="mk-lic-btn" style="width:100%;padding:10px;border:0;border-radius:8px;background:#2563eb;color:#fff;font-weight:600;cursor:pointer;font-size:13px">Validar e continuar</button>'
            + '</div>';
        document.documentElement.append(licOverlay);
        const input = licOverlay.querySelector('#mk-lic-input'), btn = licOverlay.querySelector('#mk-lic-btn'), msg = licOverlay.querySelector('#mk-lic-msg');
        msg.textContent = license.reason || '';
        const act = async () => {
            btn.disabled = true; msg.textContent = 'Verificando…';
            const res = await mkValidateKey(input.value).catch(() => ({ ok: false, reason: 'Erro ao verificar.' }));
            btn.disabled = false;
            if (!res.ok) { msg.textContent = res.reason || 'Key inválida.'; return; }
            try { GM_setValue(LICENSE_STORE, input.value.trim().replace(/\s+/g, '')); } catch { }
            license.ok = true; license.exp = res.exp; license.reason = '';
            mkHideLicenseOverlay();
        };
        btn.onclick = act;
        input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); act(); } };
        input.focus();
    }
    function mkHideLicenseOverlay() { licOverlay?.remove(); licOverlay = null; }
    let renderFn;
    // 8O: helpers que perfuram shadow DOM (EFEKTA encapsula opções de múltipla escolha etc.).
    function qsaPierce(selector, root = document) {
        const found = [];
        const stack = [root];
        while (stack.length) {
            const node = stack.pop();
            try { found.push(...node.querySelectorAll(selector)); } catch { }
            try {
                const hosts = node.querySelectorAll ? node.querySelectorAll('*') : [];
                for (const el of hosts) if (el.shadowRoot) stack.push(el.shadowRoot);
            } catch { }
        }
        return found;
    }
    function qsPierce(selector, root = document) {
        const all = qsaPierce(selector, root);
        return all[0] || null;
    }
    const $all = (selector, root = document) => Array.from(qsaPierce(selector, root));
    const $one = (selector, root = document) => qsPierce(selector, root);
    const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const plain = value => {
        const element = document.createElement('template');
        element.innerHTML = String(value ?? '').replace(/<br\s*\/?\s*>/gi, ' ');
        return norm(element.content.textContent).replace(/\*\*/g, '').replace(/[â€˜â€™]/g, "'");
    };
    const textOf = value => {
        if (!value) return '';
        if (typeof value === 'string') return plain(value);
        if (typeof value.text === 'string') return plain(value.text);
        if (value.plainText) return textOf(value.plainText);
        if (value.richText) return textOf(value.richText);
        if (value.content) return textOf(value.content);
        return '';
    };
    const visible = element => Boolean(element?.isConnected && element.getClientRects().length &&
        getComputedStyle(element).visibility !== 'hidden' && !element.closest('[hidden]'));
    const enabled = element => visible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true';
    function activityNextButton(root = document) {
        const reject = /skip|voltar|previous|back|fechar|close|sair|exit|instru|help|ajuda|calculator|record|gravar|play audio|reproduzir/i;
        const pick = scope => $all('[data-qa="activity-controls"] button, button.next-task-button, button.check-task-button', scope)
            .find(el => enabled(el) && !reject.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '') + ' ' + String(el.className || '')));
        return pick(root || document) || (root && root !== document ? pick(document) : null);
    }
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const onReady = (fn) => {
        if (document.body && document.body.children.length > 0) { fn(); return; }
        let tent = 0;
        const iv = setInterval(() => {
            tent++;
            if (document.body && document.body.children.length > 0) { clearInterval(iv); fn(); return; }
            if (tent > 100) { clearInterval(iv); fn(); return; } // fallback após ~5s
        }, 50);
    };

    function randomInt(min, max) {
        const span = max - min + 1;
        if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || span < 1 || span > 0x100000000) throw new Error('Intervalo aleatório inválido.');
        const limit = Math.floor(0x100000000 / span) * span;
        const buffer = new Uint32Array(1);
        do { crypto.getRandomValues(buffer); } while (buffer[0] >= limit);
        return min + buffer[0] % span;
    }
    const DEFAULT_SETTINGS = {
        lesson: { min: 2, max: 5 }, unit: { min: 12, max: 17 },
        level: { enabled: false, min: 60, max: 120 }, voice: true,
    };
    function validateSettings(settings) {
        for (const name of ['lesson', 'unit', 'level']) {
            const range = settings?.[name];
            if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min <= 0 || range.max < range.min || range.max > 10080) throw new Error('Informe mínimo e máximo válidos, em minutos, para ' + ({ lesson: 'lição', unit: 'unidade', level: 'nível' })[name] + '.');
        }
        return { lesson: { ...settings.lesson }, unit: { ...settings.unit }, level: { ...settings.level, enabled: Boolean(settings.level.enabled) }, voice: Boolean(settings.voice) };
    }
    function secondsRange(range) { return { low: Math.ceil(range.min * 60), high: Math.floor(range.max * 60) }; }
    function unitBounds(count, settings) {
        if (!Number.isInteger(count) || count < 1 || count > 100) throw new Error('Quantidade de lições inválida.');
        const lesson = secondsRange(settings.lesson), unit = secondsRange(settings.unit);
        if (lesson.high - lesson.low + 1 < count) throw new Error('Amplie o intervalo da lição para sortear durações distintas.');
        const margin = count * (count - 1) / 2;
        const low = Math.max(unit.low, count * lesson.low + margin), high = Math.min(unit.high, count * lesson.high - margin);
        if (low > high) throw new Error('Os tempos de lição e unidade não cabem na quantidade de lições.');
        return { low, high };
    }
    // ---------- Navegação automática de capítulos / lições ----------
    function pageKind() {
        const u = location.href || '';
        if (/lesson-view|lesson-player/i.test(u)) return 'lesson';
        if (/self-study/i.test(u)) return 'selfstudy';
        return 'other';
    }
    function normText(el) { return (el?.textContent || '').replace(/\s+/g, ' ').trim(); }
    function isLessonCard(el) {
        // Só o container principal de cada lição (tem filho role="link" com aria-label da lição).
        const link = el.querySelector('[role="link"]');
        const lab = link ? link.getAttribute('aria-label') || '' : '';
        // Padrão confiável: "Lição X de Y" (não dependemos do caractere í/ç/ã).
        return Boolean(link && lab.includes('de') && /\d/.test(lab));
    }
    function lessonProgressState(card) {
        const fiberKey = Object.keys(card).find(key => key.startsWith('__reactFiber'));
        let fiber = fiberKey ? card[fiberKey] : null;
        for (let depth = 0; fiber && depth < 14; depth++, fiber = fiber.return) {
            const lesson = fiber.memoizedProps?.lesson;
            if (lesson && typeof lesson === 'object') return String(lesson.progressState || '');
        }
        return '';
    }
    function isLessonDone(card) {
        const progress = lessonProgressState(card);
        if (/complete|done|finished/i.test(progress)) return true;
        const link = card.querySelector('[role="link"]');
        const label = link ? link.getAttribute('aria-label') || '' : (card.getAttribute('aria-label') || '');
        const L = label.toLowerCase();
        return L.includes('conclu') || L.includes('completed');
    }
    function lessonCardLink(card) {
        // O link clicável é o filho [role="link"] do card; fallback para o próprio card.
        return card.querySelector('[role="link"]') || card;
    }
    function nextLessonCard() {
        // Na self-study, retorna o primeiro card de lição ainda não concluído (somente containers principais, sem duplicar sub-elementos).
        const cards = $all('[data-id^="lesson-card-"]').filter(isLessonCard);
        for (const card of cards) {
            const bounceLabel = card.querySelector('[role="link"]')?.getAttribute('aria-label') || '';
            if (isLessonDone(card) || state.acted.has('bounce|' + bounceLabel.slice(0, 40))) continue;
            if (!isLessonDone(card)) return card;
        }
        return null;
    }
    function nextUnitButton() {
        // Se acabou a unidade, tenta abrir a próxima unidade pelo botão overview.
        const units = $all('[data-id^="unit-"][data-id$="-overview-btn"]');
        if (!units.length) return null;
        return units[units.length - 1];
    }
    // 8K: a etapa/atividade "Conversar com I.A." (chat) é OPCIONAL — nunca resolver; pular ou sair.
    const RE_CHAT_IA = /conversar com (a )?i\.?\s?a\.?|chat com i\.?\s?a\.?|conversa com (a )?i\.?\s?a\.?|fale com (a )?i\.?\s?a\.?|ai chat|ai conversation|comunica[çc][aã]o,\s*v[aá] mais longe|v[aá] mais longe/i;
    function ehEtapaChatIA(al) { return RE_CHAT_IA.test(al || ''); }
    function ehTaskChatIA(el) {
        if (!el) return false;
        try {
            if (el.matches?.('ef-ai-roleplay-fluency-task, ef-ai-chat-task, ef-ai-conversation-task, [data-qa*="ai-chat" i], [class*="ai-roleplay" i]') ||
                el.querySelector?.('ef-ai-roleplay-fluency-task, ef-ai-chat-task, ef-ai-conversation-task')) return true;
        } catch { }
        let txt = '';
        try { txt = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + String(el.outerHTML || '').slice(0, 6000)).replace(/\s+/g, ' '); } catch { return false; }
        return RE_CHAT_IA.test(txt);
    }
    function clickNextLessonOrUnit() {
        const kind = pageKind();
        if (kind === 'other') {
            let postTest = false;
            try { postTest = PAGE.sessionStorage.getItem('mk-post-test-home') === '1'; } catch { }
            if (postTest && /sua li[çc][aã]o atual[\s\S]*teste de progresso/i.test(document.body?.innerText || '')) {
                const lessons = $all('button[data-id="header-navbar-item-self-study"]').find(enabled);
                if (lessons) return { action: 'lesson-card', el: lessons };
            }
        }
        if (kind === 'selfstudy') {
            // Pós-prova: o certificado exige voltar ao Início para o app carregar a nova unidade.
            if (/visualizar certificado|view certificate/i.test(document.body?.innerText || '')) {
                try { PAGE.sessionStorage.setItem('mk-post-test-home', '1'); } catch { }
                const home = $all('button[data-id="header-navbar-item-home"],a[href*="/gap/ui/home"]').find(enabled);
                if (home) return { action: 'lesson-card', el: home };
            }
            // Nível inteiro concluído: o CTA de teste tem prioridade sobre os cards de lições anteriores.
            const levelDone = /n[ií]vel\s*\d+\s*completo|level\s*\d+\s*complete/i.test(document.body?.innerText || '');
            if (levelDone) {
                const test = $all('button, a, [role="button"]').find(el => enabled(el) && /fa[cç]a o teste|fazer o teste|teste de progresso|progress test|take (the )?test/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '')));
                if (test) return { action: 'lesson-card', el: test };
            }
            const cardsNow = $all('[data-id^="lesson-card-"]').filter(isLessonCard);
            const inProgress = [], notStarted = [];
            for (const card of cardsNow) {
                if (isLessonDone(card)) continue;
                const link = lessonCardLink(card);
                if (!enabled(link)) continue;
                const progress = lessonProgressState(card);
                if (progress === 'in_progress') inProgress.push(link);
                else if (progress === 'not_started' || !progress) notStarted.push(link);
            }
            // Retoma a primeira lição em andamento; só depois abre a primeira não iniciada.
            if (inProgress.length) return { action: 'lesson-card', el: inProgress[0] };
            if (notStarted.length) return { action: 'lesson-card', el: notStarted[0] };
            if (cardsNow.length) { state.message = 'Próxima lição ainda bloqueada pelo app; aguardando desbloqueio...'; return { action: 'none' }; }
            // Nenhuma lição pendente: expande as visões gerais das unidades em ordem (uma vez cada por página).
            const units = $all('[data-id^="unit-"][data-id$="-overview-btn"]');
            const unopened = units.filter(el => !state.acted.has('uopen|' + (el.getAttribute('aria-label') || normText(el)).slice(0, 60)));
            if (unopened.length) {
                const pick = unopened.find(el => !/conclu|complet|done|travad|lock/i.test((el.getAttribute('aria-label') || '') + ' ' + normText(el))) || unopened[unopened.length - 1];
                state.acted.set('uopen|' + (pick.getAttribute('aria-label') || normText(pick)).slice(0, 60), { at: Date.now(), tries: 1 });
                return { action: 'unit', el: pick };
            }
            return { action: 'none' };
        }
        if (kind === 'lesson') {
            // Tela de fim de etapa: o CTA real é "Start next step" (não tem data-qa nem classe next-task-button).
            const startNextStep = $all('button[ef-translate="end-of-step.start-next-step"], button[translation-key="end-of-step.start-next-step"]').find(enabled);
            if (startNextStep) return { action: 'next-btn', el: startNextStep };
            // 1) Índice da lição dentro do player: cada etapa é um [role=button] com
            // aria-label "Etapa N, <Tipo>, <Título> - status <estado>". Abre a primeira não concluída.
            const steps = $all('[role="button"], button').filter(el => {
                const al = el.getAttribute('aria-label') || '';
                if (!/^etapa\s+\d+/i.test(al)) return false;
                if (/conclu|complet/i.test(al)) return false;
                if (ehEtapaChatIA(al)) return false; // 8K: etapa opcional de conversa com I.A.
                return enabled(el);
            });
            if (steps.length) return { action: 'lesson-step', el: steps[0] };
            // 8K: se a única pendência for a etapa opcional de I.A., só sai quando todas as
            // tarefas capturadas estiverem concluídas. Senão reabre a etapa da primeira pendente.
            {
                const todasEtapas = $all('[role="button"], button').filter(el => /^etapa\s+\d+/i.test(el.getAttribute('aria-label') || ''));
                const pendentes = todasEtapas.filter(el => !/conclu|complet/i.test(el.getAttribute('aria-label') || ''));
                const pendReais = pendentes.filter(el => !ehEtapaChatIA(el.getAttribute('aria-label') || ''));
                if (todasEtapas.length && pendentes.length && !pendReais.length) {
                    if (!tasks.size) return { action: 'none', reason: 'Aguardando as tarefas da lição antes de concluir.' };
                    const pendentesTarefas = [...tasks.values()].filter(task => !alreadyCompleted.has(task.id) && !state.completed.has(task.id));
                    if (!pendentesTarefas.length) return { action: 'exit-lesson' };
                    const comEtapa = pendentesTarefas.map(task => ({ task, step: lessonStepOrder.get(taskStepIds.get(task.id)) })).filter(item => Number.isInteger(item.step)).sort((a, b) => a.step - b.step);
                    const alvo = comEtapa.length ? todasEtapas.find(el => new RegExp('^Etapa\\s+' + comEtapa[0].step + '[,\\s]', 'i').test(el.getAttribute('aria-label') || '')) : null;
                    if (alvo) {
                        mkValidationEvent('reopen-pending-step', { taskId: comEtapa[0].task.id, taskType: comEtapa[0].task.taskType, route: 'B:lesson-plan-step', action: String(comEtapa[0].step) });
                        return { action: 'lesson-step', el: alvo };
                    }
                    return { action: 'none', reason: `Ainda há ${pendentesTarefas.length} tarefa(s) obrigatória(s) pendente(s); não declaro a lição concluída.` };
                }
            }
            // Regex genérica de avanço pega botões como "Fechar lição" ou "Continuar estudo".
            // Só aceita avanço quando não lembra voltar/sair, e nunca clica em links.
            const backRe = /voltar|sair|fechar|exit|menu|overview|estud[aoi]|mais op|options|mapa|all lessons|todas as li[cç][oõ]es/i;
            const advanceRe = /pr[oó]xima|next|continuar|avan[cç]ar|pr[oó]ximo|come[cç]ar|iniciar|start|vamos/i;
            const cand = $all('button, [role="button"]').filter(el => {
                if (!enabled(el)) return false;
                if (el.closest && el.closest('#efekta-solver-panel')) return false; // Excluir botões do próprio painel do script
                const t = normText(el) + ' ' + (el.getAttribute('aria-label') || '');
        const finishSkippedRe = /finish\s+skipped\s+activit(?:y|ies)/i;
        const closeLessonRe = /close\s+lesson/i;
        if (finishSkippedRe.test(t)) {
            state.advanced++;
            return true;
        }
        return (advanceRe.test(t) && !backRe.test(t)) || closeLessonRe.test(t);
            });
            const strong = cand.filter(el => /li[cç][aã]o|lesson|unidade|unit|atividade|activity/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '')));
            // Prioriza botões ligados a lição/atividade; na falta, usa o primeiro botão de avanço seguro.
            const nav = strong[0] || cand[0];
            if (nav) return { action: 'next-btn', el: nav };
            return { action: 'none' };
        }
        // Recuperação de sessão: quando o app devolve a navegação ao /gap/ui/home (CTA "Continuar a
        // lição" visível) — player não carregou a lição —, reabre a lição ativa por esse CTA, único
        // canal medido que mantém a sessão. O caller já aplica throttle de 8s e teto de tentativas.
        {
            const cta = $all('button, a, [role="button"]').find(el =>
                enabled(el) && !el.closest('#efekta-solver-panel') &&
                /continuar a li[çc][aã]o|continue (the )?lesson|resume (the )?lesson/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '')));
            if (cta) return { action: 'next-btn', el: cta };
        }
        return { action: 'none' };
    }
    // Marca auto-início na próxima lição (usado ao navegar da self-study para a lesson-view).
    // Storage do Tampermonkey: sessionStorage é limpo pelo app nas transições de rota do SPA.
    function setAutoStart() { try { GM_setValue('mk_auto_start', Date.now()); } catch { } }
    function consumeAutoStart() {
        try {
            const at = GM_getValue('mk_auto_start', 0);
            if (typeof at === 'number' && at > 0 && Date.now() - at < 120000) { GM_setValue('mk_auto_start', 0); return true; }
        } catch { }
        return false;
    }
    function clearAutoStart() { try { GM_setValue('mk_auto_start', 0); } catch { } }
    function distinctParts(total, count, low, high) {
        // Try a random partition before the constructive fallback at narrow boundaries.
        for (let attempt = 0; attempt < 100; attempt++) {
            const sampled = []; let remainder = total;
            for (let index = 0; index < count; index++) {
                const left = count - index - 1;
                const min = Math.max(low, remainder - high * left), max = Math.min(high, remainder - low * left);
                if (min > max) break;
                const value = randomInt(min, max); sampled.push(value); remainder -= value;
            }
            if (sampled.length === count && remainder === 0 && new Set(sampled).size === count) return sampled;
        }
        const values = Array.from({ length: count }, (_, index) => low + index);
        let remaining = total - values.reduce((sum, value) => sum + value, 0);
        if (remaining < 0 || total > count * high - count * (count - 1) / 2) throw new Error('Total incompatível com durações distintas.');
        let iterations = 0;
        while (remaining > 0) {
            const movable = values.map((value, index) => ({ index, capacity: (index === count - 1 ? high : values[index + 1] - 1) - value })).filter(item => item.capacity > 0);
            if (!movable.length) throw new Error('Intervalo de tempo inviável.');
            const item = iterations++ < 1000 ? movable[randomInt(0, movable.length - 1)] : movable[movable.length - 1];
            const amount = iterations <= 1000 ? randomInt(1, Math.min(item.capacity, remaining)) : Math.min(item.capacity, remaining);
            values[item.index] += amount; remaining -= amount;
        }
        for (let index = count - 1; index > 0; index--) { const other = randomInt(0, index); [values[index], values[other]] = [values[other], values[index]]; }
        return values;
    }
    function createTimingPlan(count, settings = DEFAULT_SETTINGS, requiredSeconds = null) {
        validateSettings(settings);
        const { low, high } = unitBounds(count, settings), lesson = secondsRange(settings.lesson);
        const total = requiredSeconds ?? randomInt(low, high);
        if (!Number.isInteger(total) || total < low || total > high) throw new Error('Meta de unidade incompatível com as lições.');
        return { unitMs: total * 1000, lessonsMs: distinctParts(total, count, lesson.low, lesson.high).map(value => value * 1000) };
    }
    function createLevelPlan(units, settings) {
        if (!units.length) throw new Error('Não foi possível identificar as unidades do nível.');
        const bounds = units.map(unit => unitBounds(unit.count, settings));
        const level = secondsRange(settings.level);
        const low = Math.max(level.low, bounds.reduce((sum, range) => sum + range.low, 0));
        const high = Math.min(level.high, bounds.reduce((sum, range) => sum + range.high, 0));
        if (low > high) throw new Error('Os tempos do nível não cabem na soma das unidades.');
        let remaining = randomInt(low, high);
        const totals = bounds.map((range, index) => {
            const rest = bounds.slice(index + 1);
            const value = randomInt(Math.max(range.low, remaining - rest.reduce((sum, item) => sum + item.high, 0)), Math.min(range.high, remaining - rest.reduce((sum, item) => sum + item.low, 0)));
            remaining -= value; return value;
        });
        return { levelMs: totals.reduce((sum, value) => sum + value, 0) * 1000, units: units.map((unit, index) => ({ id: unit.id, ...createTimingPlan(unit.count, settings, totals[index]) })) };
    }

    if (isController) {
        const owner = crypto.randomUUID();
        let running = false, turbo = Boolean(GM_getValue('efekta_v17_turbo', false)), revision = 0, action = 'pause';
        let lastStatus = null, lastSeen = 0, timing = null, selection = null, settingsError = '';
        let settings;
        try { settings = validateSettings(GM_getValue('efekta_v19_settings', DEFAULT_SETTINGS)); } catch { settings = structuredClone(DEFAULT_SETTINGS); }
        function unitOf(link) {
            for (let parent = link.parentElement; parent; parent = parent.parentElement) {
                const buttons = $all('[data-id^="unit-"][data-id$="-overview-btn"]', parent);
                if (buttons.length === 1) return buttons[0].getAttribute('data-id').match(/^unit-(\d+)/)?.[1];
            }
            return null;
        }
        function readSelection(link) {
            const match = link?.getAttribute('aria-label')?.match(/^Lição (\d+) de (\d+),/);
            if (!match) return null;
            const unit = unitOf(link);
            const level = document.querySelector('[data-id="level-view-header-change-level-btn"]')?.textContent;
            const course = document.querySelector('[data-id="level-view-header-change-course-btn"]')?.textContent;
            if (!unit || !level || !course) return null;
            const seen = new Map();
            for (const card of $all('[role="link"][aria-label^="Lição "]')) {
                const label = card.getAttribute('aria-label').match(/^Lição (\d+) de (\d+),/), id = unitOf(card);
                if (label && id) seen.set(id, Number(label[2]));
            }
            const unitIds = new Set($all('[data-id^="unit-"][data-id$="-overview-btn"]').map(button => button.getAttribute('data-id').match(/^unit-(\d+)/)?.[1]).filter(Boolean));
            return { unit, lesson: Number(match[1]), count: Number(match[2]), course: norm(course), level: norm(level), units: [...seen].map(([id, count]) => ({ id, count })).sort((a,b) => Number(a.id)-Number(b.id)), allUnitsKnown: unitIds.size > 0 && [...unitIds].every(id => seen.has(id)) };
        }
        const signature = () => JSON.stringify({ lesson: settings.lesson, unit: settings.unit, level: settings.level });
        function planSelected() {
            if (!selection) { timing = null; return; }
            try {
                let plan, levelMs = null;
                const key = 'efekta_v19_plan:' + selection.course + '|' + selection.level + '|' + signature();
                if (settings.level.enabled) {
                    if (!selection.allUnitsKnown) throw new Error('Expanda as unidades na lista para identificar todas as lições do nível.');
                    const layout = JSON.stringify(selection.units);
                    let saved = GM_getValue(key, null);
                    if (saved?.layout !== layout) { saved = { layout, ...createLevelPlan(selection.units, settings) }; GM_setValue(key, saved); }
                    plan = saved.units.find(unit => unit.id === selection.unit); levelMs = saved.levelMs;
                } else {
                    const unitKey = key + '|unit-' + selection.unit;
                    plan = GM_getValue(unitKey, null);
                    if (!Array.isArray(plan?.lessonsMs) || plan.lessonsMs.length !== selection.count) { plan = createTimingPlan(selection.count, settings); GM_setValue(unitKey, plan); }
                }
                if (!plan || !Number.isFinite(plan.lessonsMs[selection.lesson - 1])) throw new Error('Lição ausente no plano de tempo.');
                timing = { unit: 'Unidade ' + selection.unit, lesson: selection.lesson, targetMs: plan.lessonsMs[selection.lesson - 1], unitMs: plan.unitMs, levelMs, key: key + '|' + selection.unit + '|' + selection.lesson };
            } catch (error) { timing = { error: error.message }; }
        }
        try {
            const saved = JSON.parse(sessionStorage.getItem('efekta_v19_selection'));
            if (saved?.signature === signature()) { selection = saved.selection; planSelected(); }
        } catch { /* No saved context. */ }
        document.addEventListener('click', event => {
            const link = event.target.closest?.('[role="link"],a');
            if (link?.getAttribute('aria-disabled') === 'true' || !link?.getAttribute('aria-label')?.match(/^Lição (\d+) de (\d+),/)) return;
            selection = readSelection(link); planSelected();
            sessionStorage.setItem('efekta_v19_selection', JSON.stringify({ signature: signature(), selection }));
            send(); render();
        }, true);
        const frames = () => $all('iframe').filter(frame => {
            try { return new URL(frame.src, location.href).origin === PLAYER; } catch { return false; }
        });
        function send() {
            for (const frame of frames()) frame.contentWindow?.postMessage({ channel: CHANNEL, kind: 'control', owner, revision, action, running, turbo, timing, lessonRange: settings.lesson, voice: settings.voice }, PLAYER);
        }
        function command(next) {
            action = next; running = next === 'start'; revision++; send(); render();
        }
        function render() {
            renderFn = render;
            const panel = document.getElementById('efekta-solver-panel');
            if (!panel) return;
            const connected = Date.now() - lastSeen < 4000;
            const fallbackMsg = pageKind() === 'selfstudy' ? 'Navegando automaticamente para a continuação (lição/unidade/teste)…' : 'Abra uma lição. Aguardando o player…';
            const statusMessage = connected ? (lastStatus?.message || 'Player conectado') : fallbackMsg;
            const timeMessage = timing?.error || (timing?.targetMs ? `Meta: ${(timing.targetMs / 60000).toFixed(1)} min/lição · ${(timing.unitMs / 60000).toFixed(1)} min/unidade${timing.levelMs ? ' · ' + (timing.levelMs / 60000).toFixed(1) + ' min/nível' : ''}` : connected && lastStatus?.lessonTargetMs ? `Meta: ${(lastStatus.lessonTargetMs / 60000).toFixed(1)} min/lição · Unidade não identificada` : 'Tempos: usando o intervalo por lição; abra pela lista para planejar a unidade.');
            const captured = connected ? lastStatus?.bank || 0 : 0;
            const filled = connected ? lastStatus?.filled || 0 : 0;
            const advanced = connected ? lastStatus?.advanced || 0 : 0;
            panel.querySelector('#es-stat').textContent = [running ? 'RODANDO' : 'PAUSADO', statusMessage, timeMessage,
                `Questões capturadas: ${captured}`, `Preenchidas: ${filled} · Avanços: ${advanced}`].join('\n');
            panel.querySelector('#mk-status-badge').textContent = running ? 'RODANDO' : 'PAUSADO';
            panel.querySelector('#mk-status-badge').classList.toggle('active', running);
            const licStatus = panel.querySelector('#mk-lic-status');
            if (licStatus) licStatus.textContent = license.ok && license.exp ? 'Licença válida até ' + new Date(license.exp).toLocaleString('pt-BR') : 'Sem licença ativa — abaixo, insira a key.';
            panel.querySelector('#mk-status-dot').classList.toggle('active', running);
            panel.querySelector('#mk-status-message').textContent = statusMessage;
            panel.querySelector('#mk-time-info').textContent = timeMessage;
            panel.querySelector('#mk-captured').textContent = captured;
            panel.querySelector('#mk-filled').textContent = filled;
            panel.querySelector('#mk-advanced').textContent = advanced;
            panel.querySelector('#mk-turbo-state').textContent = turbo ? 'ON' : 'OFF';
            panel.querySelector('#es-turbo').setAttribute('aria-pressed', String(turbo));
            panel.querySelector('#es-turbo').setAttribute('aria-label', turbo ? 'Turbo: ligado' : 'Turbo: desligado');
            panel.querySelector('#es-settings-status').textContent = settingsError;
        }
        window.addEventListener('message', event => {
            // Aceita mensagens do próprio topo (playerside da self-study trabalha na janela principal)
            // e dos iframes do player (com checagem de origem/fonte).
            const fromSelf = event.source === window;
            if (!fromSelf && (event.origin !== PLAYER || !frames().some(frame => frame.contentWindow === event.source))) return;
            const data = event.data;
            if (data?.channel !== CHANNEL) return;
            if (data.kind === 'recover-lesson') {
                const href = location.href;
                if (/\/gap\/ui\/self-study\/lesson-view/i.test(href)) { location.assign(href); return; }
                location.assign('https://learn.better.efekta.com/gap/ui/self-study'); return;
            }
            if (data.kind === 'recover-hub') { location.assign('https://learn.better.efekta.com/gap/ui/self-study'); return; }
            if (data.kind === 'hello') {
                send();
                // 8M: frame pronto dentro de uma lição sem comando prévio (entrada manual do usuário
                // ou auto-resume do app após reload): liga o pump dele automaticamente.
                if (pageKind() === 'lesson' && (!self.__mkFrameHelloAt || Date.now() - self.__mkFrameHelloAt > 10000)) {
                    self.__mkFrameHelloAt = Date.now();
                    command('start');
                }
                return;
            }
            if (data.kind !== 'status' || data.owner !== owner || data.revision !== revision) return;
            lastSeen = Date.now(); lastStatus = data;
            // 8N: painel do hub reflete o estado do pump local (self-study roda na janela principal).
            if (fromSelf && typeof data.running === 'boolean') running = data.running;
            // Não propagar uma parada transitória do player como PAUSADO; o watchdog rearma com start.
            if (data.stopped && running) { /* mantém o painel ativo para o retry automático */ }
            render();
        });
        onReady(() => {
            GM_addStyle(`#efekta-solver-panel{position:fixed;top:20px;right:20px;z-index:2147483647;width:320px;max-width:calc(100vw - 24px);color:#f1f5f9;font:13px/1.5 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:rgba(15,23,42,.92);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border:1px solid rgba(255,255,255,.1);border-radius:16px;box-shadow:0 20px 40px -15px #0009,0 0 20px #3b82f614;overflow:hidden;text-align:left;color-scheme:dark}
#efekta-solver-panel *{box-sizing:border-box}
#efekta-solver-panel [hidden]{display:none!important}
#efekta-solver-panel button,#efekta-solver-panel input{font:inherit}
#efekta-solver-panel button{cursor:pointer;line-height:1.4}
#efekta-solver-panel button:focus-visible,#efekta-solver-panel input:focus-visible{outline:2px solid #93c5fd;outline-offset:3px}
#efekta-solver-panel .mk-header{padding:12px 14px;background:#0f172af2;border-bottom:1px solid #ffffff14;display:flex;align-items:center;justify-content:space-between;cursor:move;touch-action:none;user-select:none}
#efekta-solver-panel .mk-brand{display:flex;align-items:center;gap:9px;font-size:14px;font-weight:700;letter-spacing:.2px}
#efekta-solver-panel .mk-version{padding:2px 6px;border-radius:5px;background:#3b82f633;color:#60a5fa;font:600 10px/1.4 ui-monospace,monospace}
#efekta-solver-panel .mk-status-dot{width:9px;height:9px;border-radius:50%;background:#f59e0b;box-shadow:0 0 8px #f59e0b80;flex:none}
#efekta-solver-panel .mk-status-dot.active{background:#10b981;box-shadow:0 0 8px #10b98180}
#efekta-solver-panel .mk-min-btn{display:grid;place-items:center;width:28px;height:28px;padding:5px;border:0;border-radius:8px;background:transparent;color:#94a3b8}
#efekta-solver-panel .mk-min-btn:hover{background:#1e293b;color:#f1f5f9}
#efekta-solver-panel .mk-min-btn[aria-expanded=false] svg{transform:rotate(180deg)}
#efekta-solver-panel .mk-body{padding:14px;max-height:calc(100dvh - 100px);overflow:auto;display:flex;flex-direction:column;gap:14px;scrollbar-width:thin;scrollbar-color:#475569 transparent}
#efekta-solver-panel .mk-tabs{display:flex;padding:3px;border-radius:10px;border:1px solid #ffffff0d;background:#02061799;gap:3px}
#efekta-solver-panel .mk-tab-btn{flex:1;display:flex;align-items:center;justify-content:center;gap:6px;padding:7px 0;border:0;border-radius:7px;background:transparent;color:#94a3b8;font-size:11px;font-weight:600}
#efekta-solver-panel .mk-tab-btn[aria-selected=true]{background:#2563eb;color:#fff;box-shadow:0 1px 3px #0003}
#efekta-solver-panel .mk-tab-content{display:flex;flex-direction:column;gap:12px}
#efekta-solver-panel .mk-btn-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}
#efekta-solver-panel .mk-btn-grid-secondary{grid-template-columns:repeat(2,minmax(0,1fr));margin-top:-5px}
#efekta-solver-panel .mk-btn{display:flex;align-items:center;justify-content:center;gap:6px;padding:9px 7px;border-radius:10px;border:1px solid transparent;font-size:11px;font-weight:600;transition:filter .15s,transform .1s}
#efekta-solver-panel .mk-btn:hover{filter:brightness(1.2)}
#efekta-solver-panel .mk-btn:active{transform:scale(.96)}
#efekta-solver-panel .mk-btn-start{background:#10b98126;color:#34d399;border-color:#10b9814d}
#efekta-solver-panel .mk-btn-pause{background:#f59e0b26;color:#fbbf24;border-color:#f59e0b4d}
#efekta-solver-panel .mk-btn-step{background:#3b82f626;color:#60a5fa;border-color:#3b82f64d}
#efekta-solver-panel .mk-btn-reset{background:#f43f5e26;color:#fb7185;border-color:#f43f5e4d}
#efekta-solver-panel .mk-btn-secondary{background:#1e293b;color:#cbd5e1;border-color:#334155}
#efekta-solver-panel #es-turbo{justify-content:space-between}
#efekta-solver-panel #es-turbo[aria-pressed=true]{background:#f59e0b1a;color:#fcd34d;border-color:#f59e0b66}
#efekta-solver-panel .mk-turbo-label{display:flex;align-items:center;gap:6px}
#efekta-solver-panel .mk-turbo-label svg{color:#fbbf24}
#efekta-solver-panel #mk-turbo-state{padding:2px 6px;border-radius:4px;background:#334155;color:#94a3b8;font-size:9px}
#efekta-solver-panel #es-turbo[aria-pressed=true] #mk-turbo-state{background:#f59e0b;color:#020617}
#efekta-solver-panel .mk-card{padding:11px;border:1px solid #ffffff0d;border-radius:11px;background:#0f172a99}
#efekta-solver-panel .mk-switch-label{display:flex;align-items:flex-start;gap:10px;cursor:pointer;font-size:11px;color:#e2e8f0}
#efekta-solver-panel .mk-switch{position:relative;display:inline-flex;flex:none;width:30px;height:16px;margin-top:2px}
#efekta-solver-panel .mk-switch input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
#efekta-solver-panel .mk-switch-track{width:30px;height:16px;border-radius:10px;background:#334155;pointer-events:none;transition:background .15s}
#efekta-solver-panel .mk-switch-track:after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;background:#fff;border-radius:50%;transition:transform .15s}
#efekta-solver-panel .mk-switch input:checked + .mk-switch-track{background:#2563eb}
#efekta-solver-panel .mk-switch input:checked + .mk-switch-track:after{transform:translateX(14px)}
#efekta-solver-panel .mk-switch input:focus-visible + .mk-switch-track{outline:2px solid #93c5fd;outline-offset:3px}
#efekta-solver-panel p{margin:0}
#efekta-solver-panel .mk-caption{color:#94a3b8;font-size:10px;line-height:1.5}
#efekta-solver-panel .mk-switch-copy .mk-caption{display:block;margin-top:4px}
#efekta-solver-panel .mk-status-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
#efekta-solver-panel .mk-status-label{color:#94a3b8;font-size:10px;font-weight:700;letter-spacing:.7px}
#efekta-solver-panel .mk-badge{padding:2px 8px;border-radius:99px;font-size:9px;font-weight:700;background:#f59e0b26;color:#fbbf24;border:1px solid #f59e0b4d}
#efekta-solver-panel .mk-badge.active{background:#10b98126;color:#34d399;border-color:#10b9814d}
#efekta-solver-panel #mk-status-message{font-size:12px;font-weight:500;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
#efekta-solver-panel .mk-time-info{display:flex;align-items:flex-start;gap:7px;margin-top:9px;padding:8px;border-radius:7px;background:#02061780;color:#94a3b8;font-size:10px;border:1px solid #1e293b80}
#efekta-solver-panel .mk-time-info svg{color:#60a5fa;flex:none;margin-top:2px}
#efekta-solver-panel .mk-metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px;text-align:center}
#efekta-solver-panel .mk-metrics .mk-card{padding:9px 3px}
#efekta-solver-panel .mk-metric-label{font-size:9px;color:#94a3b8}
#efekta-solver-panel .mk-metric-val{font-size:16px;font-weight:700;margin-top:3px;font-variant-numeric:tabular-nums}
#efekta-solver-panel #mk-filled{color:#34d399}
#efekta-solver-panel #mk-advanced{color:#60a5fa}
#efekta-solver-panel table{width:100%;border-collapse:separate;border-spacing:5px 9px;font-size:11px;table-layout:fixed}
#efekta-solver-panel th{font-size:10px;color:#94a3b8;font-weight:600;text-align:left}
#efekta-solver-panel input[type=number]{width:100%;min-width:0;padding:7px 5px;border:1px solid #334155;border-radius:7px;background:#02061799;color:#f1f5f9;font-size:12px}
#efekta-solver-panel input:disabled{opacity:.4;cursor:not-allowed}
#efekta-solver-panel .mk-save{width:100%;margin-top:12px;background:#2563eb;color:white;border-color:#3b82f6}
#efekta-solver-panel #es-settings-status{color:#93c5fd;font-size:11px;overflow-wrap:anywhere}
#efekta-solver-panel #es-settings-status:empty{display:none}
#efekta-solver-panel .mk-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
#efekta-solver-panel svg{width:13px;height:13px;display:block;flex:none}
@media(prefers-reduced-motion:reduce){#efekta-solver-panel *{transition:none!important}}
`);
            if (document.getElementById('efekta-solver-panel')) return;
            const icon = name => {
                const paths = {
                    play: '<path d="m8 5 11 7-11 7z"/>', pause: '<path d="M8 5v14M16 5v14"/>',
                    step: '<path d="m5 5 10 7-10 7zM19 5v14"/>', reset: '<path d="M3 4v6h6M4 10a8 8 0 1 1 1 8"/>',
                    bolt: '<path d="m13 2-9 12h7l-1 8 10-12h-7z"/>', chevron: '<path d="m6 15 6-6 6 6"/>',
                    sliders: '<path d="M4 7h16M4 17h16M8 4v6M16 14v6"/>', controls: '<path d="M7 8h10l3 10-4-2H8l-4 2zM7 12h4M9 10v4M16 11v.01M18 13v.01"/>',
                    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7v.01"/>',
                };
                return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths[name]}</svg>`;
            };
            const panel = document.createElement('div'); panel.id = 'efekta-solver-panel';
            panel.setAttribute('role', 'region'); panel.setAttribute('aria-label', 'Munizkify V2');
            panel.innerHTML = `<div class="mk-header" id="mk-drag-header">
                <div class="mk-brand"><span class="mk-status-dot" id="mk-status-dot" aria-hidden="true"></span><span>Munizkify <span class="mk-version">${IS_OWNER ? 'V2' : 'CLIENT'}</span></span></div>
                <button type="button" id="mk-min-btn" class="mk-min-btn" aria-label="Minimizar painel" aria-expanded="true" aria-controls="mk-body-content" title="Minimizar / Expandir">${icon('chevron')}</button>
            </div>
            <div class="mk-body" id="mk-body-content">
                <div class="mk-tabs" role="tablist" aria-label="Configurações do solver">
                    <button type="button" class="mk-tab-btn" id="es-control-tab" role="tab" aria-selected="true" aria-controls="es-control">${icon('controls')}Controle</button>
                    <button type="button" class="mk-tab-btn" id="es-time-tab" role="tab" aria-selected="false" aria-controls="es-times" tabindex="-1">${icon('sliders')}Tempos</button>
                    ${IS_OWNER ? `<button type="button" class="mk-tab-btn" id="es-keys-tab" role="tab" aria-selected="false" aria-controls="es-keys" tabindex="-1">🔑 Keys</button>` : ''}
                </div>
                <div class="mk-tab-content" id="es-control" role="tabpanel" aria-labelledby="es-control-tab">
                    <div class="mk-btn-grid">
                        <button type="button" class="mk-btn mk-btn-start" id="es-start">${icon('play')}Iniciar</button>
                        <button type="button" class="mk-btn mk-btn-pause" id="es-stop">${icon('pause')}Pausar</button>
                        <button type="button" class="mk-btn mk-btn-step" id="es-step">${icon('step')}Passo</button>
                    </div>
                    <div class="mk-btn-grid mk-btn-grid-secondary">
                        <button type="button" class="mk-btn mk-btn-secondary" id="es-turbo" aria-pressed="false"><span class="mk-turbo-label">${icon('bolt')}Turbo</span><span id="mk-turbo-state">OFF</span></button>
                        <button type="button" class="mk-btn mk-btn-reset" id="es-reset">${icon('reset')}Reset</button>
                    </div>
                    <div class="mk-card"><label class="mk-switch-label"><span class="mk-switch"><input id="es-voice" type="checkbox" aria-describedby="mk-voice-info"><span class="mk-switch-track" aria-hidden="true"></span></span><span class="mk-switch-copy">Fala automática<span class="mk-caption" id="mk-voice-info">Áudio de referência ou voz sintetizada, conforme a questão.</span></span></label></div>
                    <div class="mk-card"><div class="mk-status-heading"><span class="mk-status-label">STATUS</span><span class="mk-badge" id="mk-status-badge">PAUSADO</span></div><p id="mk-status-message"></p><div class="mk-time-info">${icon('info')}<span id="mk-time-info"></span></div></div>
                    <div class="mk-metrics" aria-label="Contadores"><div class="mk-card"><div class="mk-metric-label">CAPTURADAS</div><div class="mk-metric-val" id="mk-captured">0</div></div><div class="mk-card"><div class="mk-metric-label">PREENCHIDAS</div><div class="mk-metric-val" id="mk-filled">0</div></div><div class="mk-card"><div class="mk-metric-label">AVANÇOS</div><div class="mk-metric-val" id="mk-advanced">0</div></div></div>
                    <div id="es-stat" class="mk-sr-only" role="status" aria-atomic="true"></div>
                </div>
                <div class="mk-tab-content" id="es-times" role="tabpanel" aria-labelledby="es-time-tab" hidden>
                    <p class="mk-caption">Intervalos em minutos. Turbo ignora a espera planejada.</p>
                    <form id="es-time-form" class="mk-card"><table><thead><tr><th>Escopo</th><th>Mínimo</th><th>Máximo</th></tr></thead><tbody>${['lesson','unit','level'].map(name => `<tr><th scope="row">${({lesson:'Lição',unit:'Unidade',level:'Nível'})[name]}</th><td><input id="es-${name}-min" type="number" min="0.02" max="10080" step="any" required aria-label="Mínimo por ${({lesson:'lição',unit:'unidade',level:'nível'})[name]}"></td><td><input id="es-${name}-max" type="number" min="0.02" max="10080" step="any" required aria-label="Máximo por ${({lesson:'lição',unit:'unidade',level:'nível'})[name]}"></td></tr>`).join('')}</tbody></table>
                    <label class="mk-switch-label"><span class="mk-switch"><input id="es-level-enabled" type="checkbox"><span class="mk-switch-track" aria-hidden="true"></span></span><span>Planejar o nível inteiro</span></label>
                    <p class="mk-caption" style="margin-top:10px">Ative após expandir todas as unidades na lista. Os totais de unidade e nível devem caber na soma das lições.</p><button class="mk-btn mk-save" type="submit">Salvar tempos</button></form>
                    <p id="es-settings-status" role="status"></p><p class="mk-caption">São metas de ritmo. Áudio, conexão e pausas podem aumentar o tempo real.</p>
                </div>
                ${IS_OWNER ? `<div class="mk-tab-content" id="es-keys" role="tabpanel" aria-labelledby="es-keys-tab" hidden>
                    <p class="mk-caption">Gera a key válida pelo tempo escolhido a partir da criação. Compartilhe só com quem for instalar o Munizkify Client.</p>
                    <form id="es-key-form" class="mk-card">
                        <div class="mk-metric-label" style="margin-bottom:8px">DURAÇÃO DA KEY</div>
                        <div style="display:flex;gap:8px">
                            <input id="es-key-qtd" type="number" min="1" max="9999" step="1" value="1" required aria-label="Quantidade de tempo" style="flex:1;padding:8px;border-radius:8px;border:1px solid #334155;background:#020617;color:#e2e8f0;font:inherit">
                            <select id="es-key-unit" aria-label="Unidade de tempo" style="padding:8px;border-radius:8px;border:1px solid #334155;background:#020617;color:#e2e8f0;font:inherit">
                                <option value="60000">minutos</option>
                                <option value="3600000">horas</option>
                                <option value="86400000">dias</option>
                            </select>
                        </div>
                        <button class="mk-btn mk-save" type="submit" style="margin-top:10px">🔑 Gerar key</button>
                    </form>
                    <p id="es-key-status" role="status" class="mk-caption"></p>
                    <div id="es-key-list" class="mk-card" style="display:flex;flex-direction:column;gap:8px" hidden></div>
                    <p class="mk-caption">A validade está dentro da própria key (assinada). Não há como alongar ou revogar depois de criada.</p>
                </div>` : ''}
            </div>`;
            document.body.append(panel);
            if (!IS_OWNER) {
                const licStatus = document.createElement('div');
                licStatus.id = 'mk-lic-status'; licStatus.style.cssText = 'font-size:10.5px;color:#64748b;text-align:center;margin-top:2px';
                panel.querySelector('.mk-body').append(licStatus);
            }
            const bodyContent = panel.querySelector('#mk-body-content'), minimize = panel.querySelector('#mk-min-btn');
            const fitPanel = () => {
                const rect = panel.getBoundingClientRect();
                if (!panel.style.left) return;
                panel.style.left = Math.max(0, Math.min(rect.left, window.innerWidth - rect.width)) + 'px';
                panel.style.top = Math.max(0, Math.min(rect.top, window.innerHeight - rect.height)) + 'px';
            };
            minimize.onclick = () => {
                bodyContent.hidden = !bodyContent.hidden;
                minimize.setAttribute('aria-expanded', String(!bodyContent.hidden));
                minimize.setAttribute('aria-label', bodyContent.hidden ? 'Expandir painel' : 'Minimizar painel');
                fitPanel();
            };
            const header = panel.querySelector('#mk-drag-header');
            let drag = null;
            header.addEventListener('pointerdown', event => {
                if (event.button !== 0 || event.target.closest('button')) return;
                const rect = panel.getBoundingClientRect();
                drag = { id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top };
                header.setPointerCapture(event.pointerId); event.preventDefault();
            });
            header.addEventListener('pointermove', event => {
                if (!drag || event.pointerId !== drag.id) return;
                panel.style.right = 'auto';
                panel.style.left = Math.max(0, Math.min(event.clientX - drag.x, window.innerWidth - panel.offsetWidth)) + 'px';
                panel.style.top = Math.max(0, Math.min(event.clientY - drag.y, window.innerHeight - panel.offsetHeight)) + 'px';
            });
            header.addEventListener('pointerup', () => { drag = null; });
            header.addEventListener('pointercancel', () => { drag = null; });
            header.addEventListener('lostpointercapture', () => { drag = null; });
            window.addEventListener('resize', fitPanel);

            const tabs = [panel.querySelector('#es-control-tab'), panel.querySelector('#es-time-tab'), ...(IS_OWNER ? [panel.querySelector('#es-keys-tab')] : [])].filter(Boolean);
            const selectTab = index => tabs.forEach((tab, current) => { tab.setAttribute('aria-selected', String(current === index)); tab.tabIndex = current === index ? 0 : -1; panel.querySelector('#' + tab.getAttribute('aria-controls')).hidden = current !== index; });
            tabs.forEach((tab,index) => { tab.onclick = () => selectTab(index); tab.onkeydown = event => { if (['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) { event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length; selectTab(next); tabs[next].focus(); } }; });
            if (IS_OWNER) {
                // ---------- Gerador de keys (aba Keys) ----------
                const generated = [];
                const keyList = panel.querySelector('#es-key-list'), keyStatus = panel.querySelector('#es-key-status');
                const copyKey = text => {
                    try { if (typeof GM_setClipboard === 'function') { GM_setClipboard(text); return true; } } catch { }
                    try { navigator.clipboard?.writeText(text); return true; } catch { return false; }
                };
                const fmtCountdown = exp => {
                    const s = Math.max(0, Math.round((exp - Date.now()) / 1000));
                    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
                    return (h ? h + 'h ' : '') + (m || h ? m + 'min ' : '') + r + 's';
                };
                const renderKeys = () => {
                    if (!generated.length) { keyList.hidden = true; return; }
                    keyList.hidden = false;
                    keyList.innerHTML = generated.map((g, i) => {
                        const expired = Date.now() > g.exp;
                        return '<div style="display:flex;flex-direction:column;gap:4px;padding:8px;border-radius:8px;background:#020617;border:1px solid ' + (expired ? '#7f1d1d' : '#1d4ed8') + '">'
                            + '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">'
                            + '<span style="font:600 10px/1 ui-monospace,monospace;color:' + (expired ? '#f87171' : '#34d399') + '">' + (expired ? 'EXPIRADA' : fmtCountdown(g.exp)) + '</span>'
                            + '<button type="button" data-i="' + i + '" class="mk-btn mk-btn-secondary" style="padding:4px 10px;font-size:11px" ' + (expired ? 'disabled' : '') + '>Copiar</button></div>'
                            + '<code style="font:10px/1.5 ui-monospace,monospace;word-break:break-all;color:#93c5fd;user-select:text">' + g.key + '</code></div>';
                    }).join('');
                    keyList.querySelectorAll('button[data-i]').forEach(b => b.onclick = () => {
                        const g = generated[Number(b.dataset.i)];
                        if (!g) return;
                        copyKey(g.key);
                        keyStatus.textContent = '✅ Key copiada para a área de transferência.';
                    });
                };
                panel.querySelector('#es-key-form').onsubmit = async ev => {
                    ev.preventDefault();
                    const qtd = Math.max(1, Math.min(9999, Number(panel.querySelector('#es-key-qtd').value) || 1));
                    const unit = Number(panel.querySelector('#es-key-unit').value) || 60000;
                    try {
                        const gen = await mkGenerateKey(qtd * unit);
                        generated.unshift(gen); if (generated.length > 8) generated.pop();
                        renderKeys();
                        const copied = copyKey(gen.key);
                        keyStatus.textContent = 'Key de ' + qtd + ' ' + (unit === 60000 ? 'min' : unit === 3600000 ? 'hora(s)' : 'dia(s)') + ' gerada' + (copied ? ' e já copiada ✅' : '.') + ' Válida até ' + new Date(gen.exp).toLocaleTimeString() + '.';
                    } catch (err) { keyStatus.textContent = 'Falha ao gerar: ' + err.message; }
                };
                setInterval(renderKeys, 1000);
            }
            const setInputs = () => { for (const name of ['lesson','unit','level']) for (const bound of ['min','max']) panel.querySelector(`#es-${name}-${bound}`).value = settings[name][bound]; panel.querySelector('#es-level-enabled').checked = settings.level.enabled; panel.querySelector('#es-voice').checked = settings.voice; };
            setInputs();
            const enableLevelFields = () => { for (const bound of ['min','max']) panel.querySelector('#es-level-' + bound).disabled = !panel.querySelector('#es-level-enabled').checked; };
            panel.querySelector('#es-level-enabled').onchange = enableLevelFields; enableLevelFields();
            panel.querySelector('#es-time-form').onsubmit = event => {
                event.preventDefault();
                try {
                    const next = { voice: settings.voice, level: { enabled: panel.querySelector('#es-level-enabled').checked } };
                    for (const name of ['lesson','unit','level']) next[name] = { ...next[name], min: Number(panel.querySelector(`#es-${name}-min`).value), max: Number(panel.querySelector(`#es-${name}-max`).value) };
                    validateSettings(next);
                    if (selection) { unitBounds(selection.count, next); if (next.level.enabled && selection.allUnitsKnown) createLevelPlan(selection.units, next); }
                    settings = next; GM_setValue('efekta_v19_settings', settings); planSelected();
                    sessionStorage.setItem('efekta_v19_selection', JSON.stringify({ signature: signature(), selection }));
                    settingsError = 'Tempos salvos. O novo plano começa na próxima questão.'; command('pause');
                } catch (error) { settingsError = error.message; render(); }
            };
            panel.querySelector('#es-voice').onchange = event => { settings.voice = event.target.checked; GM_setValue('efekta_v19_settings', settings); command('pause'); };
            panel.querySelector('#es-start').onclick = () => command('start');
            panel.querySelector('#es-stop').onclick = () => command('pause');
            panel.querySelector('#es-step').onclick = () => command('step');
            panel.querySelector('#es-reset').onclick = () => command('reset');
            panel.querySelector('#es-turbo').onclick = () => { turbo = !turbo; GM_setValue('efekta_v17_turbo', turbo); command(running ? 'start' : 'pause'); };
            let mkStoppedSince = 0, mkRestarts = 0, mkFrameBlankSince = 0, mkFrameReloadAt = 0;
            setInterval(() => {
                // O iframe pode ficar branco sem executar o userscript do player. O controlador
                // detecta a perda de heartbeat e recarrega somente o player, sem F5 manual em loop.
                const playerFrames = frames();
                const playerConnected = Date.now() - lastSeen < 4000;
                if (running && pageKind() === 'lesson' && !playerConnected) {
                    if (!mkFrameBlankSince) mkFrameBlankSince = Date.now();
                    if (Date.now() - mkFrameBlankSince > 20000) {
                        if (Date.now() - mkFrameReloadAt > 300000) {
                            mkFrameReloadAt = Date.now(); mkFrameBlankSince = Date.now();
                            if (playerFrames.length) {
                                for (const frame of playerFrames) {
                                    // Não usar about:blank: o app envia postMessage para a origem do iframe.
                                    const src = frame.src;
                                    frame.src = src;
                                }
                                lastStatus = { message: 'Player sem resposta; recarregando apenas o iframe.' };
                            } else {
                                lastStatus = { message: 'Player ausente; recarregando a lição uma vez.' };
                                setTimeout(() => location.reload(), 100);
                            }
                            lastSeen = Date.now();
                        } else {
                            running = true;
                            lastStatus = { message: 'Player sem resposta após a recarga; voltando ao hub para reabrir.' };
                            lastSeen = Date.now();
                            setTimeout(() => location.assign('https://learn.better.efekta.com/gap/ui/self-study'), 100);
                        }
                    }
                } else mkFrameBlankSince = 0;
                // Auto-reinício: player que parou com erro dentro da lição volta a rodar sozinho (até 3x por paralisação).
                if (lastStatus && lastStatus.stopped) {
                    if (!mkStoppedSince) mkStoppedSince = Date.now();
                    else if (Date.now() - mkStoppedSince > 5000 && mkRestarts < 3) { mkRestarts++; mkStoppedSince = Date.now(); command('start'); }
                } else { mkStoppedSince = 0; mkRestarts = 0; }
                // Auto-início: consome o marcador da self-study apenas numa página de lição.
                if (pageKind() === 'lesson' && consumeAutoStart()) { command('start'); }
                send(); render();
            }, 750); render(); send();
            // Auto-início imediato: mesma rota do botão Iniciar (command define running local e avisa o player).
            if (pageKind() === 'lesson' && consumeAutoStart()) { command('start'); }
        });
    }

    const tasks = new Map(), taskStepIds = new Map(), lessonStepOrder = new Map();
    const mkSpeechReferenceCache = new Map();
    const mkSpeechFallbackTasks = new Set();
    const alreadyCompleted = new Set();
    const state = { voice: true, activeVoice: null, timing: null, lessonRange: { ...DEFAULT_SETTINGS.lesson }, lessonId: '', pace: null, taskContext: null, owner: '', revision: -1, generation: 0, running: false, turbo: false, pendingStep: false,
        busy: false, message: 'Aguardando os dados da lição. Se necessário, feche e reabra a lição.',
        filled: 0, advanced: 0, completed: new Set(), acted: new Map(), summaries: new WeakMap(), stopped: false, lastControl: Date.now() };
    const MK_VALIDATION_BUILD = '3.0.23';
    const mkValidationEvents = [], mkValidationRoutes = new Map();
    function mkValidationEvent(type, detail = {}) {
        const event = { at: Date.now(), type };
        for (const key of ['taskId', 'taskType', 'route', 'identity', 'message', 'action']) {
            if (typeof detail[key] === 'string' || typeof detail[key] === 'number') event[key] = String(detail[key]).slice(0, 500);
        }
        mkValidationEvents.push(event);
        if (mkValidationEvents.length > 500) mkValidationEvents.shift();
    }
    try {
        PAGE.__mkValidation = () => ({
            build: MK_VALIDATION_BUILD,
            running: state.running, busy: state.busy, generation: state.generation,
            lessonId: state.lessonId, current: state.taskContext ? { taskId: state.taskContext.taskId || '', taskType: state.taskContext.taskType || '', identity: state.taskContext.identity || '' } : null,
            events: mkValidationEvents.map(event => ({ ...event }))
        });
    } catch { }
    try { PAGE.__mkState = () => ({ running: state.running, stopped: state.stopped, voice: state.voice, busy: state.busy, message: state.message, error: state.error, filled: state.filled, advanced: state.advanced, lessonId: state.lessonId, tasks: tasks.size, completed: state.completed.size, generation: state.generation, acted: [...state.acted.keys()].slice(-25) }); PAGE.__mkTasks = () => [...tasks.values()].map(t => ({ id: t.id, taskType: t.taskType, done: state.completed.has(t.id) })); PAGE.__mkSpeech = () => ({ attempts: [...speechAttempts.entries()].map(([id, a]) => ({ id, ...a })), assessments: [...speechAssessments.entries()] }); PAGE.__mkTaskBody = id => { const task = tasks.get(id); return task ? JSON.stringify(task) : null; }; } catch { }
    function report() {
        window.parent.postMessage({ channel: CHANNEL, kind: 'status', owner: state.owner, revision: state.revision, lessonTargetMs: state.pace?.lessonTargetMs || null, message: state.error || state.message,
            bank: tasks.size, filled: state.filled, advanced: state.advanced, stopped: state.stopped, running: state.running }, TOP);
    }
    function harvest(root) {
        const visited = new WeakSet(), stack = [root];
        let count = 0;
        while (stack.length && count++ < 100000) {
            const value = stack.pop();
            if (!value || typeof value !== 'object' || visited.has(value)) continue;
            visited.add(value);
            if (typeof value.lessonId === 'string' && (value.session || value.eventHistory)) {
                if (state.lessonId && state.lessonId !== value.lessonId) { state.activeVoice?.cleanup(); speechAttempts.clear(); speechAssessments.clear(); tasks.clear(); alreadyCompleted.clear(); state.pace = null; state.completed.clear(); state.acted.clear(); }
                state.lessonId = value.lessonId;
                try { GM_setValue('munizkify-lessonId', state.lessonId); GM_setValue('munizkify-completed', [...state.completed]); } catch { /* perfis sem GM */ }
            }
            const assessment = value.contents?.speakingPractice?.assessment;
            if (value.taskId && assessment?.result) speechAssessments.set(value.taskId, { result: assessment.result, at: Date.now() });
            if (value.taskCompleted?.taskId) alreadyCompleted.add(value.taskCompleted.taskId);
            if (value.tasks && !Array.isArray(value.tasks)) for (const [id, taskState] of Object.entries(value.tasks)) if (taskState?.completed) alreadyCompleted.add(id);
            if (Array.isArray(value.lessonPlan?.content?.steps)) value.lessonPlan.content.steps.forEach((step, index) => { if (step?.id) lessonStepOrder.set(step.id, index + 2); });
            if (value.stepId && Array.isArray(value.tasks)) for (const task of value.tasks) if (task?.id) taskStepIds.set(task.id, value.stepId);
            if (typeof value.id === 'string' && value.taskType && value.task && value.expectedResponse?.contents) tasks.set(value.id, value);
            for (const [key, child] of Object.entries(value)) if (key !== 'expectedResponse' && child && typeof child === 'object') stack.push(child);
        }
        report();
    }
    function lessonURL(url) {
        try { const parsed = new URL(url, location.href); return parsed.origin === 'https://api.study.better.efekta.com' && parsed.pathname.startsWith('/study/lesson/'); }
        catch { return false; }
    }
    // Capture only lesson data. Never store login requests, cookies or tokens.
    function installHooks() {
        const originalFetch = PAGE.fetch;
        if (typeof originalFetch === 'function') PAGE.fetch = function (...args) {
            const result = originalFetch.apply(this, args);
            result.then(response => {
                if (!lessonURL(response.url)) return;
                try { response.clone().json().then(harvest).catch(() => {}); } catch { /* Non-JSON response. */ }
            }, () => {});
            return result;
        };
        const proto = PAGE.XMLHttpRequest.prototype;
        const originalSend = proto.send;
        proto.send = function (...args) {
            this.addEventListener('load', () => {
                if (!lessonURL(this.responseURL)) return;
                try {
                    if (this.responseType === 'json') harvest(this.response);
                    else if (this.responseType === '' || this.responseType === 'text') harvest(JSON.parse(this.responseText));
                } catch { /* Non-JSON response. */ }
            }, { once: true });
            return originalSend.apply(this, args);
        };
    }
    installHooks();

    const CANCELLED = Symbol('cancelled');
    const WAITING = Symbol('waiting');
    function identity(root) {
        if (root.matches('ef-multi-stage-task')) {
            return JSON.stringify([document.querySelector('h1')?.textContent,
                root.querySelector('ef-main-stage ef-prompt h4')?.textContent]);
        }
        if (root.querySelector('ef-sequencing-tap-option-task')) {
            // Selected tiles are also rendered in the ordered list; only the bank is stable.
            return JSON.stringify([root.querySelector('.prompt h4,.prompt h3,.prompt h2')?.textContent,
                root.querySelector('[data-qa="task-count"]')?.textContent,
                tapSequenceItems(root).map(node => node.getAttribute('itemid')).sort()]);
        }
        return JSON.stringify([root.querySelector('.prompt h4,.prompt h3,.prompt h2')?.textContent, root.querySelector('[data-qa="task-count"]')?.textContent, $all('[gapid],[itemid]',root).map(element => element.getAttribute('gapid') || element.getAttribute('itemid')).sort(), $all('ef-multiple-choice-tap-task-response-option [data-qa="markdown-element-container"]',root).map(element => element.textContent).sort()]);
    }
    function guard(generation, root) {
        if (state.generation !== generation || Date.now() - state.lastControl > 5000 || (root && (!root.isConnected || (state.taskContext?.root === root && identity(root) !== state.taskContext.identity)))) throw CANCELLED;
    }
    async function click(element, generation, root) {
        guard(generation, root);
        const deadline = Date.now() + 3000;
        while (!enabled(element) && Date.now() < deadline) { await wait(80); guard(generation, root); }
        if (!enabled(element)) throw new Error('O controle necessário está desabilitado ou não está visível.');
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        element.click(); // Exactly one click; no synthetic click followed by .click().
        await wait(state.turbo ? 140 : 280);
        guard(generation, root);
    }
    async function type(input, value, generation, root) {
        guard(generation, root);
        if (!enabled(input)) throw new Error('Campo indisponível.');
        const win = input.ownerDocument.defaultView;
        input.focus();
        if (input.isContentEditable) {
            input.textContent = String(value);
        } else {
            const proto = input.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, String(value));
        }
        input.dispatchEvent(new win.Event('input', { bubbles: true }));
        input.dispatchEvent(new win.Event('change', { bubbles: true }));
        await wait(80);
        guard(generation, root);
    }
    const bodyOf = task => Object.values(task.task)[0];
    const expectedOf = task => task.expectedResponse.contents;
    const optionText = element => plain(element.querySelector('[data-qa="markdown-element-container"]')?.textContent || element.getAttribute('aria-label') || element.textContent);
    function findOptionButton(buttons, expectedText) {
        const normalizedExpected = plain(expectedText);
        return buttons.find(button => {
            const buttonNormalizedText = plain(button.textContent);
            const ariaLabelNormalized = plain(button.getAttribute('aria-label'));
            return buttonNormalizedText === normalizedExpected ||
                   buttonNormalizedText === normalizedExpected + normalizedExpected ||
                   ariaLabelNormalized === normalizedExpected;
        }) || null;
    }
    function gapItems(task) {
        // Empty "sentence" arrays are truthy; they must not shadow the table rows.
        return (bodyOf(task).sections || []).flatMap(section => section.sentence?.length ? section.sentence : section.table?.rows?.flat() || []).filter(item => item.gapType !== 'none');
    }
    function mkTtsChunks(text) {
        const words = String(text || '').trim().split(/\s+/).filter(Boolean), chunks = [];
        let current = '';
        for (const word of words) {
            if (current && (current.length + word.length + 1 > 160)) { chunks.push(current); current = ''; }
            if (word.length > 160) { if (current) { chunks.push(current); current = ''; } for (let i = 0; i < word.length; i += 160) chunks.push(word.slice(i, i + 160)); }
            else current = current ? current + ' ' + word : word;
        }
        if (current) chunks.push(current);
        return chunks.length ? chunks : [''];
    }
    function mkTtsRequest(url, signal) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest !== 'function') { fetch(url, { signal }).then(r => r.ok ? r.arrayBuffer() : Promise.reject(new Error('TTS HTTP ' + r.status))).then(resolve, reject); return; }
            let request, done = false;
            const finish = (error, value) => { if (done) return; done = true; signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
            const abort = () => { finish(new Error('TTS cancelado')); request?.abort(); };
            signal?.addEventListener('abort', abort, { once: true });
            request = GM_xmlhttpRequest({ method: 'GET', url, anonymous: true, responseType: 'blob', timeout: 20000,
                onload: response => {
                    if (response.status < 200 || response.status >= 300) return finish(new Error('TTS HTTP ' + response.status));
                    const payload = response.response;
                    if (payload && typeof payload.arrayBuffer === 'function') return payload.arrayBuffer().then(buffer => buffer.byteLength > 1000 ? finish(null, buffer) : finish(new Error('TTS vazio'))).catch(error => finish(error));
                    if (payload?.byteLength > 1000) return finish(null, payload);
                    finish(new Error('TTS resposta inválida'));
                },
                onerror: () => finish(new Error('TTS falha de rede')), ontimeout: () => finish(new Error('TTS timeout')), onabort: () => finish(new Error('TTS abortado'))
            });
        });
    }
    async function mkLoadGoogleSpeechBytes(text, generation, root, signal) {
        const chunks = mkTtsChunks(text);
        const own = state.voiceContext?.state === 'running' ? null : new PAGE.AudioContext();
        const context = own || state.voiceContext;
        try {
            const buffers = [];
            for (const chunk of chunks) {
                const url = 'https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=en&ttsspeed=0.5&q=' + encodeURIComponent(chunk);
                const bytes = await mkTtsRequest(url, signal);
                buffers.push(await context.decodeAudioData(new PAGE.Uint8Array(bytes).buffer));
                guard(generation, root);
            }
            const rate = buffers[0].sampleRate, channels = Math.min(2, buffers[0].numberOfChannels || 1);
            const total = buffers.reduce((sum, b) => sum + b.length, 0);
            const merged = context.createBuffer(channels, total, rate);
            for (let c = 0; c < channels; c++) {
                const target = merged.getChannelData(c); let offset = 0;
                for (const buffer of buffers) { target.set(buffer.getChannelData(c), offset); offset += buffer.length; }
            }
            return await mkAudioBufferToWavBlob(merged).arrayBuffer();
        } finally { if (own) own.close().catch(() => {}); }
    }
    // Neural synthesis runs only for multiple-choice/speech in a temporary worker.
    async function prepareChoiceSpeech(text, generation, root, referenceValue = null) {
        if (!PAGE.navigator.mediaDevices?.getUserMedia || !PAGE.AudioContext) throw new Error('O navegador não disponibilizou os recursos de gravação.');
        const referenceController = new PAGE.AbortController();
        let rejectSynthesis, timer, context, stream, source, original, wrapper, consumed = false, closed = false;
        const devices = PAGE.navigator.mediaDevices;
        function cleanup() {
            if (closed) return; closed = true;
            clearTimeout(timer);
            referenceController.abort();
            rejectSynthesis?.(CANCELLED);
            if (wrapper && devices.getUserMedia === wrapper) devices.getUserMedia = original;
            try { source?.stop(); source?.disconnect(); } catch { /* Already stopped. */ }
            stream?.getTracks().forEach(track => track.stop());
            if (context && context !== state.voiceContext && context.state !== 'closed') context.close().catch(() => {});
            if (state.activeVoice?.cleanup === cleanup) state.activeVoice = null;
        }
        state.activeVoice = { cleanup };
        try {
            guard(generation, root);
            const referenceUrl = firstValidReferenceAudio(referenceValue);
            let bytes;
            if (referenceUrl) {
                state.message = 'Carregando o áudio de referência da alternativa.'; report();
                bytes = await loadReferenceAudio(referenceUrl, referenceController.signal);
            } else {
            try {
                state.message = 'Gerando o áudio da alternativa por TTS.'; report();
                bytes = await mkLoadGoogleSpeechBytes(text, generation, root, referenceController.signal);
            } catch (ttsError) {
            state.message = 'TTS indisponível; usando voz neural local.'; report();
            if (!choiceSpeechWorker) {
                choiceSpeechWorkerURL = PAGE.URL.createObjectURL(new PAGE.Blob([CHOICE_SPEECH_ENGINE], { type: 'text/javascript' }));
                choiceSpeechWorker = new PAGE.Worker(choiceSpeechWorkerURL, { type: 'module' });
            }
            const constWorker = choiceSpeechWorker;
            bytes = await new Promise((resolve, reject) => {
                rejectSynthesis = reject;
                timer = setTimeout(() => reject(new Error('Tempo esgotado ao carregar ou sintetizar a voz neural.')), 180000);
                constWorker.onmessage = event => {
                    if (event.data.loading) {
                        state.message = 'Carregando a voz neural (' + event.data.progress + '%). O primeiro uso requer baixar o modelo.'; report();
                    } else if (event.data.generating) {
                        state.message = 'Gerando a voz neural da alternativa correta.'; report();
                    } else if (event.data.error) reject(new Error(event.data.error));
                    else if (Object.prototype.toString.call(event.data.bytes) === '[object ArrayBuffer]') resolve(event.data.bytes);
                    else reject(new Error('O sintetizador não retornou um áudio válido.'));
                };
                constWorker.onerror = () => reject(new Error('Falha ao sintetizar a alternativa.'));
                constWorker.postMessage(text);
            });
            }
            }
            rejectSynthesis = null; clearTimeout(timer);
            guard(generation, root);
            context = state.voiceContext?.state === 'running' ? state.voiceContext : new PAGE.AudioContext();
            const buffer = await context.decodeAudioData(new PAGE.Uint8Array(bytes).buffer);
            guard(generation, root);
            if (!Number.isFinite(buffer.duration) || buffer.duration < 0.2 || buffer.duration > 42) throw new Error('Duração da voz sintetizada incompatível com o gravador.');
            PAGE.__mkReferenceWav = mkAudioBufferToWavBlob(buffer);
            PAGE.__mkReferenceWavDuration = buffer.duration;
            context.resume().catch(() => {});
            const destination = context.createMediaStreamDestination(); stream = destination.stream;
            source = context.createBufferSource(); source.buffer = buffer; source.connect(destination);
            original = devices.getUserMedia;
            wrapper = function (constraints) {
                if (!closed && !consumed && constraints?.audio && !constraints.video) {
                    consumed = true;
                    if (devices.getUserMedia === wrapper) devices.getUserMedia = original;
                    return PAGE.Promise.resolve(stream);
                }
                return original.call(this, constraints);
            };
            devices.getUserMedia = wrapper;
            if (devices.getUserMedia !== wrapper) throw new Error('O navegador não permitiu integrar a voz ao gravador.');
            return { cleanup, duration: buffer.duration, consumed: () => consumed,
                contextTime: () => context.currentTime, contextRunning: () => context.state === 'running',
                start: () => { guard(generation, root); source.start(context.currentTime + 0.15); } };
        } catch (error) { cleanup(); throw error; }
    }

    const CHOICE_SPEECH_ENGINE = "// Kokoro.js 1.2.1 (Apache-2.0). Modelo carregado uma vez e reutilizado entre questões.\nimport { KokoroTTS } from 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/+esm';\nimport { env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/+esm';\nenv.backends.onnx.wasm.numThreads = 1;\nenv.allowLocalModels = false;\nlet tts = null;\nconst originalFetch = self.fetch.bind(self);\nself.fetch = (resource, options) => {\n    const url = typeof resource === 'string' ? resource : resource instanceof URL ? resource.href : resource.url;\n    const prefix = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/';\n    if (url.startsWith(prefix)) return originalFetch(url.replace(prefix,\n        'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231/'), options);\n    return originalFetch(resource, options);\n};\nconst carregar = async () => {\n    if (!tts) {\n        tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {\n            dtype: 'q8', device: 'wasm',\n            progress_callback: progress => {\n                if (progress.status === 'progress') self.postMessage({ loading: true, progress: Math.floor(progress.progress || 0) });\n            },\n        });\n    }\n    return tts;\n};\nself.onmessage = async event => {\n    try {\n        const voz = await carregar();\n        self.postMessage({ generating: true });\n        const audio = await voz.generate(event.data, { voice: 'af_heart', speed: 1 });\n        const bytes = audio.toWav();\n        self.postMessage({ bytes }, [bytes]);\n    } catch { self.postMessage({ error: 'Falha ao carregar ou gerar a voz neural. Verifique a conex\u00e3o e tente novamente.' }); }\n};\n";
    async function mkLoadKokoroSpeechBytes(text, generation, root, signal) {
        if (!choiceSpeechWorker) {
            choiceSpeechWorkerURL = PAGE.URL.createObjectURL(new PAGE.Blob([CHOICE_SPEECH_ENGINE], { type: 'text/javascript' }));
            choiceSpeechWorker = new PAGE.Worker(choiceSpeechWorkerURL, { type: 'module' });
        }
        const worker = choiceSpeechWorker;
        return new Promise((resolve, reject) => {
            let done = false;
            const finish = (error, value) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); error ? reject(error) : resolve(value); };
            const onAbort = () => finish(CANCELLED);
            const timer = setTimeout(() => finish(new Error('Tempo esgotado ao carregar ou sintetizar a voz Kokoro.')), 180000);
            signal?.addEventListener('abort', onAbort, { once: true });
            worker.onmessage = event => {
                if (event.data.loading) { state.message = 'Plano B Kokoro: carregando a voz (' + event.data.progress + '%).'; report(); }
                else if (event.data.generating) { state.message = 'Plano B Kokoro: gerando a frase que falhou.'; report(); }
                else if (event.data.error) finish(new Error(event.data.error));
                else if (Object.prototype.toString.call(event.data.bytes) === '[object ArrayBuffer]') finish(null, event.data.bytes);
                else finish(new Error('Kokoro não retornou um áudio válido.'));
            };
            worker.onerror = () => finish(new Error('Falha ao sintetizar com Kokoro.'));
            worker.postMessage(text);
        });
    }
    function choiceSpeechOptions(root) {
        return $all('ef-multiple-choice-speech-task-response-option[optionid]', root);
    }
    function choiceSpeechMatches(task, root) {
        const body = bodyOf(task);
        if (task.taskType !== 'multiple-choice' || body.interactionType !== 'speech' ||
            !root.querySelector('ef-multiple-choice-speech-task')) return false;
        const nodes = choiceSpeechOptions(root), options = body.responseOptions || [];
        if (!nodes.length || nodes.length !== options.length) return false;
        const ids = nodes.map(node => node.getAttribute('optionid'));
        return new Set(ids).size === ids.length && options.every(option => {
            const node = nodes.find(node => node.getAttribute('optionid') === option.id);
            return node && plain(node.querySelector('label.content')?.textContent) === textOf(option.content);
        });
    }
    async function mkPrepareSpeechReferenceData(task, generation, root) {
        const cached = mkSpeechReferenceCache.get(task.id);
        if (cached) return cached;
        const body = bodyOf(task), referenceUrl = firstValidReferenceAudio(body);
        const answers = expectedOf(task).multipleChoice?.contents;
        const correctOption = body.responseOptions?.find(option => answers?.[option.id]?.userInput === 'selected');
        const text = typeof body.targetText === 'string' ? body.targetText : textOf(correctOption?.content || body.targetText);
        const controller = new PAGE.AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        let wav;
        try {
            if (mkSpeechFallbackTasks.has(task.id)) {
                if (!text) throw new Error('A frase da questão não foi encontrada no payload para Kokoro.');
                state.message = 'Plano B Kokoro somente nesta frase.'; report();
                mkValidationEvent('speech', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: 'B:kokoro' });
                const bytes = await mkLoadKokoroSpeechBytes(text, generation, root, controller.signal);
                wav = new PAGE.Blob([bytes], { type: 'audio/wav' });
            } else if (referenceUrl) {
                mkValidationEvent('speech', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: 'A:native-reference' });
                const encoded = await loadReferenceAudio(referenceUrl, controller.signal);
                const own = state.voiceContext?.state === 'running' ? null : new PAGE.AudioContext();
                const context = own || state.voiceContext;
                try {
                    const buffer = await context.decodeAudioData(new PAGE.Uint8Array(encoded).buffer);
                    wav = mkAudioBufferToWavBlob(buffer);
                } finally { if (own) own.close().catch(() => {}); }
            } else {
                if (!text) throw new Error('A frase da questão não foi encontrada no payload.');
                mkValidationEvent('speech', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: 'B:google-speech' });
                const bytes = await mkLoadGoogleSpeechBytes(text, generation, root, controller.signal);
                wav = new PAGE.Blob([bytes], { type: 'audio/wav' });
            }
            if (!wav) throw new Error('Não foi possível preparar o áudio da questão.');
            const data = await new Promise((resolve, reject) => {
                const reader = new PAGE.FileReader();
                reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
                reader.onerror = () => reject(new Error('Falha ao codificar o áudio da questão.'));
                reader.readAsDataURL(wav);
            });
            if (!data) throw new Error('O áudio preparado ficou vazio.');
            const entry = { data, text: String(text || ''), url: referenceUrl || '' };
            mkSpeechReferenceCache.set(task.id, entry);
            return entry;
        } finally { clearTimeout(timer); controller.abort(); }
    }
    async function submitNativeSpeech(task, root, generation) {
        const previousRetries = speechAttempts.get(task.id)?.retries || 0;
        const recorders = Array.from(PAGE.document.querySelectorAll('ef-audio-recorder'));
        const recorder = recorders.find(element => element.getClientRects().length);
        const zone = recorder?.__zone_symbol__onAudioRecordedfalse;
        const zoneTask = Array.isArray(zone) ? zone[0] : zone;
        if (typeof zoneTask?.callback !== 'function') throw new Error('O evento nativo de resposta de voz não está disponível.');
        await mkPrepareSpeechReferenceData(task, generation, root);
        zoneTask.callback.call(recorder, crypto.randomUUID());
        // O texto muda para feedback de pronúncia após a avaliação; não cancelar por identity antiga.
        state.taskContext = null;
        speechAttempts.set(task.id, { started: Date.now(), checked: false, native: true, retries: previousRetries });
        state.message = 'Enviando o áudio da referência pelo fluxo nativo.'; report();
        try {
            await until(() => recorderState(root) === 'correct' || activityNextButton(root), 20000, generation, root, 'A avaliação nativa da fala não retornou.');
        } catch (error) {
            const rejected = speechAssessments.get(task.id)?.result === 'incorrect' || recorderState(root) === 'incorrect';
            if ((!rejected && error === CANCELLED) || mkSpeechFallbackTasks.has(task.id)) throw error;
            const retries = previousRetries + 1;
            mkSpeechFallbackTasks.add(task.id);
            mkSpeechReferenceCache.delete(task.id);
            speechAttempts.delete(task.id);
            state.error = '';
            if (retries >= 2) return speakingRejected({ retries: 2 }, task, root, generation, 'Kokoro');
            state.message = 'Plano A não passou; usando Kokoro somente nesta frase.'; report();
            return false;
        }
        mkSpeechFallbackTasks.delete(task.id);
        return true;
    }
    async function multipleChoiceSpeech(task, root, generation) {
        if (!choiceSpeechMatches(task, root)) throw new Error('As alternativas de fala mudaram. Nenhuma resposta enviada.');
        const body = bodyOf(task), answers = expectedOf(task).multipleChoice?.contents;
        const selected = body.responseOptions.filter(option => answers?.[option.id]?.userInput === 'selected');
        if (!answers || body.allowMultipleSelect || selected.length !== 1 ||
            body.responseOptions.some(option => !['selected', 'not-selected'].includes(answers[option.id]?.userInput))) {
            throw new Error('Gabarito ambíguo para a questão de alternativas faladas.');
        }
        const correct = choiceSpeechOptions(root).find(node => node.getAttribute('optionid') === selected[0].id);
        const controls = root.querySelector('ef-multiple-choice-speech-task .speech-action-control');
        const phase = ['ready_to_record', 'recording', 'waiting_for_assessment', 'correct', 'incorrect', 'neutral', 'error', 'retry']
            .find(value => controls?.classList.contains(value)) || '';
        // O estado correct do próprio player é a confirmação da avaliação; não exigir classes visuais extras.
        if (phase === 'correct') { state.taskContext = null; speechRetries.delete(task.id); speechAttempts.delete(task.id); return true; }
        if (state.voice && PAGE.__mkNativeSpeech !== false) {
            if (!correct) throw new Error('A alternativa correta não foi encontrada na tela.');
            await click(correct.querySelector('button,[role="button"]') || correct, generation, root);
            return submitNativeSpeech(task, root, generation);
        }
        if (phase === 'retry') {
            const tries = (speechRetries.get(task.id) || 0) + 1;
            speechRetries.set(task.id, tries);
            speechAttempts.delete(task.id);
            state.message = 'O player rejeitou a gravação; preparando nova tentativa (' + tries + ').'; report();
            // Em retry o próprio botão inicia a nova gravação; segue para preparar o áudio antes de clicar.
        }
        if (['incorrect', 'error'].includes(phase)) {
            speechAttempts.delete(task.id);
            const reset = root.querySelector('ef-multiple-choice-speech-task [data-qa="audio-record-or-play"].no-pointer');
            if (enabled(reset)) {
                await click(reset, generation, root);
                state.message = 'Gravação rejeitada; rearmando o gravador para nova tentativa.'; report();
                return false;
            }
            // Alguns renders não usam no-pointer: o próprio botão aceita nova gravação após preparar o áudio.
        }
        let attempt = speechAttempts.get(task.id);
        if (!attempt && ['recording', 'waiting_for_assessment', 'neutral'].includes(phase)) {
            attempt = { started: Date.now(), waited: 0, checked: false };
            speechAttempts.set(task.id, attempt);
        }
        if (attempt) {
            const check = $all('[data-qa="activity-controls"] button.check-task-button').find(enabled);
            if (check && !attempt?.checked) {
                const progress = attempt || { started: Date.now(), waited: 0 };
                progress.checked = true; speechAttempts.set(task.id, progress);
                await click(check, generation, root);
            }
            if (attempt) {
                const now = Date.now();
                attempt.waited += Math.min(now - (attempt.lastPoll || now), 1000);
                attempt.lastPoll = now;
                const maxRecording = Math.min(60000, ((attempt.duration || 8) + 8) * 1000);
                if (phase === 'recording' && attempt.waited > maxRecording) {
                    const stop = root.querySelector('ef-multiple-choice-speech-task [data-qa="audio-record-or-play"]');
                    if (enabled(stop)) await click(stop, generation, root);
                    speechAttempts.delete(task.id);
                    state.message = 'Gravação excedeu o tempo limite; recomeçando automaticamente.'; report();
                    return false;
                }
                if (attempt.waited > 300000) {
                    speechAttempts.delete(task.id);
                    state.message = 'Avaliação não retornou; tentando gravar novamente.'; report();
                    return false;
                }
            }
            state.message = 'Aguardando a avaliação real da alternativa falada.'; report(); return false;
        }
        if (!state.voice) throw new Error('Ative a fala automática no painel para gravar esta alternativa.');
        // A alternativa falada também pode ser gravada com a aba em segundo plano.
        const record = root.querySelector('ef-multiple-choice-speech-task [data-qa="audio-record-or-play"]');
        if (!enabled(record) || record.classList.contains('greyed-out')) {
            if (await playMedia(root, generation)) return false;
            throw new Error('O gravador da alternativa não está disponível.');
        }
        if (!['ready_to_record', 'retry', 'incorrect', 'error'].includes(phase)) throw new Error('O gravador da alternativa não está pronto.');
        const answerText = correct.querySelector('label.content')?.textContent?.trim();
        if (!answerText) throw new Error('Texto da alternativa correta ausente.');
        const prepared = await prepareChoiceSpeech(answerText, generation, root, selected[0].content);
        const progress = { started: Date.now(), waited: 0, checked: false, duration: prepared.duration };
        speechAttempts.set(task.id, progress);
        const recording = () => root.querySelector('ef-multiple-choice-speech-task .speech-action-control')?.classList.contains('recording');
        try {
            // O estímulo precisa ser reproduzido antes do player aceitar a gravação.
            await playStimulusForRecording(root, generation);
            await wait(300);
            await click(record, generation, root);
            await until(() => prepared.consumed() && recording(), 10000, generation, root, 'O gravador não iniciou a captura da voz sintetizada.');
            state.message = 'Enviando a alternativa completa para avaliação.'; report();
            await wait(1200);
            root.querySelector('ef-multiple-choice-speech-task [data-qa="audio-record-or-play"]')?.click();
            await until(() => !recording(), 8000, generation, root, 'O player não encerrou a gravação da alternativa.');
        } catch (error) {
            speechAttempts.delete(task.id);
            throw error;
        } finally { prepared.cleanup(); }
        state.message = 'Alternativa gravada; aguardando avaliação real.'; report(); return false;
    }

    function taskMatches(task, root) {
        if (choiceSpeechMatches(task, root)) return true;
        const type = task.taskType, body = bodyOf(task);
        const speaking = speakingRoot(root);
        if (type === 'speaking-practice' && speaking) {
            // Após o acerto, o DOM troca a frase por "Pronunciation: Good" e feedback; o estado já é a confirmação.
            if (recorderState(root) === 'correct' || activityNextButton(root)) return true;
            const targetNode = speaking.querySelector([
                '.target',
                '[data-qa="target-text"]',
                '[class*="target-text"]',
                '[class*="prompt"]'
            ].join(','));
            const words = $all('.target .word', speaking).map(element => element.textContent).join(' ');
            const target = norm(words || targetNode?.textContent || speaking.textContent || '');
            // O audio player cola o nome do botao (ex: "Reproduzir áudio") antes do texto da frase.
            const alvoLimpo = String(target).replace(/^\s*(reproduzir|play|ouvir)\s+(audio|áudio)\s+/, '');
            const expected = norm(textOf(body.targetText));
            if (expected.length < 2 || alvoLimpo.length < 2) return false;
            // Palavras curtas (rock, pop, jazz, punk, folk) só contam como palavras inteiras;
            // frases maiores continuam com a correspondência por inclusão usada antes.
            const casa = expected.length < 5
                ? new RegExp('(^|[^a-z0-9])' + expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=[^a-z0-9]|$)', 'i').test(alvoLimpo)
                : alvoLimpo.includes(expected);
            if (casa) mkValidationRoutes.set(task.id, expected.length < 5 ? 'B:short-target' : 'A:target-text');
            if (!casa) console.warn('[Munizkify] speaking: alvo="' + alvoLimpo.slice(0, 90) + '" | esperado="' + expected.slice(0, 90) + '"');
            return casa;
        }
        // Preserve <br> separators so DOM and payload prompts normalize identically.
        const promptForMatch = value => plain(value).replace(/\*/g, '');
        const prompt = promptForMatch((root.querySelector('.prompt h4,.prompt h3,.prompt h2') || root.querySelector('.prompt'))?.innerHTML || '');
        if (type !== 'speaking-practice' && promptForMatch(task.prompt) && prompt !== promptForMatch(task.prompt)) return false;
        if (type === 'multiple-choice') {
            const buttons = $all('ef-multiple-choice-tap-task-response-option button', root);
            if (buttons.length !== body.responseOptions?.length || !buttons.length) return false;
            // Listening tasks repeat the same prompt and option texts; the on-screen
            // option ids are the only stable way to tell two of them apart.
            const optionNodes = $all('ef-multiple-choice-tap-task-response-option[optionid]', root);
            if (optionNodes.length) {
                // Método A: quando o HTML expõe optionid, ele decide qual tarefa repetida é esta.
                // Não misturar outras tarefas com o mesmo prompt e gabaritos diferentes.
                const nodeIds = new Set(optionNodes.map(node => node.getAttribute('optionid')));
                const matched = optionNodes.length === body.responseOptions.length && body.responseOptions.every(option => nodeIds.has(option.id));
                if (matched) mkValidationRoutes.set(task.id, 'A:optionid');
                return matched;
            }
            // Método B: HTML antigo sem optionid usa correspondência por texto.
            // Opções de imagem não têm texto: somente o optionid pode distinguir tarefas com o mesmo prompt.
            if (body.responseOptions.some(option => !textOf(option.content))) return false;
            // Fallback to text matching if IDs don't perfectly align or are absent.
            const matched = body.responseOptions.every(option => {
                const expected = textOf(option.content);
                const matchedButton = findOptionButton(buttons, expected);
                return Boolean(matchedButton);
            });
            if (matched) mkValidationRoutes.set(task.id, 'B:text');
            return matched;
        }
        if (type === 'gapfill') {
            const gaps = $all('ef-gapfill-item[gapid]', root);
            return gaps.length > 0 && gaps.length === gapItems(task).length && gaps.every(gap => Object.hasOwn(expectedOf(task).gapfill || {}, gap.getAttribute('gapid')));
        }
        if (type === 'matching') {
            const nodes = $all('ef-matching-option[itemid]', root);
            const ids = [...body.targets, ...body.options].map(option => option.id);
            return nodes.length === ids.length && nodes.length > 0 && nodes.every(node => ids.includes(node.getAttribute('itemid')));
        }
        if (type === 'language-focus' && root.querySelector('ef-language-focus-task')) {
            const headings = [body.title, ...(body.sections || []).map(section => section.title)].map(plain).filter(Boolean);
            const rendered = plain(root.textContent);
            const phrases = (body.sections || []).flatMap(section => section.body?.list?.items || []).map(item => plain(item.targetPhrase)).filter(Boolean);
            const shown = $all('.target-phrase', root).map(element => plain(element.textContent));
            if (!headings.length && !phrases.length) return false;
            if (headings.length > 0 && headings.every(heading => rendered.includes(heading))) {
                mkValidationRoutes.set(task.id, 'A:heading');
                return true;
            }
            // Lista vazia não prova que esta seja a mesma atividade; evita falso positivo.
            if (!phrases.length || phrases.length !== shown.length) return false;
            const matched = phrases.every((phrase, index) => phrase === shown[index]);
            if (matched) mkValidationRoutes.set(task.id, 'B:phrases');
            return matched;
        }
        if (type === 'flashcards' && root.querySelector('ef-flashcards-task')) {
            const expectedCards = body.flashcards || [], words = expectedCards.map(card => plain(card.targetWord || card.translation || '')).filter(Boolean);
            if (!expectedCards.length || words.length !== expectedCards.length) return false;
            const flips = $all('.flip-card-inner', root);
            if (flips.length === expectedCards.length && words.every(word => flips.some(flip => plain(flip.textContent).includes(word)))) {
                mkValidationRoutes.set(task.id, 'A:flashcard-dom');
                return true;
            }
            // Método B: HTML alternativo/legado usa os hosts EF-FLASHCARD e o texto completo.
            const hosts = $all('ef-flashcard', root);
            if (hosts.length === expectedCards.length && words.every(word => hosts.some(host => plain(host.textContent).includes(word)))) {
                mkValidationRoutes.set(task.id, 'B:flashcard-text');
                return true;
            }
            return false;
        }
        if (type === 'sequencing' && body.variation === 'assign-index') {
            const nodes = $all('ef-sequencing-assign-index-item[itemid]', root), expected = expectedOf(task).sequencing || {};
            return nodes.length > 0 && nodes.length === body.items.length && nodes.every(node => {
                const id = node.getAttribute('itemid');
                return body.items.some(item => item.id === id) && Number.isInteger(expected[id]?.userInput);
            });
        }
        if (type === 'sequencing' && body.variation === 'tap-option') return tapSequenceMatches(task, root);
        if (type === 'sequencing' && body.variation === 'sort-column') {
            const nodes = $all('ef-sequencing-sort-column-item[itemid]', root);
            return nodes.length === body.items.length && nodes.length > 0 && nodes.every(node => body.items.some(item => item.id === node.getAttribute('itemid')));
        }
        if (type === 'categorisation') {
            const targets = $all('ef-categorisation-task-item[targetid]', root);
            return targets.length === body.targets.length && targets.length > 0 && targets.every(node => body.targets.some(item => item.id === node.getAttribute('targetid')));
        }
        return false;
    }
    function findTask(root) {
        const candidates = [...tasks.values()].filter(task => taskMatches(task, root));
        try { PAGE.__mkFindTaskDebug = () => ({ candidates: candidates.map(task => ({ id: task.id, type: task.taskType })) }); } catch { }
        if (candidates.length === 1) return candidates[0];
        // Múltiplas speaking-tarefas com o mesmo alvo no banco: trata como uma única ocasião.
        if (candidates.length > 1 && candidates.every(task => task.taskType === 'speaking-practice')) {
            const chaves = candidates.map(task => norm(textOf(bodyOf(task).targetText)));
            if (new Set(chaves).size === 1) return candidates[0];
        }
        return null;
    }
    async function multipleChoice(task, root, generation) {
        if (bodyOf(task).interactionType === 'speech' && root.querySelector('ef-multiple-choice-speech-task')) return multipleChoiceSpeech(task, root, generation);
        const body = bodyOf(task), answers = expectedOf(task).multipleChoice?.contents;
        if (!answers) throw new Error('Gabarito de múltipla escolha ausente.');
        const buttons = () => $all('ef-multiple-choice-tap-task-response-option button', root);
        const selected = body.responseOptions.filter(option => answers[option.id]?.userInput === 'selected');
        if (!selected.length || (!body.allowMultipleSelect && selected.length !== 1)) throw new Error('Gabarito ambíguo.');
        const locked = buttons().some(button => button.disabled && button.classList.contains('not-assessed'));
        if (locked && await playMedia(root, generation)) return false;
        const optionNodes = $all('ef-multiple-choice-tap-task-response-option[optionid]', root);
        const buttonsMap = new Map(); // option.id -> corresponding DOM button (filho do node)
        for (const node of optionNodes) {
            const btn = $one('button', node);
            if (btn) buttonsMap.set(node.getAttribute('optionid'), btn);
        }
        const planned = body.responseOptions.map(option => ({
            option,
            button: buttonsMap.get(option.id) || findOptionButton(buttons(), textOf(option.content)),
            wanted: answers[option.id]?.userInput
        }));
        if (planned.some(item => !item.button || !['selected', 'not-selected'].includes(item.wanted))) throw new Error('Alternativas não correspondem ao gabarito.');
        for (const item of planned) {
            guard(generation, root);
            const checked = item.button.getAttribute('aria-checked') === 'true';
            if (item.button.classList.contains('correct') || (item.button.disabled && item.button.classList.contains('incorrect'))) continue;
            if (item.wanted === 'selected' && !checked) await click(item.button, generation, root);
            else if (body.allowMultipleSelect && item.wanted === 'not-selected' && checked) await click(item.button, generation, root);
        }
        return planned.every(item => item.wanted === 'selected' ? item.button.getAttribute('aria-checked') === 'true' : item.button.getAttribute('aria-checked') !== 'true' || (item.button.disabled && item.button.classList.contains('incorrect')));
    }
    async function gapfill(task, root, generation) {
        const items = gapItems(task), answers = expectedOf(task).gapfill;
        if (!answers || items.some(item => typeof answers[item.id]?.userInput !== 'string')) throw new Error('Gabarito de lacunas incompleto.');
        for (let index = 0; index < items.length; index++) {
            const item = items[index], gap = $all('ef-gapfill-item', root).find(element => element.getAttribute('gapid') === item.id);
            const answer = answers[item.id].userInput.split(' | ')[0].trim();
            if (!gap) throw new Error('Lacuna não encontrada.');
            if (gap.classList.contains('correct')) continue;
            if (item.gapType === 'text') {
                await click(gap, generation, root);
                const input = $all('input', gap).find(visible);
                if (!input) throw new Error('Campo da lacuna não encontrado.');
                await type(input, answer, generation, root);
                input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
                await wait(250);
            } else if (item.gapType === 'selection') {
                if (!gap.classList.contains('selected')) await click(gap.querySelector('.selection-gap-button') || gap, generation, root);
                if (gap.classList.contains('selected') && !gap.classList.contains('correct')) {
                    try { await until(() => gap.classList.contains('correct') || gap.classList.contains('incorrect'), 3000, generation, root, 'avaliação da lacuna pendente'); } catch (e) { if (e === CANCELLED) throw e; }
                    if (gap.classList.contains('correct')) continue;
                }
                await wait(350); guard(generation, root);
                const options = $all('.cdk-overlay-container .drawer-option[role="button"], ef-options-drawer .drawer-option').filter(enabled);
                // Gap answers are text values; repeated word-bank tiles are interchangeable.
                // Keep strict uniqueness for question matching and multiple-choice options.
                const target = options.find(option => {
                    const actual = optionText(option).replace(/\\([$€£¥])/g, '$1'), expected = plain(answer).replace(/\\([$€£¥])/g, '$1');
                    // Alguns drawers repetem o rótulo no texto acessível: aceita simples e duplicado.
                    return actual === expected || actual === expected + ' ' + expected;
                });
                if (!target) throw new Error('Nenhuma opção disponível corresponde à resposta desta lacuna.');
                await click(target, generation, root);
            } else throw new Error(`Tipo de lacuna não suportado: ${item.gapType}`);
            await wait(350); guard(generation, root);
        }
        const gaps = () => $all('ef-gapfill-item', root);
        if (gaps().some(gap => gap.classList.contains('incorrect'))) throw new Error('O player marcou uma lacuna como incorreta. Automação pausada.');
        if (gaps().every(gap => gap.classList.contains('correct'))) return true;
        try { await until(() => gaps().some(gap => gap.classList.contains('incorrect')) || gaps().every(gap => gap.classList.contains('correct')), 2500, generation, root, 'marcação pendente'); } catch (e) { if (e === CANCELLED) throw e; }
        if (gaps().some(gap => gap.classList.contains('incorrect'))) throw new Error('O player marcou uma lacuna como incorreta. Automação pausada.');
        return gaps().every(gap => {
            const input = gap.querySelector('input');
            return input ? input.value.trim().length > 0 : gap.classList.contains('filled') || gap.classList.contains('selected');
        });
    }
    async function matching(task, root, generation) {
        const body = bodyOf(task), expected = expectedOf(task).matching;
        for (const target of body.targets) {
            const partner = body.options.find(option => option.id === expected?.[target.id]?.userInput);
            if (!partner) throw new Error('Par ausente no gabarito.');
            const nodes = $all('ef-matching-option', root);
            const left = nodes.find(node => node.getAttribute('itemid') === target.id);
            const right = nodes.find(node => node.getAttribute('itemid') === partner.id);
            if (!left || !right) throw new Error('Par ausente na tela.');
            if (left.querySelector('.correct')) continue;
            if (!left.querySelector('.selected')) await click(left.querySelector('[role="button"]'), generation, root);
            if (!right.querySelector('.selected')) await click(right.querySelector('[role="button"]'), generation, root);
        }
        await wait(400); guard(generation, root);
        const nodes = () => $all('ef-matching-option', root);
        if (nodes().every(node => node.querySelector('.correct'))) return true;
        if (nodes().some(node => node.querySelector('.incorrect'))) throw new Error('O player rejeitou uma combinação. Automação pausada.');
        try { await until(() => nodes().some(n => n.querySelector('.incorrect')) || nodes().every(n => n.querySelector('.correct')), 2500, generation, root, 'marcação pendente'); } catch (e) { if (e === CANCELLED) throw e; }
        if (nodes().some(node => node.querySelector('.incorrect'))) throw new Error('O player rejeitou uma combinação. Automação pausada.');
        return nodes().every(node => node.querySelector('.correct') || node.querySelector('.selected'));
    }
    async function playStimulusForRecording(root, generation) {
        const selector = 'ef-stimulus-audio button, .target ef-media-short-audio-player button';
        const play = $all(selector, root).find(button => enabled(button) && /play|reproduzir/i.test(button.getAttribute('aria-label') || ''));
        if (!play) return;
        await click(play, generation, root);
        await until(() => $all(selector, root).every(button => !/pausar|pause/i.test(button.getAttribute('aria-label') || '')), 15000, generation, root, 'O estímulo não terminou de tocar.');
    }
    async function playMedia(root, generation) {
        // Vídeo/dicionário com Next liberado não precisa esperar a reprodução terminar.
        // Se a resposta ainda for obrigatória, o Next permanece desabilitado e o fluxo continua aguardando.
        if (activityNextButton(root)) return false;
        const video = document.querySelector('video');
        if (video && video.duration > 0 && video.paused && video.currentTime < 3) {
            const videoPlayButtons = $all('[data-qa="media-playback-control"], ef-media-video button').filter(enabled);
            let playButton = videoPlayButtons.find(el => /video/i.test(el.getAttribute('aria-label') || ''));
            if (!playButton) playButton = videoPlayButtons.find(el => el.querySelector('ef-svg-play'));

            if (playButton) {
                const marker = 'vid|' + video.duration;
                state.mediaAttempts = state.mediaAttempts || new Map();
                const hit = state.mediaAttempts.get(marker), now = Date.now();

                if (video.paused === false) { // Already playing
                    state.message = 'Aguardando a reprodução do vídeo da introdução.';
                    return true;
                }
                if (video.ended || video.currentTime > video.duration - 3) { // Video finished or almost finished
                    state.mediaAttempts.delete(marker);
                    return false;
                }
                if (hit && now - hit.at < 15000) { state.message = 'Aguardando a reprodução do vídeo da introdução.'; return true; }

                state.mediaAttempts.set(marker, { at: now, tries: (hit ? hit.tries + 1 : 1) });
                await click(playButton, generation, document.body);
                state.message = 'Reproduzindo o vídeo da introdução.';
                return true;
            }
        }
        const buttons = $all('[data-qa="media-playback-control"], ef-stimulus-audio button, ef-speaking-practice-task .target ef-media-short-audio-player button', root).filter(enabled);
        if (buttons.some(button => /pausar|pause/i.test(button.getAttribute('aria-label') || '') || button.querySelector('ef-svg-pause'))) {
            if (activityNextButton(root)) return false;
            state.message = 'Aguardando a reprodução do áudio/vídeo.'; return true;
        }
        const button = buttons.find(element => element.querySelector('ef-svg-play') || /^(reproduzir|play)/i.test(element.getAttribute('aria-label') || ''));
        if (!button) return false;
        const marker = (document.querySelector('h1')?.textContent || '') + '|' + identity(root);
        state.mediaAttempts = state.mediaAttempts || new Map();
        const hit = state.mediaAttempts.get(marker), now = Date.now();
        if (hit && now - hit.at < 15000) { state.message = 'Aguardando o áudio liberar a questão.'; return true; }
        if (hit && hit.tries >= 1) {
            // Áudio não libera mesmo reproduzido: a saída é rolar até o fim e avançar para a próxima.
            if (await scrollAdvance(root, generation)) { state.mediaAttempts.delete(marker); state.message = 'Áudio não liberou; avançando para a próxima questão.'; return true; }
            throw new Error('O áudio não liberou esta questão. Tente clicar em reproduzir manualmente.');
        }
        state.mediaAttempts.set(marker, { at: now, tries: (hit ? hit.tries + 1 : 1) });
        await click(button, generation, root);
        state.message = 'Reproduzindo o áudio/vídeo pelo player.';
        return true;
    }
    function scrollAllDown(root) {
        // O player rola num container interno (não é document.scrollingElement): rola TODOS os
        // ancestrais do root (inclui shadow hosts) + o documento até o fim, para revelar botões abaixo da dobra.
        try { const se = document.scrollingElement; if (se) se.scrollTop = se.scrollHeight; } catch { }
        let node = root;
        let hops = 0;
        while (node && node !== document && hops++ < 60) {
            try { if (node.scrollHeight > node.clientHeight + 4) node.scrollTop = node.scrollHeight; } catch { }
            const rn = node.getRootNode && node.getRootNode();
            node = node.parentElement || (rn && rn.host) || null;
        }
        try { root?.scrollIntoView?.({ block: 'end' }); } catch { }
    }
    async function scrollAdvance(root, generation) {
        // Parte dos botões de avanço fica abaixo da dobra: rola tudo para o fim antes de clicar.
        scrollAllDown(root);
        await wait(250);
        const textOk = el => enabled(el) && /pr[oó]xim|next|continuar|avan[cç]ar/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || ''));
        // Método A: HTML atual, usando o seletor específico do Next.
        const selectorA = '[data-qa="activity-controls"] button.next-task-button, button.next-task-button';
        // Método B: HTML antigo/alternativo, com rótulo equivalente em outros elementos.
        const selectorB = '[data-qa="activity-controls"] button, button, [role="button"]';
        let route = 'A:next-selector';
        let next = (root ? $all(selectorA, root).find(textOk) : null) || $all(selectorA).find(textOk);
        if (!next) {
            route = 'B:next-legacy';
            next = (root ? $all(selectorB, root).find(textOk) : null) || $all(selectorB).find(el => {
                if (!textOk(el)) return false;
                if (root && root.contains(el)) return false;
                if (/voltar|sair|fechar|exit|menu|op|mapa|instru|previous|back/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || ''))) return false;
                return true;
            });
        }
        if (!next) {
            route = 'B:next-retry';
            // Último recurso: o "Próximo" existe mas o player o deixa desabilitado às vezes até a rolagem
            // efetiva (IntersectionObserver). Rola mais uma vez, espera e tenta clicar mesmo assim.
            scrollAllDown(root);
            await wait(600);
            next = $all('[data-qa="activity-controls"] button, button.next-task-button, button, [role="button"]').find(el => {
                if (!enabled(el)) return false;
            if (!/pr[oó]xim|next|continuar|avan[cç]ar/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || ''))) return false;
                if (/voltar|sair|fechar|exit|menu|op|mapa|instru/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || ''))) return false;
                return true;
            });
        }
        if (!next) return false;
        mkValidationEvent('next', { identity: identity(root), route });
        // O gate do click() rejeita botões desabilitados/aria-disabled: neste último recurso cai pro clique nativo.
        try { await click(next, generation); } catch { try { next.click(); } catch { } }
        state.advanced++;
        return true;
    }
    async function forceLanguageFocusNext(root, generation, taskId = '') {
        const key = 'lf-force|' + taskId + '|' + identity(root);
        const hit = state.acted.get(key);
        if (hit && Date.now() - hit.at < 5000) return false;
        scrollAllDown(root);
        // Dá tempo para o IntersectionObserver/player processar o fim da página antes de liberar o avanço.
        await wait(1500);
        // Em telas de revisão o player às vezes deixa uma submission-overlay presa e o Next desabilitado.
        // O botão da área de controles é o avanço válido dessa tela, independentemente do rótulo.
        document.querySelectorAll('.submission-overlay').forEach(overlay => {
            overlay.style.pointerEvents = 'none';
            overlay.style.display = 'none';
        });
        const reject = /skip|voltar|previous|back|fechar|close|sair|exit|instru|help|ajuda|calculator|record|gravar|play audio|reproduzir/i;
        const pick = scope => $all('[data-qa="activity-controls"] button, button.next-task-button, button.check-task-button', scope)
            .find(el => visible(el) && !reject.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '') + ' ' + String(el.className || '')));
        const next = pick(root) || pick(document);
        if (!next) return false;
        state.acted.set(key, { at: Date.now(), tries: (hit?.tries || 0) + 1 });
        next.disabled = false;
        next.setAttribute('aria-disabled', 'false');
        next.classList.remove('mat-mdc-button-disabled', 'mdc-button--disabled');
        // O preenchimento altera a identidade do DOM; não cancelar o Next já habilitado pelo guard.
        mkValidationEvent('next', { taskId, identity: identity(root), route: 'B:language-focus-next' });
        next.click();
        state.advanced++;
        state.message = 'Avançando após rolar a tela.';
        return true;
    }
    function languageFocusMediaItems(task) {
        const mediaState = expectedOf(task).languageFocus?.mediaState || {};
        const items = (bodyOf(task).sections || []).flatMap(section => section.body?.list?.items || []);
        return items.filter(item => item.targetPhraseAudio?.id && mediaState[item.targetPhraseAudio.id])
            .map(item => ({ id: item.targetPhraseAudio.id, phrase: item.targetPhrase || item.phrase || '' }));
    }
    async function languageFocus(task, root, generation) {
        const required = languageFocusMediaItems(task);
        if (required.length) {
            // Método A: este HTML exige mediaState=played para cada áudio e contentSeen.
            // Reproduz um por vez, sem exigir clique/scroll manual, e então tenta o Next A/B.
            scrollAllDown(root);
            const buttons = $all('button.audio-btn', root);
            for (let index = 0; index < required.length; index++) {
                const item = required[index], key = `lf-audio|${task.id}|${item.id}`;
                if (state.acted.has(key)) continue;
                const target = plain(item.phrase).replace(/\*/g, '');
                const button = buttons.find(candidate => plain(candidate.getAttribute('aria-label') || candidate.textContent).replace(/\*/g, '').includes(target)) || buttons[index];
                if (!button) {
                    state.message = `Áudio ${index + 1}/${required.length} não encontrado; tentando novamente.`;
                    report();
                    return false;
                }
                await click(button, generation, root);
                mkValidationEvent('media', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: 'A:language-focus-audio', action: `${index + 1}/${required.length}` });
                state.acted.set(key, { at: Date.now(), tries: 1 });
                state.message = `Reproduzindo áudio ${index + 1}/${required.length} da leitura.`;
                report();
                // O player marca o áudio como played ao concluir; aguarda antes do próximo.
                await wait(6000);
                guard(generation, root);
                return false;
            }
            if (await scrollAdvance(root, generation)) return false;
            // Método B: fallback para a variação antiga do HTML.
            return forceLanguageFocusNext(root, generation, task.id);
        }
        // Método B: modelo antigo sem mediaState obrigatório.
        if (await forceLanguageFocusNext(root, generation, task.id)) return false;
        return true;
    }
    async function flashcards(task, root, generation) {
        const expected = expectedOf(task).flashcards || {};
        const cards = bodyOf(task).flashcards || [];
        if (!cards.length) return scrollAdvance(root, generation);
        // Método A: este modelo exige cada cartão flipped e cada áudio played.
        // Usa o próprio HTML do cartão; nenhum clique/scroll manual é necessário.
        scrollAllDown(root);
        const flips = $all('.flip-card-inner', root);
        for (let index = 0; index < cards.length; index++) {
            const card = cards[index], target = plain(card.targetWord || card.translation || '');
            const flip = flips.find(candidate => plain(candidate.textContent).includes(target)) || flips[index];
            if (!flip) {
                state.message = `Cartão ${index + 1}/${cards.length} não encontrado; tentando novamente.`;
                report();
                return false;
            }
            if (expected.cardsState?.[card.id]) {
                const flipKey = `fc-flip|${task.id}|${card.id}`;
                if (!state.acted.has(flipKey) && !/flipped/i.test(String(flip.className || ''))) {
                    await click(flip, generation, root);
                    mkValidationEvent('media', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: 'A:flashcard-flip', action: `${index + 1}/${cards.length}` });
                    state.acted.set(flipKey, { at: Date.now(), tries: 1 });
                    state.message = `Virando cartão ${index + 1}/${cards.length}.`;
                    report();
                    await wait(350);
                    guard(generation, root);
                    return false;
                }
                state.acted.set(flipKey, { at: Date.now(), tries: 1 });
            }
            if (expected.mediaState?.[card.audio?.id]) {
                const audioKey = `fc-audio|${task.id}|${card.audio.id}`;
                if (!state.acted.has(audioKey)) {
                    const audio = flip.querySelector('button.audio-btn') || $all('button.audio-btn', root)[index];
                    if (!audio) {
                        state.message = `Áudio do cartão ${index + 1}/${cards.length} não encontrado.`;
                        report();
                        return false;
                    }
                    await click(audio, generation, root);
                    mkValidationEvent('media', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: 'A:flashcard-audio', action: `${index + 1}/${cards.length}` });
                    state.acted.set(audioKey, { at: Date.now(), tries: 1 });
                    state.message = `Reproduzindo áudio do cartão ${index + 1}/${cards.length}.`;
                    report();
                    await wait(4500);
                    guard(generation, root);
                    return false;
                }
            }
        }
        // Método A/B de avanço: seletor atual primeiro, HTML legado depois.
        if (await scrollAdvance(root, generation)) return false;
        return false;
    }
    function tapSequenceItems(root, ordered = false) {
        return $all(`ef-sequencing-tap-option-task .${ordered ? 'ordered' : 'unordered'}-item-container ef-sequencing-tap-option-item[itemid]`, root);
    }
    function tapSequenceMatches(task, root) {
        const body = bodyOf(task), nodes = tapSequenceItems(root);
        const ids = nodes.map(node => node.getAttribute('itemid'));
        return Array.isArray(body.items) && body.items.length > 0 && ids.length === body.items.length &&
            new Set(ids).size === ids.length && new Set(body.items.map(item => item.id)).size === ids.length &&
            body.items.every(item => ids.includes(item.id));
    }
    async function tapSequence(task, root, generation) {
        const body = bodyOf(task), expected = expectedOf(task).sequencing;
        const entries = Object.entries(expected || {}).sort((a, b) => a[1].userInput - b[1].userInput);
        if (!tapSequenceMatches(task, root) || entries.length !== body.items.length ||
            entries.some(([id, value], index) => value.userInput !== index || !body.items.some(item => item.id === id))) {
            throw new Error('Sequência de palavras incompleta ou incompatível com a questão.');
        }
        const ids = entries.map(([id]) => id);
        const selected = () => tapSequenceItems(root, true).map(node => node.getAttribute('itemid'));
        const sameOrder = target => { const current = selected(); return current.length === target.length && current.every((id, index) => id === target[index]); };
        const existing = selected();
        let prefix = 0;
        while (prefix < existing.length && existing[prefix] === ids[prefix]) prefix++;
        // Keep a valid prefix and remove only the editable suffix, reacquiring after each render.
        for (let length = existing.length; length > prefix; length--) {
            guard(generation, root);
            if (!sameOrder(existing.slice(0, length))) throw new Error('A sequência mudou durante o preenchimento.');
            const button = tapSequenceItems(root, true)[length - 1]?.querySelector('button');
            if (!enabled(button)) throw new Error('A palavra fora de ordem não está disponível para remoção.');
            await click(button, generation, root);
            await until(() => sameOrder(existing.slice(0, length - 1)), 2000, generation, root, 'O player não confirmou a remoção da palavra.');
        }
        for (let index = prefix; index < ids.length; index++) {
            guard(generation, root);
            if (!sameOrder(ids.slice(0, index))) throw new Error('A sequência mudou durante o preenchimento.');
            const item = tapSequenceItems(root).find(node => node.getAttribute('itemid') === ids[index]);
            await click(item?.querySelector('button'), generation, root);
            await until(() => sameOrder(ids.slice(0, index + 1)), 2000, generation, root, 'O player não confirmou a inclusão da palavra.');
        }
        return sameOrder(ids);
    }

    async function assignIndex(task, root, generation) {
        const body = bodyOf(task), expected = expectedOf(task).sequencing || {};
        const nodes = $all('ef-sequencing-assign-index-item[itemid]', root);
        const ordered = Object.entries(expected).sort((a, b) => a[1].userInput - b[1].userInput);
        if (!nodes.length || ordered.length !== nodes.length || ordered.some(([id, value], index) => value.userInput !== index || !nodes.some(node => node.getAttribute('itemid') === id))) {
            throw new Error('Sequência assign-index incompleta ou incompatível com a tela.');
        }
        const slotMatches = (node, position) => {
            const slot = norm(node?.querySelector('button.assessment-area label.slot')?.textContent);
            return slot === String(position) || norm(node?.querySelector('button.assessment-area')?.textContent).includes('position ' + position);
        };
        for (const [id, value] of ordered) {
            guard(generation, root);
            const position = value.userInput + 1;
            let node = nodes.find(item => item.getAttribute('itemid') === id);
            if (!node) throw new Error('Item assign-index ausente na tela.');
            if (slotMatches(node, position)) continue;
            const button = node.querySelector('button.assessment-area');
            node.removeAttribute('inert');
            if (!enabled(button)) throw new Error('Botão de posição assign-index indisponível.');
            await click(button, generation, root);
            const option = await until(() => $all('#sequencing-index-drawer [role="button"][aria-label]', document)
                .find(el => enabled(el) && el.getAttribute('aria-label') === 'Position ' + position), 4000, generation, root, 'A posição assign-index não apareceu.');
            option.focus();
            option.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            await wait(250); guard(generation, root);
            await until(() => {
                node = nodes.find(item => item.getAttribute('itemid') === id);
                return slotMatches(node, position);
            }, 4000, generation, root, 'O player não confirmou a posição assign-index.');
        }
        return ordered.every(([id, value]) => slotMatches(nodes.find(node => node.getAttribute('itemid') === id), value.userInput + 1));
    }
    async function sequencing(task, root, generation) {
        if (bodyOf(task).variation === 'assign-index') return assignIndex(task, root, generation);
        if (bodyOf(task).variation === 'tap-option') return tapSequence(task, root, generation);
        const body = bodyOf(task), expected = expectedOf(task).sequencing;
        const ordered = Object.entries(expected || {}).sort((a, b) => a[1].userInput - b[1].userInput);
        if (ordered.length !== body.items.length || ordered.some((entry, index) => entry[1].userInput !== index)) throw new Error('Sequência incompleta ou inválida.');
        const ids = ordered.map(([id]) => id);
        if (body.variation === 'sort-column') {
            const nodes = () => $all('ef-sequencing-sort-column-item[itemid]', root);
            const key = async (id, value) => {
                guard(generation, root);
                const element = nodes().find(node => node.getAttribute('itemid') === id);
                if (!element) throw new Error('Item de ordenação desapareceu.');
                element.focus();
                element.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }));
                await wait(100); guard(generation, root);
            };
            for (const grabbed of nodes().filter(node => node.querySelector('.is-selected'))) await key(grabbed.getAttribute('itemid'), ' ');
            for (let position = 0; position < ids.length; position++) {
                let current = nodes().findIndex(node => node.getAttribute('itemid') === ids[position]);
                if (current < position) throw new Error('Ordem do player divergente.');
                if (current === position) continue;
                const id = ids[position];
                while (current > position) {
                    // Rendering a move may clear the player's keyboard selection.
                    // Reacquire and grab only when needed; Space toggles the selection.
                    if (!nodes().find(node => node.getAttribute('itemid') === id)?.querySelector('.is-selected')) {
                        await key(id, ' ');
                        await until(() => nodes().find(node => node.getAttribute('itemid') === id)?.querySelector('.is-selected'),
                            2000, generation, root, 'O player não confirmou a seleção do item de ordenação.');
                    }
                    await key(id, 'ArrowUp');
                    await until(() => nodes().findIndex(node => node.getAttribute('itemid') === id) !== current,
                        2000, generation, root, 'O player não aceitou a movimentação pelo teclado.');
                    const next = nodes().findIndex(node => node.getAttribute('itemid') === id);
                    if (next !== current - 1) throw new Error('O player moveu o item para uma posição inesperada.');
                    current = next;
                }
                if (nodes().find(node => node.getAttribute('itemid') === id)?.querySelector('.is-selected')) await key(id, ' ');
            }
            for (const grabbed of nodes().filter(node => node.querySelector('.is-selected'))) await key(grabbed.getAttribute('itemid'), ' ');
            return nodes().every((node, index) => node.getAttribute('itemid') === ids[index]);
        }
        throw new Error(`Ordenação ainda não validada: ${body.variation}.`);
    }
    async function categorisation(task, root, generation) {
        const body = bodyOf(task), expected = expectedOf(task).categorisation;
        for (let attempt = 0; attempt <= body.options.length; attempt++) {
            if (root.querySelector('ef-categorisation-task-summary')) return true;
            const options = $all('ef-categorisation-task-item[optionid]', root);
            const option = options.find(node => enabled(node.querySelector('button')));
            if (!option) { await wait(1500); guard(generation, root); continue; }
            const id = option.getAttribute('optionid'), targetId = expected?.[id]?.userInput;
            if (!targetId) {
                // 8M: mapeamento de categorização ausente ou formato diferente — não trava, avisa e pula.
                console.warn('[Munizkify] categorização: gabarito ausente para', id, '— pulando tarefa.');
                state.message = 'Categoria sem gabarito; pulando para não travar.';
                report();
                return false;
            }
            const target = $all('ef-categorisation-task-item[targetid]', root).find(node => node.getAttribute('targetid') === targetId);
            if (!target) {
                console.warn('[Munizkify] categorização: target DOM ausente para', targetId, '— pulando tarefa.');
                state.message = 'Categoria sem target; pulando para não travar.';
                report();
                return false;
            }
            if (!option.querySelector('[aria-pressed="true"]')) await click(option.querySelector('button'), generation, root);
            await click(target.querySelector('button'), generation, root);
            await wait(1500); guard(generation, root);
            if (option.isConnected && option.querySelector('.incorrect')) throw new Error('O player rejeitou a categoria.');
        }
        return Boolean(root.querySelector('ef-categorisation-task-summary'));
    }

    const speechAttempts = new Map();
    const speechAssessments = new Map();
    const speechRetries = new Map();
    // Voz neural: o Worker e o modelo Kokoro ficam ativos entre questões para não baixar/carregar tudo de novo toda vez.
    let choiceSpeechWorker = null, choiceSpeechWorkerURL = null;
    async function until(predicate, timeoutMs, generation, root, message) {
        let remaining = timeoutMs, previous = Date.now();
        while (remaining > 0) {
            guard(generation, root);
            const result = predicate();
            if (result) return result;
            await wait(100);
            const now = Date.now();
            // O timeout é de parede: aba oculta não pode transformar gravação/avaliação em espera infinita.
            remaining -= Math.min(now - previous, 1000);
            previous = now;
        }
        throw new Error(message);
    }
    async function waitForVoicePlayback(prepared, recording, generation, root) {
        // start() schedules 150 ms of silence; keep 500 ms after the spoken audio.
        const end = prepared.contextTime() + prepared.duration + 0.65;
        await until(() => {
            if (!recording()) throw new Error('A gravação foi interrompida antes de terminar o áudio.');
            if (!prepared.contextRunning()) throw new Error('O áudio foi suspenso. Ative o áudio e tente novamente.');
            return prepared.contextTime() >= end;
        }, (prepared.duration + 5) * 1000, generation, root, 'A reprodução da voz não terminou.');
    }
    function firstValidReferenceAudio(value) {
        const seen = new Set();
        function walk(node) {
            if (typeof node === 'string') {
                try {
                    const url = new URL(node, location.href);
                    if (url.protocol === 'https:' && url.origin === 'https://editor-assets.ef.studio') return url.href;
                } catch { /* valor não é URL */ }
                return null;
            }
            if (!node || typeof node !== 'object' || seen.has(node)) return null;
            seen.add(node);
            if (Array.isArray(node)) {
                for (const item of node) { const found = walk(item); if (found) return found; }
                return null;
            }
            for (const name of ['targetTextAudio', 'targetAudio', 'audio', 'content', 'source', 'media', 'url']) {
                if (Object.hasOwn(node, name)) {
                    const found = walk(node[name]);
                    if (found) return found;
                }
            }
            return null;
        }
        return walk(value);
    }
    function speakingRoot(root) {
        return root?.matches?.('ef-speaking-practice-task') ? root : root?.querySelector?.('ef-speaking-practice-task');
    }
    function speechControl(root) {
        const host = speakingRoot(root) || root;
        // ? only the element that carries the state token; wrappers like speech-action-controls-wp must not match.
        return host.querySelector([
            'ef-speech-action-controls .speech-action-control',
            '.speech-action-control',
            '[class~=\"speech-action-control\"]'
        ].join(','));
    }
    function speechRecordButton(root) {
        const host = speakingRoot(root) || root;
        return host.querySelector([
            '[data-qa=\"audio-record-or-play\"]',
            'button[data-qa*=\"record\"]',
            'button[aria-label*=\"record\" i]',
            'button[aria-label*=\"gravar\" i]'
        ].join(','));
    }
    function recorderState(root) {
        const controls = speechControl(root);
        return ['ready_to_record', 'recording', 'waiting_for_assessment', 'correct', 'incorrect', 'neutral', 'error', 'retry'].find(value => controls?.classList.contains(value)) || '';
    }
    function loadReferenceAudio(url, signal) {
        if (new URL(url).origin !== 'https://editor-assets.ef.studio') return Promise.reject(new Error('A origem do áudio de referência ainda não está habilitada no script.'));
        if (typeof GM_xmlhttpRequest !== 'function') return Promise.reject(new Error('Ative o script no Tampermonkey com a permissão GM_xmlhttpRequest.'));
        return new Promise((resolve, reject) => {
            let request, settled = false;
            const finish = (error, value) => { if (settled) return; settled = true; signal.removeEventListener('abort', abort); error ? reject(error) : resolve(value); };
            const abort = () => { finish(new Error('Carregamento de áudio cancelado.')); request?.abort(); };
            if (signal.aborted) { abort(); return; }
            signal.addEventListener('abort', abort, { once: true });
            request = GM_xmlhttpRequest({ method: 'GET', url, anonymous: true, responseType: 'arraybuffer', timeout: 15000,
                onload: response => response.status >= 200 && response.status < 300 ? finish(null, response.response) : finish(new Error('Falha ao carregar áudio (' + response.status + ').')),
                onerror: () => finish(new Error('Falha de rede ao carregar o áudio de referência.')),
                ontimeout: () => finish(new Error('Tempo esgotado ao carregar o áudio.')),
                onabort: () => finish(new Error('Carregamento de áudio cancelado.')),
                onprogress: event => { if (event.loaded > 15000000) { finish(new Error('Áudio maior que o limite de 15 MB.')); request?.abort(); } },
            });
            if (signal.aborted) abort();
        });
    }
    async function prepareVoice(task, generation, root) {
        const body = bodyOf(task), url = firstValidReferenceAudio(body);
        if (!url || new URL(url, location.href).protocol !== 'https:') throw new Error('Esta questão não fornece áudio de referência compatível.');
        if (!PAGE.navigator.mediaDevices?.getUserMedia || !PAGE.AudioContext) throw new Error('O navegador não disponibilizou os recursos de gravação de áudio.');
        const controller = new PAGE.AbortController();
        let context = null, source = null, stream = null, original = null, wrapper = null, consumed = false, timer;
        const devices = PAGE.navigator.mediaDevices;
        let closed = false;
        function restore() { if (devices.getUserMedia === wrapper) devices.getUserMedia = original; }
        function cleanup() {
            if (closed) return; closed = true;
            clearTimeout(timer); controller.abort(); restore();
            try { source?.stop(); } catch { /* Already ended. */ }
            try { source?.disconnect(); } catch { /* Already disconnected. */ }
            stream?.getTracks().forEach(track => track.stop());
            if (context && context !== state.voiceContext && context.state !== 'closed') context.close().catch(() => {});
            if (state.activeVoice?.cleanup === cleanup) state.activeVoice = null;
        }
        state.activeVoice = { cleanup };
        try {
            state.message = 'Preparando o áudio de referência da questão.'; report();
            timer = setTimeout(() => controller.abort(), 15000);
            const encoded = await loadReferenceAudio(url, controller.signal);
            if (encoded.byteLength > 15000000) throw new Error('Áudio de referência maior que o limite de 15 MB.');
            guard(generation, root);
            context = state.voiceContext?.state === 'running' ? state.voiceContext : new PAGE.AudioContext();
            const buffer = await context.decodeAudioData(new PAGE.Uint8Array(encoded).buffer);
            clearTimeout(timer); guard(generation, root);
            if (!Number.isFinite(buffer.duration) || buffer.duration < 0.2 || buffer.duration > 42) throw new Error('Duração do áudio incompatível com o gravador desta atividade.');
            PAGE.__mkReferenceWav = mkAudioBufferToWavBlob(buffer);
            PAGE.__mkReferenceWavDuration = buffer.duration;
            // Resume is subject to the browser's normal autoplay policy.
            context.resume().catch(() => {});
            await until(() => context.state === 'running', 3000, generation, root, 'Clique em Ativar áudio dentro do player e tente novamente.');
            const destination = context.createMediaStreamDestination();
            stream = destination.stream;
            source = context.createBufferSource(); source.buffer = buffer; source.connect(destination);
            original = devices.getUserMedia;
            wrapper = function (constraints) {
                if (!consumed && !closed && constraints?.audio && !constraints.video) {
                    consumed = true; restore();
                    return PAGE.Promise.resolve(stream);
                }
                return original.call(this, constraints);
            };
            devices.getUserMedia = wrapper;
            if (devices.getUserMedia !== wrapper) throw new Error('O navegador não permitiu integrar o áudio ao gravador.');
            return { cleanup, duration: buffer.duration, consumed: () => consumed,
                contextTime: () => context.currentTime, contextRunning: () => context.state === 'running', start: () => { guard(generation, root); source.start(context.currentTime + 0.15); } };
        } catch (error) { cleanup(); throw error; }
    }
    // Fala rejeitada pelo avaliador/player: re-grava até 2x; depois usa o botão SKIP do próprio
    // app (uma vez por tarefa) para a lição continuar — nunca derruba o pump com throw.
    async function speakingRejected(attempt, task, root, generation, origem) {
        if ((attempt.retries || 0) < 2) {
            attempt.retries++;
            speechAssessments.delete(task.id);
            speechAttempts.delete(task.id);
            state.message = 'Gravação rejeitada pelo ' + origem + '; tentando nova gravação (' + attempt.retries + '/2).';
            return false;
        }
        const skipKey = 'spkskip|' + task.id;
        const skipBtn = $all('button').find(btn => enabled(btn) && normText(btn).toLowerCase() === 'skip');
        if (skipBtn && !state.acted.has(skipKey)) {
            state.acted = state.acted || new Map();
            state.acted.set(skipKey, true);
            await click(skipBtn, generation, root);
            state.advanced++;
            state.message = 'Tarefa de fala rejeitada pelo ' + origem + ' após 2 tentativas; pulando (SKIP) para continuar a lição.';
            return true;
        }
        throw new Error('Tarefa de fala rejeitada pelo ' + origem + ' após 2 tentativas e sem SKIP habilitado. Verifique manualmente.');
    }
    async function speakingPractice(task, root, generation) {
        let phase = recorderState(root);
        if (phase === 'correct') { state.taskContext = null; return true; }
        if (state.voice && PAGE.__mkNativeSpeech !== false) return submitNativeSpeech(task, root, generation);
        if (!state.voice) throw new Error('Fala automática desativada. Ative no painel para usar o áudio de referência.');
        let attempt = speechAttempts.get(task.id);
        if (!attempt && ['recording', 'waiting_for_assessment', 'neutral'].includes(phase)) {
            attempt = { started: Date.now(), waited: 0, checked: false, retries: 0 };
            speechAttempts.set(task.id, attempt);
        }
        if (attempt) {
            const assessment = speechAssessments.get(task.id);
            if (assessment?.at >= attempt.started) {
                if (assessment.result === 'correct') return true;
                if (assessment.result === 'incorrect') return speakingRejected(attempt, task, root, generation, 'avaliador');
            }
            if (['incorrect', 'error', 'retry'].includes(phase)) return speakingRejected(attempt, task, root, generation, 'player');
            const check = $all('[data-qa="activity-controls"] button.check-task-button').find(enabled);
            if (check && !attempt.checked) { attempt.checked = true; await click(check, generation, root); }
            const now = Date.now();
            attempt.waited = (attempt.waited || 0) + Math.min(now - (attempt.lastPoll || now), 1000);
            attempt.lastPoll = now;
            const maxRecording = Math.min(60000, ((attempt.duration || 8) + 8) * 1000);
            if (phase === 'recording' && attempt.waited > maxRecording) {
                const stop = speechRecordButton(root);
                if (enabled(stop)) { try { await click(stop, generation, root); } catch { } }
                speechAttempts.delete(task.id);
                state.message = 'Gravação excedeu o tempo limite; recomeçando automaticamente.';
                return false;
            }
            if (attempt.waited > 60000) {
                speechAttempts.delete(task.id);
                state.message = 'Avaliação não retornou; tentando gravar novamente.';
                return false;
            }
            state.message = 'Aguardando a avaliação real da gravação pelo player.';
            return false;
        }
        // A gravação pode continuar em segundo plano; não exigir foco nem F5 do usuário.
        const record = speechRecordButton(root);
        if (!record || !enabled(record) || record.classList.contains('greyed-out')) {
            if (await playMedia(root, generation)) return false;
            throw new Error('O gravador da questão não está disponível.');
        }
        if (['incorrect', 'error', 'retry'].includes(phase)) {
            const retry = (speakingRoot(root)?.querySelector('.side-btn.retry, [data-qa="audio-record-or-play"].no-pointer'));
            if (enabled(retry)) { await click(retry, generation, root); phase = recorderState(root); }
        }
        if (phase !== 'ready_to_record') {
            state.message = 'Aguardando o gravador ficar pronto para uma nova resposta.'; report();
            await until(() => recorderState(root) === 'ready_to_record', 5000, generation, root, 'O gravador não está pronto para uma nova resposta.');
        }
        const prepared = await prepareVoice(task, generation, root);
        const progress = { started: Date.now(), recorded: 0, checked: false, duration: prepared.duration };
        speechAttempts.set(task.id, progress);
        try {
            // disabledUntilStimuliPlayed: o player só libera getUserMedia após onPlay do estímulo.
            await playStimulusForRecording(root, generation);
            await wait(300);
            await click(record, generation, root);
            await until(() => prepared.consumed() && recorderState(root) === 'recording', 10000, generation, root, 'O gravador não iniciou a captura do áudio.');
            state.message = 'Enviando a referência completa para avaliação.'; report();
            // O Blob final já contém o WAV completo; não é necessário esperar a reprodução ao vivo.
            await wait(1200);
            speechRecordButton(root)?.click();
            progress.recorded = Date.now();
            await until(() => recorderState(root) !== 'recording', 8000, generation, root, 'O player não encerrou a gravação.');
        } catch (error) {
            speechAttempts.delete(task.id);
            // Se o player já mudou para incorrect/error/retry, isso é uma nova tentativa — não
            // deixar a exceção antiga nem uma gravação aberta bloquear o próximo ciclo.
            const phaseAfterError = recorderState(root);
            if (phaseAfterError === 'recording') {
                const stop = speechRecordButton(root);
                if (enabled(stop)) { try { await click(stop, generation, root); } catch { } }
            }
            if (['incorrect', 'error', 'retry'].includes(phaseAfterError)) {
                state.message = 'Gravação encerrada; preparando nova tentativa.';
                return false;
            }
            throw error;
        } finally { prepared.cleanup(); }
        state.message = 'Gravação enviada; aguardando avaliação.';
        return false;
    }

    function writingTaskFor(root) {
        const prompt = plain(root.querySelector('ef-main-stage ef-prompt h4')?.innerHTML || '');
        if (!prompt || !root.querySelector('ef-writing-challenge-task')) return null;
        const candidates = [...tasks.values()].filter(task => task.taskType === 'writing-challenge' && plain(task.prompt) === prompt);
        return candidates.length === 1 ? candidates[0] : null;
    }
    async function writingChallenge(root, generation) {
        const heading = document.querySelector('h1')?.textContent || '';
        const task = writingTaskFor(root);
        if (task) {
            if (state.writingContext?.task.id !== task.id || state.writingContext.root !== root) {
                state.writingContext = { root, heading, task };
            }
        }
        const context = state.writingContext;
        if (!context || context.root !== root || context.heading !== heading) {
            state.message = 'Não foi possível identificar esta redação com segurança.';
            return WAITING;
        }
        const currentTask = context.task;
        state.taskContext = { root, identity: identity(root) };
        if (root.querySelector('ef-self-evaluation-stage')) {
            const feedbackText = document.body?.innerText || '';
            const retryKey = currentTask.id + '|self-evaluation-retry';
            const errorClose = $all('button.close-btn.primary').find(enabled);
            if (errorClose && /oops! something went wrong/i.test(feedbackText)) {
                const tries = Number(state.acted.get(retryKey) || 0);
                if (tries < 2) {
                    state.acted.set(retryKey, tries + 1);
                    state.acted.delete(currentTask.id + '|self-evaluation-submit');
                    context.feedbackSince = 0;
                    errorClose.click();
                    state.message = 'Falha ao gerar feedback; tentando novamente pela autoavaliação.'; report();
                } else state.message = 'O player não gerou o feedback após duas tentativas.';
                return WAITING;
            }
            if (/generating your feedback|generating feedback, please wait/i.test(feedbackText)) {
                const now = Date.now();
                if (!context.feedbackSince) context.feedbackSince = now;
                if (now - context.feedbackSince > 45000) {
                    const reloadKey = 'mk-writing-reload:' + currentTask.id;
                    let already = false;
                    try { already = PAGE.sessionStorage.getItem(reloadKey) === '1'; } catch { }
                    if (!already) {
                        try { PAGE.sessionStorage.setItem(reloadKey, '1'); } catch { }
                        state.message = 'Feedback sem resposta; recarregando a autoavaliação uma vez.'; report();
                        location.reload();
                    } else {
                        if (errorClose) errorClose.click();
                        state.error = 'O feedback da escrita não retornou após uma recarga.'; state.running = false; report();
                    }
                    return WAITING;
                }
                return WAITING;
            }
            context.feedbackSince = 0;
            const choiceKey = currentTask.id + '|self-evaluation-choice';
            const choice = $all('ef-self-evaluation-stage button.self-evaluation-option', root).find(el => enabled(el) && /i think it was just right for me/i.test(normText(el)));
            if (choice && !state.acted.has(choiceKey)) {
                state.acted.set(choiceKey, true);
                choice.click();
                state.advanced++;
                state.message = 'Autoavaliação selecionada; aguardando o botão de feedback.'; report();
                return WAITING;
            }
            const submitKey = currentTask.id + '|self-evaluation-submit';
            const submit = $all('ef-self-evaluation-stage button.self-evaluation-submit', root).find(enabled);
            if (submit && !state.acted.has(submitKey)) {
                state.acted.set(submitKey, true);
                submit.click();
                state.advanced++;
                state.message = 'Feedback da escrita solicitado pelo fluxo nativo.'; report();
                return WAITING;
            }
            state.message = 'Aguardando a avaliação da escrita no player.';
            return WAITING;
        }
        if (root.querySelector('ef-report-stage')) {
            if (!state.completed.has(currentTask.id)) { state.completed.add(currentTask.id); state.filled++; }
            state.message = 'O player concluiu a avaliação da escrita.';
            const next = $all('[data-qa="activity-controls"] button.next-task-button', root).find(enabled);
            const key = currentTask.id + '|writing-report-next';
            if (next && !state.acted.has(key)) {
                state.acted.set(key, true);
                await click(next, generation);
                state.advanced++;
            }
            return;
        }
        if (!task) { state.message = 'Aguardando o player avaliar a escrita.'; return WAITING; }
        if (!pacingAllows(task)) return WAITING;
        const body = bodyOf(task);
        const input = root.querySelector('ef-writing-challenge-task textarea');
        if (!enabled(input)) { state.message = 'Aguardando o campo da redação.'; return WAITING; }
        if (!Number.isInteger(body.minWordCount) || body.minWordCount < 0) throw new Error('Mínimo de palavras da redação inválido.');
        const countWords = text => String(text).trim().split(/\s+/).filter(Boolean).length;
        const example = typeof body.example === 'string' ? body.example.trim() : '';
        if (!input.value && !context.draft) {
            if (!example || countWords(example) < body.minWordCount) throw new Error('Esta redação não fornece um exemplo suficiente. Escreva sua resposta no campo.');
            context.draft = { text: example, typed: '', complete: false };
        }
        if (context.draft && !context.draft.complete) {
            state.message = 'Preenchendo o exemplo de texto fornecido pela atividade.'; report();
            // Resume our own draft after pause/Turbo changes without submitting a fragment.
            // This component processes keyboard events rather than input/change alone.
            const draft = context.draft;
            for (const character of draft.text.slice(draft.typed.length)) {
                guard(generation, root);
                if (input.value !== draft.typed) {
                    // 8K: edição externa não é erro fatal. Se o valor atual é prefixo do nosso texto,
                    // reancora e continua; se é conteúdo estranho, aceita-o como preenchimento pronto.
                    if (draft.text.startsWith(input.value)) draft.typed = input.value;
                    else { draft.complete = true; break; }
                }
                draft.typed += character;
                await type(input, draft.typed, generation, root);
                input.dispatchEvent(new input.ownerDocument.defaultView.KeyboardEvent('keyup', { key: character, bubbles: true }));
            }
            if (!draft.complete && input.value !== draft.text) draft.complete = true;
            input.dispatchEvent(new input.ownerDocument.defaultView.KeyboardEvent('keyup', { key: 'End', bubbles: true }));
            input.blur();
            draft.complete = true;
        }
        if (countWords(input.value) < body.minWordCount) {
            state.message = 'Seu texto foi preservado. Complete o mínimo de ' + body.minWordCount + ' palavras no player.';
            return WAITING;
        }
        const next = () => $all('[data-qa="activity-controls"] button.multi-stage-main-next-task-button', root).find(enabled);
        await until(next, 4000, generation, root, 'O player ainda não liberou o envio da redação.');
        const key = task.id + '|writing-main-next';
        if (!state.acted.has(key)) {
            state.acted.set(key, true);
            await click(next(), generation);
            state.advanced++;
        }
        state.message = 'Aguardando a autoavaliação da escrita no player.';
        return WAITING;
    }

    function pacingAllows(task) {
        if (state.turbo || alreadyCompleted.has(task.id) || state.completed.has(task.id)) return true;
        if (state.timing?.error) throw new Error(state.timing.error);
        if (!state.pace) {
            // A lesson opened directly can lack unit context. Keep normal pacing using
            // the configured lesson range; do not claim a unit/level plan in that case.
            const range = secondsRange(state.lessonRange);
            const targetMs = state.timing?.targetMs || randomInt(range.low, range.high) * 1000;
            const count = Math.max(1, [...tasks.keys()].filter(id => !alreadyCompleted.has(id) && !state.completed.has(id)).length);
            const weights = Array.from({ length: count }, () => randomInt(250, 1500));
            const sum = weights.reduce((a, b) => a + b, 0);
            let cumulative = 0;
            state.pace = { started: Date.now(), lessonTargetMs: state.timing?.targetMs ? null : targetMs, deadlines: weights.map(value => (cumulative += value) / sum * targetMs), assigned: new Map() };
        }
        const pace = state.pace;
        if (!pace.assigned.has(task.id)) pace.assigned.set(task.id, Math.min(pace.assigned.size, pace.deadlines.length - 1));
        const remaining = pace.started + pace.deadlines[pace.assigned.get(task.id)] - Date.now();
        if (remaining <= 0) return true;
        state.message = `Ritmo normal: próxima questão em ${Math.ceil(remaining / 1000)} s.`;
        return false;
    }
    function progressTestAction() {
        const text = document.body?.innerText || '';
        const isTest = /progress test|avalia[çc][aã]o do progresso|start-test-button|test-overview-start-button|test-overview-submit-answers|test-overview-result/i.test(text);
        if (!isTest) return null;
        const no = $all('button').find(el => enabled(el) && /^no$/i.test(normText(el)));
        if (/are you sure you want to quit\?/i.test(text) && no) return { key: 'quit-no', el: no };
        const start = $all('button.start-test-button,button.test-overview-start-button').find(enabled);
        if (start) return { key: 'start', el: start };
        const submit = $all('button').find(el => enabled(el) && /^yes, submit answers$/i.test(normText(el)));
        if (/are you ready to submit\?/i.test(text) && submit) return { key: 'submit', el: submit };
        const overview = $all('button').find(el => enabled(el) && /^return to unit overview$/i.test(normText(el)));
        if (/congratulations! you have passed/i.test(text) && overview) return { key: 'overview', el: overview };
        return null;
    }
    async function solveOnce(generation) {
        // Recuperação mínima de tela branca: uma recarga por janela de 5 minutos, sem loop ou reautenticação.
        const meaningfulText = String(document.body?.innerText || '').replace(/Ativar áudio|mudar para múltipla escolha/gi, '').trim();
        if (isPlayer && meaningfulText.length < 12) {
            const now = Date.now();
            let blankSince = 0, reloadAt = 0;
            try {
                blankSince = Number(PAGE.sessionStorage.getItem('mk-blank-since') || 0);
                reloadAt = Number(PAGE.sessionStorage.getItem('mk-one-reload-at') || 0);
            } catch { }
            if (!blankSince) { blankSince = now; try { PAGE.sessionStorage.setItem('mk-blank-since', String(now)); } catch { } }
            if (now - blankSince > 20000) {
                if (now - reloadAt > 300000) {
                    try { PAGE.sessionStorage.setItem('mk-one-reload-at', String(now)); } catch { }
                    state.message = 'Tela branca detectada; recarregando o player uma vez.'; report();
                    mkValidationEvent('white-screen', { action: 'reload-player', message: state.message });
                    location.reload();
                } else {
                    let recoverLessonAt = 0;
                    try { recoverLessonAt = Number(PAGE.sessionStorage.getItem('mk-recover-lesson-at') || 0); } catch { }
                    if (now - recoverLessonAt > 300000) {
                        try { PAGE.sessionStorage.setItem('mk-recover-lesson-at', String(now)); } catch { }
                        state.message = 'Tela branca persistiu; recarregando a lição atual (rota B).'; report();
                        mkValidationEvent('white-screen', { action: 'recover-lesson', message: state.message });
                        window.parent.postMessage({ channel: CHANNEL, kind: 'recover-lesson' }, TOP);
                    } else {
                        state.error = 'Tela branca persistiu; voltando ao hub para reabrir a lição.';
                        mkValidationEvent('white-screen', { action: 'recover-hub', message: state.error });
                        state.running = false; report();
                        window.parent.postMessage({ channel: CHANNEL, kind: 'recover-hub' }, TOP);
                    }
                }
                return WAITING;
            }
            state.message = 'Aguardando o conteúdo do player após a troca de lição.'; report();
            return WAITING;
        }
        try { PAGE.sessionStorage.removeItem('mk-blank-since'); } catch { }
        const testAction = progressTestAction();
        if (testAction) {
            const key = 'progress-test|' + testAction.key;
            if (!state.acted.has(key)) {
                state.acted.set(key, { at: Date.now(), tries: 1 });
                testAction.el.click();
                state.advanced++;
                state.message = 'Ação da prova executada: ' + testAction.key + '.';
            }
            return WAITING;
        }
        // A = texto atual; B = texto legado/alternativo. Nunca exigir ação manual.
        const acknowledgementModels = [
            ['okay, got it'],
            ['ok, got it', 'ok, entendi'],
        ];
        let instructions = null;
        for (const labels of acknowledgementModels) {
            instructions = $all('button').find(button => enabled(button) && labels.includes(norm(button.textContent)));
            if (instructions) break;
        }
        if (instructions) await click(instructions, generation);
        const summary = $all('[data-qa="end-of-activity-next-button"]').find(enabled);
        if (summary) {
            const at = state.summaries.get(summary) || 0;
            if (Date.now() - at > 7000) {
                state.summaries.set(summary, Date.now());
                await click(summary, generation);
                state.advanced++;
            }
            return;
        }
        // Estrela/fim de etapa: CTA direto, sem a rolagem usada nas telas de revisão.
        const finalCta = $all('button[ef-translate="end-of-step.start-next-step"], button[translation-key="end-of-step.start-next-step"], button[ef-translate="end-of-lesson.start-next-lesson"], button[translation-key="end-of-lesson.start-next-lesson"]').find(enabled);
        if (finalCta) {
            const key = 'direct-final|' + (finalCta.getAttribute('ef-translate') || finalCta.getAttribute('translation-key') || normText(finalCta));
            const hit = state.acted.get(key);
            if (!hit || Date.now() - hit.at > 5000) {
                state.acted.set(key, { at: Date.now(), tries: (hit?.tries || 0) + 1 });
                await click(finalCta, generation);
                state.advanced++;
                state.message = 'Iniciando a próxima etapa/lição.';
            }
            return;
        }
        const writingRoot = $all('ef-multi-stage-task').find(visible);
        if (writingRoot && (writingRoot.querySelector('ef-writing-challenge-task') || state.writingContext?.root === writingRoot)) {
            return writingChallenge(writingRoot, generation);
        }
        const root = $all('[data-qa="task"]').find(visible);
        if (!root) {
            // Sem tarefa visível: fim de lição ou tela de navegação. Rola para o fim (botões abaixo da dobra) e avança sozinho.
            const closeLi = $all('button').find(el => {
                if (!enabled(el)) return false;
                const t = normText(el) + ' ' + (el.getAttribute('aria-label') || '');
                return /fechar li[çc][aã]o|close lesson/i.test(t);
            });
            if (closeLi) {
                // 8J: NUNCA fechar lição com etapas pendentes. O botão "Fechar lição" aparece no
                // índice da lição e no menu durante a aula — clicar ali ABORTA a instância no
                // servidor (foi o que travou a L4 em 11/15). Só clica com conclusão comprovada
                // e estável por 3s: zero "Etapa N" pendente E (texto de conclusão OU índice
                // visível todo concluído). Máx. 3 cliques por documento (anti-rajada em bounce).
                state.acted = state.acted || new Map();
                const etapas = $all('[role="button"], button').filter(el => /^etapa\s+\d+/i.test(el.getAttribute('aria-label') || ''));
                const pendentes = etapas.filter(el => !/conclu|complet/i.test(el.getAttribute('aria-label') || '')).length;
                const concluidas = etapas.length - pendentes;
                const marcTxt = /li[çc][aã]o conclu[íi]da|voc[êe] concluiu|parab[ée]ns|congratulat|lesson (is )?complete/i.test(document.body?.innerText || '');
                const comprovado = pendentes === 0 && (marcTxt || concluidas > 0);
                const cliquesFechar = state.acted.get('closelistaClicks') || 0;
                if (!comprovado) {
                    state.acted.delete('closelistaOk');
                    if (pendentes > 0) state.message = `Índice com ${pendentes} etapa(s) pendente(s); não fecho a lição antes de 100%.`;
                } else if (cliquesFechar >= 3) {
                    state.message = 'Fechamento já tentado 3x neste documento; clique "Fechar lição" se a lição realmente terminou.';
                } else {
                    const pend = state.acted.get('closelistaOk');
                    if (!pend || typeof pend !== 'object' || pend.gen !== generation) {
                        state.acted.set('closelistaOk', { at: Date.now(), gen: generation });
                        state.message = 'Conclusão comprovada; confirmando por 3s antes de fechar...';
                    } else if (Date.now() - pend.at >= 3000) {
                        state.acted.delete('closelistaOk');
                        state.acted.set('closelistaClicks', cliquesFechar + 1);
                        await click(closeLi, generation); state.advanced++; state.message = 'Lição 100% concluída; fechando.'; return WAITING;
                    } else {
                        state.message = 'Conclusão comprovada; fechando em ' + Math.ceil((3000 - (Date.now() - pend.at)) / 1000) + 's...';
                    }
                }
            }
            scrollAllDown(document.body);
            const nav = clickNextLessonOrUnit();
            if (nav.action === 'none') { state.message = nav.reason || (pageKind() === 'lesson' ? 'Aguardando a atividade carregar...' : 'Abra uma atividade da lição para começar.'); return; }
            // 8K: restando só a etapa opcional de I.A., a lição já vale como concluída — sair da lição.
            if (nav.action === 'exit-lesson') {
                state.message = 'Só resta a etapa opcional de I.A.; lição dada por concluída — saindo para a próxima.';
                try { window.top.location.assign('https://learn.better.efekta.com/gap/ui/self-study'); mkValidationEvent('navigate-hub', { route: 'A:top-location' }); } catch { mkValidationEvent('navigate-hub', { route: 'B:postMessage' }); try { window.parent.postMessage({ channel: CHANNEL, kind: 'recover-hub' }, TOP); } catch { } }
                return WAITING;
            }
            // 8J: logo após uma lição fechar, dá 60s para o app commitar antes de reentrar.
            if (state.lessonLeftAt && Date.now() - state.lessonLeftAt < 60000) { state.message = 'App estabilizando após o fechamento da lição… aguardo ' + Math.ceil((60000 - (Date.now() - state.lessonLeftAt)) / 1000) + 's para reentrar.'; return; }
            const navKey = 'nav|' + nav.action + '|' + normText(nav.el);
            const agora = Date.now();
            const tent = state.acted.get(navKey);
            const isHomeCta = /continuar a li[çc][aã]o|continue (the )?lesson/i.test(normText(nav.el));
            const capTent = isHomeCta ? 60 : 8;
            // 8J: backoff adaptativo no CTA do home — rajadas de clique pioram o bounce da lição
            // travada; atenuamos 15s -> 30s -> 60s -> 2min -> 4min -> 8min (teto 10min).
            const minGap = isHomeCta ? Math.min(600000, 15000 * Math.pow(2, Math.min(tent && typeof tent === 'object' ? (tent.tries | 0) : 0, 5))) : 8000;
            if (tent && typeof tent === 'object' && agora - tent.at < minGap) { state.message = isHomeCta ? 'App não liberou a lição agora; nova tentativa em ~' + Math.ceil((minGap - (agora - tent.at)) / 1000) + 's (' + (tent.tries | 0) + '/' + capTent + ')…' : 'Aguardando a próxima lição carregar.'; return; }
            if (tent && typeof tent === 'object' && tent.tries >= capTent) { state.message = 'Não consegui avançar sozinho. Abra a próxima lição manualmente.'; return; }
            // Ao trocar de lição, reseta o pacing para começar a contar do zero na nova lição.
            state.pace = null; state.lessonId = '';
            setAutoStart();
            state.acted.set(navKey, { at: agora, tries: (tent && typeof tent === 'object' ? tent.tries : 0) + 1 });
            if (nav.action === 'lesson-step' && tent && typeof tent === 'object' && tent.tries >= 3) {
                const recoveryKey = 'session-restart|' + navKey;
                const closeSession = $all('button').find(el => enabled(el) && /fechar li[çc][aã]o|close lesson/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '')));
                if (closeSession && !state.acted.has(recoveryKey)) {
                    state.acted.set(recoveryKey, { at: agora, tries: 1 });
                    closeSession.click();
                    await wait(600);
                    const confirm = $all('button').find(el => enabled(el) && /^yes$/i.test(normText(el)));
                    if (confirm) confirm.click();
                    state.advanced++;
                    state.message = 'Etapa não abriu após 3 tentativas; sessão encerrada para reabrir a lição.';
                    return WAITING;
                }
            }
            if (nav.action === 'lesson-step') {
                // A linha pode estar fora da viewport ou coberta pelo scroll interno do índice.
                document.querySelectorAll('.overlay.loading,.submission-overlay').forEach(overlay => { overlay.style.pointerEvents = 'none'; overlay.style.display = 'none'; });
                scrollAllDown(nav.el);
                await wait(250);
                nav.el.click();
                state.advanced++;
                return;
            }
            await click(nav.el, generation);
            state.advanced++;
            return;
        }
        // 8K: atividade "Conversar com I.A." aberta — opcional; nunca responder. Skip > voltar > sair.
        if (ehTaskChatIA(root)) {
            const skipBtn = $all('button').find(btn => enabled(btn) && /^(skip|pular)$/i.test(normText(btn)));
            if (skipBtn) {
                const skipKey = 'chatskip|' + identity(root);
                if (!state.acted.has(skipKey)) { state.acted.set(skipKey, true); await click(skipBtn, generation); state.advanced++; state.message = 'Etapa opcional de I.A. pulada (não conta na conclusão).'; }
                return WAITING;
            }
            const voltar = $all('button, [role="button"], a').find(el => enabled(el) && !el.closest('#efekta-solver-panel') && /voltar|back|índice|indice|mapa/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '')));
            if (voltar) {
                const vKey = 'chatback|' + identity(root);
                if (!state.acted.has(vKey)) { state.acted.set(vKey, true); await click(voltar, generation); state.message = 'Saindo da etapa opcional de I.A.; voltando ao índice.'; }
                return WAITING;
            }
            try { window.top.location.assign('https://learn.better.efekta.com/gap/ui/self-study'); mkValidationEvent('navigate-hub', { route: 'A:top-location' }); } catch { mkValidationEvent('navigate-hub', { route: 'B:postMessage' }); try { window.parent.postMessage({ channel: CHANNEL, kind: 'recover-hub' }, TOP); } catch { } }
            state.message = 'Etapa opcional de I.A. sem saída local; índice do curso (lição dada por concluída).';
            return WAITING;
        }
        const task = findTask(root);
        if (!task) {
            // O áudio de referência da repetição é preparado por speakingPractice().
            // Não use o player genérico antes de identificar essa tarefa: isso cria
            // um ciclo permanente em "Aguardando o áudio liberar a questão".
            if (root.querySelector('ef-speaking-practice-task')) {
                const completedNext = activityNextButton(root);
                if (recorderState(root) === 'correct' || completedNext) {
                    if (completedNext) {
                        completedNext.click();
                        state.advanced++;
                        state.message = 'Fala confirmada; avançando para a próxima questão.';
                        return WAITING;
                    }
                }
                const skipBtn = $all('button').find(btn => enabled(btn) && normText(btn).toLowerCase() === 'skip');
                if (skipBtn) {
                    const skipKey = 'skip|' + identity(root);
                    state.acted = state.acted || new Map();
                    if (state.acted.has(skipKey)) {
                        throw new Error('Botão SKIP clicado mas a tarefa não saiu da tela. Verifique manualmente.');
                    }
                    mkValidationEvent('required-skip', { identity: identity(root), action: 'speaking-unrecognized' });
                    await click(skipBtn, generation, root);
                    state.advanced++;
                    state.message = 'Frase de fala não identificada; pulando a tarefa (SKIP).';
                    state.acted.set(skipKey, true);
                    return WAITING;
                }
                throw new Error('A frase desta questão de fala não foi identificada com segurança. Verifique o texto-alvo capturado.');
            }
            // Se o Next já está habilitado, avança imediatamente (inclusive após scroll),
            // sem esperar 30s nem exigir clique manual. scrollAdvance tenta A e depois B.
            if (await scrollAdvance(root, generation)) return;
            if (await playMedia(root, generation)) return WAITING;
            if (root.querySelector('ef-writing-challenge-task,ef-ai-roleplay-fluency-task')) throw new Error('Texto livre e conversa livre ainda não possuem um resolver validado.');
            // Sem gabarito no banco mas com cara de escolha múltipla: marca a primeira opção para destravar o botão Próximo.
            const skipAnyBtn = $all('button').find(btn => enabled(btn) && normText(btn).toLowerCase() === 'skip');
            if (skipAnyBtn) {
                const skipAnyKey = 'skipany|' + identity(root);
                state.acted = state.acted || new Map();
                if (!state.acted.has(skipAnyKey)) {
                    mkValidationEvent('required-skip', { identity: identity(root), action: 'task-unresolved' });
                    await click(skipAnyBtn, generation, root);
                    state.advanced++;
                    state.message = 'Tarefa sem resolver reconhecido; pulando via SKIP.';
                    state.acted.set(skipAnyKey, true);
                    return WAITING;
                }
                // If skip button was clicked and we're back here, it means it didn't advance.
            }
            const guessKey = 'guess|' + identity(root);
            if (tasks.size === 0 && !state.acted.has(guessKey)) {
                const option = $all('[role="radio"], input[type="radio"], input[type="checkbox"], [role="button"], button', root)
                    .find(el => enabled(el) && visible(el) && (t => t.length > 0 && t.length < 120)(normText(el)));
                if (option) {
                    state.acted.set(guessKey, { at: Date.now(), tries: 1 });
                    state.message = 'Sem gabarito no banco; tentando uma opção para destravar.';
                    await click(option, generation);
                    return;
                }
            }
            // Trava suave: tipo desconhecido parado além de 30s → rola até o fim e tenta avançar.
            const stuckKey = 'unrec|' + identity(root);
            const st = state.acted.get(stuckKey);
            const nowT = Date.now();
            if (!st) {
                state.acted.set(stuckKey, { at: nowT, tries: 1 });
                mkValidationEvent('task-unrecognized', { identity: identity(root), message: tasks.size ? 'task-bank-present' : 'task-bank-empty' });
            } else if (typeof st.at === 'number' && nowT - st.at > 30000) {
                state.acted.delete(stuckKey);
                state.message = 'Tipo não reconhecido; rolando e avançando para a próxima.';
                if (await scrollAdvance(root, generation)) return;
            }
            state.message = tasks.size ? 'Questão ainda não reconhecida ou tipo não suportado. Nenhuma resposta enviada.' : 'Aguardando captura. Feche e reabra a lição com o script ativo.';
            return;
        }
        state.taskContext = { root, identity: identity(root), taskId: task.id, taskType: task.taskType };
        mkValidationEvent('task-matched', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: mkValidationRoutes.get(task.id) || '' });
        if (!pacingAllows(task)) return WAITING;
        const context = task.id;
        // Testes às vezes re-renderizam a questão e perdem a seleção visual: se estava concluída mas
        // nada aparece selecionado/marcado na tela, reabre o contexto e resolve de novo.
        if (state.completed.has(context) && task.taskType === 'multiple-choice'
            && !root.querySelector('[aria-checked="true"], input[type="radio"]:checked, input[type="checkbox"]:checked, .selected, .is-selected, [class*="selected"]')) {
            state.completed.delete(context);
        }
        // Gapfill também pode reabrir com conclusão antiga, mas com os gaps ainda vazios.
        if (state.completed.has(context) && task.taskType === 'gapfill'
            && !root.querySelector('.filled, .selected, [aria-pressed="true"], ef-categorisation-task-summary')) {
            state.completed.delete(context);
        }
        if (!state.completed.has(context)) {
            let done = false;
            if (task.taskType === 'multiple-choice') done = await multipleChoice(task, root, generation);
            else if (task.taskType === 'gapfill') done = await gapfill(task, root, generation);
            else if (task.taskType === 'matching') done = await matching(task, root, generation);
            else if (task.taskType === 'language-focus') done = await languageFocus(task, root, generation);
            else if (task.taskType === 'flashcards') done = await flashcards(task, root, generation);
            else if (task.taskType === 'sequencing') done = await sequencing(task, root, generation);
            else if (task.taskType === 'categorisation') done = await categorisation(task, root, generation);
            else if (task.taskType === 'speaking-practice') done = await speakingPractice(task, root, generation);
            guard(generation, root);
            if (!done) { if (!(task.taskType === 'multiple-choice' && bodyOf(task).interactionType === 'speech')) state.message = 'Aguardando áudio ou confirmação dos campos pelo player.'; return WAITING; }
            state.completed.add(context); state.filled++;
            mkValidationEvent('task-completed', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: mkValidationRoutes.get(task.id) || '' });
            try { GM_setValue('munizkify-completed', [...state.completed]); } catch { /* perfis sem GM */ }
        }
        if (task.taskType !== 'multiple-choice' && root.querySelector('.incorrect,.is-incorrect')) throw new Error('O player rejeitou a resposta. Automação pausada.');
        state.message = `Questão preenchida (${task.taskType}).`;
        const next = activityNextButton(root);
        if (!next) {
            // Em algumas telas o confirmar/próximo fica abaixo da dobra num container interno do player:
            // rola TODOS os containers e re-procura o botão a cada ciclo por até 12s antes de desistir.
            const scrollKey = 'sc|' + context;
            const st2 = state.acted.get(scrollKey);
            if (!st2) state.acted.set(scrollKey, { at: Date.now(), tries: 1 });
            scrollAllDown(root);
            const found = activityNextButton(root);
            if (found) {
                state.acted.delete(scrollKey);
                state.acted.set(`${context}|scroll-found`, { at: Date.now(), tries: 1 });
                await click(found, generation, root);
                state.advanced++;
                state.message = 'Avançando após rolar a tela.';
                return;
            }
            if (task.taskType === 'language-focus' && await forceLanguageFocusNext(root, generation, task.id)) return;
            if (st2 && typeof st2.at === 'number' && Date.now() - st2.at > 12000) {
                state.acted.delete(scrollKey);
                state.message = 'Confirmar não apareceu; rolando e avançando.';
                if (await scrollAdvance(root, generation)) return;
            }
            return;
        }
        // Tenta confirmar até 3 vezes com 6s de intervalo se o player ignorar o clique (re-render).
        const controlKey = `${context}|${norm(next.textContent)}|${norm(next.querySelector('[ef-translate]')?.getAttribute('ef-translate'))}`;
        const attempt = state.acted.get(controlKey);
        if (attempt && typeof attempt === 'object') {
            if (Date.now() - attempt.at < 6000) { state.message = 'Aguardando o player avançar.'; return; }
            if (attempt.tries >= 3) throw new Error('O player não avançou após confirmar esta questão. Verifique a tela e use Passo ou Reset.');
            state.message = 'O player não avançou; confirmando novamente.'; report();
        } else if (attempt) { state.message = 'Aguardando o player avançar.'; return; }
        state.acted.set(controlKey, { at: Date.now(), tries: (attempt?.tries || 0) + 1 });
        // O Next já está habilitado; não deixar mudanças de identidade do DOM cancelarem o avanço.
        mkValidationEvent('next', { taskId: task.id, taskType: task.taskType, identity: identity(root), route: mkValidationRoutes.get(task.id) || '' });
        next.click();
        state.advanced++;
    }
    async function pump() {
        if (!LICENSED()) return; // cliente sem key: nenhuma ação automática
        if (state.retryAfter && Date.now() < state.retryAfter) return;
        if (state.busy || (!state.running && !state.pendingStep)) return;
        state.busy = true; state.busyAt = Date.now(); state.error = '';
        const stepping = state.pendingStep;
        state.pendingStep = false;
        state.taskContext = null;
        const generation = state.generation;
        try {
            const result = await solveOnce(generation);
            state.retryCount = 0; state.retryAfter = 0;
            if (result === WAITING && stepping && state.generation === generation) state.pendingStep = true;
        }
        catch (error) {
            if (error !== CANCELLED && state.generation === generation) {
                state.error = error.message || 'Erro ao resolver a questão.';
                mkValidationEvent('error', { message: state.error, taskId: state.taskContext?.taskId || '', taskType: state.taskContext?.taskType || '' });
                state.retryCount = (state.retryCount || 0) + 1;
                state.retryAfter = Date.now() + Math.min(15000, 1200 * state.retryCount);
                // Erros de player/rede são transitórios: não derrubar a automação nem exigir F5.
                state.running = true; state.stopped = false;
                state.message = 'Erro transitório; tentando novamente em ' + Math.ceil((state.retryAfter - Date.now()) / 1000) + 's.';
            }
        } finally { state.busy = false; report(); }
    }
    window.addEventListener('message', event => {
        if (event.source !== window.parent || event.origin !== TOP) return;
        const data = event.data;
        if (data?.channel !== CHANNEL || data.kind !== 'control' || typeof data.owner !== 'string' || !Number.isInteger(data.revision)) return;
        state.lastControl = Date.now();
        if (state.timing?.key !== data.timing?.key || state.timing?.targetMs !== data.timing?.targetMs) state.pace = null;
        state.timing = data.timing || null;
        const range = data.lessonRange;
        if (Number.isFinite(range?.min) && Number.isFinite(range?.max) && range.min > 0 && range.max >= range.min && range.max <= 10080) {
            if (range.min !== state.lessonRange.min || range.max !== state.lessonRange.max) state.pace = null;
            state.lessonRange = { min: range.min, max: range.max };
        }
        if (state.owner === data.owner && state.revision === data.revision) return;
        if (state.turbo && !data.turbo) state.pace = null;
        state.activeVoice?.cleanup();
        state.voice = data.voice === true;
        const enableAudio = document.getElementById('es-voice-enable');
        if (enableAudio) enableAudio.hidden = !state.voice || state.voiceContext?.state === 'running';
        state.owner = data.owner; state.revision = data.revision; state.generation++;
        state.running = data.action === 'start'; state.pendingStep = data.action === 'step'; state.turbo = Boolean(data.turbo); state.stopped = false;
        if (data.action === 'reset') { speechAttempts.clear(); speechAssessments.clear(); state.completed.clear(); state.acted.clear(); state.filled = 0; state.advanced = 0; state.message = 'Contadores zerados. Gabaritos mantidos.'; }
        if (data.action === 'pause') { state.manualPause = true; state.message = 'Pausado.'; }
        if (data.action === 'start' || data.action === 'step') state.manualPause = false;
        pump(); report();
    });
    onReady(() => {
        const enableAudio = document.createElement('button');
        enableAudio.id = 'es-voice-enable'; enableAudio.textContent = 'Ativar áudio';
        enableAudio.setAttribute('aria-label', 'Ativar áudio para a fala automática');
        enableAudio.style.cssText = 'position:fixed;bottom:12px;left:12px;z-index:2147483647;padding:10px 14px;border-radius:6px;border:1px solid #657b90;background:#243648;color:white;cursor:pointer;font:13px system-ui';
        enableAudio.onclick = async () => {
            try {
                if (!state.voiceContext || state.voiceContext.state === 'closed') state.voiceContext = new PAGE.AudioContext();
                await state.voiceContext.resume();
                enableAudio.hidden = state.voiceContext.state === 'running';
                state.error = ''; state.message = enableAudio.hidden ? 'Áudio ativado. Use Iniciar ou Passo no painel.' : 'O navegador ainda bloqueou a reprodução.'; report();
            } catch (error) { state.error = 'Falha ao ativar áudio: ' + error.message; report(); }
        };
        document.body.append(enableAudio);
        const tapFallback = document.createElement('button');
        tapFallback.id = 'es-tap-fallback';
        tapFallback.textContent = 'mudar para múltipla escolha';
        tapFallback.setAttribute('aria-label', 'Mudar esta questão para múltipla escolha');
        tapFallback.hidden = true;
        tapFallback.style.cssText = 'position:fixed;bottom:12px;right:12px;z-index:2147483647;padding:10px 14px;border-radius:6px;border:1px solid #657b90;background:#243648;color:white;cursor:pointer;font:13px system-ui';
        tapFallback.onclick = () => {
            const recorder = document.querySelector('ef-multiple-choice-speech-task ef-audio-recorder');
            const handler = recorder?.__zone_symbol__onAudioRecordedfalse;
            if (typeof handler !== 'function') { state.error = 'O fallback nativo desta questão ainda não está disponível.'; report(); return; }
            tapFallback.disabled = true;
            state.message = 'Ativando o modo múltipla escolha nativo...'; report();
            for (let i = 0; i < 3; i++) setTimeout(() => { try { handler(crypto.randomUUID()); } catch { } }, i * 350);
            setTimeout(() => { tapFallback.disabled = false; state.message = 'Modo múltipla escolha solicitado; o player vai exibir as opções.'; report(); }, 1800);
        };
        document.body.append(tapFallback);
        setInterval(() => { tapFallback.hidden = !document.querySelector('ef-multiple-choice-speech-task'); }, 700);
        // Restaura o progresso salvo: continua de onde parou ao entrar na plataforma.
        try {
            const savedLesson = GM_getValue('munizkify-lessonId', null);
            const savedCompleted = GM_getValue('munizkify-completed', []);
            if (savedLesson) state.lessonId = savedLesson;
            if (Array.isArray(savedCompleted)) for (const id of savedCompleted) state.completed.add(id);
            if (state.lessonId && pageKind() === 'selfstudy') {
                state.message = 'Retomando de onde parou...'; report();
            }
        } catch { /* perfis sem GM */ }
        // Auto-início na self-study: inicia navegação sozinha para a próxima lição (só com licença válida).
        if (LICENSED() && pageKind() === 'selfstudy') {
            state.running = true;
            state.lastControl = Date.now();
            state.message = 'Navegando para a próxima lição...'; report();
        }
        window.addEventListener('pagehide', () => { state.activeVoice?.cleanup(); state.voiceContext?.close().catch(() => {}); }, { once: true });
        window.parent.postMessage({ channel: CHANNEL, kind: 'hello' }, TOP);
        let helloAttempts = 0;
        const helloInterval = setInterval(() => {
            if (helloAttempts >= 10 || state.lastControl && Date.now() - state.lastControl < 5000) { clearInterval(helloInterval); return; }
            helloAttempts++;
            window.parent.postMessage({ channel: CHANNEL, kind: 'hello' }, TOP);
        }, 2000);
        setInterval(() => {
            // Na self-study a navegação é contínua: cards carregam sob demanda (leva mais que 5s).
            // O onReady pode disparar antes do SPA redirecionar para /self-study (ex.: voltar do teste):
            // nesse caso o armamento inicial não roda — re-arma aqui quando a página finalmente é self-study.
            // Também mantém o pump vivo no /home com o CTA "Continuar a lição" (recuperação de sessão):
            // o bounce de lesson->home mata o pump (timeout de 5s), e sem re-armar a recuperação para.
            const navKind = pageKind();
            // 8J: cooldown pós-lição — quando este documento sai de uma tela de lição, espera 60s
            // antes de qualquer clique de navegação (reentrada imediata derruba a sessão recém-fechada).
            if (navKind === 'lesson') { state.sawLessonKind = true; state.lessonLeftAt = 0; }
            else if (state.sawLessonKind && !state.lessonLeftAt) state.lessonLeftAt = Date.now();
            const homeCta = navKind !== 'lesson' && navKind !== 'selfstudy' &&
                $all('button, a, [role="button"]').some(el => enabled(el) && !el.closest('#efekta-solver-panel') &&
                    /continuar a li[çc][aã]o|continue (the )?lesson/i.test(normText(el) + ' ' + (el.getAttribute('aria-label') || '')));
            if (LICENSED() && (navKind === 'selfstudy' || homeCta)) {
                if (!state.running) { state.running = true; state.lastControl = Date.now(); state.message = 'Navegando para a próxima lição...'; }
                if (state.running) state.lastControl = Date.now();
            }
            if (Date.now() - state.lastControl > 5000) {
                if (pageKind() === 'lesson' && !state.manualPause) {
                    // Perda temporária do heartbeat não é uma pausa do usuário: mantém o fluxo vivo.
                    state.lastControl = Date.now(); state.running = true;
                } else { state.running = false; state.generation++; state.activeVoice?.cleanup(); }
            }
            // Cão de guarda: qualquer await do resolver pode pendurar (player re-renderiza sem resolver a promessa).
            // Se o resolver estiver ocupado há mais de 50s sem mexer a mensagem, destrava e recomeça do ponto seguinte.
            if (state.busy && state.busyAt && Date.now() - state.busyAt > 50000) {
                state.generation++; state.busy = false;
                state.message = 'Trava interna detectada; retomando automaticamente.';
                report();
            }
            pump(); renderFn?.(); report();
        }, 400);
    });
    // ---------- Boot do CLIENTE: licença obrigatória e revogação online ----------
    if (!IS_OWNER) {
        (async () => { await mkEnsureLicense(); if (!license.ok) mkShowLicenseOverlay(); })();
        let licenseCheckBusy = false;
        setInterval(async () => {
            if (licenseCheckBusy) return;
            licenseCheckBusy = true;
            try { await mkEnsureLicense(); } finally { licenseCheckBusy = false; }
            if (!license.ok) mkShowLicenseOverlay(); else mkHideLicenseOverlay();
        }, 60000);
        setInterval(() => {
            if (license.ok && license.exp && Date.now() > license.exp) {
                license.ok = false; license.reason = 'Key expirada.';
            }
            if (!license.ok) mkShowLicenseOverlay(); else mkHideLicenseOverlay();
        }, 3000);
    }
})();

