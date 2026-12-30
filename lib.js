'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const CONFIG = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const PROJECTS = path.join(CONFIG, 'projects');
const CLAUDE = process.env.CLAUDE_BIN || 'claude';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// If the hub itself is started from inside a Claude session, don't let children think they are nested.
const childEnv = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
for (const k of Object.keys(childEnv)) {
  if (k === 'CLAUDECODE' || /^CLAUDE_CODE_(SESSION|ENTRYPOINT|REMOTE|SSE|BRIDGE)/.test(k)) delete childEnv[k];
}

function claude(args, cwd = os.homedir()) {
  return new Promise((resolve, reject) => {
    const child = execFile(CLAUDE, args, { cwd, env: childEnv, timeout: 45000, maxBuffer: 8 << 20 }, (err, out, stderr) => {
      if (err) reject(new Error((stderr || out || err.message).trim().slice(0, 500)));
      else resolve(out);
    });
    child.stdin.end();
  });
}

let agentsCache = { at: 0, promise: null };
function agents(fresh = false) {
  if (fresh || !agentsCache.promise || Date.now() - agentsCache.at > 1500) {
    const promise = claude(['agents', '--json', '--all']).then(JSON.parse);
    agentsCache = { at: Date.now(), promise };
    promise.catch(() => { if (agentsCache.promise === promise) agentsCache.promise = null; });
  }
  return agentsCache.promise;
}

function readSlice(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    return buf.subarray(0, fs.readSync(fd, buf, 0, length, start));
  } finally { fs.closeSync(fd); }
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial line at a slice boundary */ }
  }
  return out;
}

function cleanUserText(text) {
  const cmd = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return `${cmd[1]} ${args ? args[1] : ''}`.trim();
  }
  return text
    .replace(/<(system-reminder|local-command-caveat|task-notification)>[\s\S]*?<\/\1>/g, '')
    .replace(/<\/?local-command-stdout>/g, '')
    .trim();
}

const clip = (s, n) => (s.length > n ? s.slice(0, n) + '\n…' : s);

/** Convert one transcript record into the messages shown in the chat view. */
function toMessages(rec) {
  if (!rec || rec.isSidechain || rec.isMeta || !rec.message) return [];
  if (rec.type !== 'user' && rec.type !== 'assistant') return [];
  const base = { id: rec.uuid, at: rec.timestamp };
  const content = typeof rec.message.content === 'string'
    ? [{ type: 'text', text: rec.message.content }]
    : rec.message.content || [];
  const out = [];
  for (const block of content) {
    if (block.type === 'text') {
      const text = rec.type === 'user' ? cleanUserText(block.text) : block.text;
      if (text.trim()) out.push({ ...base, role: rec.type, text });
    } else if (block.type === 'tool_use') {
      const i = block.input || {};
      const summary = i.description || i.command || i.file_path || i.pattern || i.query || i.prompt || '';
      out.push({ ...base, role: 'tool', toolId: block.id, name: block.name,
        summary: clip(String(summary), 160), input: clip(JSON.stringify(i, null, 2), 4000) });
    } else if (block.type === 'tool_result') {
      const text = typeof block.content === 'string' ? block.content
        : (block.content || []).map((c) => c.text || `[${c.type}]`).join('\n');
      out.push({ ...base, role: 'result', toolId: block.tool_use_id, error: !!block.is_error, text: clip(text, 4000) });
    } else if (block.type === 'image') {
      out.push({ ...base, role: rec.type, text: '🖼 [image]' });
    }
  }
  return out;
}

const metaCache = new Map();
function transcriptMeta(file, stat) {
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = metaCache.get(file);
  if (hit && hit.key === key) return hit.meta;
  const span = 128 * 1024;
  const head = parseLines(readSlice(file, 0, Math.min(span, stat.size)).toString());
  const tail = stat.size > span ? parseLines(readSlice(file, stat.size - span, span).toString()) : [];
  const all = head.concat(tail);
  const last = (type, field) => { const r = all.filter((x) => x.type === type).pop(); return r && r[field]; };
  const first = head.flatMap(toMessages).find((m) => m.role === 'user');
  const meta = {
    cwd: (all.find((r) => r.cwd) || {}).cwd,
    title: last('custom-title', 'customTitle') || last('ai-title', 'aiTitle') || (first && first.text.slice(0, 80)),
  };
  metaCache.set(file, { key, meta });
  return meta;
}

