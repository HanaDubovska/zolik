// Žolík: static page + tiny realtime store for online tables (no dependencies)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 8080;
const DATA = process.env.DATA_DIR || '/data';
const FILE = path.join(DATA, 'stoly.json');
const MAX_BODY = 300 * 1024;
const MAX_AGE = 7 * 24 * 3600 * 1000; // tables idle for 7 days are removed
const PATH_RE = /^stoly\/[A-Z]{4}(\/(seats|live)\/[A-Za-z0-9_-]{1,40})?$/;
const COL_RE = /^stoly\/[A-Z]{4}\/seats$/;

let store = new Map(); // path -> {data, t}
try { store = new Map(Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))); } catch {}
let dirty = false;
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of store) if (now - v.t > MAX_AGE) { store.delete(k); dirty = true; }
  if (!dirty) return;
  dirty = false;
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(FILE + '.tmp', JSON.stringify(Object.fromEntries(store))); fs.renameSync(FILE + '.tmp', FILE); }
  catch (e) { console.error('save failed', e.message); }
}, 5000).unref();

const watchers = new Set(); // {res, doc?, col?}
const colDocs = col => [...store].filter(([k]) => k.startsWith(col + '/') && k.split('/').length === col.split('/').length + 1)
  .map(([k, v]) => ({ id: k.split('/').pop(), data: v.data }));
function push(w) {
  const payload = w.doc ? (store.get(w.doc)?.data ?? null) : colDocs(w.col);
  w.res.write('data: ' + JSON.stringify(payload) + '\n\n');
}

const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
const TYPES = { 'manifest.webmanifest': 'application/manifest+json', 'sw.js': 'text/javascript; charset=utf-8', 'icon-192.png': 'image/png', 'icon-512.png': 'image/png', 'apple-touch-icon.png': 'image/png', 'favicon.png': 'image/png' };
const files = Object.fromEntries(Object.keys(TYPES).map(f => [f, fs.readFileSync(path.join(__dirname, 'public', f))]));
const send = (res, code, body, type = 'text/plain; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/^.*\/api\//, '/api/');
  if (req.method === 'GET' && p === '/api/ping') return send(res, 200, 'ok');
  if (req.method === 'GET' && p === '/api/watch') {
    const doc = url.searchParams.get('doc'), col = url.searchParams.get('col');
    if (!(doc && PATH_RE.test(doc)) && !(col && COL_RE.test(col))) return send(res, 400, 'bad path');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
    const w = { res, doc, col };
    watchers.add(w); push(w);
    const hb = setInterval(() => res.write(': hb\n\n'), 25000);
    req.on('close', () => { clearInterval(hb); watchers.delete(w); });
    return;
  }
  if (req.method === 'POST' && p === '/api/set') {
    let body = '', size = 0;
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { send(res, 413, 'too large'); req.destroy(); } else body += c; });
    req.on('end', () => {
      if (res.writableEnded) return;
      let msg; try { msg = JSON.parse(body); } catch { return send(res, 400, 'bad json'); }
      if (!msg || typeof msg.path !== 'string' || !PATH_RE.test(msg.path) || !msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data)) return send(res, 400, 'bad request');
      if (store.size > 5000 && !store.has(msg.path)) return send(res, 507, 'full');
      store.set(msg.path, { data: msg.data, t: Date.now() }); dirty = true;
      for (const w of watchers) if (w.doc === msg.path || (w.col && msg.path.startsWith(w.col + '/'))) push(w);
      send(res, 200, 'ok');
    });
    return;
  }
  const base = p.split('/').pop();
  if (req.method === 'GET' && files[base]) {
    res.writeHead(200, { 'Content-Type': TYPES[base], 'Cache-Control': base === 'sw.js' ? 'no-cache' : 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    return res.end(files[base]);
  }
  if (req.method === 'GET' && (p === '/' || p.endsWith('/index.html') || !p.startsWith('/api/'))) return send(res, 200, page, 'text/html; charset=utf-8'); // no-store so updates show at once
  send(res, 404, 'not found');
});

// ---- voice: audio packets relayed between players of one table over WebSocket ----
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
const rooms = new Map(); // code -> Map(slot -> {ws, pid})
const peerList = room => [...room].map(([slot, v]) => ({ slot, pid: v.pid }));
const sendPeers = room => { const msg = JSON.stringify({ t: 'peers', list: peerList(room) }); for (const v of room.values()) if (v.ws.readyState === 1) v.ws.send(msg); };
server.on('upgrade', (req, sock, head) => {
  const url = new URL(req.url, 'http://x');
  const code = url.searchParams.get('room') || '', pid = url.searchParams.get('pid') || '';
  if (!/\/api\/voice$/.test(url.pathname) || !/^[A-Z]{4}$/.test(code) || !/^[A-Za-z0-9_-]{1,40}$/.test(pid)) return sock.destroy();
  if (url.searchParams.get('ev') === '1') return wss.handleUpgrade(req, sock, head, ws => joinEvents(ws, code));
  wss.handleUpgrade(req, sock, head, ws => {
    let room = rooms.get(code);
    if (!room) rooms.set(code, room = new Map());
    for (const [sl, v] of room) if (v.pid === pid) { v.ws.terminate(); room.delete(sl); } // same player reconnecting
    let slot = 1; while (room.has(slot)) slot++;
    if (slot > 12) return ws.close(1013, 'full');
    room.set(slot, { ws, pid });
    ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
    ws.send(JSON.stringify({ t: 'hello', slot }));
    sendPeers(room);
    ws.on('message', (data, isBinary) => {
      if (!isBinary || data.length > 4000) return;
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
  ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data, isBinary) => {
    if (isBinary || data.length > 2000) return;
    const msg = data.toString();
    for (const o of room) if (o !== ws && o.readyState === 1 && o.bufferedAmount < 64 * 1024) o.send(msg);
  });
  ws.on('close', () => { room.delete(ws); if (!room.size) evRooms.delete(code); });
}
setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 25000).unref();

server.listen(PORT, () => console.log('Žolík beží na porte ' + PORT));
