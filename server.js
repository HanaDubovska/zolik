// Žolík: static page + small realtime store for online tables + voice / live-event relay
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');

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

// ---------- optional Google sign-in and win statistics ----------
const GID = process.env.GOOGLE_CLIENT_ID || '', GSECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const GOOGLE_ON = !!(GID && GSECRET && PUBLIC_URL);
const TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token'; // overridable only for tests
const AUTH_URL = process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const SECURE = PUBLIC_URL.startsWith('https://');
const ACC_FILE = path.join(DATA, 'ucty.json');
const SESSION_AGE = 180 * 24 * 3600 * 1000;
let acc = { users: {}, sessions: {}, pids: {}, done: {} }; // users by Google id; sessions by hashed token; pid -> user id
try { const a = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')); for (const k of Object.keys(acc)) if (a[k] && typeof a[k] === 'object') acc[k] = a[k]; } catch {}
let accDirty = false;
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of Object.entries(acc.sessions)) if (now - v.t > SESSION_AGE) { delete acc.sessions[k]; accDirty = true; }
  for (const [k, t] of Object.entries(acc.done)) if (now - t > MAX_AGE) { delete acc.done[k]; accDirty = true; }
  if (!accDirty) return; accDirty = false;
  try { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(ACC_FILE + '.tmp', JSON.stringify(acc), { mode: 0o600 }); fs.renameSync(ACC_FILE + '.tmp', ACC_FILE); }
  catch (e) { console.error('save failed', e.message); }
}, 5000).unref();
const sha = x => crypto.createHash('sha256').update(x).digest('hex');
const cookies = req => Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x.length === 2).map(([k, v]) => [k, decodeURIComponent(v)]));
const cookie = (name, val, maxAge) => `${name}=${encodeURIComponent(val)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`;
function userOf(req) {
  const tok = cookies(req).zs; if (!tok || tok.length > 100) return null;
  const s = acc.sessions[sha(tok)]; if (!s || Date.now() - s.t > SESSION_AGE) return null;
  return acc.users[s.uid] ? s.uid : null;
}
const pubUser = u => ({ name: u.name, rounds: u.rounds | 0, wins: u.wins | 0, seconds: u.seconds | 0, points: u.points | 0 });
function redirect(res, to, extra = {}) { res.writeHead(302, { ...SEC, Location: to, 'Cache-Control': 'no-store', ...extra }); res.end(); }
// a round of an online table ended: winner 2 points, second place 1 point, others 0
function recordRound(code, d) {
  const pl = Array.isArray(d.players) ? d.players.filter(p => p && typeof p.id === 'string') : [];
  if (acc.done[code + ':' + (d.round | 0)] || pl.length < 2) return;
  acc.done[code + ':' + (d.round | 0)] = Date.now(); accDirty = true;
  const last = pl.map(p => Number.isFinite(+p.last) ? +p.last : 9999);
  const seen = new Set();
  pl.forEach((p, i) => {
    const uid = acc.pids[p.id]; if (!uid || !acc.users[uid] || seen.has(uid)) return; seen.add(uid);
    const place = 1 + last.filter(x => x < last[i]).length, u = acc.users[uid];
    u.rounds = (u.rounds | 0) + 1;
    if (place === 1) { u.wins = (u.wins | 0) + 1; u.points = (u.points | 0) + 2; }
    else if (place === 2) { u.seconds = (u.seconds | 0) + 1; u.points = (u.points | 0) + 1; }
  });
}
async function authCallback(req, res, url) {
  const st = cookies(req).zst, code = url.searchParams.get('code');
  if (!GOOGLE_ON || !st || st !== url.searchParams.get('state') || !code) return redirect(res, PUBLIC_URL + '/#prihlasenie-zlyhalo', { 'Set-Cookie': cookie('zst', '', 0) });
  try {
    const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: GID, client_secret: GSECRET, redirect_uri: PUBLIC_URL + '/api/auth/callback', grant_type: 'authorization_code' }), signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    // the token comes straight from Google over TLS, so its claims can be read without a separate signature check
    const c = JSON.parse(Buffer.from(String(j.id_token || '').split('.')[1] || '', 'base64url').toString('utf8'));
    if (!r.ok || c.aud !== GID || !['accounts.google.com', 'https://accounts.google.com'].includes(c.iss) || !(c.exp * 1000 > Date.now()) || !c.sub) throw new Error('bad token');
    const uid = sha('g:' + c.sub).slice(0, 24);
    const name = String(c.given_name || c.name || 'Hráč').slice(0, 16) + (c.family_name ? ' ' + String(c.family_name)[0] + '.' : '');
    acc.users[uid] = { ...(acc.users[uid] || {}), name };
    const tok = crypto.randomBytes(32).toString('base64url');
    acc.sessions[sha(tok)] = { uid, t: Date.now() }; accDirty = true;
    redirect(res, PUBLIC_URL + '/', { 'Set-Cookie': [cookie('zs', tok, SESSION_AGE / 1000), cookie('zst', '', 0)] });
  } catch (e) { console.error('google sign-in failed', e.message); redirect(res, PUBLIC_URL + '/#prihlasenie-zlyhalo', { 'Set-Cookie': cookie('zst', '', 0) }); }
}
function readJson(req, res, cb) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '') || !sameOrigin(req)) return send(res, 403, 'forbidden');
  const chunks = []; let size = 0;
  req.on('data', c => { size += c.length; if (size > MAX_BODY) { send(res, 413, 'too large'); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { if (res.writableEnded) return; let m; try { m = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, 'bad json'); } cb(m); });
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
  if (req.method === 'GET' && p === '/api/me') {
    const uid = userOf(req);
    return send(res, 200, JSON.stringify({ google: GOOGLE_ON, user: uid ? pubUser(acc.users[uid]) : null }), 'application/json');
  }
  if (req.method === 'GET' && p === '/api/stats') {
    const list = Object.values(acc.users).filter(u => (u.rounds | 0) > 0).map(pubUser)
      .sort((a, b) => b.points - a.points || b.wins - a.wins || a.rounds - b.rounds).slice(0, 30);
    return send(res, 200, JSON.stringify(list), 'application/json');
  }
  if (req.method === 'GET' && p === '/api/auth/google') {
    if (!GOOGLE_ON) return send(res, 404, 'sign-in is not set up');
    const state = crypto.randomBytes(16).toString('base64url');
    const q = new URLSearchParams({ client_id: GID, redirect_uri: PUBLIC_URL + '/api/auth/callback', response_type: 'code', scope: 'openid profile', state, prompt: 'select_account' });
    return redirect(res, AUTH_URL + '?' + q, { 'Set-Cookie': cookie('zst', state, 600) });
  }
  if (req.method === 'GET' && p === '/api/auth/callback') { authCallback(req, res, url); return; }
  if (req.method === 'POST' && p === '/api/logout') return readJson(req, res, m => {
    const uid = userOf(req), pid = m && String(m.pid || '');
    if (uid && acc.pids[pid] === uid) delete acc.pids[pid];
    const tok = cookies(req).zs; if (tok) { delete acc.sessions[sha(tok)]; accDirty = true; }
    res.setHeader('Set-Cookie', cookie('zs', '', 0)); send(res, 200, 'ok');
  });
  if (req.method === 'POST' && p === '/api/bind') return readJson(req, res, m => {
    // ties this browser's player id to the signed-in account, so its online results count
    const uid = userOf(req); if (!uid || !m || !PID_RE.test(String(m.pid || ''))) return send(res, 403, 'forbidden');
    if (acc.pids[m.pid] !== uid) { acc.pids[m.pid] = uid; accDirty = true; }
    send(res, 200, 'ok');
  });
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
      if (msg.path === table && msg.data.status === 'end' && old && old.data.status === 'play') recordRound(table.split('/')[1], msg.data);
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
