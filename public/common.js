// Общие помощники SAQ: запросы к серверу, распознавание и озвучка речи.

const SAQ = {
  async api(path, body) {
    const res = await fetch(path, body === undefined ? {} : {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
    return data;
  },

  fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    return `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  },

  esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },

  toast(msg, kind = '') {
    let box = document.querySelector('.toasts');
    if (!box) { box = document.createElement('div'); box.className = 'toasts'; document.body.appendChild(box); }
    const t = document.createElement('div');
    t.className = 'toast ' + kind;
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => t.remove(), 6000);
  },

  // ------------------------------------------------------------ состояние сервера

  _status: null,
  async getStatus() {
    if (!SAQ._status) SAQ._status = SAQ.api('/api/status').catch(() => ({}));
    return SAQ._status;
  },

  isAndroid: /android/i.test(navigator.userAgent),

  // ------------------------------------------------------------ озвучка
  // Порядок: живой голос ElevenLabs (если настроен на сервере) →
  // нейросетевой голос браузера (Edge: Svetlana/Dmitry Online Natural, Android: Google) →
  // любой русский голос.

  voices: [],
  loadVoices() {
    const v = 'speechSynthesis' in window ? speechSynthesis.getVoices() : [];
    if (v.length) SAQ.voices = v;
    return SAQ.voices;
  },

  pickVoice(kind) {
    const lang = kind === 'kk' ? /^kk/i : /^ru/i;
    const list = SAQ.loadVoices().filter((v) => lang.test(v.lang));
    if (!list.length) return null;
    const natural = /natural|neural|online|network|enhanced|premium|wavenet/i;
    const female = /svetlana|irina|ekaterina|dariya|milena|alena|aigul|female|женск/i;
    const male = /dmitry|dmitri|pavel|yuri|maxim|daulet|(?<!fe)male|мужск/i;
    const want = kind === 'scammer' ? male : female;
    const score = (v) => (natural.test(v.name) ? 10 : 0) + (want.test(v.name) ? 5 : 0) + (v.localService === false ? 1 : 0);
    return list.slice().sort((x, y) => score(y) - score(x))[0];
  },

  isNatural(voice) {
    return Boolean(voice && /natural|neural|online|network|enhanced|premium|wavenet/i.test(voice.name));
  },

  // Для русского голоса казахские буквы заменяем похожими, иначе он их проглатывает.
  kkToRu(text) {
    const map = { 'қ': 'к', 'Қ': 'К', 'ң': 'н', 'Ң': 'Н', 'ғ': 'г', 'Ғ': 'Г', 'ү': 'у', 'Ү': 'У', 'ұ': 'у', 'Ұ': 'У', 'ә': 'а', 'Ә': 'А', 'ө': 'о', 'Ө': 'О', 'і': 'и', 'І': 'И', 'һ': 'х', 'Һ': 'Х' };
    return text.replace(/[қҚңҢғҒүҮұҰәӘөӨіІһҺ]/g, (c) => map[c]);
  },

  _audio: null,
  _speakToken: 0,

  stopSpeaking() {
    SAQ._speakToken++;
    if ('speechSynthesis' in window) speechSynthesis.cancel();
    if (SAQ._audio) { try { SAQ._audio.pause(); } catch {} SAQ._audio = null; }
  },

  async speak(text, kind = 'granny') {
    if (!text) return;
    SAQ.stopSpeaking();
    const token = SAQ._speakToken;
    const st = await SAQ.getStatus();
    if (st && st.tts && st.tts[kind] && !SAQ._serverVoiceBroken) {
      try {
        await SAQ.playServerVoice(text, kind, token);
        return;
      } catch (e) {
        // живой голос не ответил — до конца сессии говорим голосом браузера, чтобы не ждать каждый раз
        SAQ._serverVoiceBroken = true;
        console.warn('Живой голос недоступен, говорю голосом браузера:', e.message);
      }
    }
    if (token !== SAQ._speakToken) return;
    return SAQ.speakBrowser(text, kind);
  },

  async playServerVoice(text, kind, token) {
    // не ждём живой голос дольше 7 секунд
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 7000);
    let res;
    try {
      res = await fetch('/api/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, kind }),
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error('ошибка ' + res.status);
    const blob = await res.blob();
    if (token !== SAQ._speakToken) return;
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    SAQ._audio = audio;
    await new Promise((resolve, reject) => {
      const done = () => { URL.revokeObjectURL(url); resolve(); };
      audio.onended = done;
      audio.onpause = done;
      audio.onerror = () => { URL.revokeObjectURL(url); reject(new Error('не играет')); };
      audio.play().catch(reject);
    });
  },

  // iPhone и некоторые браузеры разрешают озвучку только после нажатия кнопки.
  // Вызываем это прямо в обработчике нажатия — дальше голос работает без ограничений.
  unlockSpeech() {
    if (SAQ._unlocked || !('speechSynthesis' in window)) return;
    SAQ._unlocked = true;
    try {
      const u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      speechSynthesis.speak(u);
    } catch {}
  },

  speakBrowser(text, kind = 'granny') {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window) || !text) return resolve();
      speechSynthesis.cancel();
      let voice = SAQ.pickVoice(kind);
      let say = text;
      let lang = kind === 'kk' ? 'kk-KZ' : 'ru-RU';
      if (kind === 'kk' && !voice) { voice = SAQ.pickVoice('alert'); say = SAQ.kkToRu(text); lang = 'ru-RU'; }
      else if (kind !== 'kk') say = SAQ.kkToRu(text);
      const u = new SpeechSynthesisUtterance(say);
      u.lang = lang;
      if (voice) u.voice = voice;
      const natural = SAQ.isNatural(voice);
      // нейросетевые голоса звучат хуже, если сильно менять высоту — трогаем только скорость
      if (kind === 'granny') { u.rate = natural ? 0.92 : 0.88; u.pitch = natural ? 1 : 1.05; }
      else if (kind === 'scammer') { u.rate = natural ? 1.05 : 1.08; u.pitch = natural || (voice && /dmitr|pavel|yuri|maxim|(?<!fe)male/i.test(voice.name)) ? 1 : 0.6; }
      else { u.rate = 0.95; u.pitch = 1; }
      u.volume = 1;
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      u.onend = finish;
      u.onerror = finish;
      // страховка: браузер иногда не присылает onend
      setTimeout(finish, 3000 + say.length * 140);
      if (speechSynthesis.paused) speechSynthesis.resume();
      speechSynthesis.speak(u);
    });
  },

  // ------------------------------------------------------------ распознавание

  speechSupported() {
    return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  },

  // Слушает микрофон непрерывно. onPhrase получает законченную фразу,
  // onInterim — то, что сейчас распознаётся. pause()/resume() — на время озвучки.
  // ------------------------------------------------------------ микрофон и уровень звука
  // Голос из динамика телефона для браузера звучит как далёкий фон, и его шумоподавление
  // «отрезает» такую речь. Поэтому открываем микрофон сами: без шумоподавления и эхоподавления,
  // с автоусилением. Этот же поток питает индикатор уровня звука.
  micLevel: 0,
  micLoudAt: 0,
  _mic: null,
  async openRawMic() {
    if (SAQ._mic && SAQ._mic.track.readyState === 'live') return SAQ._mic.track;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true, channelCount: 1 },
      });
      const rawTrack = stream.getAudioTracks()[0];
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      // Обработка перед распознаванием: срезаем гул → усиливаем → компрессор выравнивает громкость,
      // чтобы тихий голос из динамика стал как голос рядом с микрофоном.
      const src = ctx.createMediaStreamSource(stream);
      const hp = ctx.createBiquadFilter();
      hp.type = 'highpass'; hp.frequency.value = 120;
      const gain = ctx.createGain();
      gain.gain.value = SAQ.getGain();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -38; comp.knee.value = 12; comp.ratio.value = 6;
      comp.attack.value = 0.005; comp.release.value = 0.2;
      const out = ctx.createMediaStreamDestination();
      src.connect(hp).connect(gain).connect(comp).connect(out);
      const track = out.stream.getAudioTracks()[0] || rawTrack;
      const an = ctx.createAnalyser();
      an.fftSize = 1024;
      comp.connect(an);
      const buf = new Float32Array(an.fftSize);
      const loop = () => {
        if (!SAQ._mic) return;
        an.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        SAQ.micLevel = Math.min(1, rms * 6);
        if (SAQ.micLevel > 0.12) SAQ.micLoudAt = Date.now();
        requestAnimationFrame(loop);
      };
      SAQ._mic = { stream, track, ctx, gain };
      loop();
      return track;
    } catch {
      return null;
    }
  },
  // Чувствительность (усиление микрофона): 1 — без усиления, 6 — максимум.
  getGain() {
    try { return Math.min(6, Math.max(1, Number(localStorage.getItem('saq-gain')) || 3)); } catch { return 3; }
  },
  setGain(v) {
    v = Math.min(6, Math.max(1, Number(v) || 3));
    try { localStorage.setItem('saq-gain', String(v)); } catch {}
    if (SAQ._mic) SAQ._mic.gain.gain.value = v;
  },
  closeRawMic() {
    if (!SAQ._mic) return;
    try { SAQ._mic.stream.getTracks().forEach((t) => t.stop()); SAQ._mic.ctx.close(); } catch {}
    SAQ._mic = null;
    SAQ.micLevel = 0;
  },

  // Язык распознавания: русский или казахский (переключатель на экранах).
  getLang() {
    try { return localStorage.getItem('saq-lang') || 'ru-RU'; } catch { return 'ru-RU'; }
  },
  setLang(lang) {
    try { localStorage.setItem('saq-lang', lang); } catch {}
  },

  // Слушает микрофон непрерывно. onPhrase получает законченную фразу,
  // onInterim — то, что сейчас распознаётся (ещё не утверждено браузером).
  // pause()/resume() — на время озвучки.
  //
  // Важно: Chrome сам завершает распознавание после паузы (на Android — после каждой фразы)
  // и при этом выбрасывает неутверждённый хвост. Мы этот хвост сохраняем и сразу перезапускаемся,
  // чтобы слова не терялись.
  createListener({ lang, onPhrase, onInterim, onState, silenceMs = 1100, rawMic = true }) {
    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Rec) return null;
    lang = lang || SAQ.getLang();
    let rawTrack = null;
    let useTrack = rawMic;
    let lastResultAt = Date.now();
    let sessionStartedAt = Date.now();
    let watchdog = null;
    let rec = null;
    let active = false;
    let paused = false;
    let buffer = '';
    let interim = '';
    let timer = null;
    let restartTimer = null;
    let session = 0;

    const emitInterim = () => { if (onInterim) onInterim((buffer + ' ' + interim).trim()); };

    const flush = () => {
      clearTimeout(timer);
      // если Chrome так и не утвердил хвост — берём его как есть
      if (interim.trim()) { buffer += ' ' + interim; interim = ''; }
      const phrase = buffer.replace(/\s+/g, ' ').trim();
      buffer = '';
      if (onInterim) onInterim('');
      if (phrase && onPhrase) onPhrase(phrase);
    };

    const schedule = (ms) => { clearTimeout(timer); timer = setTimeout(flush, ms); };

    const startSession = () => {
      const my = ++session;
      rec = new Rec();
      rec.lang = lang;
      // На Android непрерывный режим дублирует слова, поэтому слушаем по одной фразе
      // и мгновенно перезапускаемся.
      rec.continuous = !SAQ.isAndroid;
      rec.interimResults = true;
      rec.maxAlternatives = 1;
      rec.onresult = (e) => {
        if (my !== session) return;
        lastResultAt = Date.now();
        let finals = '';
        let live = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) finals += ' ' + r[0].transcript;
          else live += r[0].transcript;
        }
        if (finals) buffer += finals;
        interim = live;
        emitInterim();
        schedule(live ? silenceMs * 1.8 : silenceMs);
      };
      rec.onerror = (e) => {
        if (my !== session) return;
        // браузер не умеет слушать наш поток — возвращаемся к обычному микрофону
        if (rec._withTrack && !['no-speech', 'aborted', 'network'].includes(e.error)) { useTrack = false; return; }
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          active = false;
          onState && onState('denied');
        } else if (e.error === 'network') {
          onState && onState('network');
        }
      };
      rec.onend = () => {
        if (my !== session) return;
        // хвост, который Chrome не успел утвердить, не теряем
        if (interim.trim()) { buffer += ' ' + interim; interim = ''; emitInterim(); schedule(silenceMs); }
        if (active && !paused) {
          clearTimeout(restartTimer);
          restartTimer = setTimeout(() => { if (active && !paused) { try { startSession(); } catch {} } }, 50);
        } else {
          onState && onState(active ? 'paused' : 'stopped');
        }
      };
      sessionStartedAt = Date.now();
      try {
        if (useTrack && rawTrack && rawTrack.readyState === 'live') { rec._withTrack = true; rec.start(rawTrack); }
        else rec.start();
      } catch {
        if (rec._withTrack) { useTrack = false; try { rec._withTrack = false; rec.start(); return; } catch {} }
        restartTimer = setTimeout(() => { if (active && !paused) startSession(); }, 250);
      }
    };

    // Сторож: микрофон слышит речь, а текста нет — значит, распознавание «уснуло». Будим.
    const restartNow = () => {
      if (interim.trim()) { buffer += ' ' + interim; interim = ''; emitInterim(); schedule(silenceMs); }
      kill();
      startSession();
    };
    const startWatchdog = () => {
      clearInterval(watchdog);
      watchdog = setInterval(() => {
        if (!active || paused) return;
        const now = Date.now();
        const quietResults = now - Math.max(lastResultAt, sessionStartedAt);
        const hearsSound = now - SAQ.micLoudAt < 1500;
        if ((hearsSound && quietResults > 3500) || quietResults > 15000) restartNow();
      }, 1000);
    };

    const kill = () => {
      session++;
      clearTimeout(restartTimer);
      try { rec && rec.abort(); } catch {}
      rec = null;
    };

    return {
      async start() {
        if (active) return;
        active = true; paused = false;
        if (rawMic) rawTrack = await SAQ.openRawMic();
        if (!active) return;
        lastResultAt = Date.now();
        startSession();
        startWatchdog();
        onState && onState('listening');
      },
      stop() {
        active = false; paused = false;
        clearTimeout(timer);
        clearInterval(watchdog);
        buffer = ''; interim = '';
        kill();
        if (rawMic) SAQ.closeRawMic();
      },
      // pause() вызывается после того, как фраза уже передана в onPhrase
      pause() {
        if (!active) return;
        paused = true;
        clearTimeout(timer);
        buffer = ''; interim = '';
        kill();
      },
      resume() {
        if (!active || !paused) return;
        paused = false;
        lastResultAt = Date.now();
        startSession();
        onState && onState('listening');
      },
      flushNow: flush,
      get active() { return active; },
    };
  },
};

// ------------------------------------------------------------ иконки (линейные, 24×24)
const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/>',
  headset: '<path d="M3 14h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a9 9 0 0 1 18 0v7a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
  phoneOff: '<path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7a2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-3.33-2.67m-2.67-3.34a19.79 19.79 0 0 1-3.07-8.63A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91"/><path d="M22 2 2 22"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  sliders: '<path d="M4 21v-7"/><path d="M4 10V3"/><path d="M12 21v-9"/><path d="M12 8V3"/><path d="M20 21v-5"/><path d="M20 12V3"/><path d="M1 14h6"/><path d="M9 8h6"/><path d="M17 16h6"/>',
  play: '<path d="M7 4v16l13-8z"/>',
  arrow: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="2"/><path d="M12 8V4"/><path d="M9 13v2"/><path d="M15 13v2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  smartphone: '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/>',
  send: '<path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/>',
};

SAQ.icon = (name) => `<span class="ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg></span>`;

// <i data-i="phone"></i> → svg-иконка
SAQ.paintIcons = (root = document) => {
  root.querySelectorAll('i[data-i]').forEach((el) => { el.outerHTML = SAQ.icon(el.dataset.i); });
};

// Общая шапка: <header class="topbar" data-page="aje"></header>
SAQ.renderHeader = () => {
  const head = document.querySelector('header.topbar[data-page]');
  if (!head) return;
  const page = head.dataset.page;
  const items = [
    ['home', '/', 'home', 'Главная', 'Главная'],
    ['aje', '/aje.html', 'headset', 'Күлпаш апа', 'Ловушка'],
    ['protect', '/protect.html', 'shield', 'Защита', 'Защита'],
    ['library', '/library.html', 'book', 'Библиотека схем', 'Схемы'],
    ['family', '/family.html', 'users', 'Семья', 'Семья'],
  ];
  head.innerHTML = `
    <a class="brand" href="/"><img src="/icon-192.png" alt="">SAQ <small>защита от телефонных мошенников</small></a>
    <nav class="nav">${items.map(([id, href, ic, long, short]) =>
      `<a href="${href}"${id === page ? ' class="on" aria-current="page"' : ''}>${SAQ.icon(ic)}<span class="nl">${long}</span><span class="ns">${short}</span></a>`).join('')}
    </nav>`;
};

SAQ.renderHeader();
SAQ.paintIcons();

if ('speechSynthesis' in window) {
  SAQ.loadVoices();
  speechSynthesis.onvoiceschanged = () => SAQ.loadVoices();
}

// Регистрация приложения (нужна, чтобы SAQ ставился на телефон как приложение)
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
