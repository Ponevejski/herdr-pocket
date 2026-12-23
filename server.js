#!/usr/bin/env node
'use strict';
// Herdr Pocket — an iPhone remote for herdr agents. Node, no dependencies.
//   node server.js            — run in the terminal
//   node server.js install    — add to autostart (or update an existing install)
//   node server.js uninstall  — remove from autostart
//   node server.js tunnel herdr.example.com | off — access from anywhere via Cloudflare Tunnel (or turn it off)
// The phone connects over home Wi-Fi: http://<mac>.local:8737 is the setup page,
// https://<mac>.local:8738 is the app itself. With the tunnel — from anywhere at https://<address>.
// Whichever way it comes, a paired phone seals every request with its own key: the tunnel only carries it.
// The mac opens everything at http://localhost:8737.
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), os = require('os');
const zlib = require('zlib'), crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
if (+process.versions.node.split('.')[0] < 20) { console.error('Node.js 20 or newer is required: brew install node'); process.exit(1); }

const PORT = +process.env.PORT || 8737, TLS_PORT = PORT + 1;
const HERDR = process.env.HERDR_BIN || 'herdr';
// Send a push only if nobody has been at the mac for longer than this many seconds (0 — always send).
const AWAY_SEC = +(process.env.AWAY_SEC ?? 60);
// Contact for the push service. If Apple responds 403 BadJwtToken, put your own mailto: here.
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:herdr-pocket@example.com';
const CLOUDFLARED = process.env.CLOUDFLARED_BIN || 'cloudflared';
// Data and the autostart copy of the app live here: macOS doesn't let background processes read ~/Documents.
const DATA = path.join(os.homedir(), 'Library', 'Application Support', 'Herdr Pocket');
const PUB = path.join(__dirname, 'public');
const STATE_FILE = path.join(DATA, 'state.json');
const PROJECTS = path.join(os.homedir(), '.claude', 'projects');
const KEYS = new Set(['esc', 'enter', 'up', 'down', 'left', 'right', 'tab', 'shift+tab', 'ctrl+c', 'space', 'backspace',
  '1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n']);

// --- state: push key, subscriptions, paired devices, notification settings
fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
state.subs ||= [];
// device: hash of its token, name, when paired and last seen, its encryption key (k), Face ID key.
// A phone paired before end-to-end encryption has no key and pairs again; notifications go only to paired phones.
state.devices = (state.devices || []).filter(d => d.k);
state.subs = state.subs.filter(s => state.devices.some(d => d.id === s.dev));
delete state.tokens;
state.settings = { done: true, asked: true, atMac: false, quiet: '', muted: [], always: [], ...state.settings };
state.names ||= {}; // custom agent names from the app: terminal -> name (herdr names are Latin-only)
state.unread ||= []; // agents a notification was sent about and that haven't been opened since: the icon badge
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
let dirty = false; // "last seen" is written to disk once a minute, not on every request
// Access from anywhere via the "herdr-pocket" Cloudflare Tunnel: an address like herdr.example.com is set by `node server.js tunnel`.
const PUBLIC_HOST = process.env.PUBLIC_HOST || state.publicHost || '';

// --- herdr
const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { maxBuffer: 32 << 20 }, (err, out, stderr) => err ? reject(Object.assign(err, { stderr })) : resolve(out)));

async function herdr(...args) {
  try {
    const out = await run(HERDR, args);
    return out.trim() ? JSON.parse(out).result : null; // some commands (send-text) print nothing on success
  } catch (e) {
    let he;
    try { he = JSON.parse(e.stderr).error; } catch {}
    throw Object.assign(new Error(he?.message || (e.code === 'ENOENT' ? 'herdr not found in PATH' : e.message)), { code: he?.code || 'herdr_failed' });
  }
}

// Claude sets the terminal title from the task; until there's a task it's just "Claude Code" — then use the agent name.
const view = a => ({
  id: a.pane_id, status: a.agent_status, seq: a.state_change_seq, kind: a.agent, project: path.basename(a.cwd),
  title: state.names[a.terminal_id] || (a.terminal_title_stripped || '').replace(/^(Claude Code|claude)$/, '') || a.name || path.basename(a.cwd),
  sid: a.agent === 'claude' ? a.agent_session?.value : undefined,
});
// What the agent is doing now or how it finished, and since when: for the list and the chat header.
function brief(v, flat, lang) {
  const last = flat?.[flat.length - 1], human = flat?.findLast(m => m.role === 'user');
  return {
    note: notice(v.status, flat, lang),
    generic: !flat?.some(m => m.role === 'assistant'), // no reply text: the list shows just 'done'
    doing: last && (last.role === 'tool' || last.role === 'note') ? last.text.split('\n')[0].slice(0, 140) : '',
    since: (v.status === 'working' ? human?.at : last?.at) || track.get(v.id)?.at || null,
  };
}
const flatOf = sid => { try { return chatOf(sid)?.flat; } catch { return null; } };
async function agents(lang) {
  return (await herdr('agent', 'list')).agents.map(a => { const v = view(a); return { ...v, ...brief(v, flatOf(v.sid), lang) }; });
}

// --- Claude Code transcript: ~/.claude/projects/<folder>/<session>.jsonl
// The format is internal and may change; if the file isn't found, the client just shows the terminal screen.
const CHUNK = 4 << 20, MAX_SCAN = 96 << 20; // read from the end in chunks, but no deeper than MAX_SCAN
const MAX_FLAT = 1000, BLOCKS = 60;          // ponytail: "load earlier" pages back up to MAX_FLAT entries from the end; deeper — on the mac

function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, end - start));
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf;
  } finally { fs.closeSync(fd); }
}

// herdr remembers the id the session started with; after context compaction Claude continues in a new file.
function transcriptFile(sid) {
  for (let hop = 0; hop < 30 && /^[\w-]+$/.test(sid || ''); hop++) {
    const dir = fs.readdirSync(PROJECTS).find(d => fs.existsSync(path.join(PROJECTS, d, sid + '.jsonl')));
    if (!dir) return null;
    const file = path.join(PROJECTS, dir, sid + '.jsonl');
    const size = fs.statSync(file).size;
    const next = [...readRange(file, Math.max(0, size - 65536), size).toString('utf8').matchAll(/^\{"type":"continued-in".*"continuedInSessionId":"([\w-]+)"/gm)].pop();
    if (!next) return file;
    sid = next[1];
  }
  return null;
}

function toolLabel(b) {
  const i = b.input || {};
  const arg = i.description || i.command || (i.file_path && path.basename(i.file_path)) || i.pattern || i.query || i.prompt ||
    i.skill || i.url || i.questions?.[0]?.question || '';
  return (b.name.replace(/^mcp__.*__/, '') + '  ' + String(arg).split('\n')[0]).trim().slice(0, 140);
}

function parseTranscript(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; } // truncated or partially written line
    if (!d.message || d.isSidechain || d.isMeta || d.isCompactSummary) continue;
    const c = d.message.content, at = Date.parse(d.timestamp) || 0;
    const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
    if (d.type === 'user') {
      const text = blocks.map(b => b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : '').join('\n').trim();
      // origin exists in recent Claude Code versions; in older ones, filter out internal messages by the angle bracket
      const human = d.origin ? d.origin.kind === 'human' : !text.startsWith('<');
      if (/^\[Request interrupted/.test(text)) out.push({ id: d.uuid, role: 'stop', text: '', at }); // Esc in the terminal or on the phone
      else if (human && text) out.push({ id: d.uuid, role: 'user', text, at });
    } else if (d.type === 'assistant') {
      blocks.forEach((b, i) => {
        const id = `${d.uuid}.${i}`, diff = b.type === 'tool_use' && diffOf(b);
        if (b.type === 'text' && b.text.trim()) out.push({ id, role: 'assistant', text: b.text, at });
        else if (b.type === 'tool_use') out.push({ id, role: 'tool', text: toolLabel(b), at, ...(diff && { diff }) });
        // non-empty thinking is a short "what I'm doing now" summary that Claude Code also shows in the terminal
        else if (b.type === 'thinking' && b.thinking?.trim()) out.push({ id, role: 'note', text: b.thinking.trim(), at });
      });
    }
  }
  return out;
}

