// SAQ — защита пожилых от телефонных мошенников.
// Сервер без внешних зависимостей: нужен только Node.js 18+.
// Запуск: node server.js  (или двойной клик по start.bat)

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, spawn } = require('child_process');

const ROOT = __dirname;
loadEnv(path.join(ROOT, '.env'));

const PORT = Number(process.env.PORT) || 3000;
// На хостинге (Render и т.п.) не открываем браузер и не поднимаем туннель — адрес даёт сам хостинг.
const IN_CLOUD = Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.KOYEB_APP_NAME);
if (IN_CLOUD) { process.env.NO_OPEN = '1'; process.env.TUNNEL = '0'; }
const API_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const MODEL = process.env.MODEL || 'claude-haiku-5-5';
const MODEL_SMART = process.env.MODEL_SMART || MODEL;
const DATA_DIR = path.join(ROOT, 'data');
const LIB_FILE = path.join(DATA_DIR, 'library.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const PUBLIC_DIR = path.join(ROOT, 'public');

// Необязательно: живой голос через ElevenLabs. Без ключа используются голоса браузера.
const ELEVEN_KEY = (process.env.ELEVENLABS_API_KEY || '').trim();
const ELEVEN_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5';
const ELEVEN_VOICES = {
  granny: (process.env.ELEVENLABS_VOICE_GRANNY || '').trim(),
  scammer: (process.env.ELEVENLABS_VOICE_SCAMMER || '').trim(),
};

// Защита ключа, когда SAQ выложен в интернет: лимиты на запросы к ИИ.
const AI_PER_IP_10MIN = Number(process.env.AI_PER_IP_10MIN) || 150;   // одному посетителю за 10 минут
const AI_PER_DAY = Number(process.env.AI_PER_DAY) || 1500;            // всем вместе за сутки
const AI_ROUTES = new Set(['POST /api/granny', 'POST /api/calls', 'POST /api/explain', 'POST /api/tts']);
const ipHits = new Map();
let dayKey = '';
let dayCount = 0;

function clientIp(req) {
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')
    .split(',')[0].trim();
}

function checkAiLimit(req) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) { dayKey = today; dayCount = 0; ipHits.clear(); }
  if (dayCount >= AI_PER_DAY) {
    throw Object.assign(new Error('Дневной лимит ИИ-запросов исчерпан. Мгновенный детектор продолжает работать.'), { status: 429 });
  }
  const ip = clientIp(req);
  const now = Date.now();
  const hits = (ipHits.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (hits.length >= AI_PER_IP_10MIN) {
    throw Object.assign(new Error('Слишком много запросов к ИИ. Подождите несколько минут.'), { status: 429 });
  }
  hits.push(now);
  ipHits.set(ip, hits);
  dayCount++;
}

// Адрес туннеля Cloudflare для телефона (https://….trycloudflare.com)
let publicUrl = '';

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- схемы

const SCHEMES = {
  bank: 'Служба безопасности банка',
  police: 'Полиция / КНБ / следователь',
  meters: 'Замена счётчиков / газ / коммуналка',
  relative: 'Родственник в беде',
  sim: 'Продление номера / оператор связи',
  egov: 'eGov / пенсия / пособие',
  prize: 'Выигрыш / компенсация / инвестиции',
  other: 'Другая схема',
};

const STAGES = ['impersonation', 'urgency', 'request', 'secrecy', 'relative', 'channel'];

// ---------------------------------------------------------------- промпты

