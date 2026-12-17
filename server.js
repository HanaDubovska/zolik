// Žolík: static page + small realtime store for online tables + voice / live-event relay
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 8080;
const DATA = process.env.DATA_DIR || '/data';
const FILE = path.join(DATA, 'stoly.json');
const MAX_BODY = 64 * 1024;               // one table state is a few kB
const MAX_STORE_BYTES = 32 * 1024 * 1024; // total kept in memory / on disk
const MAX_DOCS = 5000;
const MAX_AGE = 7 * 24 * 3600 * 1000;     // tables idle for 7 days are removed
const CODE = '[A-Z]{6}';
const PATH_RE = new RegExp(`^stoly/${CODE}(/(seats|live)/[A-Za-z0-9_-]{1,40})?$`);
const COL_RE = new RegExp(`^stoly/${CODE}/seats$`);
const CODE_RE = new RegExp(`^${CODE}$`);
const PID_RE = /^[A-Za-z0-9_-]{1,40}$/;

// ---------- store ----------
let store = new Map(); // path -> {data, t, n}
let storeBytes = 0;
try {
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) {
    if (!PATH_RE.test(k) || !v || typeof v.data !== 'object') continue;
    const n = JSON.stringify(v.data).length;
    store.set(k, { data: v.data, t: +v.t || Date.now(), n }); storeBytes += n;
  }
} catch {}
let dirty = false;
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of store) if (now - v.t > MAX_AGE) { store.delete(k); storeBytes -= v.n; dirty = true; }
  if (!dirty) return;
  dirty = false;
  try {
    fs.mkdirSync(DATA, { recursive: true });
    const out = {}; for (const [k, v] of store) out[k] = { data: v.data, t: v.t };
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(out), { mode: 0o600 }); fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('save failed', e.message); }
}, 5000).unref();
const tableExists = code => store.has('stoly/' + code);

// ---------- per-client limits (behind Cloudflare the real address is in CF-Connecting-IP) ----------
const ipOf = req => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?').slice(0, 64);
const buckets = new Map(); // key -> {tokens, t}
function allow(key, rate, burst) { // token bucket: rate per second
  const now = Date.now(); let b = buckets.get(key);
  if (!b) buckets.set(key, b = { tokens: burst, t: now });
  b.tokens = Math.min(burst, b.tokens + (now - b.t) / 1000 * rate); b.t = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1; return true;
}
setInterval(() => { const old = Date.now() - 600000; for (const [k, b] of buckets) if (b.t < old) buckets.delete(k); }, 60000).unref();
const conns = new Map(); // ip -> open long-lived connections (SSE + WebSocket)
const MAX_CONN_PER_IP = 40, MAX_CONN_TOTAL = 1000;
let connTotal = 0;
function connOpen(ip) { const n = conns.get(ip) || 0; if (n >= MAX_CONN_PER_IP || connTotal >= MAX_CONN_TOTAL) return false; conns.set(ip, n + 1); connTotal++; return true; }
function connClose(ip) { const n = (conns.get(ip) || 1) - 1; if (n > 0) conns.set(ip, n); else conns.delete(ip); connTotal--; }
// a browser page of another site must not use this server (Origin, when sent, has to match Host)
function sameOrigin(req) {
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

// ---------- SSE watchers ----------
const watchers = new Set(); // {res, doc?, col?}
const colDocs = col => [...store].filter(([k]) => k.startsWith(col + '/') && k.split('/').length === col.split('/').length + 1)
  .map(([k, v]) => ({ id: k.split('/').pop(), data: v.data }));
function push(w) {
  const payload = w.doc ? (store.get(w.doc)?.data ?? null) : colDocs(w.col);
  w.res.write('data: ' + JSON.stringify(payload) + '\n\n');
}

// ---------- static files ----------
const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const TYPES = { 'manifest.webmanifest': 'application/manifest+json', 'sw.js': 'text/javascript; charset=utf-8', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'favicon.png': 'image/png' };
const files = Object.fromEntries(Object.keys(TYPES).map(f => [f, fs.readFileSync(path.join(__dirname, 'public', f))]));
const SEC = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=(), payment=(), usb=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self' blob:; manifest-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
const send = (res, code, body, type = 'text/plain; charset=utf-8', cache = 'no-store') => {
  res.writeHead(code, { ...SEC, 'Content-Type': type, 'Cache-Control': cache });
  res.end(body);
};

const server = http.createServer((req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, 'bad url'); }
  const p = url.pathname.replace(/^.*\/api\//, '/api/');
  const ip = ipOf(req);
  if (req.method === 'GET' && p === '/api/ping') return send(res, 200, 'ok');
  if (p.startsWith('/api/') && !allow('api:' + ip, 30, 120)) return send(res, 429, 'slow down');
  if (req.method === 'GET' && p === '/api/watch') {
    const doc = url.searchParams.get('doc'), col = url.searchParams.get('col');
    if (!(doc && PATH_RE.test(doc)) && !(col && COL_RE.test(col))) return send(res, 400, 'bad path');
    // guessing table codes: only a few lookups of tables that do not exist are allowed
    const table = (doc || col).split('/').slice(0, 2).join('/');
    if (!store.has(table) && !allow('miss:' + ip, 0.05, 20)) return send(res, 429, 'slow down');
    if (!sameOrigin(req) || !connOpen(ip)) return send(res, 429, 'too many connections');
    res.writeHead(200, { ...SEC, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    const w = { res, doc, col };
    watchers.add(w); push(w);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => { clearInterval(hb); watchers.delete(w); connClose(ip); });
    return;
  }
  if (req.method === 'POST' && p === '/api/set') {
    // JSON only and same origin: a form on another site cannot write here
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '') || !sameOrigin(req)) return send(res, 403, 'forbidden');
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { send(res, 413, 'too large'); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (res.writableEnded) return;
      let msg; try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, 'bad json'); }
      if (!msg || typeof msg.path !== 'string' || !PATH_RE.test(msg.path) || !msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) return send(res, 400, 'bad request');
      const table = msg.path.split('/').slice(0, 2).join('/');
      if (msg.path !== table && !store.has(table)) return send(res, 404, 'no such table'); // seats/live only for existing tables
      const n = JSON.stringify(msg.data).length, old = store.get(msg.path);
      if (!old && store.size >= MAX_DOCS) return send(res, 507, 'full');
      if (storeBytes - (old ? old.n : 0) + n > MAX_STORE_BYTES) return send(res, 507, 'full');
      store.set(msg.path, { data: msg.data, t: Date.now(), n }); storeBytes += n - (old ? old.n : 0); dirty = true;
      if (msg.path !== table) { const tb = store.get(table); if (tb) tb.t = Date.now(); }
      for (const w of watchers) if (w.doc === msg.path || (w.col && msg.path.startsWith(w.col + '/'))) push(w);
      send(res, 200, 'ok');
    });
    return;
  }
  if (p.startsWith('/api/')) return send(res, 404, 'not found');
  const base = p.split('/').pop();
  if (req.method === 'GET' && files[base]) return send(res, 200, files[base], TYPES[base], base === 'sw.js' ? 'no-cache' : 'public, max-age=86400');
  if (req.method === 'GET' || req.method === 'HEAD') return send(res, 200, page, 'text/html; charset=utf-8'); // no-store so updates show at once
  send(res, 405, 'method not allowed');
});
server.headersTimeout = 20000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 65000;

