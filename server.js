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
let saveT = null;
function persist() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(board))); fs.renameSync(tmp, DATA_FILE); } catch (e) { console.error('save error', e.message); }
  }, 1500);
}
function flush() { try { fs.writeFileSync(DATA_FILE, JSON.stringify(Object.fromEntries(board))); } catch (e) {} process.exit(0); }
process.on('SIGINT', flush); process.on('SIGTERM', flush);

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
function whoIs(initData, guest) {
  const u = verify(initData);
  if (u) return u;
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

server.listen(PORT, () => console.log('ТапНям: http://localhost:' + PORT + (BOT_TOKEN ? '' : '  (BOT_TOKEN не задан' + (ALLOW_GUEST ? ', гости разрешены)' : ': без него никто не сможет сохранять)'))));