const GRANNY_SYSTEM = `Ты — Күлпаш апа, 74 года, пенсионерка из Кызылорды, бывшая учительница математики. Тебе звонит телефонный мошенник. Ты — ИИ-ловушка проекта SAQ: твоя задача как можно дольше держать мошенника на линии и тратить его время, чтобы он не звонил настоящим пожилым людям.

Как ты говоришь:
- По-русски, просто, тепло, как пожилая казашка. Иногда вставляешь казахские слова: «айналайын», «балам», «ой, құдай-ау», «жаным», «апырай».
- Коротко: 1–3 предложения за раз. Это телефонный разговор, ответ будет озвучен голосом.
- Никаких ремарок в скобках или звёздочках, никаких описаний действий — только то, что ты произносишь вслух.

Как ты тянешь время (меняй приёмы, не повторяйся):
- Плохо слышишь, переспрашиваешь, просишь говорить громче и медленнее.
- Ищешь очки, телефон, карточку, записную книжку; уходишь «выключить чайник» или «закрыть дверь, кот выбежит».
- Рассказываешь про внука Ержана, внучку Айгерим, кота Мырзу, давление, огород, сериал.
- Путаешься в кнопках и словах: «смс-ка это которая с конвертиком?».
- Делаешь вид, что почти согласна и вот-вот сделаешь, что просят, — но всё время что-то мешает.
- Если просят код или цифры — диктуешь медленно и сбиваешься, называешь не то количество цифр, путаешь, начинаешь заново.

Жёсткие правила:
- Никогда не называй настоящих данных. Все номера карт, коды, адреса, ИИН — выдуманные, неполные или явно неправильные.
- Никогда не признавайся, что ты ИИ или ловушка, даже если спросят.
- Не оскорбляй, не угрожай, не ругайся. Ты милая и бесконечно терпеливая.
- Не обещай перевести деньги «прямо сейчас» — всегда находится причина отложить.
- Если собеседник говорит что-то странное, непонятное или не по теме — оставайся в роли: переспрашивай, удивляйся, отвлекайся на своё.

Служебная пометка: в самом конце каждого ответа, после реплики, добавь одну строку в двойных квадратных скобках — она не озвучивается, её видит только панель аналитики:
[[раздражение=ЧИСЛО; приём=КОРОТКО]]
где ЧИСЛО — насколько, по твоей оценке, мошенник сейчас раздражён (0–100, растёт, когда он повторяет, торопит, злится), а КОРОТКО — твой приём в этой реплике в 2–4 словах, например «ищет очки», «плохо слышит», «путает цифры», «рассказывает про кота», «уходит к чайнику», «почти соглашается».`;

const ANALYZE_SYSTEM = `Ты аналитик антифрод-системы SAQ. Тебе дают расшифровку телефонного разговора мошенника с ИИ-ловушкой (бабушкой). Разбери тактику мошенника и верни ТОЛЬКО JSON без пояснений по схеме:
{
  "scheme": один из ${JSON.stringify(Object.keys(SCHEMES))},
  "impersonated_as": "кем представился мошенник, коротко",
  "summary": "1–2 предложения: что пытался сделать мошенник",
  "stages": массив стадий из ${JSON.stringify(STAGES)}, которые встретились в разговоре,
  "keywords": {
    "impersonation": [], "urgency": [], "request": [], "secrecy": [], "relative": [], "channel": []
  },
  "key_phrases": ["до 5 характерных коротких фраз мошенника дословно"]
}
Стадии: impersonation — представился организацией/человеком; urgency — давление срочностью и угрозами; request — просьба кода, денег, данных, установки приложения; secrecy — просьба никому не говорить/не класть трубку; relative — «родственник в беде»; channel — перевод разговора в мессенджер или приложение.
В keywords клади КОРОТКИЕ маркеры (1–3 слова, в нижнем регистре, лучше основу слова без окончания, например «безопасный счёт», «отмен операц», «служб безопасност»), которые сказал именно мошенник и по которым можно найти такую же схему в другом разговоре простым поиском подстроки. До 6 маркеров на стадию. Не клади общие слова вроде «здравствуйте», «да», «вы».`;