function transcripts() {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch { return out; }
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(PROJECTS, dir)); } catch { continue; }
    for (const name of names) {
      const sid = name.slice(0, -6);
      if (!name.endsWith('.jsonl') || !UUID.test(sid)) continue;
      const file = path.join(PROJECTS, dir, name);
      try { out.push({ sid, file, stat: fs.statSync(file) }); } catch { /* removed meanwhile */ }
    }
  }
  return out.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
}

function findTranscript(sid) {
  const hit = transcripts().find((t) => t.sid === sid);
  return hit && hit.file;
}

/**
 * mode: live     - background session: terminal and web share one process
 *       readonly - open in a normal terminal/IDE: watch only
 *       stopped  - not running: can be woken under the same id
 */
function describe(sid, agent, meta, updatedAt) {
  const running = !!(agent && agent.pid);
  const mode = running ? (agent.kind === 'background' ? 'live' : 'readonly') : 'stopped';
  return {
    sid, mode, updatedAt,
    short: agent && agent.id,
    title: (agent && agent.name) || (meta && meta.title) || sid.slice(0, 8),
    cwd: (agent && agent.cwd) || (meta && meta.cwd) || '',
    status: running ? agent.status : 'stopped',
    waitingFor: running ? agent.waitingFor : undefined,
  };
}

async function listSessions(limit = 80) {
  const live = new Map((await agents()).map((a) => [a.sessionId, a]));
  const out = [];
  const seen = new Set();
  for (const [i, t] of transcripts().entries()) {
    const agent = live.get(t.sid);
    if (i >= limit && !(agent && agent.pid)) continue;
    let meta;
    try { meta = transcriptMeta(t.file, t.stat); } catch { continue; }
    if (!agent && !meta.title) continue;
    seen.add(t.sid);
    out.push(describe(t.sid, agent, meta, t.stat.mtimeMs));
  }
  for (const a of live.values()) if (a.sessionId && !seen.has(a.sessionId)) out.push(describe(a.sessionId, a, null, a.startedAt));
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

async function getSession(sid, fresh = false) {
  const agent = (await agents(fresh)).find((a) => a.sessionId === sid);
  const file = findTranscript(sid);
  if (!agent && !file) return null;
  const stat = file && fs.statSync(file);
  return describe(sid, agent, file && transcriptMeta(file, stat), stat ? stat.mtimeMs : agent.startedAt);
}

/** Follow a transcript: one initial batch, then increments. Returns a stop function. */
function follow(sid, onMessages, { interval = 400, history = 3 << 20 } = {}) {
  let file = null, offset = 0, rest = Buffer.alloc(0), first = true;
  const tick = () => {
    try {
      file = file || findTranscript(sid);
      if (!file) { if (first) { first = false; onMessages([], true); } return; }
      const { size } = fs.statSync(file);
      let reset = first;
      if (size < offset) { offset = 0; rest = Buffer.alloc(0); reset = true; }
      if (offset === 0 && size > history) offset = size - history;
      if (size === offset && !reset) return;
      const buf = Buffer.concat([rest, readSlice(file, offset, size - offset)]);
      offset = size;
      // Keep the unfinished last line as bytes, so multi-byte characters are never split.
      const cut = buf.lastIndexOf(10) + 1;
      rest = buf.subarray(cut);
      const messages = parseLines(buf.subarray(0, cut).toString()).flatMap(toMessages);
      first = false;
      if (messages.length || reset) onMessages(reset ? messages.slice(-400) : messages, reset);
    } catch (e) { if (e.code === 'ENOENT') file = null; else console.error('follow:', e.message); }
  };
  tick();
  const timer = setInterval(tick, interval);
  return () => clearInterval(timer);
}

module.exports = { CLAUDE, UUID, childEnv, claude, agents, toMessages, cleanUserText, listSessions, getSession, follow };