// A file edit as a diff: matching lines at the edges are context (up to three), between them — what was removed and added.
function diffOf(b) {
  const i = b.input || {};
  const pairs = b.name === 'Edit' ? [[i.old_string, i.new_string]]
    : b.name === 'MultiEdit' ? (i.edits || []).map(e => [e.old_string, e.new_string])
    : b.name === 'Write' ? [['', i.content]] : null;
  if (!pairs || typeof i.file_path !== 'string') return null;
  const split = s => typeof s === 'string' && s ? s.split('\n') : [];
  const lines = [];
  let add = 0, del = 0;
  for (const [o, n] of pairs) {
    const a = split(o), c = split(n);
    let s = 0, e = 0;
    while (s < a.length && s < c.length && a[s] === c[s]) s++;
    while (e < a.length - s && e < c.length - s && a[a.length - 1 - e] === c[c.length - 1 - e]) e++;
    const gone = a.slice(s, a.length - e), added = c.slice(s, c.length - e);
    add += added.length;
    del += gone.length;
    if (lines.length) lines.push(['…', '']);
    lines.push(...a.slice(Math.max(0, s - 3), s).map(t => [' ', t]), ...gone.map(t => ['-', t]), ...added.map(t => ['+', t]),
      ...a.slice(a.length - e, a.length - e + 3).map(t => [' ', t]));
  }
  return { file: i.file_path, add, del, lines: lines.slice(0, 150).map(([k, t]) => [k, t.slice(0, 300)]) };
}

// Consecutive tool calls collapse into one block: in the chat it's a single line "⚙ … · 12 more".
// A file edit is a separate block with a diff.
function toBlocks(flat, n = BLOCKS) {
  const out = [];
  for (const m of flat) {
    const last = out[out.length - 1];
    if (m.role === 'tool' && m.diff) out.push({ id: m.id, role: 'edit', text: m.text, ...m.diff });
    else if (m.role !== 'tool') out.push(m);
    else if (last?.role === 'tool') last.items.push(m.text);
    else out.push({ id: m.id, role: 'tool', items: [m.text] });
  }
  return { blocks: out.slice(-n), more: out.length > n };
}

// The file can be hundreds of megabytes, and a single screenshot the agent read takes a megabyte in it.
// So the first time we go from the end until we have enough messages, and after that read only what's new.
const chats = new Map(); // file -> { at, flat }: at — how many bytes are already parsed
function messages(sid, n) {
  const file = transcriptFile(sid);
  if (!file) return null;
  const size = fs.statSync(file).size;
  let c = chats.get(file);
  if (!c || size < c.at) {
    const probe = readRange(file, Math.max(0, size - 65536), size);
    let end = size - probe.length + probe.lastIndexOf(10) + 1; // an incomplete last line will be read later
    c = { at: end, flat: [] };
    while (end > 0 && c.flat.length < MAX_FLAT && c.at - end < MAX_SCAN) {
      const start = Math.max(0, end - CHUNK), buf = readRange(file, start, end);
      let cut = start ? buf.indexOf(10) + 1 : 0;
      if (cut === buf.length) cut = 0; // a single line longer than the chunk won't parse, skip it
      c.flat = [...parseTranscript(buf.subarray(cut).toString('utf8')), ...c.flat];
      end = start + cut;
    }
    chats.set(file, c);
  }
  if (size > c.at) {
    const buf = readRange(file, c.at, size), cut = buf.lastIndexOf(10) + 1;
    c.flat.push(...parseTranscript(buf.subarray(0, cut).toString('utf8')));
    c.at += cut;
  }
  c.flat = c.flat.slice(-MAX_FLAT);
  const { blocks, more } = toBlocks(c.flat, n);
  return { mv: `${path.basename(file).slice(0, 8)}${c.at}:${n}`, messages: blocks, more, flat: c.flat };
}
const chatOf = (sid, n = BLOCKS) => sid && fs.existsSync(PROJECTS) ? messages(sid, n) : null;

// The Claude Code dialog at the bottom of the screen — question, permission, folder trust: text and answer options.
// A numbered option is picked by its digit; in an unnumbered list — with arrows and Enter.
const RULE = /^\s*─{8,}\s*$/;
function dialog(screen) {
  const lines = screen.split('\n').map(l => l.replace(/\s+$/, ''));
  const end = lines.findLastIndex(l => /Esc to cancel|Enter to (select|confirm)/.test(l));
  if (end < 0) return null;
  const from = Math.max(0, end - 80), num = l => l.match(/^\s*(?:❯\s*)?(\d)\.\s+(.*)$/), indent = l => l.match(/^\s*/)[0].length;
  const options = [];
  let start = -1;
  for (let i = end - 1; i >= from && start < 0; i--) if (num(lines[i])?.[1] === '1') start = i;
  if (start >= 0) {
    for (let i = start; i < end; i++) {
      const m = num(lines[i]), o = options[options.length - 1];
      if (m && +m[1] === options.length + 1) options.push({ label: m[2], desc: '', keys: [m[1]] });
      else if (o && !m && lines[i].trim() && !RULE.test(lines[i]) && indent(lines[i]) >= 4) o.desc += (o.desc ? ' ' : '') + lines[i].trim();
    }
  } else {
    const sel = lines.findLastIndex((l, i) => i >= from && i < end && /^\s*❯\s+\S/.test(l));
    if (sel < 0) return null;
    const pad = indent(lines[sel]) + 2, item = i => lines[i]?.trim() && indent(lines[i]) === pad;
    let a = sel, b = sel;
    while (a - 1 > from && item(a - 1)) a--;
    while (b + 1 < end && item(b + 1)) b++;
    for (let i = a; i <= b; i++) {
      const k = i - sel;
      options.push({ label: lines[i].replace(/^\s*(❯\s*)?/, ''), desc: '', keys: [...Array(Math.abs(k)).fill(k > 0 ? 'down' : 'up'), 'enter'] });
    }
    start = a;
  }
  let top = start, step = null, header = null;
  while (top > from && !RULE.test(lines[top - 1])) top--;
  const text = [];
  for (const l of lines.slice(top, start)) {
    const t = l.trim();
    if (!t || /^╌+$/.test(t) || t.startsWith('Tip:')) continue;
    if (/^←.*→$/.test(t)) { // tabs for multiple questions: ☒ — already answered
      const all = t.match(/[☐☒]/g) || [], done = (t.match(/☒/g) || []).length;
      if (all.length > 1 && done < all.length) step = { n: done + 1, of: all.length };
    } else if (/^[☐☒]\s/.test(t)) header = t.slice(2);
    else text.push(t);
  }
  const q = text.findLastIndex(t => t.includes('?')), title = text.splice(q < 0 ? text.length - 1 : q, 1)[0] || '';
  return {
    title, body: text, step, header,
    options: options.map(o => {
      const [label, ...rest] = o.label.split(' · ');
      return { label, desc: [rest.join(' · '), o.desc].filter(Boolean).join(' · '), keys: o.keys, ...(/^Type something\.?$/.test(label) && { custom: true }) };
    }),
  };
}

