// ТапНям: сервер рейтинга + раздача index.html.
// Запуск: BOT_TOKEN=123:ABC node server.js   (для проверки в браузере без Telegram добавь ALLOW_GUEST=1)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ALLOW_GUEST = process.env.ALLOW_GUEST === '1';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');

// ---------- хранилище (в памяти + файл) ----------
const board = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')))) board.set(k, v); } catch (e) {}
// Постоянное хранилище в бесплатном Upstash Redis (иначе на бесплатных хостингах файлы стираются при каждом «засыпании»)
const UP_URL = process.env.UPSTASH_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const UP_TOKEN = process.env.UPSTASH_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const UP_KEY = 'tapnyam:board';
async function upCmd(cmd) {
  const r = await fetch(UP_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + UP_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('upstash http ' + r.status);
  return (await r.json()).result;
}
function snapshot() {
  if (board.size > 3000) { // защита от слишком большого значения: оставляем лучших
    const keep = [...board.entries()].sort((a, b) => (b[1].c || 0) - (a[1].c || 0)).slice(0, 3000);
    board.clear(); for (const [k, v] of keep) board.set(k, v);
  }
  return JSON.stringify(Object.fromEntries(board));
}
let saveT = null, saving = false, dirty = false;
async function saveNow() {
  if (saving) { dirty = true; return; }
  saving = true; dirty = false;
  const json = snapshot();
  try { fs.writeFileSync(DATA_FILE + '.tmp', json); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); } catch (e) {}
  if (UP_URL) { try { await upCmd(['SET', UP_KEY, json]); } catch (e) { console.error('upstash save error:', e.message); dirty = true; } }
  saving = false;
  if (dirty) { dirty = false; persist(); }
}
function persist() { clearTimeout(saveT); saveT = setTimeout(saveNow, UP_URL ? 6000 : 1500); }
async function flush() {
  clearTimeout(saveT);
  const json = snapshot();
  try { fs.writeFileSync(DATA_FILE, json); } catch (e) {}
  if (UP_URL) { try { await upCmd(['SET', UP_KEY, json]); } catch (e) {} }
  process.exit(0);
}
process.on('SIGINT', flush); process.on('SIGTERM', flush);
async function loadRemote() {
  if (!UP_URL) return;
  try { const v = await upCmd(['GET', UP_KEY]); if (v) for (const [k, d] of Object.entries(JSON.parse(v))) board.set(k, d); console.log('Upstash: загружено игроков:', board.size); }
  catch (e) { console.error('Upstash не загрузился:', e.message); }
}

// ---------- проверка пользователя Telegram ----------
function verify(initData) {
  if (!BOT_TOKEN || !initData) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].map(([k, v]) => k + '=' + v).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const h = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  if (h.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash))) return null;
  const ad = +p.get('auth_date');
  if (!ad || Date.now() / 1000 - ad > 7 * 86400) return null;
  try { return 'tg' + JSON.parse(p.get('user')).id; } catch (e) { return null; }
}
let lastAuthLog = 0;
function whoIs(initData, guest) {
  const u = verify(initData);
  if (u) return u;
  if (Date.now() - lastAuthLog > 30000 && !(ALLOW_GUEST && guest)) {
    lastAuthLog = Date.now();
    console.log('AUTH FAIL:', !BOT_TOKEN ? 'BOT_TOKEN не задан на сервере' : !initData ? 'клиент не прислал initData (игра открыта не из Telegram?)' : 'подпись не совпала: BOT_TOKEN не от того бота, который открывает игру');
  }
  if (ALLOW_GUEST && /^[a-z0-9]{6,20}$/.test(guest || '')) return 'g' + guest;
  return null;
}

// ---------- проверка и запись данных игрока ----------
const NUM = ['c', 'lv', 'st', 'rb', 'lg', 'g', 'ws', 'pws'], STR = ['lk', 'gk', 'pgk'];
const lastSet = new Map();
function clean(d) {
  if (!d || typeof d !== 'object') return null;
  const o = {};
  o.name = String(d.name || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 14);
  if (!o.name) return null;
  for (const k of NUM) { const v = Math.floor(+d[k]); o[k] = Number.isFinite(v) && v >= 0 ? Math.min(v, 1e300) : 0; }
  for (const k of STR) o[k] = /^[\w-]{0,40}$/.test(d[k] || '') ? String(d[k] || '') : '';
  o.t = Date.now();
  return o;
}
function setDoc(uid, p, data) {
  if (p !== 'board/' + uid) return 'forbidden';
  const now = Date.now(), last = lastSet.get(uid) || [];
  const recent = last.filter(t => now - t < 60000);
  if (recent.length >= 12) return 'rate';
  recent.push(now); lastSet.set(uid, recent);
  const d = clean(data);
  if (!d) return 'invalid';
  board.set(uid, d); persist(); scheduleBroadcast();
  return null;
}