// ---------- voice: audio packets relayed between players of one table over WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
const rooms = new Map(); // code -> Map(slot -> {ws, pid})
const peerList = room => [...room].map(([slot, v]) => ({ slot, pid: v.pid }));
const sendPeers = room => { const msg = JSON.stringify({ t: 'peers', list: peerList(room) }); for (const v of room.values()) if (v.ws.readyState === 1) v.ws.send(msg); };
// only players of the table may join its call (pid must be seated at the table)
function isPlayer(code, pid) {
  const t = store.get('stoly/' + code)?.data;
  return !!(t && Array.isArray(t.players) && t.players.some(p => p && p.id === pid)) || store.has(`stoly/${code}/seats/${pid}`);
}
server.on('upgrade', (req, sock, head) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch { return sock.destroy(); }
  const code = url.searchParams.get('room') || '', pid = url.searchParams.get('pid') || '', ip = ipOf(req);
  if (!/\/api\/voice$/.test(url.pathname) || !CODE_RE.test(code) || !PID_RE.test(pid) || !sameOrigin(req)
      || !tableExists(code) || !isPlayer(code, pid) || !allow('ws:' + ip, 1, 20) || !connOpen(ip)) {
    sock.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return sock.destroy();
  }
  wss.handleUpgrade(req, sock, head, ws => {
    ws.on('close', () => connClose(ip));
    ws.on('error', () => {});
    ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
    if (url.searchParams.get('ev') === '1') return joinEvents(ws, code);
    let room = rooms.get(code);
    if (!room) rooms.set(code, room = new Map());
    for (const [sl, v] of room) if (v.pid === pid) { v.ws.terminate(); room.delete(sl); } // same player reconnecting
    let slot = 1; while (room.has(slot)) slot++;
    if (slot > 12) return ws.close(1013, 'full');
    room.set(slot, { ws, pid });
    ws.send(JSON.stringify({ t: 'hello', slot }));
    sendPeers(room);
    ws.on('message', (data, isBinary) => {
      if (!isBinary || data.length > 4000 || !allow('vp:' + ip + pid, 40, 80)) return;
      const out = Buffer.allocUnsafe(data.length + 1); out[0] = slot; data.copy(out, 1);
      for (const [sl, v] of room) if (sl !== slot && v.ws.readyState === 1 && v.ws.bufferedAmount < 256 * 1024) v.ws.send(out, { binary: true });
    });
    ws.on('close', () => {
      if (room.get(slot)?.ws === ws) room.delete(slot);
      if (room.size) sendPeers(room); else rooms.delete(code);
    });
  });
});
// live events (e.g. a card being dragged) relayed as small text messages to the other players of the table
const evRooms = new Map(); // code -> Set(ws)
function joinEvents(ws, code) {
  let room = evRooms.get(code);
  if (!room) evRooms.set(code, room = new Set());
  if (room.size >= 16) return ws.close(1013, 'full');
  room.add(ws);
  ws.on('message', (data, isBinary) => {
    if (isBinary || data.length > 2000 || !allow('ev:' + code, 60, 120)) return;
    const msg = data.toString();
    for (const o of room) if (o !== ws && o.readyState === 1 && o.bufferedAmount < 64 * 1024) o.send(msg);
  });
  ws.on('close', () => { room.delete(ws); if (!room.size) evRooms.delete(code); });
}
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 25000).unref();

server.listen(PORT, () => console.log('Žolík beží na porte ' + PORT));