const viewing = new Map(); // agent -> when a phone last fetched its chat: what's already on screen needs no notification
async function detail(id, knownMv, n, lang, dev) {
  const [{ agent }, screen] = await Promise.all([
    herdr('agent', 'get', id),
    run(HERDR, ['agent', 'read', id, '--source', 'recent', '--lines', '200', '--format', 'ansi']),
  ]);
  const a = view(agent), chat = chatOf(a.sid, n);
  if (dev) { // opened on a phone: read. The Mac's own page doesn't count — it can sit open with nobody in front of it
    viewing.set(id, Date.now());
    if (state.unread.includes(id)) { state.unread = state.unread.filter(x => x !== id); dirty = true; }
  }
  return {
    ...a, ...brief(a, chat?.flat, lang), screen, mv: chat?.mv || '', more: !!chat?.more, unread: state.unread.length,
    dialog: a.status === 'blocked' ? dialog(await run(HERDR, ['agent', 'read', id, '--source', 'visible', '--format', 'text'])) : null,
    // messages: null — no transcript (not Claude); undefined (key omitted) — the client already has the latest
    ...(chat?.mv === knownMv ? {} : { messages: chat?.messages ?? null }),
  };
}

// The agent is waiting in a dialog and you type a message: close the dialog, like Esc in the terminal, and send it.
async function prompt(id, text) {
  try {
    await herdr('agent', 'prompt', id, text);
  } catch (e) {
    if (e.code !== 'agent_blocked') throw e;
    await herdr('agent', 'send-keys', id, 'esc');
    await herdr('agent', 'wait', id, '--until', 'idle', '--until', 'done', '--until', 'working', '--timeout', '5000');
    await herdr('agent', 'prompt', id, text);
  }
}

// A custom answer: pick the "Type something" option, type the text, Enter.
async function answer(id, n, text) {
  await herdr('agent', 'send-keys', id, n);
  await new Promise(r => setTimeout(r, 300));
  await herdr('pane', 'send-text', id, text);
  await herdr('agent', 'send-keys', id, 'enter');
}

// --- Web Push. The payload is encrypted with the phone's key (RFC 8291): Apple delivers it but can't read it.
if (!state.vapid) {
  state.vapid = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  save();
}
const vapidKey = crypto.createPrivateKey({ key: state.vapid, format: 'jwk' });
const vapidPub = Buffer.concat([Buffer.from([4]), Buffer.from(state.vapid.x, 'base64url'), Buffer.from(state.vapid.y, 'base64url')]).toString('base64url');

function vapidAuth(endpoint) {
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = b64({ typ: 'JWT', alg: 'ES256' }) + '.' +
    b64({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUBJECT });
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: vapidKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return `vapid t=${unsigned}.${sig}, k=${vapidPub}`;
}

function encrypt(keys, text) {
  const ua = Buffer.from(keys.p256dh, 'base64url'), auth = Buffer.from(keys.auth, 'base64url');
  const ecdh = crypto.createECDH('prime256v1'), as = ecdh.generateKeys(), salt = crypto.randomBytes(16);
  const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));
  const ikm = hkdf(ecdh.computeSecret(ua), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua, as]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm',
    hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head);
  head.writeUInt32BE(4096, 16);
  head[20] = as.length;
  return Buffer.concat([head, as, body]);
}

async function sendPush(sub, data) {
  try {
    const r = await fetch(sub.endpoint, {
      method: 'POST', body: encrypt(sub.keys, JSON.stringify(data)), signal: AbortSignal.timeout(15000),
      headers: { Authorization: vapidAuth(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
    });
    if (r.status === 404 || r.status === 410) { // subscription is dead (the app was removed)
      state.subs = state.subs.filter(s => s.endpoint !== sub.endpoint);
      save();
    }
    return r.ok ? null : `${r.status} ${(await r.text()).slice(0, 200)}`;
  } catch (e) { return e.message; }
}

async function push(make) { // make(lang) -> data: each phone gets the text in its own language
  for (const sub of [...state.subs]) {
    const err = await sendPush(sub, make(state.devices.find(d => d.id === sub.dev)?.lang || sub.lang || 'en'));
    if (err) console.error('push rejected:', err);
  }
}

// Notification text: what the agent asked or how it finished.
const plain = s => s.replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|]+/g, '').replace(/\s+/g, ' ').trim();
const clip = s => s.length > 180 ? s.slice(0, 179) + '…' : s;
const NOTICE = {
  ru: { waiting: 'Ждёт твоего ответа', asks: 'Спрашивает: ', permission: 'Просит разрешение: ', finished: 'Закончил работу' },
  en: { waiting: 'Waiting for your answer', asks: 'Asks: ', permission: 'Needs permission: ', finished: 'Finished' },
};
function notice(status, flat, lang = 'en') {
  const last = flat?.[flat.length - 1], T = NOTICE[lang] || NOTICE.en;
  if (status === 'blocked') {
    if (last?.role !== 'tool') return T.waiting;
    const ask = last.text.match(/^AskUserQuestion\s+(.+)/);
    return clip(ask ? T.asks + ask[1] : T.permission + last.text);
  }
  const said = flat?.findLast(m => m.role === 'assistant');
  return said && clip(plain(said.text)) || T.finished;
}

const macIdleSec = async () =>
  +(await run('ioreg', ['-c', 'IOHIDSystem', '-d', '4'])).match(/"HIDIdleTime" = (\d+)/)?.[1] / 1e9 || 0;

// An event is the agent finishing work or asking a question. The status must hold for one tick to avoid catching flicker.
const wantsAttention = (was, now) => now === 'blocked' || (was === 'working' && (now === 'done' || now === 'idle'));
const track = new Map(); // id -> { status, was, ticks, at }
async function watch() {
  let list;
  try { list = await agents(); } catch { return; } // herdr isn't running — try again on the next tick
  const left = stillUnread(state.unread, list);
  if (left.length !== state.unread.length) { state.unread = left; dirty = true; }
  for (const a of list) {
    const t = track.get(a.id);
    if (!t) track.set(a.id, { status: a.status, ticks: 9, at: Date.now() }); // on server start, don't report old events
    else if (t.status !== a.status) track.set(a.id, { status: a.status, was: t.status, ticks: 0, at: Date.now() });
    // a phone that fetched the chat after the change has this on screen already — no notification for it
    else if (++t.ticks === 1 && wantsAttention(t.was, t.status) && state.subs.length && !(viewing.get(a.id) > t.at) && await wanted(a, state.settings)) {
      if (!state.unread.includes(a.id)) { state.unread.push(a.id); dirty = true; }
      const unread = [...state.unread]; // the phone clears notifications of agents that aren't in this list any more
      push(lang => ({ id: a.id, title: a.title, body: notice(a.status, flatOf(a.sid), lang), badge: unread.length, unread }));
    }
  }
  for (const id of track.keys()) if (!list.some(a => a.id === id)) { track.delete(id); viewing.delete(id); }
}