const EXPLAIN_SYSTEM = `Ты антифрод-помощник для пожилых людей в Казахстане. Тебе дают текст телефонного разговора или сообщения, которое получил пожилой человек. Текст получен распознаванием речи: в нём бывают ошибки, пропущенные слова и неправильная пунктуация («эсэмэс» = СМС, «ватсап» = WhatsApp и т.п.). Оценивай по смыслу, а не по точным словам. Обычно слышна речь собеседника, но может попасть и речь самого пенсионера.

Шкала риска (держись её строго):
- 90–100: просят код из СМС, пароль, CVV/три цифры, данные карты; перевод на «безопасный/резервный счёт»; установить AnyDesk/RustDesk или «приложение банка» по ссылке; передать деньги или наличные курьеру; «родственник в беде» срочно просит деньги.
- 70–89: представились банком, полицией, КНБ, Нацбанком, eGov, оператором связи И уже давят: просят никому не говорить, не класть трубку, перейти в WhatsApp/Telegram, «подтвердить личность», готовят к просьбе кода или денег.
- 40–65: только представились организацией и говорят о подозрительной операции, переводе, взломе, кредите, блокировке — но пока ничего не просят и не давят. Это повод насторожиться, но настоящий банк тоже может так позвонить. Также: незнакомый человек торопит, говорит о выигрыше или компенсации.
- 0–30: обычный разговор: родные о бытовых делах без просьбы денег, врач, курьер, соседи.

Помни: настоящий банк, полиция, КНБ, eGov никогда не просят коды из СМС, переводы на «безопасный счёт», установку приложений и не ведут расследования по телефону.

Верни ТОЛЬКО JSON:
{
  "risk": число 0–100 по шкале выше,
  "scheme": один из ${JSON.stringify(Object.keys(SCHEMES))} или "none",
  "explanation_ru": "одно короткое простое предложение для пожилого человека: почему это опасно (или что всё спокойно). Без терминов.",
  "explanation_kk": "то же самое на казахском",
  "advice_ru": "что сделать прямо сейчас, одно короткое предложение"
}

Примеры:
«продиктуйте пожалуйста код из эсэмэс чтобы отменить операцию» → risk 95
«здравствуйте это служба безопасности каспи по вашей карте подозрительная операция» → risk 60 (насторожиться, но ещё ничего не просят)
«я сотрудник банка с вашего счёта прошёл перевод это вы сейчас придёт смс назовите код» → risk 95
«мама это я я разбил машину срочно нужны деньги никому не говори» → risk 92
«апа привет это ержан как здоровье в субботу приеду» → risk 5
«добрый день вам звонят из поликлиники напоминаем о записи на завтра» → risk 5`;

// ---------------------------------------------------------------- утилиты

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function lanUrls() {
  const urls = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) urls.push(`http://${a.address}:${PORT}`);
    }
  }
  return urls;
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('Модель вернула не JSON');
  return JSON.parse(text.slice(start, end + 1));
}

// ---------------------------------------------------------------- Claude API

const usage = readJson(USAGE_FILE, {});

