'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
let sessions = [], home = '', current = null, info = null, socket = null, term = null, retry = null;

function toast(text) { $('toast').textContent = text; $('toast').hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { $('toast').hidden = true; }, 4500); }
async function api(path, data) {
  const res = await fetch(path, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const out = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login' && !$('login').open) $('login').showModal();
  if (!res.ok) throw new Error(out.error || `HTTP ${res.status}`);
  return out;
}

// ---- list ----
const LABEL = { busy: 'Working', waiting: 'Needs you', idle: 'Online' };
const label = (s) => (s.mode === 'readonly' ? 'Read-only' : LABEL[s.status] || '');
const dir = (p) => (p || '').replace(home, '~');
function ago(t) { const m = Math.max(0, (Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m | 0}m ago` : m < 1440 ? `${m / 60 | 0}h ago` : `${m / 1440 | 0}d ago`; }
function drawList() {
  const q = $('filter').value.toLowerCase();
  $('list').replaceChildren(...sessions.filter((s) => (s.title + s.cwd).toLowerCase().includes(q)).map((s) => {
    const b = el('button', 'item' + (s.sid === current ? ' on' : ''));
    const meta = el('small');
    if (label(s)) meta.append(el('span', s.status, label(s)));
    meta.append(el('span', 'dir', dir(s.cwd)), el('span', '', ago(s.updatedAt)));
    b.append(el('b', '', s.title), meta);
    b.onclick = () => { location.hash = s.sid; };
    return b;
  }));
}
async function refresh() {
  const out = await api('/api/sessions');
  sessions = out.sessions; home = out.home; drawList();
}

// ---- markdown: builds DOM nodes only, never HTML strings ----
function inline(parent, text) {
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]`\uff0c\u3002]+)/g;
  let at = 0, m;
  while ((m = re.exec(text))) {
    parent.append(text.slice(at, m.index)); at = re.lastIndex;
    if (m[1]) parent.append(el('code', '', m[1]));
    else if (m[2]) parent.append(el('b', '', m[2]));
    else { const a = el('a', '', m[3] || m[5]); a.href = m[4] || m[5]; a.target = '_blank'; a.rel = 'noopener noreferrer'; parent.append(a); }
  }
  parent.append(text.slice(at));
}
function markdown(root, text) {
  const lines = text.split('\n'); let para = null, list = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]; let m;
    if (/^\s*```/.test(line)) {
      const code = []; while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      const pre = el('pre'); pre.append(el('code', '', code.join('\n'))); root.append(pre); para = list = null;
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows = [line]; while (i + 1 < lines.length && /^\s*\|/.test(lines[i + 1])) rows.push(lines[++i]);
      root.append(el('pre', '', rows.join('\n'))); para = list = null;
    } else if ((m = /^#{1,6}\s+(.*)/.exec(line))) { const h = el('h3'); inline(h, m[1]); root.append(h); para = list = null; }
    else if ((m = /^\s*([-*]|\d+[.)])\s+(.*)/.exec(line))) {
      const tag = /\d/.test(m[1]) ? 'OL' : 'UL';
      if (!list || list.tagName !== tag) { list = el(tag.toLowerCase()); if (tag === 'OL') list.start = parseInt(m[1], 10); root.append(list); }
      const li = el('li'); inline(li, m[2]); list.append(li); para = null;
    } else if (!line.trim()) para = null;
    else { list = null; if (para) para.append(el('br')); else { para = el('p'); root.append(para); } inline(para, line); }
  }
}

// ---- chat ----
const tools = new Map();
function addMessages(messages, reset) {
  const box = $('chat');
  const stick = reset || box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (reset) { box.replaceChildren(); tools.clear(); }
  for (const m of messages) {
    if (m.role === 'result') {
      const d = tools.get(m.toolId); if (!d) continue;
      if (m.error) d.classList.add('error');
      if (m.text) d.append(el('pre', '', m.text));
    } else if (m.role === 'tool') {
      const d = el('details'); d.append(el('summary', '', `${m.name}  ${m.summary}`), el('pre', '', m.input));
      tools.set(m.toolId, d); box.append(d);
    } else {
      if (m.role === 'user') { const p = box.querySelector('.pending'); if (p) p.remove(); }
      const d = el('div', `msg ${m.role}`);
      if (m.role === 'user') d.textContent = m.text; else markdown(d, m.text);
      box.append(d);
    }
  }
  for (const p of box.querySelectorAll('.pending')) box.append(p);
  if (stick) box.scrollTop = box.scrollHeight;
}
function drawInfo() {
  if (!info) return;
  $('title').textContent = info.title || ''; document.title = info.title || 'Claude Hub';
  $('sub').textContent = [label(info) || 'Stopped', dir(info.cwd)].join(' · ');
  $('toggle').hidden = info.mode !== 'live';
  $('stop').hidden = !(info.mode === 'live' && info.status === 'busy');
  $('composer').hidden = !!term || info.mode === 'readonly';
  const show = (text, button, fn) => { $('notice').hidden = false; const [s, b] = $('notice').children; s.textContent = text; b.hidden = !button; b.textContent = button || ''; b.onclick = fn; };
  $('notice').hidden = true;
  if (info.mode === 'readonly') show('Open in a regular terminal or IDE, so this is a live view only. Exit it there to continue here.');
  else if (info.status === 'waiting' && !term) show('Claude is waiting for you', 'Respond', openTerm);
}
function connect(sid) {
  clearTimeout(retry);
  if (socket) { socket.onclose = null; socket.close(); }
  const ws = socket = new WebSocket(`${location.origin.replace('http', 'ws')}/ws/chat?sid=${sid}`);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'messages') addMessages(m.messages, m.reset);
    else { info = m.session; if (info.mode !== 'live' && term) closeTerm(); drawInfo(); }
  };
  ws.onclose = () => { $('sub').textContent = 'Disconnected, reconnecting…'; retry = setTimeout(() => connect(sid), 1500); };
}
function openSession(sid) {
  closeTerm(); clearTimeout(retry);
  if (socket) { socket.onclose = null; socket.close(); socket = null; }
  current = sid; info = sessions.find((s) => s.sid === sid) || null;
  document.body.classList.toggle('open', !!sid);
  $('session').hidden = !sid; $('empty').hidden = !!sid;
  $('chat').replaceChildren(); $('text').value = ''; drawList();
  if (sid) { drawInfo(); connect(sid); } else document.title = 'Claude Hub';
}

$('composer').onsubmit = async (e) => {
  e.preventDefault();
  const sid = current, text = $('text').value.trim();
  if (!text || $('send').disabled) return;
  $('send').disabled = true;
  const bubble = el('div', 'msg user pending', text);
  $('chat').append(bubble); $('chat').scrollTop = $('chat').scrollHeight;
  $('text').value = ''; grow();
  try {
    if (info && info.mode === 'stopped') await api(`/api/sessions/${sid}/wake`, {});
    await api(`/api/sessions/${sid}/send`, { text });
  } catch (err) { bubble.remove(); if (current === sid && !$('text').value) { $('text').value = text; grow(); } toast(err.message); }
  $('send').disabled = false;
};
function grow() { const t = $('text'); t.style.height = 'auto'; t.style.height = `${t.scrollHeight + 2}px`; }
$('text').oninput = grow;
$('text').onkeydown = (e) => {
  // Desktop: Enter sends. Phones keep Enter as newline. Never send while an IME is composing.
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && matchMedia('(pointer: fine)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
};
$('stop').onclick = () => api(`/api/sessions/${current}/interrupt`, {}).catch((e) => toast(e.message));

// ---- terminal ----
const KEYS = [['1', '1'], ['2', '2'], ['3', '3'], ['4', '4'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['Enter', '\r'], ['Esc', '\x1b'], ['Tab', '\t'], ['⇧Tab', '\x1b[Z']];
for (const [name, seq] of KEYS) { const b = el('button', '', name); b.onpointerdown = (e) => e.preventDefault(); b.onclick = () => term && term.input(seq); $('keys').append(b); }
function openTerm() {
  if (term) return;
  $('chat').hidden = true; $('term').hidden = false; $('toggle').textContent = 'Chat';
  const x = new Terminal({ fontSize: innerWidth < 760 ? 11 : 13, fontFamily: 'ui-monospace, Menlo, monospace', theme: { background: '#1a1917' } });
  const fit = new FitAddon.FitAddon(); x.loadAddon(fit); x.open($('screen')); fit.fit();
  const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws/term?sid=${current}&cols=${x.cols}&rows=${x.rows}`);
  const tx = (o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
  ws.onmessage = (e) => x.write(e.data);
  ws.onclose = (e) => { if (term && term.ws === ws) { if (e.code !== 1000) toast(e.reason || 'Terminal disconnected'); closeTerm(); } };
  x.onData((input) => tx({ input }));
  const ro = new ResizeObserver(() => { fit.fit(); tx({ cols: x.cols, rows: x.rows }); }); ro.observe($('screen'));
  term = { ws, input: (input) => tx({ input }), dispose() { ro.disconnect(); ws.close(); x.dispose(); } };
  drawInfo();
}
function closeTerm() {
  if (!term) return;
  const t = term; term = null; t.dispose();
  $('screen').replaceChildren(); $('term').hidden = true; $('chat').hidden = false; $('toggle').textContent = 'Terminal';
  $('chat').scrollTop = $('chat').scrollHeight; drawInfo();
}
$('toggle').onclick = () => (term ? closeTerm() : openTerm());
$('back').onclick = () => { location.hash = ''; };