// The badge counts unread notifications, like any iOS app. herdr keeps an agent "done" until its pane is focused on the
// Mac, so counting statuses would include agents that finished while you were at the Mac and never notified you.
// An agent leaves the count once it's opened in the app (see detail) or moves on: works again, goes idle, or is closed.
const stillUnread = (unread, list) => unread.filter(id => list.some(a => a.id === id && (a.status === 'blocked' || a.status === 'done')));

// Whether to send a push per the settings: what to notify about, whether the agent is muted, quiet hours, whether you're at the mac.
async function wanted(a, s, now = new Date()) {
  if (!s[a.status === 'blocked' ? 'asked' : 'done'] || s.muted.includes(a.id) || quiet(s.quiet, now)) return false;
  return s.atMac || s.always.includes(a.id) || await macIdleSec() >= AWAY_SEC;
}
function quiet(q, now) { // "23:00-08:00": across midnight too
  const m = String(q).match(/^(\d\d):(\d\d)-(\d\d):(\d\d)$/);
  if (!m) return false;
  const t = now.getHours() * 60 + now.getMinutes(), from = m[1] * 60 + +m[2], to = m[3] * 60 + +m[4];
  return from <= to ? t >= from && t < to : t >= from || t < to;
}

// --- access
// The mac itself (localhost) is let in right away; the phone by a cookie and a key it gets for the 6-digit code from the page on the mac.
// Pairing is closed until "Pair a phone" is pressed on that page, then open for 10 minutes, 5 attempts or one phone, whichever
// comes first: the rest of the time there's nothing to guess from the internet.
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const sha = t => crypto.createHash('sha256').update(t).digest('hex');

// 'mac' — the mac itself, 'ok' — a paired phone, 'pair' — code needed, 'deny' — a request from a third-party site
function access(h, remote, st = state) {
  if (h.origin && h.origin.replace(/^https?:\/\//, '') !== h.host) return 'deny'; // CSRF
  const host = (h.host || '').replace(/:\d+$/, '');
  // check the host name so a foreign site in the mac's browser (DNS rebinding) doesn't pass as localhost;
  // tunnel requests also come from localhost, but they always have cf-connecting-ip
  if (LOOPBACK.has(remote) && !h['cf-connecting-ip'] && ['localhost', '127.0.0.1', '[::1]'].includes(host)) return 'mac';
  return deviceOf(h, st) ? 'ok' : 'pair';
}
function deviceOf(h, st = state) {
  const token = (h.cookie || '').match(/(?:^|;\s*)hp=([\w-]+)/)?.[1];
  return token ? st.devices.find(d => d.id === sha(token)) : undefined;
}

let localName = '';
try { localName = execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }).trim().toLowerCase(); } catch {}
// only Wi-Fi and Ethernet (en*): VPN tunnels can have "local" addresses too, but the phone doesn't need them
const lanIps = () => Object.entries(os.networkInterfaces()).filter(([name]) => /^en\d/.test(name)).flatMap(([, list]) => list)
  .filter(i => i.family === 'IPv4' && !i.internal && /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(i.address)).map(i => i.address);
const macHost = () => localName ? `${localName}.local` : lanIps()[0] || 'localhost';

let pairCode, pairFails, pairAt, pairKey;
const pairOpen = () => !!pairCode && Date.now() - pairAt < 600e3;
const pairClosed = () => E('bad_code', 'Привязка закрыта. Открой Herdr на маке и нажми «Привязать телефон»',
  'Pairing is closed. Open Herdr on the Mac and press “Pair a phone”');
function newCode() {
  pairCode = String(crypto.randomInt(1e6)).padStart(6, '0');
  pairFails = 0;
  pairAt = Date.now();
  pairKey = crypto.createECDH('prime256v1'); // one-time: the phone agrees its key against it
  pairKey.generateKeys();
  return pairCode;
}

// ponytail: while pairing is open, anyone who knows the address can close it with wrong codes; then press the button again. Per-IP limit — if that starts happening.
function pair(code, name, k) {
  const fail = (ru, en) => E('bad_code', ru, en);
  if (!pairOpen()) throw pairClosed();
  code = String(code || '').replace(/\D/g, '');
  if (k && code.length === 6 && crypto.timingSafeEqual(Buffer.from(code), Buffer.from(pairCode))) {
    const token = crypto.randomBytes(32).toString('base64url');
    const dev = { id: sha(token), name: String(name || 'Phone').slice(0, 40), at: Date.now(), seen: Date.now(), k: k.toString('base64') };
    state.devices = [...state.devices, dev].slice(-20);
    save();
    console.log('Device paired.');
    pairCode = null; // single-use, and pairing closes behind the phone
    return token;
  }
  if (++pairFails >= 5) {
    pairCode = null;
    console.log('5 wrong attempts in a row — pairing closed.');
    throw fail('Неверный код. Привязка закрыта — нажми «Привязать телефон» на маке ещё раз', 'Wrong code. Pairing is closed — press “Pair a phone” on the Mac again');
  }
  throw fail('Неверный код', 'Wrong code');
}

// --- end-to-end encryption
// Cloudflare ends TLS on its side, so it could read everything that goes through the tunnel. Each phone therefore agrees its own key
// with the mac at pairing, and every request and answer is sealed with it (AES-256-GCM): the tunnel carries noise.
// The key is also the proof of who is asking — the cookie alone opens nothing.
// ponytail: the app's code still comes through Cloudflare; one that tampers with it on purpose gets the key. No web app can close that.
const seal = (k, plain, aad = '') => {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv).setAAD(Buffer.from(aad));
  return Buffer.concat([iv, c.update(plain), c.final(), c.getAuthTag()]);
};
const unseal = (k, box, aad = '') => {
  const d = crypto.createDecipheriv('aes-256-gcm', k, box.subarray(0, 12)).setAAD(Buffer.from(aad)).setAuthTag(box.subarray(-16));
  return Buffer.concat([d.update(box.subarray(12, -16)), d.final()]);
};
// The phone takes the mac's half of the key, sends its own (ECDH) and, sealed with the agreed key, the code: the code never
// travels in the open.
const pairPub = () => pairKey.getPublicKey('base64url');
function pairSealed(pub, box) {
  let k, inner = {};
  try {
    k = crypto.createHash('sha256').update(pairKey.computeSecret(Buffer.from(String(pub), 'base64url'))).digest();
    inner = JSON.parse(unseal(k, Buffer.from(String(box), 'base64url')));
  } catch {} // not sealed against the current code — a wrong attempt like any other
  return pair(inner.code, inner.name, k);
}
// A sealed request is good once and only while fresh: a copy caught in transit can't be sent again.
// ponytail: kept in memory — right after a server restart a copy under two minutes old would pass once. On disk, if that ever matters.
const used = new Map(); // nonce -> when
function fresh(iv, t) {
  const now = Date.now(), id = iv.toString('base64');
  for (const [key, at] of used) { if (now - at < 300e3) break; used.delete(key); } // oldest first
  if (!(Math.abs(now - t) < 120e3) || used.has(id)) return false;
  used.set(id, now);
  return true;
}