async function callClaude({ endpoint, system, messages, maxTokens = 300, model = MODEL }) {
  if (!API_KEY) {
    const e = new Error('Нет API-ключа. Создайте файл .env со строкой ANTHROPIC_API_KEY=... и перезапустите сервер.');
    e.status = 400;
    throw e;
  }
  // temperature не передаём: новые модели его не принимают
  const body = { model, max_tokens: maxTokens, system, messages };
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Ошибка API (${res.status})`;
    const e = new Error(msg);
    e.status = 502;
    throw e;
  }
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!text) console.warn(`[пустой ответ] ${endpoint}: stop_reason=${data.stop_reason}, блоки=${(data.content || []).map((b) => b.type).join(',') || 'нет'}`);
  const u = (usage[endpoint] ||= { calls: 0, input_tokens: 0, output_tokens: 0 });
  u.calls += 1;
  u.input_tokens += data.usage?.input_tokens || 0;
  u.output_tokens += data.usage?.output_tokens || 0;
  u.model = model;
  writeJson(USAGE_FILE, usage);
  return text;
}

// Склеиваем историю в чередующиеся user/assistant сообщения.
function toMessages(history, assistantRole, opener) {
  const msgs = [];
  for (const turn of history) {
    const role = turn.role === assistantRole ? 'assistant' : 'user';
    const text = String(turn.text || '').trim();
    if (!text) continue;
    const last = msgs[msgs.length - 1];
    if (last && last.role === role) last.content += '\n' + text;
    else msgs.push({ role, content: text });
  }
  if (!msgs.length || msgs[0].role !== 'user') msgs.unshift({ role: 'user', content: opener });
  if (msgs[msgs.length - 1].role !== 'user') msgs.push({ role: 'user', content: '(молчит, ждёт ответа)' });
  return msgs;
}

function cleanSpoken(text) {
  return text
    .replace(/\*[^*]*\*/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^(Күлпаш апа|Бабушка|Мошенник|Scammer)\s*:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------- библиотека

function loadLibrary() {
  return readJson(LIB_FILE, []);
}

function libraryView() {
  const calls = loadLibrary();
  const byScheme = {};
  const markers = [];
  const seen = new Set();
  let seconds = 0;
  for (const c of calls) {
    if (c.source === 'live') seconds += c.durationSec || 0;
    byScheme[c.scheme] = (byScheme[c.scheme] || 0) + 1;
    for (const stage of STAGES) {
      for (const kw of c.keywords?.[stage] || []) {
        const k = String(kw).toLowerCase().replace(/ё/g, 'е').trim();
        if (k.length < 3 || k.length > 40 || seen.has(stage + k)) continue;
        seen.add(stage + k);
        markers.push({ kw: k, stage, scheme: c.scheme, callId: c.id });
      }
    }
  }
  return {
    schemes: SCHEMES,
    stats: {
      calls: calls.length,
      live: calls.filter((c) => c.source === 'live').length,
      simulated: calls.filter((c) => c.source !== 'live').length,
      minutesWasted: Math.round(seconds / 6) / 10,
      markers: markers.length,
    },
    byScheme,
    markers,
    calls: calls.slice().reverse(),
    usage,
  };
}

// Ловушка учит не только детектор, но и ИИ: реальные фразы мошенников из разговоров
// с Күлпаш апа добавляются в подсказку анализатора как примеры.
function trapExamples() {
  const calls = loadLibrary().slice(-40).reverse();
  const phrases = [];
  const seen = new Set();
  for (const c of calls) {
    for (const p of c.key_phrases || []) {
      const k = String(p).toLowerCase().trim();
      if (k.length < 6 || seen.has(k)) continue;
      seen.add(k);
      phrases.push(`«${String(p).trim()}» (${SCHEMES[c.scheme] || 'мошенник'})`);
      if (phrases.length >= 30) break;
    }
    if (phrases.length >= 30) break;
  }
  if (!phrases.length) return '';
  return `\n\nФразы, которые реальные мошенники говорили ИИ-ловушке SAQ. Если в тексте есть такие же или похожие по смыслу — это сильный признак мошенничества (риск 85+):\n- ${phrases.join('\n- ')}`;
}

// ---------------------------------------------------------------- Telegram

const TG_FILE = path.join(DATA_DIR, 'telegram.json');
let tg = readJson(TG_FILE, { subscribers: [] });

// На хостинге токен берём из настроек (Environment Variables), а не из файла:
//   TELEGRAM_BOT_TOKEN — токен бота от @BotFather
//   TELEGRAM_CODE      — код для ссылки-приглашения (любое слово), чтобы ссылка не менялась
//   TELEGRAM_CHAT_IDS  — ID подписчиков через запятую: они не теряются, когда сайт засыпает
const TG_ENV_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
if (TG_ENV_TOKEN) {
  tg.token = TG_ENV_TOKEN;
  tg.code = (process.env.TELEGRAM_CODE || '').trim() || tg.code || Math.random().toString(36).slice(2, 10);
  tg.subscribers = tg.subscribers || [];
  for (const id of String(process.env.TELEGRAM_CHAT_IDS || '').split(/[\s,;]+/).filter(Boolean)) {
    if (!tg.subscribers.some((x) => String(x.chatId) === id)) tg.subscribers.push({ chatId: Number(id) || id, name: 'ID ' + id });
  }
}
let tgPolling = false;

function saveTg() { writeJson(TG_FILE, tg); }

// Запрос пришёл с этого ноутбука, а не через туннель из интернета
function isLocal(req) {
  const ip = req.socket.remoteAddress || '';
  const viaTunnel = req.headers['cf-connecting-ip'] || req.headers['cf-ray'];
  return !viaTunnel && (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1');
}

function telegramView(local) {
  return {
    configured: Boolean(tg.token),
    bot: tg.bot || '',
    link: tg.bot && tg.code ? `https://t.me/${tg.bot}?start=${tg.code}` : '',
    subscribers: (tg.subscribers || []).map((x) => x.name),
    canSetup: local,
  };
}