// ---- new session, login, routing ----
$('filter').oninput = drawList;
$('new').onclick = () => {
  const dirs = [...new Set(sessions.map((s) => s.cwd).filter(Boolean))];
  $('dirs').replaceChildren(...dirs.map((d) => { const o = el('option'); o.value = dir(d); return o; }));
  const cur = sessions.find((s) => s.sid === current);
  $('cwd').value = dir((cur && cur.cwd) || dirs[0] || home); $('dialog').showModal(); $('prompt').focus();
};
$('cancel').onclick = () => $('dialog').close();
$('create').onsubmit = async (e) => {
  e.preventDefault(); $('go').disabled = true; $('go').textContent = 'Starting…';
  try {
    const { sid } = await api('/api/sessions', { cwd: $('cwd').value, prompt: $('prompt').value });
    $('prompt').value = ''; $('dialog').close(); await refresh(); location.hash = sid;
  } catch (err) { $('dialog').close(); toast(err.message); }
  $('go').disabled = false; $('go').textContent = 'Start';
};
async function login(token) { await api('/api/login', { token }); if ($('login').open) $('login').close(); await refresh(); route(); }
$('loginForm').onsubmit = (e) => { e.preventDefault(); login($('token').value.trim()).catch((err) => { $('token').value = ''; alert(err.message); }); };
function route() { const h = location.hash.slice(1); openSession(/^[0-9a-f-]{36}$/.test(h) ? h : null); }
addEventListener('hashchange', route);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  refresh().catch(() => {});
  if (current && socket && socket.readyState > 1) connect(current);
});
setInterval(() => { if (!document.hidden && !$('login').open) refresh().catch(() => {}); }, 5000);

const t = /^#token=(.+)$/.exec(location.hash);
if (t) { history.replaceState(null, '', '/'); login(t[1]).catch((e) => toast(e.message)); }
else refresh().then(route).catch((e) => toast(e.message));