// The QR is drawn by macOS CoreImage — no libraries. We return a matrix of 0s and 1s, the page renders it as SVG.
const QR_JXA = `ObjC.import('CoreImage'); ObjC.import('AppKit');
function run(argv) {
  const f = $.CIFilter.filterWithName('CIQRCodeGenerator');
  f.setValueForKey($(argv[0]).dataUsingEncoding($.NSUTF8StringEncoding), 'inputMessage');
  f.setValueForKey($('M'), 'inputCorrectionLevel');
  const rep = $.NSBitmapImageRep.alloc.initWithCIImage(f.outputImage), n = rep.pixelsWide, rows = [];
  for (let y = 0; y < n; y++) { let r = ''; for (let x = 0; x < n; x++) r += rep.colorAtXY(x, y).brightnessComponent < 0.5 ? 1 : 0; rows.push(r); }
  return rows.join(' ');
}`;
const qrs = new Map();
async function qr(text) {
  if (!qrs.has(text)) qrs.set(text, (await run('osascript', ['-l', 'JavaScript', '-e', QR_JXA, text])).trim().split(' '));
  return qrs.get(text);
}

// --- HTTPS: our own certificate authority. The iPhone trusts it once (a profile in iOS settings),
// after that the server reissues the certificate itself when the mac's address changes. The CA is constrained to .local names and
// local networks: even with its key you can't forge a certificate for a real site.
const CERTS = path.join(DATA, 'certs');
function certs() {
  const f = n => path.join(CERTS, n), ssl = (...a) => execFileSync('openssl', a, { cwd: CERTS, stdio: 'pipe' });
  fs.mkdirSync(CERTS, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(f('ca.key'))) {
    fs.writeFileSync(f('ca.cnf'), `[req]\ndistinguished_name=dn\nprompt=no\n[dn]\nCN=Herdr Pocket\n[ca]
basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash
nameConstraints=critical,permitted;DNS:local,permitted;DNS:localhost,permitted;IP:10.0.0.0/255.0.0.0,permitted;IP:172.16.0.0/255.240.0.0,permitted;IP:192.168.0.0/255.255.0.0,permitted;IP:127.0.0.0/255.0.0.0\n`);
    ssl('req', '-x509', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650', '-keyout', 'ca.key', '-out', 'ca.crt', '-config', 'ca.cnf', '-extensions', 'ca');
    fs.chmodSync(f('ca.key'), 0o600);
  }
  const san = [localName && `DNS:${localName}.local`, 'DNS:localhost', 'IP:127.0.0.1', ...lanIps().map(ip => 'IP:' + ip)].filter(Boolean).join(',');
  const fresh = fs.existsSync(f('leaf.crt')) && fs.existsSync(f('leaf.san')) && fs.readFileSync(f('leaf.san'), 'utf8') === san &&
    new Date(new crypto.X509Certificate(fs.readFileSync(f('leaf.crt'))).validTo) - Date.now() > 30 * 864e5;
  if (!fresh) { // iOS accepts server certificates valid for no more than 825 days
    fs.writeFileSync(f('leaf.cnf'), `[v3]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\nsubjectAltName=${san}\n`);
    ssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=Herdr Pocket');
    ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-sha256', '-days', '800',
      '-out', 'leaf.crt', '-extfile', 'leaf.cnf', '-extensions', 'v3');
    fs.chmodSync(f('leaf.key'), 0o600);
    fs.writeFileSync(f('leaf.san'), san);
    console.log('Certificate issued for', san);
  }
  return { key: fs.readFileSync(f('leaf.key')), cert: fs.readFileSync(f('leaf.crt')), caDer: new crypto.X509Certificate(fs.readFileSync(f('ca.crt'))).raw };
}

// --- Face ID: this device's passkey (WebAuthn). Until login is confirmed, the API answers "locked".
const challenges = new Map(); // device id -> { v, at }
const LOCK_MIN = [1, 5, 15, 60];
const lockFail = () => E('lock_failed', 'Face ID не подтвердился, попробуй ещё раз', 'Face ID wasn’t confirmed, try again');
const openFor = dev => { dev.open = Date.now() + (dev.lockMin || 5) * 60000; };

function checkClient(dev, raw, type, host) {
  const c = JSON.parse(Buffer.from(String(raw), 'base64url')), ch = challenges.get(dev.id);
  challenges.delete(dev.id);
  if (c.type !== type || !ch || Date.now() - ch.at > 120000 || c.challenge !== ch.v || c.origin !== `https://${host}`) throw lockFail();
}

// The Face ID signature — over authenticatorData and sha256(clientDataJSON), with the key the device provided when it was enabled.
function verifyAssertion(pub, { authData, clientData, sig }, rpId) {
  const ad = Buffer.from(String(authData), 'base64url'), hash = b => crypto.createHash('sha256').update(b).digest();
  if (ad.length < 37 || !ad.subarray(0, 32).equals(hash(rpId)) || (ad[32] & 5) !== 5) return false; // our site, user present and verified by face
  return crypto.verify('sha256', Buffer.concat([ad, hash(Buffer.from(String(clientData), 'base64url'))]),
    { key: Buffer.from(pub, 'base64url'), format: 'der', type: 'spki' }, Buffer.from(String(sig), 'base64url'));
}

function lockApi(action, b, dev, host) {
  if (action === 'challenge') {
    const v = crypto.randomBytes(32).toString('base64url');
    challenges.set(dev.id, { v, at: Date.now() });
    return { challenge: v, credId: dev.key?.id || null };
  }
  if (action === 'unlock') {
    if (!dev.key) return { ok: true };
    checkClient(dev, b.clientData, 'webauthn.get', host);
    if (!verifyAssertion(dev.key.pub, b, host.replace(/:\d+$/, ''))) throw lockFail();
    openFor(dev);
    return { ok: true };
  }
  // enabling, disabling and changing the timeout only from an unlocked app
  if (dev.key && !(dev.open > Date.now())) throw E('locked', 'Herdr заблокирован', 'Herdr is locked');
  if (action === 'enable') {
    checkClient(dev, b.clientData, 'webauthn.create', host);
    crypto.createPublicKey({ key: Buffer.from(String(b.pub), 'base64url'), format: 'der', type: 'spki' }); // the key parses
    dev.key = { id: String(b.id), pub: String(b.pub) };
    openFor(dev);
  } else if (action === 'disable') delete dev.key;
  else if (action === 'timeout' && LOCK_MIN.includes(b.min)) { dev.lockMin = b.min; if (dev.key) openFor(dev); }
  else throw E('not_found', 'Не найдено', 'Not found');
  save();
  return { ok: true };
}

// --- mac: battery and tunnel, for the "Mac online" line and settings
let macInfo = { at: 0 }, tunnelUp = false;
async function mac() {
  if (Date.now() - macInfo.at > 30000) {
    const out = await run('pmset', ['-g', 'batt']).catch(() => ''), m = out.match(/(\d+)%;\s*([^;]+)/);
    macInfo = { at: Date.now(), battery: m ? +m[1] : null, charging: m?.[2].trim() === 'charging', power: out.includes("'AC Power'") };
  }
  const { battery, charging, power } = macInfo;
  return { battery, charging, power, host: PUBLIC_HOST || macHost(), tunnel: PUBLIC_HOST ? (tunnelUp ? 'ok' : 'down') : null };
}

function setSettings(b) {
  const s = state.settings, ids = v => Array.isArray(v) && v.length <= 200 && v.every(x => /^[\w:-]{1,40}$/.test(x));
  for (const k of ['done', 'asked', 'atMac']) if (typeof b[k] === 'boolean') s[k] = b[k];
  if (typeof b.quiet === 'string' && /^(\d\d:\d\d-\d\d:\d\d)?$/.test(b.quiet)) s.quiet = b.quiet;
  for (const k of ['muted', 'always']) if (ids(b[k])) s[k] = b[k];
  save();
}