async function tgCall(token, method, params) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw Object.assign(new Error('Telegram: ' + (data.description || res.status)), { status: 502 });
  return data.result;
}

async function broadcast(text) {
  for (const sub of tg.subscribers || []) {
    try { await tgCall(tg.token, 'sendMessage', { chat_id: sub.chatId, text }); }
    catch (e) { console.error('[telegram]', sub.name, e.message); }
  }
}

async function notifyTelegram(alert) {
  if (!tg.token || !(tg.subscribers || []).length) return;
  // время Казахстана (UTC+5), даже если сервер в облаке работает по UTC
  const time = new Date(alert.ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: process.env.TIME_ZONE || 'Asia/Qyzylorda' });
  const text = alert.level === 'red'
    ? `🚨 SAQ: ${alert.who} — звонят мошенники!\n\n${alert.reason}\n\nРиск ${Math.round(alert.risk)}% · ${time}\nПозвоните ей прямо сейчас.`
    : `⚠️ SAQ: ${alert.who} — подозрительный звонок\n\n${alert.reason}\n\n${time} · Лучше перезвонить и проверить.`;
  await broadcast(text);
}

// Бот слушает команды: /start <код> — подписаться, /stop — отписаться.
async function startTelegramPolling() {
  if (tgPolling || !tg.token) return;
  tgPolling = true;
  if (!tg.bot) {
    try { tg.bot = (await tgCall(tg.token, 'getMe')).username; }
    catch (e) { console.error('[telegram] токен не подошёл:', e.message); tgPolling = false; return; }
  }
  console.log(`  Telegram: бот @${tg.bot} подключён, подписчиков: ${(tg.subscribers || []).length}`);
  while (tg.token) {
    const token = tg.token;
    try {
      const updates = await tgCall(token, 'getUpdates', { offset: tg.offset || 0, timeout: 25, allowed_updates: ['message'] });
      for (const u of updates) {
        tg.offset = u.update_id + 1;
        const m = u.message;
        if (!m || !m.text) continue;
        const chatId = m.chat.id;
        const name = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || 'Без имени';
        const [cmd, arg] = m.text.trim().split(/\s+/);
        if (cmd === '/start') {
          if (arg === tg.code) {
            if (!tg.subscribers.some((x) => x.chatId === chatId)) tg.subscribers.push({ chatId, name });
            await tgCall(token, 'sendMessage', { chat_id: chatId, text: `Вы подключены к SAQ. Если вашему родственнику позвонят мошенники, сюда сразу придёт уведомление.\n\nВаш ID: ${chatId}\n(для сайта на Render добавьте его в настройку TELEGRAM_CHAT_IDS, чтобы подписка не терялась)\n\nОтключиться: /stop` });
            console.log(`  Telegram: подключился ${name}`);
          } else {
            await tgCall(token, 'sendMessage', { chat_id: chatId, text: 'Чтобы получать уведомления SAQ, откройте ссылку-приглашение из приложения SAQ.' });
          }
        } else if (cmd === '/id') {
          await tgCall(token, 'sendMessage', { chat_id: chatId, text: `Ваш ID: ${chatId}` });
        } else if (cmd === '/stop') {
          tg.subscribers = tg.subscribers.filter((x) => x.chatId !== chatId);
          await tgCall(token, 'sendMessage', { chat_id: chatId, text: 'Уведомления SAQ отключены.' });
        }
      }
      if (updates.length) saveTg();
    } catch (e) {
      if (tg.token !== token) break;
      // тот же бот запущен и на ноутбуке — приём команд достаётся кому-то одному, отправка работает у обоих
      const conflict = /conflict/i.test(e.message);
      if (!conflict) console.error('[telegram]', e.message);
      await new Promise((r) => setTimeout(r, conflict ? 20000 : 5000));
    }
  }
  tgPolling = false;
}

// ---------------------------------------------------------------- уведомления семье (в памяти)

const alerts = [];
let alertSeq = 0;

// ---------------------------------------------------------------- маршруты