// ---------- запросы ----------
function run(q) {
  if (!q || q.c !== 'board') return [];
  let arr = [...board.entries()].map(([id, data]) => ({ id, data }));
  for (const w of Array.isArray(q.where) ? q.where.slice(0, 4) : []) {
    const [f, op, v] = w;
    if (op === '==' || op === '===') arr = arr.filter(x => x.data[f] === v);
  }
  if (Array.isArray(q.orderBy) && typeof q.orderBy[0] === 'string') {
    const [f, dir] = q.orderBy, m = dir === 'desc' ? -1 : 1;
    arr.sort((a, b) => ((a.data[f] > b.data[f]) - (a.data[f] < b.data[f])) * m);
  }
  return arr.slice(0, Math.min(Math.max(+q.limit || 100, 1), 300));
}

// ---------- HTTP ----------
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (req.method === 'POST' && url === '/api/set') {            // сохранение при выходе (sendBeacon)
    let body = '';
    req.on('data', c => { body += c; if (body.length > 16384) req.destroy(); });
    req.on('end', () => {
      try {
        const m = JSON.parse(body), uid = whoIs(m.initData, m.guest);
        const err = uid ? setDoc(uid, m.path, m.data) : 'auth';
        res.writeHead(err ? 400 : 204, CORS); res.end(err || '');
      } catch (e) { res.writeHead(400, CORS); res.end('bad'); }
    });
    return;
  }
  if (url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok ' + board.size); }
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (e, b) => {
      if (e) { res.writeHead(404); return res.end('index.html not found'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); res.end(b);
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

// ---------- WebSocket: живое обновление рейтинга ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16384 });
const clients = new Set();
wss.on('connection', ws => {
  const c = { ws, uid: null, subs: new Map() };
  clients.add(ws); ws._c = c;
  ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
  const send = o => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (m.t === 'auth') { c.uid = whoIs(m.initData, m.guest); if (!c.uid) send({ t: 'err', err: 'auth' }); return; }
    if (m.t === 'sub') {
      if (c.subs.size >= 8) return send({ t: 'err', id: m.id, err: 'too_many' });
      const docs = run(m.q); c.subs.set(m.id, { q: m.q, last: JSON.stringify(docs) });
      return send({ t: 'snap', id: m.id, docs });
    }
    if (m.t === 'unsub') { c.subs.delete(m.id); return; }
    if (m.t === 'get') return send({ t: 'res', id: m.id, docs: run(m.q) });
    if (m.t === 'set') {
      const err = c.uid ? setDoc(c.uid, m.path, m.data) : 'auth';
      return send(err ? { t: 'ack', id: m.id, err } : { t: 'ack', id: m.id });
    }
  });
  ws.on('close', () => clients.delete(ws));
  ws.on('error', () => {});
});
setInterval(() => { for (const ws of clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; try { ws.ping(); } catch (e) {} } }, 30000);

let bT = null;
function scheduleBroadcast() {
  if (bT) return;
  bT = setTimeout(() => {
    bT = null;
    for (const ws of clients) {
      const c = ws._c; if (!c || ws.readyState !== 1) continue;
      for (const [id, s] of c.subs) {
        const docs = run(s.q), j = JSON.stringify(docs);
        if (j !== s.last) { s.last = j; ws.send(JSON.stringify({ t: 'snap', id, docs })); }
      }
    }
  }, 250);
}

loadRemote().then(() => server.listen(PORT, () => console.log('ТапНям: порт ' + PORT + (UP_URL ? ', хранилище: Upstash' : ', хранилище: файл (на бесплатных хостингах пропадёт при перезапуске!)') + (BOT_TOKEN ? '' : '  (BOT_TOKEN не задан' + (ALLOW_GUEST ? ', гости разрешены)' : ': без него никто не сможет сохранять)')))));