// --- new agent
// Recent projects: folders where agents are working now and where Claude Code ran recently.
async function projects() {
  const dirs = new Map((await herdr('agent', 'list')).agents.map(a => [a.cwd, Date.now()]));
  for (const d of fs.existsSync(PROJECTS) ? fs.readdirSync(PROJECTS) : []) {
    const newest = fs.readdirSync(path.join(PROJECTS, d)).filter(f => f.endsWith('.jsonl'))
      .map(f => [path.join(PROJECTS, d, f), fs.statSync(path.join(PROJECTS, d, f)).mtimeMs]).sort((x, y) => y[1] - x[1])[0];
    const cwd = newest && readRange(newest[0], 0, 65536).toString('utf8').match(/"cwd":("(?:[^"\\]|\\.)*")/)?.[1];
    if (cwd && !dirs.has(JSON.parse(cwd))) dirs.set(JSON.parse(cwd), newest[1]);
  }
  return [...dirs].filter(([d]) => fs.existsSync(d) && !/^\/(private\/)?(tmp|var\/folders)\//.test(d)).sort((x, y) => y[1] - x[1]).slice(0, 8).map(([d]) => d);
}

// A tab in this project's workspace (or a new workspace), with an agent running the task in it.
async function startAgent({ cwd, kind, task, plan, notify }) {
  const bad = (ru, en) => E('bad_request', ru, en);
  if (!['claude', 'codex'].includes(kind)) throw bad('Неизвестный агент', 'Unknown agent');
  const dir = path.resolve(String(cwd || '').replace(/^~(?=\/|$)/, os.homedir()));
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw bad(`Нет такой папки: ${dir}`, `No such folder: ${dir}`);
  task = String(task || '').trim().replace(/\s*\n\s*/g, ' ').slice(0, 8000); // the task goes on the command line — as a single line
  // the herdr name is lowercase Latin; the app shows the title the agent sets itself anyway
  const name = `${path.basename(dir).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 24) || 'agent'}-${crypto.randomBytes(2).toString('hex')}`;
  const same = (await herdr('agent', 'list')).agents.find(a => a.cwd === dir);
  const r = same ? await herdr('tab', 'create', '--workspace', same.workspace_id, '--cwd', dir, '--label', path.basename(dir), '--no-focus')
    : await herdr('workspace', 'create', '--cwd', dir, '--label', path.basename(dir), '--no-focus');
  const pane = r.root_pane?.pane_id || r.pane?.pane_id;
  const args = [...(kind === 'claude' && plan ? ['--permission-mode', 'plan'] : []), ...(task ? [task] : [])];
  try {
    await herdr('agent', 'start', name, '--kind', kind, '--pane', pane, '--timeout', '60000', ...(args.length ? ['--', ...args] : []));
  } catch (e) {
    if (e.code !== 'agent_not_ready') { // waiting for an answer at startup (e.g. whether to trust the folder) — the card will show it
      await herdr('pane', 'close', pane).catch(() => {}); // don't leave an empty tab behind
      throw e;
    }
  }
  if (notify) { state.settings.always.push(pane); save(); }
  return pane;
}

// --- photos from the phone are saved on the mac and the agent gets the path: Claude Code reads images by path.
const UPLOADS = path.join(DATA, 'uploads'), IMAGE = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/webp': 'webp' };
function upload(type, buf) {
  const ext = IMAGE[type];
  if (!ext) throw E('bad_type', 'Можно отправить только фото', 'Only photos can be sent');
  fs.mkdirSync(UPLOADS, { recursive: true, mode: 0o700 });
  const file = path.join(UPLOADS, `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return file;
}

// --- HTTP
const TYPES ={ html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', png: 'image/png', webmanifest: 'application/manifest+json' };
const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'"; // blob: — previews of attached photos
let creds;

const readBuf = (req, max) => new Promise((resolve, reject) => {
  const parts = [];
  let n = 0;
  req.on('data', c => { n += c.length; if (n > max) req.destroy(E('too_large', 'Слишком большой запрос', 'Request too large')); else parts.push(c); })
    .on('end', () => resolve(Buffer.concat(parts))).on('error', reject);
});

// An error with a message in both languages: the client gets the one it asked for.
const E = (code, ru, en) => Object.assign(new Error(en), { code, ru });

async function handle(req, res) {
  // Russian for Russian phones (or when chosen in settings), English for everyone else
  const lang = /^ru/i.test(req.headers['x-lang'] || req.headers['accept-language'] || '') ? 'ru' : 'en', T = (ru, en) => lang === 'ru' ? ru : en;
  const tls = !!req.socket.encrypted;
  let box; // the key and nonce a sealed request came with: the answer goes back sealed for that very request
  const send = (code, body, type = 'application/json') => {
    let buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const zip = /json|text|manifest/.test(type);
    if (box) { // the status and the type travel inside; outside every answer looks the same
      const gz = zip && box.z;
      buf = seal(box.k, Buffer.concat([Buffer.from(JSON.stringify({ s: code, type, gz }) + '\n'), gz ? zlib.gzipSync(buf) : buf]), box.iv);
      code = 200;
      type = 'application/octet-stream';
    }
    const gz = !box && zip && /gzip/.test(req.headers['accept-encoding'] || '');
    res.writeHead(code, {
      'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff',
      // the setup page (http) checks whether https is already working on the mac
      'Content-Security-Policy': CSP + (tls ? '' : "; connect-src 'self' https:"),
      ...(gz && { 'Content-Encoding': 'gzip' }),
    });
    res.end(gz ? zlib.gzipSync(buf) : buf);
  };
  // Cloudflare also lets http:// through — redirect to https, otherwise the login code would travel in plain text
  if (PUBLIC_HOST && /"scheme":"http"/.test(req.headers['cf-visitor'] || '')) {
    res.writeHead(301, { Location: `https://${PUBLIC_HOST}${req.url}` });
    return res.end();
  }
  try {
    let url = new URL(req.url, 'http://x'), p = decodeURIComponent(url.pathname), method = req.method, type = req.headers['content-type'] || '', raw;
    const acc = access(req.headers, req.socket.remoteAddress), dev = acc === 'ok' ? deviceOf(req.headers) : null;
    if (dev && dev.lang !== lang) { dev.lang = lang; dirty = true; } // pushes go out in the device's language
    if (acc === 'deny') return send(403, { error: T('Доступ закрыт', 'Access denied') });
    if (p.startsWith('/api/')) {
      // over unencrypted Wi-Fi, serve only the setup page and the certificate
      if (!tls && acc !== 'mac') return send(403, { error: T('Открой Herdr по https', 'Open Herdr over https'), code: 'need_https' });
      // a phone's request comes sealed with its key; in the open there's only pairing (and error reports, which return nothing)
      if (acc !== 'mac' && p !== '/api/pair' && !(dev && p === '/api/clientlog')) {
        const unpaired = () => send(401, { error: T('Нужен код с мака', 'The code from the Mac is needed'), code: 'unpaired' });
        if (!dev || p !== '/api/e' || method !== 'POST') return unpaired();
        const buf = await readBuf(req, 21 << 20), k = Buffer.from(dev.k, 'base64');
        let plain;
        try { plain = unseal(k, buf); } catch { return unpaired(); }
        const cut = plain.indexOf(10), head = JSON.parse(plain.subarray(0, cut)); // {t, m, p, type, z}, a line break, then the body
        box = { k, iv: buf.subarray(0, 12), z: head.z }; // z — the phone can unpack gzip
        // the phone's clock is off (or it's a copy of an old request): tell it our time, it tries again
        if (!fresh(box.iv, head.t)) return send(409, { error: T('Запрос устарел', 'Stale request'), code: 'clock', now: Date.now() });
        url = new URL('/api/' + head.p, 'http://x');
        p = decodeURIComponent(url.pathname);
        method = head.m;
        type = head.type || '';
        raw = plain.subarray(cut + 1);
      }
      if (dev) {
        dev.seen = Date.now();
        dirty = true;
        // with Face ID: while the app is in use, the session is extended; idle longer than lockMin — Face ID required
        if (dev.key && !p.startsWith('/api/lock/')) {
          if (!(dev.open > Date.now())) return send(423, { error: T('Herdr заблокирован', 'Herdr is locked'), code: 'locked' });
          openFor(dev);
        }
      }
    }
    const m = p.match(/^\/api\/agents\/([A-Za-z0-9][\w:-]*)(?:\/(prompt|keys|answer|rename|close))?$/);

    if (method === 'GET') {
      if (p === '/api/agents') return send(200, { agents: await agents(lang), mac: await mac(), unread: state.unread.length, lock: !!dev?.key });
      if (m && !m[2]) return send(200, await detail(m[1], url.searchParams.get('mv'), Math.min(MAX_FLAT, +url.searchParams.get('n') || BLOCKS), lang, dev));
      if (p === '/api/settings') return send(200, state.settings);
      if (p === '/api/devices') return send(200, state.devices.map(d =>
        ({ id: d.id.slice(0, 16), name: d.name, at: d.at, seen: d.seen, me: d === dev, lock: !!d.key, lockMin: d.lockMin || 5 })));
      if (p === '/api/projects') return send(200, await projects());
      const up = p.match(/^\/api\/uploads\/([\w-]+\.(jpg|png|heic|webp))$/); // photos from the conversation
      if (up && fs.existsSync(path.join(UPLOADS, up[1]))) return send(200, fs.readFileSync(path.join(UPLOADS, up[1])), `image/${up[2] === 'jpg' ? 'jpeg' : up[2]}`);
      if (p === '/api/push/key') return send(200, { key: vapidPub });
      if (p === '/api/setup') {
        if (acc !== 'mac') return send(403, { error: T('Только с мака', 'Mac only') });
        const setupUrl = PUBLIC_HOST ? `https://${PUBLIC_HOST}` : `http://${macHost()}:${PORT}`;
        return send(200, { code: pairOpen() ? pairCode : null, url: setupUrl, qr: await qr(setupUrl).catch(() => null) });
      }
      if (p === '/api/pair') { // the mac's half of the key for the phone that is about to send the code
        if (!pairOpen()) throw pairClosed();
        return send(200, { pub: pairPub() });
      }
      if (p === '/ca.cer') return send(200, creds.caDer, 'application/x-x509-ca-cert');
      const name = p === '/' ? 'index.html' : path.basename(p), file = path.join(PUB, name);
      if (p.startsWith('/api/') || !fs.existsSync(file)) return send(404, { error: T('Не найдено', 'Not found') });
      return send(200, fs.readFileSync(file), TYPES[name.split('.').pop()] || 'application/octet-stream');
    }

    if (method !== 'POST') return send(405, { error: T('Метод не поддерживается', 'Method not allowed') });
    if (p === '/api/upload') return send(200, { path: upload(type, raw || await readBuf(req, 20 << 20)) });
    if (!/^application\/json/.test(type)) return send(415, { error: T('Нужен JSON', 'JSON expected') });
    const body = JSON.parse((raw || await readBuf(req, 1e6)).toString('utf8'));
    if (p === '/api/pair') {
      // a page loaded before the update still sends the bare code: it must not burn an attempt
      if (!body.pub) throw E('old_app', 'Приложение обновилось — закрой его и открой заново', 'The app was updated — close it and open it again');
      res.setHeader('Set-Cookie', `hp=${pairSealed(body.pub, body.box)}; Max-Age=34560000; Path=/; HttpOnly; Secure; SameSite=Strict`);
    } else if (p === '/api/setup') { // "Pair a phone" on the mac's page: a new code, pairing is open
      if (acc !== 'mac') return send(403, { error: T('Только с мака', 'Mac only') });
      newCode();
    } else if (p.startsWith('/api/lock/')) {
      if (!dev) return send(403, { error: T('Face ID — только на телефоне', 'Face ID is for phones only') });
      return send(200, lockApi(p.slice(10), body, dev, req.headers.host || ''));
    } else if (p === '/api/clientlog') {
      console.error('error on device:', String(body.m).slice(0, 600), '|', String(req.headers['user-agent']).slice(0, 120));
    } else if (p === '/api/settings') {
      setSettings(body);
    } else if (p === '/api/devices/remove') {
      state.devices = state.devices.filter(d => d.id.slice(0, 16) !== body.id);
      state.subs = state.subs.filter(s => !s.dev || state.devices.some(d => d.id === s.dev)); // its notifications go with it
      save();
    } else if (p === '/api/agents/new') {
      return send(200, { id: await startAgent(body) });
    } else if (m?.[2] === 'prompt') {
      if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 20000) return send(400, { error: T('Пустое или слишком длинное сообщение', 'Empty or too long message') });
      await prompt(m[1], body.text);
    } else if (m?.[2] === 'answer') {
      if (!/^[1-9]$/.test(body.n) || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 5000) return send(400, { error: T('Пустой ответ', 'Empty answer') });
      await answer(m[1], body.n, body.text.trim());
    } else if (m?.[2] === 'rename') { // empty name — revert to the title the agent sets
      const name = String(body.name || '').trim().slice(0, 60), term = (await herdr('agent', 'get', m[1])).agent.terminal_id;
      if (name) state.names[term] = name; else delete state.names[term];
      save();
    } else if (m?.[2] === 'close') {
      const term = (await herdr('agent', 'get', m[1])).agent.terminal_id;
      await herdr('pane', 'close', m[1]);
      delete state.names[term];
      for (const k of ['muted', 'always']) state.settings[k] = state.settings[k].filter(x => x !== m[1]);
      save();
    } else if (m?.[2] === 'keys') {
      if (!Array.isArray(body.keys) || !body.keys.length || !body.keys.every(k => KEYS.has(k))) return send(400, { error: T('Неизвестная клавиша', 'Unknown key') });
      await herdr('agent', 'send-keys', m[1], ...body.keys);
    } else if (p === '/api/push/subscribe') {
      const sub = { endpoint: String(body.endpoint), keys: { p256dh: String(body.keys?.p256dh), auth: String(body.keys?.auth) }, dev: dev?.id, lang };
      if (new URL(sub.endpoint).protocol !== 'https:' || Buffer.from(sub.keys.p256dh, 'base64url').length !== 65)
        return send(400, { error: T('Некорректная подписка', 'Invalid subscription') });
      // a new subscription gets a test notification right away: if Apple rejects it, the phone finds out now, not when the agent
      // finishes. A known one is the phone confirming at launch that it's still subscribed — nothing to show.
      const err = !state.subs.some(s => s.endpoint === sub.endpoint) && await sendPush(sub, { title: T('Уведомления включены', 'Notifications on'),
        body: T('Напишу, когда агент закончит или задаст вопрос', 'I’ll let you know when an agent finishes or asks something') });
      if (err) return send(502, { error: T(`Сервис уведомлений не принял: ${err}`, `The push service rejected it: ${err}`), code: 'push_failed' });
      // one subscription per device: a re-subscribed phone must not get everything twice
      state.subs = [...state.subs.filter(s => s.endpoint !== sub.endpoint && !(dev && s.dev === dev.id)), sub];
      save();
    } else if (p === '/api/push/unsubscribe') {
      state.subs = state.subs.filter(s => s.endpoint !== body.endpoint);
      save();
    } else return send(404, { error: T('Не найдено', 'Not found') });
    send(200, { ok: true });
  } catch (e) {
    send(typeof e.code === 'string' && !e.code.startsWith('E') ? 409 : 500, { error: lang === 'ru' && e.ru || e.message, code: e.code });
  }
}