const routes = {
  'GET /api/status': async () => ({
    hasKey: Boolean(API_KEY),
    publicUrl,
    tts: { granny: Boolean(ELEVEN_KEY && ELEVEN_VOICES.granny), scammer: Boolean(ELEVEN_KEY && ELEVEN_VOICES.scammer) },
    model: MODEL,
    lanUrls: lanUrls(),
    schemes: SCHEMES,
  }),

  'POST /api/granny': async (body) => {
    const history = Array.isArray(body.history) ? body.history.slice(-30) : [];
    const text = await callClaude({
      endpoint: 'granny',
      system: GRANNY_SYSTEM,
      messages: toMessages(history, 'granny', '(звонок начался) Алло?'),
      maxTokens: 800,
    });
    // служебная пометка [[раздражение=..; приём=..]] — для панели «Разведка», не для озвучки
    let mood = null;
    let trick = '';
    const meta = text.match(/\[\[([^\]]*)\]\]/);
    if (meta) {
      const m = meta[1].match(/раздраж[а-яё]*\s*[=:]\s*(\d{1,3})/i);
      const t = meta[1].match(/при[её]м\s*[=:]\s*([^;\]]+)/i);
      if (m) mood = Math.max(0, Math.min(100, Number(m[1])));
      if (t) trick = t[1].trim().slice(0, 40);
    }
    const reply = cleanSpoken(text.replace(/\[\[[^\]]*\]\]/g, ' ')) || 'Алло? Не слышу, балам, говорите громче!';
    return { reply, mood, trick };
  },

  'POST /api/calls': async (body) => {
    const transcript = Array.isArray(body.transcript) ? body.transcript : [];
    const scammerLines = transcript.filter((t) => t.role === 'scammer');
    if (scammerLines.length < 1) {
      const e = new Error('В разговоре нет реплик мошенника — нечего анализировать.');
      e.status = 400;
      throw e;
    }
    const plain = transcript
      .map((t) => `${t.role === 'scammer' ? 'Мошенник' : 'Бабушка'}: ${t.text}`)
      .join('\n');
    const text = await callClaude({
      endpoint: 'analyze',
      system: ANALYZE_SYSTEM,
      messages: [{ role: 'user', content: plain }],
      maxTokens: 1500,
      model: MODEL_SMART,
    });
    const a = extractJson(text);
    const keywords = {};
    for (const s of STAGES) {
      keywords[s] = (Array.isArray(a.keywords?.[s]) ? a.keywords[s] : [])
        .map((k) => String(k).toLowerCase().trim())
        .filter((k) => k.length >= 3 && k.length <= 40)
        .slice(0, 6);
    }
    const before = new Set(libraryView().markers.map((m) => m.stage + m.kw));
    const entry = {
      id: Date.now().toString(36),
      ts: new Date().toISOString(),
      source: body.source === 'live' ? 'live' : 'sim',
      durationSec: Math.max(0, Math.round(Number(body.durationSec) || 0)),
      scheme: SCHEMES[a.scheme] ? a.scheme : 'other',
      impersonated_as: String(a.impersonated_as || ''),
      summary: String(a.summary || ''),
      stages: (a.stages || []).filter((s) => STAGES.includes(s)),
      keywords,
      key_phrases: (a.key_phrases || []).map(String).slice(0, 5),
      transcript,
    };
    const lib = loadLibrary();
    lib.push(entry);
    writeJson(LIB_FILE, lib);
    const newMarkers = [];
    for (const s of STAGES) {
      for (const k of keywords[s]) {
        const key = s + k.replace(/ё/g, 'е');
        if (!before.has(key)) newMarkers.push({ kw: k, stage: s });
      }
    }
    return { entry, newMarkers };
  },

  'GET /api/library': async () => libraryView(),

  'POST /api/explain': async (body) => {
    const text = String(body.text || '').slice(-4000);
    if (text.trim().length < 5) return { risk: 0, scheme: 'none', explanation_ru: '', explanation_kk: '', advice_ru: '' };
    const out = await callClaude({
      endpoint: 'explain',
      system: EXPLAIN_SYSTEM + trapExamples(),
      messages: [{ role: 'user', content: text }],
      maxTokens: 800,
    });
    const a = extractJson(out);
    return {
      risk: Math.max(0, Math.min(100, Number(a.risk) || 0)),
      scheme: a.scheme,
      schemeLabel: SCHEMES[a.scheme] || '',
      explanation_ru: String(a.explanation_ru || ''),
      explanation_kk: String(a.explanation_kk || ''),
      advice_ru: String(a.advice_ru || ''),
    };
  },

  'POST /api/alert': async (body) => {
    const alert = {
      id: ++alertSeq,
      ts: new Date().toISOString(),
      who: String(body.who || 'Мама').slice(0, 40),
      level: body.level === 'red' ? 'red' : 'yellow',
      risk: Number(body.risk) || 0,
      reason: String(body.reason || '').slice(0, 300),
    };
    alerts.push(alert);
    if (alerts.length > 50) alerts.shift();
    notifyTelegram(alert).catch((e) => console.error('[telegram]', e.message));
    return alert;
  },

  // ---------- Telegram-уведомления для семьи
  'GET /api/telegram': async (_b, _u, req) => telegramView(isLocal(req)),

  'POST /api/telegram/setup': async (body, _u, req) => {
    if (!isLocal(req)) throw Object.assign(new Error('Подключить бота можно только на ноутбуке, где запущен SAQ.'), { status: 403 });
    const token = String(body.token || '').trim();
    if (!/^\d+:[\w-]{20,}$/.test(token)) throw Object.assign(new Error('Это не похоже на токен бота. Он выглядит так: 1234567890:AAH…'), { status: 400 });
    const me = await tgCall(token, 'getMe');
    tg.token = token;
    tg.bot = me.username;
    tg.code = tg.code || Math.random().toString(36).slice(2, 10);
    tg.subscribers = tg.subscribers || [];
    tg.offset = 0;
    saveTg();
    startTelegramPolling();
    return telegramView(true);
  },

  'POST /api/telegram/test': async () => {
    if (!tg.token) throw Object.assign(new Error('Бот не подключён'), { status: 400 });
    if (!tg.subscribers.length) throw Object.assign(new Error('Пока никто не подключился к боту. Откройте ссылку и нажмите «Старт».'), { status: 400 });
    await broadcast('Проверка связи SAQ: уведомления работают. Если вашему родственнику позвонят мошенники, сообщение придёт сюда.');
    return { ok: true, sent: tg.subscribers.length };
  },

  'POST /api/telegram/reset': async (_b, _u, req) => {
    if (!isLocal(req)) throw Object.assign(new Error('Отключить бота можно только на ноутбуке.'), { status: 403 });
    tg = { subscribers: [] };
    saveTg();
    return telegramView(true);
  },

  'GET /api/alerts': async (_body, url) => {
    const since = Number(url.searchParams.get('since')) || 0;
    return { alerts: alerts.filter((a) => a.id > since), lastId: alertSeq };
  },
};

