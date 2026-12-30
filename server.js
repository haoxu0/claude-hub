'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');
const lib = require('./lib');

const STATE = process.env.CLAUDE_HUB_DIR || path.join(os.homedir(), '.claude-hub');
const TOKEN_FILE = path.join(STATE, 'token');

function loadToken() {
  fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { /* first run */ }
  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
  return token;
}
const TOKEN = loadToken();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const COOKIE = sha('cookie:' + TOKEN).toString('hex');
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

const fail = (status, message) => Object.assign(new Error(message), { status });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function authed(req) {
  const m = /(?:^|;\s*)hub=([0-9a-f]+)/.exec(req.headers.cookie || '');
  return !!m && same(m[1], COOKIE);
}
function sameOrigin(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

// ---- typing into a live session: a hidden `claude attach`, exactly like a second terminal ----
const writers = new Map();
function writer(session) {
  let w = writers.get(session.sid);
  if (w) return w;
  const p = pty.spawn(lib.CLAUDE, ['attach', session.short], { name: 'xterm-256color', cols: 120, rows: 40, cwd: os.homedir(), env: lib.childEnv });
  w = { p, last: 0, queue: Promise.resolve(), idle: null };
  p.onData(() => { w.last = Date.now(); });
  p.onExit(() => { clearTimeout(w.idle); if (writers.get(session.sid) === w) writers.delete(session.sid); });
  const started = Date.now();
  w.ready = (async () => {
    // A busy session redraws constantly, so stop waiting for quiet after a while.
    while (Date.now() - started < 5000) {
      await sleep(100);
      if (w.last && Date.now() - started > 1200 && Date.now() - w.last > 500) return;
    }
    if (!w.last) throw fail(504, 'Could not connect to the session');
  })();
  w.ready.catch(() => p.kill());
  writers.set(session.sid, w);
  return w;
}

async function liveSession(sid) {
  const s = await lib.getSession(sid, true);
  if (!s) throw fail(404, 'Session not found');
  if (s.mode === 'readonly') throw fail(409, 'This session is open in a regular terminal or IDE and is read-only here');
  if (s.mode === 'stopped') throw fail(409, 'Session is stopped. Wake it first.');
  return s;
}

function type(sid, action) {
  return liveSession(sid).then((s) => {
    const w = writer(s);
    const run = w.queue.then(async () => {
      await w.ready;
      await action(w.p);
      clearTimeout(w.idle);
      w.idle = setTimeout(() => w.p.kill(), 120000);
    });
    w.queue = run.catch(() => {});
    return run;
  });
}

function send(sid, raw) {
  // Strip control characters so message text can never act as key presses.
  const text = String(raw || '').replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
  if (!text) throw fail(400, 'Message is empty');
  return type(sid, async (p) => {
    // A dialog would treat text and Enter as an answer, so check right before typing.
    const now = await liveSession(sid);
    if (now.status === 'waiting') throw fail(409, 'Claude is waiting for your answer. Respond in the Terminal view.');
    p.write(`\x1b[200~${text}\x1b[201~`);
    await sleep(350);
    p.write('\r');
  });
}

function checkDir(dir) {
  const full = path.resolve(String(dir || '').replace(/^~(?=$|\/)/, os.homedir()));
  try { if (fs.statSync(full).isDirectory()) return full; } catch { /* below */ }
  throw fail(400, `Directory not found: ${full}`);
}

async function start(args, cwd) {
  const out = await lib.claude(['--bg', ...args], cwd);
  const m = /backgrounded · ([0-9a-f]+)/.exec(out.replace(/\x1b\[[0-9;]*m/g, ''));
  if (!m) throw fail(500, out.trim().slice(0, 300) || 'Failed to start');
  for (let i = 0; i < 20; i++) {
    const a = (await lib.agents(true)).find((x) => x.id === m[1] && x.pid);
    if (a) return { sid: a.sessionId };
    await sleep(250);
  }
  throw fail(504, 'Timed out starting the session');
}

const waking = new Map();
function wake(sid) {
  if (!waking.has(sid)) {
    waking.set(sid, (async () => {
      const s = await lib.getSession(sid, true);
      if (!s) throw fail(404, 'Session not found');
      if (s.mode === 'live') return { sid };
      if (s.mode === 'readonly') throw fail(409, 'This session is open in a regular terminal or IDE. Exit it there first.');
      return start(['--resume', sid], checkDir(s.cwd));
    })().finally(() => waking.delete(sid)));
  }
  return waking.get(sid);
}

// ---- http ----
const nm = (p) => path.join(__dirname, 'node_modules', p);
const FILES = {
  '/': [path.join(__dirname, 'public/index.html'), 'text/html; charset=utf-8'],
  '/app.js': [path.join(__dirname, 'public/app.js'), 'text/javascript; charset=utf-8'],
  '/style.css': [path.join(__dirname, 'public/style.css'), 'text/css; charset=utf-8'],
  '/xterm.js': [nm('@xterm/xterm/lib/xterm.js'), 'text/javascript'],
  '/xterm.css': [nm('@xterm/xterm/css/xterm.css'), 'text/css'],
  '/fit.js': [nm('@xterm/addon-fit/lib/addon-fit.js'), 'text/javascript'],
};

async function body(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1 << 20) throw fail(413, 'Request too large'); chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}') || {}; } catch { throw fail(400, 'Invalid JSON'); }
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://hub');
  const json = (data, status = 200, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
    res.end(JSON.stringify(data));
  };
  if (req.method === 'GET' && FILES[url.pathname]) {
    const [file, mime] = FILES[url.pathname];
    res.writeHead(200, {
      'Content-Type': mime, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'",
    });
    return res.end(fs.readFileSync(file));
  }
  if (req.method === 'POST' && !sameOrigin(req)) throw fail(403, 'Origin not allowed');
  if (req.method === 'POST' && url.pathname === '/api/login') {
    if (!same((await body(req)).token || '', TOKEN)) { await sleep(500); throw fail(401, 'Incorrect token'); }
    return json({ ok: true }, 200, { 'Set-Cookie': `hub=${COOKIE}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
  }
  if (!authed(req)) throw fail(401, 'Not logged in');

  if (req.method === 'GET' && url.pathname === '/api/sessions') return json({ home: os.homedir(), sessions: await lib.listSessions() });
  if (req.method === 'POST' && url.pathname === '/api/sessions') {
    const { cwd, prompt } = await body(req);
    const text = String(prompt || '').trim();
    return json(await start(text ? ['--', text] : [], checkDir(cwd)));
  }
  const m = /^\/api\/sessions\/([^/]+)\/(send|wake|interrupt|stop)$/.exec(url.pathname);
  if (req.method === 'POST' && m && lib.UUID.test(m[1])) {
    const [, sid, action] = m;
    if (action === 'send') await send(sid, (await body(req)).text);
    if (action === 'interrupt') await type(sid, (p) => p.write('\x1b'));
    if (action === 'stop') await lib.claude(['stop', (await liveSession(sid)).short]);
    if (action === 'wake') return json(await wake(sid));
    return json({ ok: true });
  }
  throw fail(404, 'not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!e.status) console.error(e);
    if (!res.headersSent) res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
});

// ---- websockets ----
const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://hub');
  const sid = url.searchParams.get('sid');
  const route = { '/ws/chat': chat, '/ws/term': terminal }[url.pathname];
  if (!route || !lib.UUID.test(sid || '') || !authed(req) || !sameOrigin(req)) {
    return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    route(ws, sid, url.searchParams).catch((e) => ws.close(1011, Buffer.from(e.message).subarray(0, 120).toString()));
  });
});
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) ws.terminate(); else { ws.alive = false; ws.ping(); } }
}, 25000).unref();

async function chat(ws, sid) {
  const push = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const stop = lib.follow(sid, (messages, reset) => push({ type: 'messages', messages, reset }));
  let last = '';
  const status = async () => {
    try {
      const session = await lib.getSession(sid);
      const { updatedAt, ...rest } = session || { mode: 'stopped', status: 'stopped' };
      const s = JSON.stringify(rest);
      if (s !== last) { last = s; push({ type: 'session', session: rest }); }
    } catch (e) { console.error('status:', e.message); }
  };
  const timer = setInterval(status, 2000);
  ws.on('close', () => { stop(); clearInterval(timer); });
  await status();
}

async function terminal(ws, sid, q) {
  const size = (v, d) => Math.min(300, Math.max(10, parseInt(v, 10) || d));
  const s = await liveSession(sid);
  if (ws.readyState !== 1) return;
  const p = pty.spawn(lib.CLAUDE, ['attach', s.short], { name: 'xterm-256color', cols: size(q.get('cols'), 80), rows: size(q.get('rows'), 24), cwd: os.homedir(), env: lib.childEnv });
  let open = true;
  p.onData((d) => { if (ws.readyState === 1) ws.send(d); });
  p.onExit(() => { open = false; ws.close(1000, 'detached'); });
  ws.on('message', (raw) => {
    if (!open) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (typeof m.input === 'string') p.write(m.input);
    if (m.cols) p.resize(size(m.cols, 80), size(m.rows, 24));
  });
  // Killing the attach client only detaches; the session keeps running.
  ws.on('close', () => { if (open) p.kill(); });
}

process.on('exit', () => { for (const w of writers.values()) w.p.kill(); });

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) for (const i of list) if (i.family === 'IPv4' && !i.internal) return i.address;
}

function listen({ lan = false, host = lan ? '0.0.0.0' : '127.0.0.1', port = 7788, ready } = {}) {
  server.on('error', (e) => { console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use (hub may already be running)` : e.message); process.exit(1); });
  server.listen(port, host, () => {
    if (ready) return ready();
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => process.exit(0));
    // The token sits in the URL fragment, which browsers never send over the network as part of a request.
    const link = (host) => `http://${host}:${server.address().port}/#token=${TOKEN}`;
    console.log(`Claude Hub\n  This computer: ${link('localhost')}`);
    const ip = lan && lanAddress();
    if (ip) {
      console.log(`  Phone:         ${link(ip)}\n`);
      require('qrcode-terminal').generate(link(ip), { small: true });
      console.log('LAN access is plaintext HTTP, so only use it on Wi-Fi you trust. The link gives full control of this computer. Do not share it.');
    } else console.log('  Phone access:  hub serve --lan');
  });
}

module.exports = { listen, server, TOKEN };