function main() {
  creds = certs();
  const tlsServer = https.createServer({ key: creds.key, cert: creds.cert }, handle);
  tlsServer.listen(TLS_PORT);
  http.createServer(handle).listen(PORT, () => {
    console.log(`Herdr Pocket: http://localhost:${PORT} · phone: http://${macHost()}:${PORT}`);
  });
  // the mac's address changed — reissue the certificate without a restart
  setInterval(() => {
    try { creds = certs(); tlsServer.setSecureContext({ key: creds.key, cert: creds.cert }); } catch (e) { console.error(e.message); }
    if (dirty) { dirty = false; save(); }
  }, 60000);
  // ponytail: phone photos older than two weeks are deleted on server start
  for (const f of fs.existsSync(UPLOADS) ? fs.readdirSync(UPLOADS) : [])
    if (Date.now() - fs.statSync(path.join(UPLOADS, f)).mtimeMs > 14 * 864e5) fs.rmSync(path.join(UPLOADS, f), { force: true });
  setInterval(watch, 3000);
  // While the server runs, the mac on power doesn't sleep: otherwise the phone has nothing to connect to.
  spawn('caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {});
  // Access from anywhere: cloudflared keeps an outbound connection to Cloudflare and serves our https through it.
  // It verifies the certificate with our own CA; if it crashes, restart it.
  if (PUBLIC_HOST) (function tunnel() {
    tunnelUp = true;
    spawn(CLOUDFLARED, ['tunnel', '--no-autoupdate', 'run', '--url', `https://localhost:${TLS_PORT}`,
      '--origin-ca-pool', path.join(CERTS, 'ca.crt'), 'herdr-pocket'], { stdio: 'inherit' })
      .on('error', e => { tunnelUp = false; console.error('cloudflared failed to start:', e.message); })
      .on('exit', code => { tunnelUp = false; console.error(`cloudflared exited (${code}), restarting`); setTimeout(tunnel, 10000); });
  })();
}

// --- autostart (launchd). The app is copied into DATA: a background process can't read from ~/Documents.
const which = cmd => { try { return execFileSync('which', [cmd], { encoding: 'utf8' }).trim(); } catch { return ''; } };
function service(cmd, host) {
  const LABEL = 'dev.herdr-pocket', domain = `gui/${process.getuid()}`;
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
  const log = path.join(os.homedir(), 'Library', 'Logs', 'herdr-pocket.log');
  const herdrBin = which('herdr');
  if (cmd !== 'uninstall' && !herdrBin) return console.error('herdr not found. Install it (https://herdr.dev) and try again.');
  try { execFileSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' }); } catch {}
  // the tunnel address and env vars are kept in the state (updating via git pull doesn't lose them);
  // written once the old server is stopped: otherwise it would overwrite the file with its own copy
  const s = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : {};
  if (host !== undefined) s.publicHost = host;
  s.env ||= {};
  for (const k of ['PORT', 'AWAY_SEC', 'VAPID_SUBJECT']) if (process.env[k] !== undefined) { s.env[k] = process.env[k]; if (!s.env[k]) delete s.env[k]; }
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), { mode: 0o600 });
  if (cmd === 'uninstall') {
    fs.rmSync(plist, { force: true });
    return console.log('Removed from launchd, the server is stopped.');
  }
  const app = path.join(DATA, 'app');
  if (path.resolve(__dirname) !== app) {
    fs.rmSync(app, { recursive: true, force: true });
    fs.cpSync(PUB, path.join(app, 'public'), { recursive: true });
    fs.copyFileSync(__filename, path.join(app, 'server.js'));
  }
  const env = { HERDR_BIN: herdrBin, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', ...s.env };
  const tunnelHost = s.publicHost;
  if (tunnelHost) env.CLOUDFLARED_BIN = which('cloudflared');
  const str = s => `<string>${String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</string>`;
  fs.mkdirSync(path.dirname(plist), { recursive: true });
  fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${str(LABEL)}
  <key>ProgramArguments</key><array>${str(process.execPath)}${str(path.join(app, 'server.js'))}</array>
  <key>WorkingDirectory</key>${str(app)}
  <key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key>${str(v)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
</dict></plist>
`);
  for (let i = 0; ; i++) { // launchd doesn't always unload the old version in time — give it a second
    try { execFileSync('launchctl', ['bootstrap', domain, plist], { stdio: 'pipe' }); break; } catch (e) {
      if (i === 3) throw e;
      execFileSync('sleep', ['1']);
    }
  }
  console.log(`Done: the server is running and starts at login.\nOpen http://localhost:${PORT}. Log: ${log}`
    + (tunnelHost ? `\nFrom anywhere: https://${tunnelHost}` : ''));
}

// One-time: Cloudflare login (browser, pick a domain → Authorize), the "herdr-pocket" tunnel, an address pointing to it, autostart.
function tunnel(host) {
  if (host === 'off') return service('install', '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host || '')) return console.error('Give an address: node server.js tunnel herdr.example.com (or off)');
  if (!which('cloudflared')) return console.error('cloudflared is required: brew install cloudflared');
  const cf = (...a) => execFileSync('cloudflared', a, { stdio: 'inherit' });
  if (!fs.existsSync(path.join(os.homedir(), '.cloudflared', 'cert.pem'))) cf('tunnel', 'login');
  try { execFileSync('cloudflared', ['tunnel', 'info', 'herdr-pocket'], { stdio: 'ignore' }); } catch { cf('tunnel', 'create', 'herdr-pocket'); }
  cf('tunnel', 'route', 'dns', '--overwrite-dns', 'herdr-pocket', host);
  service('install', host.toLowerCase());
}

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'tunnel') tunnel(arg);
  else if (cmd === 'install') service(cmd, process.env.PUBLIC_HOST); // PUBLIC_HOST= — as before, also remembered
  else if (cmd === 'uninstall') service(cmd);
  else if (cmd) console.error('Commands: install, uninstall, tunnel <address>|off. No command runs the server in the terminal.');
  else main();
}

module.exports = { access, pair, newCode, pairPub, pairSealed, seal, unseal, fresh, state, parseTranscript, toBlocks, diffOf, dialog, quiet, verifyAssertion, stillUnread,
  wantsAttention, vapidAuth, vapidPub, encrypt, notice, toolLabel };