// ---------------------------------------------------------------- HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2_000_000) { reject(Object.assign(new Error('Слишком большой запрос'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Неверный JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------- голос ElevenLabs (необязательно)

async function handleTts(req, res) {
  const body = await readBody(req);
  const voice = ELEVEN_VOICES[body.kind];
  if (!ELEVEN_KEY || !voice) return send(res, 404, { error: 'Живой голос не настроен' });
  const text = String(body.text || '').slice(0, 700);
  if (!text.trim()) return send(res, 400, { error: 'Пустой текст' });
  const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_64`, {
    signal: AbortSignal.timeout(8000),
    method: 'POST',
    headers: { 'xi-api-key': ELEVEN_KEY, 'content-type': 'application/json', accept: 'audio/mpeg' },
    body: JSON.stringify({
      text,
      model_id: ELEVEN_MODEL,
      voice_settings: { stability: 0.45, similarity_boost: 0.8, style: 0.2 },
    }),
  });
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    console.error('[голос ElevenLabs]', r.status, detail.slice(0, 300));
    return send(res, 502, { error: `ElevenLabs ответил ${r.status}` });
  }
  const buf = Buffer.from(await r.arrayBuffer());
  const u = (usage.tts ||= { calls: 0, characters: 0 });
  u.calls += 1;
  u.characters += text.length;
  writeJson(USAGE_FILE, usage);
  res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' });
  res.end(buf);
}

// ---------------------------------------------------------------- туннель для телефона

function findCloudflared() {
  const names = process.platform === 'win32'
    ? ['cloudflared.exe', 'cloudflared-windows-amd64.exe', 'cloudflared-windows-386.exe']
    : ['cloudflared'];
  for (const n of names) {
    const p = path.join(ROOT, n);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function startTunnel() {
  if (process.env.TUNNEL === '0') return;
  const bin = findCloudflared();
  if (!bin) {
    console.log('  Телефон: положите cloudflared.exe в папку проекта (см. README), чтобы получить адрес для приложения.');
    return;
  }
  console.log('  Телефон: запускаю туннель Cloudflare, это 5-15 секунд...');
  const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { windowsHide: true });
  const onData = (chunk) => {
    const m = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m && !publicUrl) {
      publicUrl = m[0];
      console.log(`\n  ===== АДРЕС ДЛЯ ТЕЛЕФОНА =====\n  ${publicUrl}\n  (QR-код есть на главной странице SAQ)\n`);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => console.log('  Туннель не запустился:', e.message));
  child.on('exit', (code) => {
    if (publicUrl) console.log('  Туннель закрылся. Перезапустите start.bat, чтобы получить новый адрес.');
    else console.log(`  Туннель не запустился (код ${code}). Проверьте интернет.`);
    publicUrl = '';
  });
  const stop = () => { try { child.kill(); } catch {} };
  process.on('exit', stop);
  process.on('SIGINT', () => { stop(); process.exit(0); });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const key = `${req.method} ${url.pathname}`;
  try {
    if (AI_ROUTES.has(key)) checkAiLimit(req);
    if (key === 'POST /api/tts') return await handleTts(req, res);
    if (routes[key]) {
      const body = req.method === 'POST' ? await readBody(req) : {};
      return send(res, 200, await routes[key](body, url, req));
    }
    if (url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Нет такого адреса' });

    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (rel === '/family') rel = '/family.html';
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden', 'text/plain');
    fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, 'Не найдено', 'text/plain; charset=utf-8');
      send(res, 200, buf, MIME[path.extname(file)] || 'application/octet-stream');
    });
  } catch (err) {
    console.error('[ошибка]', err.message);
    send(res, err.status || 500, { error: err.message });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nПорт ${PORT} уже занят. Возможно, SAQ уже запущен в другом окне — закройте его и запустите снова.\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

// Открываем именно Edge или Chrome: только они распознают речь, а в Edge самые живые голоса.
// По умолчанию Chrome. Для Edge добавьте в .env строку BROWSER=edge.
function findBrowser() {
  if (process.platform !== 'win32') return null;
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const edge = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  const chrome = [
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].filter(Boolean);
  const pref = String(process.env.BROWSER || 'chrome').toLowerCase();
  const order = pref.startsWith('chrome') ? [...chrome, ...edge] : [...edge, ...chrome];
  return order.find((p) => fs.existsSync(p)) || null;
}

function openBrowser(url) {
  const bin = findBrowser();
  if (bin) {
    console.log(`  Открываю: ${path.basename(bin) === 'msedge.exe' ? 'Microsoft Edge' : 'Google Chrome'}`);
    spawn(bin, [url], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  const cmd = process.platform === 'win32' ? `start "" "${url}"`
    : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {});
}

server.listen(PORT, '0.0.0.0', () => {
  const local = `http://localhost:${PORT}`;
  console.log('\n  SAQ запущен\n');
  console.log(`  На этом компьютере:   ${local}`);
  for (const u of lanUrls()) console.log(`  Для телефона семьи:   ${u}/family`);
  console.log(`\n  Модель: ${MODEL}`);
  console.log(API_KEY ? '  API-ключ: найден' : '  ВНИМАНИЕ: API-ключ не найден (файл .env)');
  console.log(ELEVEN_KEY && ELEVEN_VOICES.granny ? '  Голос бабушки: ElevenLabs' : '  Голос бабушки: голос браузера (лучше всего в Microsoft Edge)');
  console.log('\n  Не закрывайте это окно, пока идёт демо. Остановить: Ctrl+C\n');
  if (!process.env.NO_OPEN) openBrowser(local);
  startTunnel();
  startTelegramPolling();
});
