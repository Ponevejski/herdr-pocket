'use strict';
const $ = id => document.getElementById(id);
const { esc, md, ansi, tidy } = R;
const dark = matchMedia('(prefers-color-scheme: dark)');
const touch = matchMedia('(pointer: coarse)');
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const EASE = 'cubic-bezier(.2, .9, .25, 1)';
const wide = matchMedia('(min-width: 900px)'); // iPad and wide windows: list and chat side by side
const SCREEN_TAIL = 28; // how many terminal lines to show under the chat when the agent is waiting but there's no card
const POLL_MS = 1500, PAGE = 60;
const IS_MAC = ['localhost', '127.0.0.1'].includes(location.hostname);
const SETUP = location.protocol === 'http:' && !IS_MAC; // phone came over http — certificate first
const LAN = /\.local$|^\d/.test(location.hostname);   // otherwise — via Cloudflare Tunnel
const STANDALONE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const UA = navigator.userAgent;
const DEVICE = /iPhone/.test(UA) ? 'iPhone' : /iPad/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1) ? 'iPad'
  : /Android/.test(UA) ? 'Android' : /Macintosh/.test(UA) ? 'Mac' : 'Browser';

// ---------- what the device itself remembers: appearance, language, quick replies, seen agents ----------
const local = (k, def) => { try { return JSON.parse(localStorage.getItem(k)) ?? def; } catch { return def; } };
const keep = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const seen = local('seen', {}); // agent -> status seq I've already seen
const markSeen = (id, seq) => { if (seen[id] !== seq) { seen[id] = seq; keep('seen', seen); } };
// agent -> text typed but not sent: it survives switching agents and iOS unloading the app.
// ponytail: keyed by the herdr pane; a pane reused by a new agent while the app was closed inherits the draft
const drafts = local('drafts', {});
const draft = text => { if (text) drafts[cur] = text; else delete drafts[cur]; keep('drafts', drafts); };
const ui = { theme: 'auto', accent: 'orange', size: 2, compact: false, lang: 'auto', quick: null, ...local('ui', {}) };
const saveUi = () => { keep('ui', ui); applyUi(); };

// ---------- language: chosen in settings, otherwise the phone's (Russian or English) ----------
const lang = () => ['ru', 'en'].includes(ui.lang) ? ui.lang : /^ru/i.test(navigator.language || '') ? 'ru' : 'en';
let L = I18N[lang()];
const t = (k, ...a) => { const v = L[k] ?? I18N.en[k] ?? k; return typeof v === 'function' ? v(...a) : v; };
const quick = () => ui.quick || t('quickDefault'); // until edited, the default replies follow the language
function applyLang() {
  L = I18N[lang()];
  document.documentElement.lang = lang();
  for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);
  for (const el of document.querySelectorAll('[data-t-html]')) el.innerHTML = t(el.dataset.tHtml);
  for (const el of document.querySelectorAll('[data-t-ph]')) el.placeholder = t(el.dataset.tPh);
  for (const el of document.querySelectorAll('[data-t-aria]')) el.setAttribute('aria-label', t(el.dataset.tAria));
  $('feed').dataset.empty = t('pickAgent');
}

let view = 'list';   // list | chat | settings | new
let cur = null;      // id of the open agent
let shown = null;    // whose conversation is in the DOM now: going back to the list, it slides away with the screen
let fromList = false, routed = false;
let mode = 'chat';   // chat | screen
let agent = null;    // latest server response for the open agent
let msgs = null;     // the conversation; null — there is none, show only the screen
let mv = '', limit = PAGE, keepBottom = null;
let pending = [];    // sent messages that aren't in the conversation yet
let known = [], lastList = null, mac = null, filter = 'all';
let busy = false, again = false, lost = false, unpaired = false, locked = false, inBrowser = false;
let poll = null, fails = 0; // the running poll (it can be cancelled) and how many failed in a row
let reopened = false; // back in a chat that's already loaded — by navigation or from the background
let ticks = 0;
let settings = null, devices = null, me = null;

// ---------- end-to-end encryption ----------
// The tunnel (Cloudflare) ends TLS on its side and could read everything. So the phone agrees a key with the mac at pairing and
// seals every request with it (AES-GCM); the answer comes back sealed for that very request. Without the key nothing is asked at all.
// The mac's own page talks to localhost directly and needs none of this.
const E2E = !IS_MAC && !SETUP, GCM = 'AES-GCM';
const b64e = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64d = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const nonce = () => crypto.getRandomValues(new Uint8Array(12));
const aesKey = raw => crypto.subtle.importKey('raw', raw, GCM, false, ['encrypt', 'decrypt']);
let key = E2E && local('k') ? aesKey(b64d(local('k'))).catch(() => null) : null;
let skew = 0; // the mac refuses a request with a stale time; if the phone's clock is off, the mac says by how much
unpaired = E2E && !key;

async function api(path, body, { raw, blob, timeout = 15000, signal, retry } = {}) {
  const post = body !== undefined, limit = AbortSignal.timeout(timeout);
  const type = post ? (raw ? body.type || 'image/jpeg' : 'application/json') : undefined, data = post ? (raw ? body : JSON.stringify(body)) : '';
  const opts = {
    signal: signal && AbortSignal.any ? AbortSignal.any([signal, limit]) : limit, // AbortSignal.any — iOS 17.4+; before that only the time limit
    headers: { 'X-Lang': lang() }, // the server answers (errors, notes in the list) in our language
  };
  let status = 401, j = { code: 'unpaired' };
  if (!E2E || path === 'pair') {
    const r = await fetch('/api/' + path, { ...opts, ...(post && { method: 'POST', body: data, headers: { ...opts.headers, 'Content-Type': type } }) });
    status = r.status;
    j = blob && r.ok ? await r.blob() : await r.json().catch(() => ({}));
  } else if (await key) {
    const k = await key, iv = nonce();
    // inside: what is asked, when (a copy of an old request is refused), and the body after a line break
    const head = JSON.stringify({ t: Date.now() + skew, m: post ? 'POST' : 'GET', p: path, type, z: 'DecompressionStream' in window });
    const sealed = await crypto.subtle.encrypt({ name: GCM, iv }, k, await new Blob([head, '\n', data]).arrayBuffer());
    const r = await fetch('/api/e', { ...opts, method: 'POST', body: new Blob([iv, sealed], { type: 'application/octet-stream' }) });
    const buf = new Uint8Array(await r.arrayBuffer());
    // an answer opens only with our key and only as the answer to this request; anything else isn't from the mac
    const plain = r.ok && await crypto.subtle.decrypt({ name: GCM, iv: buf.subarray(0, 12), additionalData: iv }, k, buf.subarray(12)).catch(() => null);
    if (plain) {
      const all = new Uint8Array(plain), cut = all.indexOf(10), h = JSON.parse(new TextDecoder().decode(all.subarray(0, cut)));
      let rest = new Blob([all.subarray(cut + 1)], { type: h.type });
      if (h.gz) rest = await new Response(rest.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
      status = h.s;
      j = blob && status < 400 ? rest : JSON.parse(await rest.text());
      if (j.code === 'clock' && !retry) { skew = j.now - Date.now(); return api(path, body, { raw, blob, timeout, signal, retry: true }); }
    } else {
      status = r.ok ? 502 : r.status;
      try { j = JSON.parse(new TextDecoder().decode(buf)); } catch { j = {}; }
    }
  }
  if (status < 400) return j;
  // every server response has a code; without one there's no connection (or Cloudflare couldn't reach the mac)
  const e = Object.assign(new Error(j.error || t('error', status)), { code: j.code || 'http' });
  if (e.code === 'locked' && !locked) { locked = true; show(); }
  if (e.code === 'unpaired' && !unpaired) { unpaired = true; show(); }
  throw e;
}
const fail = (e, offline = t('noConnection')) => { if (e.code !== 'locked' && e.code !== 'unpaired') banner(e.code !== 'http' ? e.message : offline); };

let bannerTimer;
function banner(text, sticky, ok) { // ok — a neutral note ("Copied"); otherwise it's an error, in red
  clearTimeout(bannerTimer);
  $('banner').classList.toggle('ok', !!ok);
  $('banner').textContent = text || '';
  $('banner').hidden = !text;
  if (text && !sticky) bannerTimer = setTimeout(() => { $('banner').hidden = true; }, 4000);
}
const sw = (el, on) => el.setAttribute('aria-checked', !!on);
// Don't touch the DOM needlessly: text selection, taps and animations survive polling.
const put = (el, html) => { if (el._html !== html) el.innerHTML = el._html = html; };
// Put els into box in this order, moving only what's out of place; whatever else is in the box goes away.
function place(box, els) {
  let at = box.firstChild;
  for (const el of els) if (el === at) at = at.nextSibling; else box.insertBefore(el, at);
  while (at) { const next = at.nextSibling; at.remove(); at = next; }
}
// iOS gives the web no vibration API, but a native switch ticks when it flips — so flip an invisible one. Elsewhere this does nothing.
const hapticEl = document.body.appendChild(Object.assign(document.createElement('label'), { hidden: true, innerHTML: '<input type="checkbox" switch>' }));
const haptic = () => hapticEl.click();
document.addEventListener('click', e => { if (e.target.closest?.('.switch, .opt, .copy, .fab, #send, #filters button, #quick .chip, .seg button')) haptic(); });
const isOn = id => $(id).getAttribute('aria-checked') === 'true';

// ---------- appearance ----------
const ACCENTS = { orange: ['#e8794f', '#b84d26'], blue: ['#4d8dff', '#2463d6'], green: ['#34c26b', '#157a40'], purple: ['#a98bff', '#6b4fd8'], pink: ['#ff6fae', '#c2185b'] };
const SIZES = [0.88, 0.94, 1, 1.08, 1.18];
const isDark = () => ui.theme === 'dark' || (ui.theme === 'auto' && dark.matches);
function applyUi() {
  const root = document.documentElement, d = isDark(), a = ACCENTS[ui.accent] || ACCENTS.orange;
  if (ui.theme === 'auto') delete root.dataset.theme; else root.dataset.theme = ui.theme;
  root.style.setProperty('--accent', a[d ? 0 : 1]);
  root.style.setProperty('--on-accent', d ? '#1b0f0a' : '#fff');
  root.style.setProperty('--scale', SIZES[ui.size] ?? 1);
  $('app').classList.toggle('compact', !!ui.compact);
  document.querySelectorAll('meta[name=theme-color]').forEach(m => { m.content = d ? '#000000' : '#f2f2f7'; m.removeAttribute('media'); });
  if (agent) renderAgent(); // terminal colors depend on the theme
}
dark.addEventListener('change', () => { applyUi(); if (view === 'settings') renderUiSettings(); });

const svg = (d, w = 16, sw = 2, cls = '') => `<svg${cls && ` class="${cls}"`} width="${w}" height="${w}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  tool: svg('<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>'),
  edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  chev: svg('<path d="M9 18l6-6-6-6"/>', 16, 2.4, 'chev'),
  down: svg('<path d="M6 9l6 6 6-6"/>', 11, 2.6),
  copy: svg('<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/>', 17),
  phone: svg('<rect x="7" y="2" width="10" height="20" rx="2.5"/><path d="M11 18.5h2"/>', 20, 1.8),
  ipad: svg('<rect x="4" y="2" width="16" height="20" rx="2.5"/><path d="M11 18.5h2"/>', 20, 1.8),
  mac: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/>', 20, 1.8),
};

// ---------- list ----------
function ago(at) {
  if (!at) return '';
  const m = Math.floor((Date.now() - at) / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  return m < 1 ? t('now') : m < 60 ? t('min', m) : h < 24 ? t('hours', h) : d === 1 ? t('yesterday') : t('days', d);
}
const initials = p => { const w = String(p).split(/[^\p{L}\p{N}]+/u).filter(Boolean); return (w.length > 1 ? w[0][0] + w[1][0] : (w[0] || '?').slice(0, 2)).toUpperCase(); };
const hue = p => [...String(p)].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 17);
const avIn = p => '<svg viewBox="0 0 52 52" aria-hidden="true"><circle class="ring bg" cx="26" cy="26" r="24"/><circle class="ring" cx="26" cy="26" r="24"/></svg>'
  + `<b>${esc(initials(p))}</b>`;
const avatar = p => `<span class="av" style="--h:${hue(p)}">${avIn(p)}</span>`;
const tilde = p => p.replace(/^\/Users\/[^/]+/, '~');

// a done agent that's already been opened is "seen": it no longer needs attention
const stOf = a => a.status === 'done' && seen[a.id] === a.seq ? 'seen' : a.status;
const line = a => a.st === 'blocked' ? a.note
  : a.st === 'done' || a.st === 'seen' ? (a.generic ? t('lineDone') : t('lineDoneSaid', a.note))
  : a.st === 'working' ? (a.doing ? t('lineNow', a.doing) : t('lineWorking'))
  : a.st === 'idle' ? t('lineIdle') : t('lineUnknown');
const rowIn = a => `<span class="t1"><b>${esc(a.title)}</b><small>${esc(ago(a.since))}</small></span><span class="t2">${esc(line(a))}</span>`;
const rowHtml = a => `<a class="row ${esc(a.st)}" href="#/a/${encodeURIComponent(a.id)}">${avatar(a.project)}<span class="tx">${rowIn(a)}</span></a>`;
// A row and a section stay the same elements from poll to poll: the rings keep spinning, a tap never lands on a re-created row,
// and when the order changes the rows glide to their new places instead of jumping.
const rowEls = new Map(), secEls = new Map();
function rowEl(a) {
  let el = rowEls.get(a.id);
  if (!el) {
    rowEls.set(a.id, el = document.createElement('a'));
    el.href = '#/a/' + encodeURIComponent(a.id);
    el.dataset.id = a.id;
    el.innerHTML = '<span class="av"></span><span class="tx"></span>';
  }
  el.className = 'row ' + a.st;
  if (a.id === cur) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  el.firstChild.style.setProperty('--h', hue(a.project));
  put(el.firstChild, avIn(a.project));
  put(el.lastChild, rowIn(a));
  return el;
}
function secEl(key, title, n = '') {
  let el = secEls.get(key);
  if (!el) {
    secEls.set(key, el = document.createElement('div'));
    el.className = 'sec';
    el.innerHTML = '<h3><span></span><span></span></h3><div class="rows"></div>';
  }
  const [name, count] = el.firstChild.children;
  if (name.textContent !== title) name.textContent = title;
  count.textContent = n;
  return el;
}
const ORDER = ['blocked', 'done', 'working', 'seen', 'idle', 'unknown'], FILTERS = ['all', 'wait', 'work'];
let waiting = [], listSig; // who waits for you, in list order; and the list's last layout: which rows in which sections
function renderList(d) {
  lastList = d;
  known = d.agents;
  mac = d.mac;
  const list = known.map(a => ({ ...a, st: stOf(a) })).sort((x, y) => ORDER.indexOf(x.st) - ORDER.indexOf(y.st) || (y.since || 0) - (x.since || 0));
  waiting = list.filter(a => a.st === 'blocked' || a.st === 'done');
  const working = list.filter(a => a.st === 'working'), pick = filter === 'wait' ? waiting : filter === 'work' ? working : list;
  const top = filter === 'all' ? waiting : [], groups = new Map();
  for (const a of pick) if (!top.includes(a)) groups.set(a.project, [...groups.get(a.project) || [], a]);
  const secs = [...(top.length ? [['!', t('waitingForYou'), top]] : []), ...[...groups].map(([p, items]) => ['p:' + p, p, items, items.length])];
  const sig = secs.map(([key, , items]) => key + '=' + items.map(a => a.id)).join('|');
  // the layout changed while the list is on screen: remember where the rows were
  const from = listSig != null && sig !== listSig && !$('list').inert && !document.hidden && !calm.matches
    && new Map([...rowEls.values()].filter(el => el.isConnected).map(el => [el, el.getBoundingClientRect().top]));
  listSig = sig;
  place($('groups'), secs.map(([key, title, items, n]) => {
    const el = secEl(key, title, n);
    place(el.lastChild, items.map(rowEl));
    return el;
  }));
  for (const [id, el] of rowEls) if (!el.isConnected) rowEls.delete(id);
  for (const [key, el] of secEls) if (!el.isConnected) secEls.delete(key);
  if (from) for (const el of rowEls.values()) { // …and let them glide from there; a new row fades in
    const was = from.get(el), dy = was - el.getBoundingClientRect().top, zIndex = dy > 0 ? 1 : 0; // the row that moves up goes over the others
    if (was == null) el.animate([{ opacity: 0, transform: 'scale(.96)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: EASE });
    else if (dy) el.animate([{ transform: `translateY(${dy}px)`, zIndex }, { transform: 'none', zIndex }], { duration: 420, easing: EASE });
  }
  [list, waiting, working].forEach((x, i) => {
    const b = $('filters').children[i];
    b.lastChild.textContent = x.length;
    b.setAttribute('aria-pressed', filter === FILTERS[i]);
  });
  $('filters').style.setProperty('--i', FILTERS.indexOf(filter));
  $('filters').classList.toggle('alert', !!waiting.length);
  $('filters').hidden = !list.length;
  $('empty').hidden = !!pick.length;
  $('empty').textContent = list.length ? t('emptyFilter') : t('noAgents');
  macLine();
  if (d.unread != null) badge(d.unread); // the same count the notifications set: unread ones
  // in a chat, the back button shows how many other agents wait — like unread chats in a messenger
  const others = waiting.filter(a => a.id !== cur).length;
  $('backN').textContent = others;
  $('backN').hidden = !others;
  $('backLabel').hidden = !!others;
}
$('filters').addEventListener('click', e => { const f = e.target.closest('button')?.dataset.f; if (f && lastList) { filter = f; renderList(lastList); } });

// Long-press on a row (right-click on the Mac): the agent's actions without opening the chat — opening would mark it as read.
let pressT = 0, pressed = false, pressXY = [0, 0];
$('groups').addEventListener('touchstart', e => {
  const r = e.target.closest('.row'), tc = e.touches[0];
  pressed = false;
  pressXY = [tc.clientX, tc.clientY];
  clearTimeout(pressT);
  pressT = r && e.touches.length === 1 && setTimeout(() => { pressed = true; haptic(); openMenu(r.dataset.id); }, 450);
}, { passive: true });
$('groups').addEventListener('touchmove', e => {
  if (Math.hypot(e.touches[0].clientX - pressXY[0], e.touches[0].clientY - pressXY[1]) > 10) clearTimeout(pressT); // it's a scroll
}, { passive: true });
$('groups').addEventListener('touchend', e => { clearTimeout(pressT); if (pressed) e.preventDefault(); }); // or the lifted finger would tap what's under it
$('groups').addEventListener('touchcancel', () => clearTimeout(pressT));
$('groups').addEventListener('contextmenu', e => { const r = e.target.closest('.row'); if (r) { e.preventDefault(); openMenu(r.dataset.id); } });

const power = m => [m.battery != null && `${m.battery}%`, m.charging ? t('charging') : m.power ? t('onPower') : m.battery != null && t('onBattery')].filter(Boolean).join(' · ');
function macLine() {
  const text = lost ? (LAN ? t('macLostLan') : t('macLost')) : mac ? [t('macOnline'), power(mac)].filter(Boolean).join(' · ') : '';
  $('macLine').classList.toggle('off', lost);
  $('macLine').classList.toggle('none', !text);
  $('macLine').lastChild.textContent = text;
}

// The icon badge is how many agents need attention. iOS shows it when notifications are allowed.
function badge(n) {
  if (IS_MAC || !('setAppBadge' in navigator)) return;
  (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
}

// ---------- agent ----------
function blockHtml(g) {
  // md() escapes the agent's text, so a <pre> here can only be its own code block
  if (g.role === 'assistant') return md(g.text).replace(/<pre>/g, `<pre><button class="copy" aria-label="${esc(t('copy'))}">${ICON.copy}</button>`);
  if (g.role === 'stop') return esc(t('interrupted')); // Esc in the terminal or on the phone
  if (g.role === 'tool') {
    const n = g.items.length;
    return `<details><summary>${ICON.tool}<span>${esc(g.items[n - 1])}</span>${n > 1 ? `<em>${esc(t('more', n - 1))}</em>${ICON.chev}` : ''}</summary>`
      + (n > 1 ? `<div class="items">${g.items.map(s => `<div>${esc(s)}</div>`).join('')}</div>` : '') + '</details>';
  }
  if (g.role === 'edit') return `<details><summary>${ICON.edit}<span>${esc(g.file.split('/').slice(-2).join('/'))}</span>`
    + `<em class="add">+${g.add}</em><em class="del">−${g.del}</em>${ICON.chev}</summary><div class="diff">`
    + g.lines.map(([k, s]) => `<div class="dl ${{ '+': 'a', '-': 'd', '…': 'g' }[k] || ''}">${k === '…' ? '⋯' : esc(`${k} ${s}`)}</div>`).join('')
    + '</div></details>';
  // your own photos show as images, like in a messenger
  return esc(g.text).replace(/\[(?:Фото|Photo): [^\]\n]*\/uploads\/([\w-]+\.(?:jpg|png|heic|webp))\]/g, `<img class="uimg" data-up="$1" alt="${esc(t('photo'))}">`);
}
// Photos come sealed like everything else, so an <img> can't fetch them by address: they're loaded through api() and shown from memory.
// ponytail: a photo that failed to load (or is gone from the mac) stays blank until the app is reopened — no retries on every poll.
const pics = new Map(); // name -> its address in memory
function loadPics() {
  for (const img of $('msgs').querySelectorAll('img[data-up]:not([src])')) {
    const name = img.dataset.up;
    if (!pics.has(name)) pics.set(name, api('uploads/' + name, undefined, { blob: true }).then(b => URL.createObjectURL(b)));
    pics.get(name).then(u => { img.src = u; }, () => {});
  }
}
// The time goes above a message after a pause of ten minutes or on a new day, like in a messenger.
function stamp(at) {
  const d = new Date(at), days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / 864e5);
  return (!days ? '' : days === 1 ? t('yesterday') + ' ' : d.toLocaleDateString(lang(), { day: 'numeric', month: 'short' }) + ' ')
    + d.toLocaleTimeString([], { timeStyle: 'short' }); // the clock follows the phone: 24-hour or AM/PM
}
function groups() {
  const out = [];
  let prev = 0;
  for (const g of [...msgs, ...pending.map(p => ({ id: 'p' + p.at, role: 'user pending', text: p.text, at: p.at }))]) {
    if (g.at && (g.at - prev > 6e5 || new Date(g.at).getDate() !== new Date(prev).getDate())) out.push({ key: 't' + g.id, cls: 'm time', html: esc(stamp(g.at)) });
    prev = g.at || prev;
    out.push({ key: g.id, cls: 'm ' + (g.role === 'stop' ? 'note' : g.role), html: blockHtml(g) });
  }
  return out;
}

// Update only the blocks that changed: text selection and expanded blocks survive polling.
function renderMsgs() {
  const box = $('msgs'), old = new Map([...box.children].map(el => [el.dataset.key, el]));
  place(box, groups().map(g => {
    const el = old.get(g.key) || document.createElement('div');
    el.dataset.key = g.key;
    put(el, g.html);
    el.className = g.cls;
    return el;
  }));
  loadPics();
}

// An agent's question or permission request is shown as a card with buttons. The server scraped the options from the terminal screen.
function renderCard(d) {
  const el = $('card'), key = d ? lang() + JSON.stringify(d) : '';
  el.hidden = !d;
  if (el._key === key) return; // don't redraw needlessly: otherwise a typed custom answer would be lost
  el._key = key;
  el._d = d;
  if (!d) { el.innerHTML = ''; return; }
  const yes = /^(Yes|Да)\b/i, no = /^(No|Нет)\b/i, rec = /\s*\(Recommended\)\s*$/i;
  const step = d.step ? t('question', d.step.n, d.step.of) : d.header;
  el.innerHTML = (step ? `<div class="qstep">${esc(step)}</div>` : '')
    + (d.body.length ? `<pre class="qbody">${esc(d.body.join('\n'))}</pre>` : '')
    + `<h2>${esc(d.title || t('waitingAnswer'))}</h2><div class="qopts">`
    + d.options.map((o, i) => o.custom ? '' : `<button class="opt${i === 0 && yes.test(o.label) ? ' primary' : no.test(o.label) ? ' no' : ''}" data-i="${i}">`
      + `<b>${esc(o.label.replace(rec, ''))}${rec.test(o.label) ? `<span class="rec">${esc(t('recommended'))}</span>` : ''}</b>`
      + (o.desc ? `<small>${esc(o.desc)}</small>` : '') + '</button>').join('') + '</div>'
    + (d.options.some(o => o.custom) ? `<form class="qcustom"><input placeholder="${esc(t('ownAnswer'))}" aria-label="${esc(t('ownAnswerAria'))}" enterkeyhint="send">`
      + `<button class="btn">${esc(t('answer'))}</button></form>` : '');
}
$('msgs').addEventListener('click', e => {
  const b = e.target.closest('.copy');
  if (b) navigator.clipboard.writeText(b.nextElementSibling.textContent).then(() => banner(t('copied'), false, true), () => banner(t('copyFailed')));
});
$('card').addEventListener('click', e => {
  const b = e.target.closest('.opt');
  if (!b) return;
  b.classList.add('picked'); // what was chosen stays visible while the answer is on its way
  b.closest('.qopts').querySelectorAll('button').forEach(x => { x.disabled = true; }); // a second tap won't send the answer twice
  sendKeys($('card')._d.options[b.dataset.i].keys).then(ok => { if (!ok) $('card')._key = ''; });
});
$('card').addEventListener('submit', async e => {
  e.preventDefault();
  const inp = e.target.querySelector('input'), text = inp.value.trim(), o = $('card')._d?.options.find(x => x.custom);
  if (!text || !o) return;
  try {
    await api(`agents/${encodeURIComponent(cur)}/answer`, { n: o.keys[0], text });
    inp.value = '';
    setTimeout(() => tick(true), 400);
  } catch (err) { fail(err); }
});

function renderAgent() {
  const a = agent, full = !msgs || mode === 'screen', blocked = a.status === 'blocked', card = blocked && !full ? a.dialog : null;
  $('title').textContent = a.title;
  $('sub').innerHTML = `<i class="dot ${esc(a.status)}"></i>${esc(a.project)} · ${esc(t('st_' + a.status))}${ICON.down}`;
  $('chat').classList.remove('loading');
  $('chat').classList.toggle('busy', a.status === 'working');
  $('mode').hidden = !msgs;
  $('mode').setAttribute('aria-pressed', mode === 'screen');
  $('more').hidden = full || !a.more;
  $('msgs').hidden = full;
  if (!full) renderMsgs();
  renderCard(card);
  const showScreen = full || (blocked && !card);
  $('screen').hidden = !showScreen;
  $('keys').hidden = !showScreen;
  if (showScreen) {
    const text = tidy(a.screen), html = ansi(full ? text : text.split('\n').slice(-SCREEN_TAIL).join('\n'), isDark());
    put($('screen'), html);
  }
  // who waits next, right after this conversation: read one, go on to the next without a trip to the list
  // (not while this one waits itself: its question comes first)
  const rest = full || blocked ? [] : waiting.filter(x => x.id !== a.id);
  $('next').hidden = !rest.length;
  $('nextN').textContent = rest.length > 1 ? rest.length : '';
  put($('nextRows'), rest.slice(0, 1).map(rowHtml).join(''));
  $('status').hidden = a.status !== 'working';
  $('statusText').textContent = a.since ? t('workingFor', ago(a.since)) : t('working');
  $('quick').hidden = blocked || full || !quick().length;
  input.placeholder = blocked ? t('writeInstead') : t('message');
  downBtn();
}

const feed = $('feed');
const room = () => feed.scrollHeight - feed.clientHeight; // how far the feed can scroll
const nearBottom = () => room() - feed.scrollTop < 80;
const toBottom = () => { feed.scrollTop = feed.scrollHeight; };
// The feed is at its end: it stays there when it gets shorter — the keyboard opens, the message field grows — like in a messenger.
let pinned = true;
new ResizeObserver(() => { if (pinned) toBottom(); }).observe(feed);
function downBtn() {
  $('down').hidden = !cur || nearBottom();
  $('down').style.bottom = $('chat').querySelector('footer').offsetHeight + 12 + 'px';
}
feed.addEventListener('scroll', () => { pinned = nearBottom(); downBtn(); }, { passive: true });
$('down').addEventListener('click', () => feed.scrollTo({ top: feed.scrollHeight, behavior: 'smooth' }));
$('next').addEventListener('click', e => { // the next agent replaces this one: "back" still leads to the list
  const r = e.target.closest('.row');
  if (r) { e.preventDefault(); location.replace(r.getAttribute('href')); }
});
$('more').addEventListener('click', () => { limit += PAGE; mv = ''; keepBottom = feed.scrollHeight - feed.scrollTop; tick(true); });

// A message was just sent: the agent counts as working at once, until herdr notices it itself (its seq changes) or five seconds pass.
let sent = {};
const hold = a => { if (a.id === sent.id && a.seq === sent.seq && Date.now() - sent.at < 5000 && ['done', 'idle'].includes(a.status)) Object.assign(a, { status: 'working', since: sent.at }); };

async function loadAgent(force, get) {
  const id = cur, d = await get(`agents/${encodeURIComponent(id)}?mv=${encodeURIComponent(mv)}&n=${limit}`);
  if (id !== cur) return; // another agent was opened while we waited for the response
  hold(d);
  const fresh = !agent || (reopened && 'messages' in d); // just opened — or came back and there's something new
  if ('messages' in d) msgs = d.messages;
  mv = d.mv;
  agent = d;
  const recent = (msgs || []).slice(-12);
  pending = pending.filter(p => Date.now() - p.at < 600000 && !recent.some(m => m.role === 'user' && m.text.trim() === p.text));
  markSeen(id, d.seq);
  // this agent's line in the list is as fresh as its chat: going back shows no stale status
  const k = known.find(a => a.id === id);
  if (k) for (const f of ['status', 'seq', 'title', 'note', 'generic', 'doing', 'since']) k[f] = d[f];
  if (d.unread != null) badge(d.unread); // read: the icon badge drops right away, not at the next list refresh
  // go to the end after opening or sending; when just watching — only if already there and something was added.
  // Came back and nothing changed — stay where the reading stopped.
  const jump = fresh || (force && !reopened), near = nearBottom(), was = room();
  reopened = false;
  renderAgent();
  const tail = $('msgs').lastElementChild, lead = parseFloat(getComputedStyle(feed).paddingTop); // lead: the header lies over the top of the feed
  if (keepBottom != null) { feed.scrollTop = feed.scrollHeight - keepBottom; keepBottom = null; } // "load earlier": the screen doesn't jump
  // a finished agent opens at the end — or at the start of its answer, if the end would cut that off: read it from the top
  else if (fresh && ['done', 'idle'].includes(d.status) && tail?.classList.contains('assistant'))
    feed.scrollTop = Math.min(room(), tail.offsetTop - feed.offsetTop - lead);
  else if (jump || (near && room() !== was)) toBottom();
  pinned = nearBottom(); // right away, not from the scroll event: the feed may be resized before the event arrives
  downBtn();
}

async function tick(force) {
  if (SETUP || document.hidden || unpaired || locked) return;
  if (busy) { again = again || !!force; return; }
  busy = true;
  const { signal } = poll = new AbortController(), get = path => api(path, undefined, { signal, timeout: 8000 });
  try {
    if (cur) await loadAgent(force, get);
    // in a chat on the phone the list is needed only for the others who wait: refresh it every fourth time
    if (!cur || wide.matches || ticks++ % 4 === 0) {
      const d = await get('agents');
      d.agents.forEach(hold);
      renderList(d);
      keep('list', d.lock ? null : { agents: d.agents }); // the next launch starts from this list instead of an empty screen; behind Face ID nothing is kept
      for (const id in drafts) if (!known.some(a => a.id === id)) delete drafts[id];
    }
    tidyNotes();
    fails = 0;
    if (lost) { lost = false; banner(''); macLine(); }
  } catch (e) {
    if (signal.aborted) {} // the app came back from the background and dropped this request: the next one is on its way
    else if (e.code === 'agent_not_found') back();
    else if (e.code !== 'unpaired' && e.code !== 'locked' && ++fails > 1) { // one lost request on a mobile network isn't "the Mac is gone"
      lost = true;
      macLine();
      if (cur) banner(e.code !== 'http' ? e.message : t('macLostShort'), true);
    }
  }
  busy = false;
  if (again) { again = false; tick(true); }
}

// ---------- navigation ----------
function route() {
  const h = location.hash, m = h.match(/^#\/a\/(.+)/), id = m ? decodeURIComponent(m[1]) : null;
  const next = h === '#/settings' ? 'settings' : h === '#/new' ? 'new' : id ? 'chat' : 'list';
  if (next !== 'list' && view === 'list') fromList = routed; // came from the list — "back" will go through history
  routed = true;
  view = next;
  cur = id;
  reopened = !!id && id === shown;
  if (id && id !== shown) {
    shown = id; agent = msgs = null; mv = ''; limit = PAGE; pending = []; mode = 'chat';
    atts.input = []; // attachments don't carry over to another agent
    input.value = drafts[id] || '';
    renderThumbs('input');
    $('msgs').innerHTML = $('screen').innerHTML = $('screen')._html = $('sub').innerHTML = '';
    renderCard(null);
    for (const el of ['mode', 'screen', 'status', 'keys', 'more', 'down']) $(el).hidden = true;
    $('title').textContent = known.find(a => a.id === id)?.title || '';
  }
  if (!id) input.blur();
  if (lastList) renderList(lastList); // highlight the open agent on iPad
  if (view === 'settings') openSettings();
  if (view === 'new') openNew();
  show();
  tick(true);
}
function back() {
  if (fromList) history.back();
  else location.replace('#');
}
document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', back));
$('back').addEventListener('click', back);

function show() {
  $('setup').hidden = !SETUP;
  $('pair').hidden = SETUP || !unpaired;
  $('pairHome').hidden = STANDALONE || inBrowser;
  $('pairCode').hidden = !$('pairHome').hidden;
  $('lock').hidden = SETUP || unpaired || !locked;
  if (locked && !unpaired) prefetch().catch(() => {});
  const app = $('app');
  app.classList.toggle('open', !!cur);
  app.classList.toggle('settings', view === 'settings');
  app.classList.toggle('new', view === 'new');
  $('chat').classList.toggle('none', !cur);
  $('chat').classList.toggle('loading', !!cur && !agent);
  $('list').inert = !wide.matches && view !== 'list';
  $('chat').inert = !cur;
  $('settings').inert = view !== 'settings';
  $('new').inert = view !== 'new';
}
wide.addEventListener('change', show);

// Swipe from the left edge goes back, like in iOS. Safari already has this gesture, so only in the installed app.
if (STANDALONE) for (const [el, cls] of [[$('chat'), 'open'], [$('settings'), 'settings']]) {
  const app = $('app'), list = $('list');
  let x0 = null, y0 = 0, t0 = 0, dx = 0, dragging = false;
  el.addEventListener('touchstart', e => {
    const tc = e.touches[0];
    if (!app.classList.contains(cls) || wide.matches || e.touches.length > 1 || tc.clientX > 28) return;
    x0 = tc.clientX; y0 = tc.clientY; t0 = e.timeStamp; dx = 0; dragging = false;
  }, { passive: true });
  el.addEventListener('touchmove', e => {
    if (x0 === null) return;
    const tc = e.touches[0];
    if (!dragging) { // the first move decides: swipe back or scroll
      if (Math.abs(tc.clientY - y0) > Math.abs(tc.clientX - x0)) { x0 = null; return; }
      dragging = true;
      app.classList.add('drag');
    }
    dx = Math.max(0, tc.clientX - x0);
    el.style.transform = `translateX(${dx}px)`;
    list.style.transform = `translateX(${-28 * (1 - Math.min(dx / el.offsetWidth, 1))}%)`;
  }, { passive: true });
  const end = e => {
    if (x0 === null) return;
    // go back if dragged a third of the screen or flicked fast (but not from an accidental edge touch)
    const go = dragging && e.type === 'touchend' && (dx > el.offsetWidth / 3 || (dx > 60 && dx / (e.timeStamp - t0) > 0.5));
    x0 = null;
    if (go) app.classList.remove(cls);
    app.classList.remove('drag');
    el.style.transform = list.style.transform = '';
    if (go) back();
  };
  el.addEventListener('touchend', end);
  el.addEventListener('touchcancel', end);
}

// ---------- first launch on the phone: certificate ----------
if (SETUP) {
  const target = `https://${location.hostname}:${+(location.port || 80) + 1}/`;
  $('setupGo').href = target;
  const check = () => fetch(target + 'icon.png', { mode: 'no-cors', cache: 'no-store' }).then(() => {
    document.querySelectorAll('#setup li').forEach(li => li.classList.add('ok'));
    $('setupWait').hidden = true;
    $('setupGo').hidden = false;
  }, () => {});
  check();
  setInterval(check, 2000);
}

// ---------- device pairing ----------
$('inBrowser').addEventListener('click', () => { inBrowser = true; show(); });
$('code').addEventListener('input', e => { if (/^\d{3} ?\d{3}$/.test(e.target.value)) $('pairForm').requestSubmit(); });
// The phone and the mac each make half of a key (ECDH); only the two of them can put the halves together. The code from the mac's
// screen goes sealed with that key, so what passes through the tunnel is of no use to anyone watching it.
async function pairUp(code) {
  const EC = { name: 'ECDH', namedCurve: 'P-256' }, { pub } = await api('pair');
  const mine = await crypto.subtle.generateKey(EC, false, ['deriveBits']);
  const theirs = await crypto.subtle.importKey('raw', b64d(pub), EC, false, []);
  const raw = await crypto.subtle.digest('SHA-256', await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, mine.privateKey, 256));
  const k = await aesKey(raw), iv = nonce();
  const box = await new Blob([iv, await crypto.subtle.encrypt({ name: GCM, iv }, k, new TextEncoder().encode(JSON.stringify({ code, name: DEVICE })))]).arrayBuffer();
  await api('pair', { pub: b64e(await crypto.subtle.exportKey('raw', mine.publicKey)), box: b64e(box) });
  keep('k', b64e(raw));
  key = k;
}
$('pairForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await pairUp($('code').value);
    unpaired = false;
    $('code').value = '';
    $('code').blur();
    show();
    tick(true);
    paintPush();
    syncPush(); // the mac knows this phone anew: its notifications go to the new pairing
  } catch (err) {
    banner(err.code !== 'http' ? err.message : t('noConnection'));
    $('code').select();
  }
});

// On the mac, below the list: QR and code for the phone.
function qrSvg(rows) {
  const n = rows.length;
  let d = '';
  rows.forEach((r, y) => { for (let x = 0; x < n; x++) if (r[x] === '1') d += `M${x} ${y}h1v1h-1z`; });
  return `<svg viewBox="-3 -3 ${n + 6} ${n + 6}" shape-rendering="crispEdges"><rect x="-3" y="-3" width="${n + 6}" height="${n + 6}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
async function loadSetup() {
  try {
    const s = await api('setup');
    // pairing is closed until asked for here, on the mac: then a code for 10 minutes
    $('macCode').textContent = s.code ? `${s.code.slice(0, 3)} ${s.code.slice(3)}` : '';
    $('codeLine').hidden = !s.code;
    $('pairOpen').hidden = !!s.code;
    $('macUrl').textContent = s.url;
    $('sameWifi').hidden = s.url.startsWith('https:'); // via the tunnel the phone can connect from anywhere
    if (s.qr && $('qr')._url !== s.url) { $('qr').innerHTML = qrSvg(s.qr); $('qr')._url = s.url; }
    $('qr').hidden = !s.qr;
    $('connect').hidden = false;
  } catch {}
}
$('pairOpen').addEventListener('click', () => api('setup', {}).then(loadSetup, fail));
if (IS_MAC) { loadSetup(); setInterval(loadSetup, 10000); }

// ---------- input ----------
const input = $('input');
function grow() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight + 2, 150) + 'px';
  const photos = atts.input; // too early to send while a photo is still uploading
  $('send').disabled = photos.some(a => !a.path) || (!input.value.trim() && !photos.length);
}
input.addEventListener('input', () => { grow(); draft(input.value); });
input.addEventListener('keydown', e => { // on the mac Enter sends, on the phone it inserts a newline
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touch.matches) { e.preventDefault(); $('composer').requestSubmit(); }
});

async function sendText(text) {
  const id = cur, p = { text, at: Date.now() }, was = agent && { status: agent.status, since: agent.since };
  if (msgs) pending.push(p);
  sent = { id, at: p.at, seq: agent?.seq };
  if (agent) { hold(agent); renderAgent(); toBottom(); }
  try {
    // the agent was waiting in a dialog — the server will close the dialog and send the message
    await api(`agents/${encodeURIComponent(id)}/prompt`, { text }, { timeout: 20000 });
    setTimeout(() => tick(true), 250);
    return true;
  } catch (err) {
    pending = pending.filter(x => x !== p);
    sent = {};
    if (id === cur && agent) { Object.assign(agent, was); renderAgent(); }
    fail(err, t('notSent'));
    return false;
  }
}
$('composer').addEventListener('submit', async e => {
  e.preventDefault();
  if ($('send').disabled) return;
  const text = withPhotos(input.value.trim(), 'input');
  if (!text) return;
  input.value = '';
  draft('');
  grow();
  input.focus(); // the keyboard stays open, like in a messenger
  if (!await sendText(text) && !input.value) { input.value = text; draft(text); grow(); }
});

const renderQuick = () => { $('quick').innerHTML = quick().map(q => `<button class="chip" data-q="${esc(q)}">${esc(q)}</button>`).join(''); };
$('quick').addEventListener('click', e => { const q = e.target.closest('.chip')?.dataset.q; if (q) sendText(q); });

async function sendKeys(keys) {
  try {
    await api(`agents/${encodeURIComponent(cur)}/keys`, { keys });
    setTimeout(() => tick(true), 300); // give the terminal time to redraw
    return true;
  } catch (e) { fail(e); return false; }
}
$('keys').addEventListener('click', e => { const k = e.target.dataset.k; if (k) sendKeys([k]); });
$('stop').addEventListener('click', () => sendKeys(['esc']));
$('mode').addEventListener('click', () => { mode = mode === 'chat' ? 'screen' : 'chat'; renderAgent(); toBottom(); });

// Photos: downscale to 2000 px and re-encode as JPEG — uploads faster, and strips metadata such as the shot's location.
async function shrink(file) {
  try {
    const img = await createImageBitmap(file), k = Math.min(1, 2000 / Math.max(img.width, img.height)), c = document.createElement('canvas');
    c.width = Math.round(img.width * k);
    c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return await new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(), 'image/jpeg', 0.85));
  } catch { return file; }
}
// Attachments: upload to the mac right away and show a thumbnail; on send, the path goes to the agent in the message text.
const atts = { input: [], task: [] };
async function attach(blob, into) {
  const a = { url: URL.createObjectURL(blob), path: null };
  atts[into].push(a);
  renderThumbs(into);
  try { a.path = (await api('upload', await shrink(blob), { raw: true, timeout: 120000 })).path; }
  catch (e) { atts[into] = atts[into].filter(x => x !== a); fail(e, t('photoFailed')); }
  renderThumbs(into);
}
function renderThumbs(into) {
  $(into + 'Thumbs').hidden = !atts[into].length;
  $(into + 'Thumbs').innerHTML = atts[into].map((a, i) => `<span class="thumb${a.path ? '' : ' loading'}"><img src="${a.url}" alt="${esc(t('photoN', i + 1))}">`
    + `<button type="button" data-i="${i}" aria-label="${esc(t('removePhoto'))}">×</button></span>`).join('');
  if (into === 'input') grow();
}
for (const into of ['input', 'task']) {
  $(into + 'Thumbs').addEventListener('click', e => {
    const i = e.target.closest('button')?.dataset.i;
    if (i != null) { URL.revokeObjectURL(atts[into][i].url); atts[into].splice(i, 1); renderThumbs(into); }
  });
  // paste via long-press in the field: an image from the clipboard becomes an attachment
  $(into).addEventListener('paste', e => {
    const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    files.forEach(f => attach(f, into));
  });
}
const withPhotos = (text, into) => {
  const paths = atts[into].filter(a => a.path).map(a => `[${t('photo')}: ${a.path}]`);
  atts[into].forEach(a => URL.revokeObjectURL(a.url));
  atts[into] = [];
  renderThumbs(into);
  return [text || (paths.length ? t('lookAtPhoto') : ''), ...paths].filter(Boolean).join('\n');
};
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); }); // a tap outside the sheet closes it
let attachInto = 'input';
document.querySelectorAll('[data-attach]').forEach(b => b.addEventListener('click', () => { attachInto = b.dataset.attach; $('attachMenu').showModal(); }));
$('pickPhoto').addEventListener('click', () => { $('attachMenu').close(); $('filePick').click(); }); // photo library with the screenshots album, camera, files
$('filePick').addEventListener('change', () => { [...$('filePick').files].forEach(f => attach(f, attachInto)); $('filePick').value = ''; });
$('pastePhoto').addEventListener('click', async () => {
  $('attachMenu').close();
  try {
    for (const item of await navigator.clipboard.read()) { // iOS shows a "Paste" button — that's its confirmation for clipboard access
      const type = item.types.find(ty => ty.startsWith('image/'));
      if (type) return attach(await item.getType(type), attachInto);
    }
    banner(t('noImage'));
  } catch { banner(t('clipboardBlocked')); }
});

// ---------- agent actions: tap on the chat title or long-press in the list ----------
// The switch flips at once; if the Mac doesn't confirm, it flips back.
async function toggleIn(key, id, btn) {
  settings ||= await api('settings');
  const was = settings[key], on = !was.includes(id);
  settings[key] = on ? [...was, id] : was.filter(x => x !== id);
  sw(btn, on);
  try { await api('settings', { [key]: settings[key] }); } catch (e) { settings[key] = was; sw(btn, !on); throw e; }
}
let menuA = null; // the agent the sheet is about
function openMenu(id) {
  const a = known.find(x => x.id === id);
  if (!a || $('menu').open) return;
  menuA = a;
  $('mTitle').textContent = a.title;
  $('mSub').textContent = a.project;
  const paint = () => { sw($('mMute'), settings?.muted.includes(id)); sw($('mAlways'), settings?.always.includes(id)); };
  paint(); // from what's known since launch, at once — and again when the Mac answers
  $('menu').showModal();
  document.activeElement?.blur(); // the sheet focuses its first switch and draws a ring around it
  api('settings').then(v => { settings = v; if (menuA === a) paint(); }, () => {});
}
$('head').addEventListener('click', () => openMenu(cur));
for (const [btn, key] of [['mMute', 'muted'], ['mAlways', 'always']]) $(btn).addEventListener('click', () => toggleIn(key, menuA.id, $(btn)).catch(fail));
$('mRename').addEventListener('click', async () => {
  const name = prompt(t('renamePrompt'), menuA.title);
  if (name === null) return;
  try { await api(`agents/${encodeURIComponent(menuA.id)}/rename`, { name }); $('menu').close(); tick(true); } catch (e) { fail(e); }
});
$('mClose').addEventListener('click', async () => {
  if (!confirm(t('closeConfirm', menuA.title))) return;
  try {
    await api(`agents/${encodeURIComponent(menuA.id)}/close`, {});
    $('menu').close();
    if (menuA.id === cur) back(); else tick(true);
  } catch (e) { fail(e); }
});

// ---------- settings ----------
async function openSettings() {
  renderUiSettings();
  if (settings) renderSettings(); // known since launch: the switches are right at once and don't flip a moment later
  try {
    [settings, devices] = await Promise.all([api('settings'), api('devices')]);
    me = devices.find(d => d.me);
    renderSettings();
    if (me && !me.lock) prefetch().catch(() => {}); // for enabling Face ID — see prefetch
  } catch (e) { fail(e); }
  paintPush();
}
const mutedVal = () => settings.muted.length ? t('mutedCount', settings.muted.length) : t('none');
function renderSettings() {
  document.querySelectorAll('[data-s]').forEach(b => sw(b, settings[b.dataset.s]));
  const [from, to] = (settings.quiet || '23:00-08:00').split('-');
  sw($('sQuiet'), !!settings.quiet);
  $('quietTimes').hidden = !settings.quiet;
  $('qFrom').value = from;
  $('qTo').value = to;
  $('mutedVal').textContent = mutedVal();
  $('mutedList').innerHTML = known.map(a => `<div class="cell"><span>${esc(a.title)}<small>${esc(a.project)}</small></span>`
    + `<button class="switch" role="switch" data-mute="${esc(a.id)}" aria-checked="${settings.muted.includes(a.id)}" aria-label="${esc(t('muteAria', a.title))}"></button></div>`).join('')
    || `<div class="cell"><span class="val">${esc(t('noAgentsShort'))}</span></div>`;
  $('secGroup').hidden = IS_MAC || !me;
  sw($('sLock'), me?.lock);
  $('sLockMin').value = me?.lockMin || 5;
  const when = at => { const a = ago(at); return !a ? '' : a === t('now') ? t('seenJustNow') : a === t('yesterday') ? t('seenYesterday') : t('seenAgo', a); };
  if (devices) $('devices').innerHTML = devices.map(d => `<div class="cell"><span class="devic">${ICON[d.name === 'iPad' ? 'ipad' : d.name === 'Mac' ? 'mac' : 'phone']}</span>`
    + `<span>${esc(d.name)}<small>${esc(d.me ? t('thisDevice') : when(d.seen))}</small></span>`
    + (d.me ? '' : `<button class="link danger" data-dev="${esc(d.id)}">${esc(t('removeDevice'))}</button>`) + '</div>').join('')
    || `<div class="cell"><span class="val">${esc(t('noDevices'))}</span></div>`;
  $('mHost').textContent = mac?.host || location.host;
  $('mTunnelCell').hidden = !mac?.tunnel;
  $('mTunnel').textContent = mac?.tunnel === 'ok' ? t('tunnelOk') : t('tunnelDown');
  $('mPower').textContent = mac ? power(mac) : '';
}
function renderUiSettings() {
  $('sLang').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === (ui.lang || 'auto')));
  $('sTheme').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === ui.theme));
  $('sAccent').innerHTML = Object.entries(ACCENTS).map(([k, c]) =>
    `<button data-v="${k}" style="background:${c[isDark() ? 0 : 1]}" aria-label="${esc(t(k))}" aria-pressed="${ui.accent === k}"></button>`).join('');
  $('sSize').value = ui.size;
  sw($('sCompact'), ui.compact);
  $('quickEdit').value = quick().join('\n');
}
// A new language: static texts at once, server texts (list notes, errors) from the next request.
function relang() {
  applyLang();
  renderUiSettings();
  if (settings) renderSettings();
  renderQuick();
  if (lastList) renderList(lastList);
  if (agent) { $('card')._key = ''; renderAgent(); }
  tick(true);
}
$('settings').addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b || b.hasAttribute('data-back')) return;
  try {
    if (b.dataset.s) {
      settings[b.dataset.s] = !settings[b.dataset.s];
      sw(b, settings[b.dataset.s]);
      await api('settings', { [b.dataset.s]: settings[b.dataset.s] });
    } else if (b.dataset.mute) {
      await toggleIn('muted', b.dataset.mute, b);
      $('mutedVal').textContent = mutedVal();
    } else if (b.id === 'sQuiet') {
      settings.quiet = settings.quiet ? '' : `${$('qFrom').value || '23:00'}-${$('qTo').value || '08:00'}`;
      await api('settings', { quiet: settings.quiet });
      renderSettings();
    } else if (b.closest('#sLang')) { ui.lang = b.dataset.v; saveUi(); relang(); }
    else if (b.closest('#sTheme')) { ui.theme = b.dataset.v; saveUi(); renderUiSettings(); }
    else if (b.closest('#sAccent')) { ui.accent = b.dataset.v; saveUi(); renderUiSettings(); }
    else if (b.id === 'sCompact') { ui.compact = !ui.compact; saveUi(); renderUiSettings(); }
    else if (b.id === 'sPush') await togglePush();
    else if (b.id === 'sLock') { await (me.lock ? api('lock/disable', {}) : enableLock()); banner(me.lock ? t('faceIdOff') : t('faceIdOn'), false, true); await openSettings(); }
    else if (b.dataset.dev && confirm(t('removeConfirm'))) {
      await api('devices/remove', { id: b.dataset.dev });
      await openSettings();
    }
  } catch (err) {
    pre = null;
    if (err.code) fail(err);
    else banner(err.name === 'NotAllowedError' ? t('faceIdCancelled') : err.message);
  }
});
for (const id of ['qFrom', 'qTo']) $(id).addEventListener('change', () => {
  if (!settings?.quiet || !$('qFrom').value || !$('qTo').value) return;
  settings.quiet = `${$('qFrom').value}-${$('qTo').value}`;
  api('settings', { quiet: settings.quiet }).catch(fail);
});
$('sSize').addEventListener('input', () => { ui.size = +$('sSize').value; saveUi(); });
$('quickEdit').addEventListener('change', () => {
  ui.quick = $('quickEdit').value.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 12);
  saveUi();
  renderQuick();
});
$('sLockMin').addEventListener('change', () => api('lock/timeout', { min: +$('sLockMin').value }).catch(fail));

// ---------- Face ID: this device's passkey ----------
// Safari opens Face ID only directly from a tap, so the one-time challenge is fetched from the server in advance.
let pre = null;
async function prefetch() {
  if (!pre || Date.now() - pre.at > 90000) pre = { ...await api('lock/challenge', {}), at: Date.now() };
  return pre;
}
async function enableLock() {
  if (!window.PublicKeyCredential) throw new Error(t('faceIdUnsupported'));
  const c = await prefetch();
  pre = null;
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: b64d(c.challenge), rp: { name: 'Herdr', id: location.hostname },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `Herdr · ${DEVICE}`, displayName: 'Herdr' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }], timeout: 60000, attestation: 'none',
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
  } });
  const pub = cred.response.getPublicKey?.();
  if (!pub || cred.response.getPublicKeyAlgorithm?.() !== -7) throw new Error(t('faceIdBadKey'));
  await api('lock/enable', { id: b64e(cred.rawId), pub: b64e(pub), clientData: b64e(cred.response.clientDataJSON) });
}
async function unlock() {
  const c = await prefetch();
  pre = null;
  const a = await navigator.credentials.get({ publicKey: {
    challenge: b64d(c.challenge), rpId: location.hostname, timeout: 60000, userVerification: 'required',
    allowCredentials: c.credId ? [{ type: 'public-key', id: b64d(c.credId) }] : [],
  } });
  await api('lock/unlock', { authData: b64e(a.response.authenticatorData), clientData: b64e(a.response.clientDataJSON), sig: b64e(a.response.signature) });
  locked = false;
  show();
  tick(true);
}
$('unlockBtn').addEventListener('click', () => unlock().catch(e => {
  pre = null;
  prefetch().catch(() => {});
  banner(e.name === 'NotAllowedError' ? t('faceIdTapAgain') : e.message);
}));

// ---------- new agent ----------
let project = null, kind = 'claude';
async function openNew() {
  $('task').value = '';
  atts.task = [];
  renderThumbs('task');
  $('dirInput').hidden = true;
  $('startBtn').disabled = false;
  sw($('nPlan'), false);
  sw($('nNotify'), true);
  try {
    const list = await api('projects');
    project = list[0] || null;
    $('projects').innerHTML = list.map((d, i) => `<button class="pchip" data-d="${esc(d)}" aria-pressed="${i === 0}">${avatar(d.split('/').pop())}${esc(d.split('/').pop())}</button>`).join('')
      + `<button class="pchip other" data-d="" aria-pressed="false">${esc(t('otherFolder'))}</button>`;
    $('dirPath').textContent = project ? tilde(project) : '';
  } catch (e) { fail(e); }
}
$('projects').addEventListener('click', e => {
  const b = e.target.closest('.pchip');
  if (!b) return;
  $('projects').querySelectorAll('.pchip').forEach(x => x.setAttribute('aria-pressed', x === b));
  project = b.dataset.d || null;
  $('dirInput').hidden = !!project;
  if (!project) $('dirInput').focus();
  $('dirPath').textContent = project ? tilde(project) : '';
});
$('kind').addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b) return;
  kind = b.dataset.v;
  $('kind').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b));
  $('planCell').hidden = kind !== 'claude';
});
for (const id of ['nPlan', 'nNotify']) $(id).addEventListener('click', () => sw($(id), !isOn(id)));
$('startBtn').addEventListener('click', async () => {
  const cwd = project || $('dirInput').value.trim();
  if (!cwd) return banner(t('pickProject'));
  $('startBtn').disabled = true;
  $('startLabel').textContent = t('starting');
  try {
    if (atts.task.some(a => !a.path)) throw new Error(t('photoUploading'));
    const task = withPhotos($('task').value.trim(), 'task');
    const { id } = await api('agents/new', { cwd, kind, task, plan: isOn('nPlan'), notify: isOn('nNotify') }, { timeout: 90000 });
    location.replace('#/a/' + encodeURIComponent(id)); // replace the "new agent" screen: "back" from the chat leads to the list
  } catch (e) { e.code ? fail(e) : banner(e.message); }
  $('startBtn').disabled = false;
  $('startLabel').textContent = t('start');
});

// ---------- iOS keyboard ----------
// iOS doesn't shrink the page for the keyboard, it scrolls it. Keep the app height equal to the visible area.
const vv = window.visualViewport;
if (vv) {
  const fit = () => {
    document.documentElement.style.setProperty('--h', vv.height + 'px');
    $('app').classList.toggle('kb', innerHeight - vv.height > 120);
    scrollTo(0, 0);
    if (cur) downBtn();
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

// ---------- notifications ----------
let reg = null, subscribed = false;
async function initPush() {
  if (SETUP || !('serviceWorker' in navigator)) return;
  reg = await navigator.serviceWorker.register('/sw.js');
  navigator.serviceWorker.addEventListener('message', e => { if (e.data?.open) location.hash = '#/a/' + encodeURIComponent(e.data.open); });
  if (IS_MAC) { $('pushCell').hidden = true; return; } // notifications are for the phone
  if (!('PushManager' in window)) { $('homeCard').hidden = STANDALONE; $('pushCell').hidden = true; return; } // iOS allows push only for an app added to the Home Screen
  await paintPush();
  syncPush();
}
// Tell the Mac this phone is still subscribed: if the Mac lost the subscription, notifications would stop while the switch says "on".
// If the push service no longer accepts it, the switch goes off — honestly.
async function syncPush() {
  const sub = await reg?.pushManager?.getSubscription();
  if (sub) api('push/subscribe', sub.toJSON()).catch(e => e.code === 'push_failed' && sub.unsubscribe().then(paintPush));
}
// A notification about an agent that's open here or no longer waits (answered on the Mac) is stale: off the lock screen it goes.
let noteSig;
function tidyNotes() {
  const wait = waiting.filter(a => a.id !== cur).map(a => a.id), sig = cur + '|' + wait;
  if (!reg?.getNotifications || sig === noteSig) return;
  noteSig = sig;
  reg.getNotifications().then(ns => ns.forEach(n => { if (n.tag !== 'herdr' && !wait.includes(n.tag)) n.close(); })).catch(() => {});
}
async function paintPush() {
  if (IS_MAC || !reg?.pushManager) return;
  subscribed = !!await reg.pushManager.getSubscription();
  sw($('sPush'), subscribed);
  $('pushCard').hidden = subscribed || unpaired || Notification.permission === 'denied';
}
async function togglePush() {
  // ask for permission as the very first action: iOS shows the prompt only in response to a tap
  const perm = subscribed ? null : Notification.requestPermission();
  try {
    const sub = await reg.pushManager.getSubscription();
    if (subscribed && sub) {
      await api('push/unsubscribe', { endpoint: sub.endpoint });
      await sub.unsubscribe();
      banner(t('pushOff'), false, true);
    } else {
      if (await perm !== 'granted') throw new Error(t('pushBlocked'));
      const { key } = await api('push/key');
      const fresh = sub || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64d(key) });
      try { await api('push/subscribe', fresh.toJSON()); } catch (e) { await fresh.unsubscribe(); throw e; }
    }
  } catch (e) { banner(e.message); }
  await paintPush();
}
$('pushOn').addEventListener('click', togglePush);

applyLang();
applyUi();
renderQuick();
addEventListener('hashchange', route);
// Back from the background: refresh everything at once. A request that hung there is dropped instead of waited for.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  reopened = !!cur;
  ticks = 0;
  noteSig = null;
  if (busy) { again = true; poll.abort(); } else tick(true);
});
setInterval(tick, POLL_MS);
const lastTime = local('list'); // what the list looked like last time — at once; the fresh one replaces it in a moment
if (lastTime && !SETUP) renderList(lastTime);
route();
initPush().catch(() => {});
if (!SETUP) api('settings').then(v => { settings = v; }, () => {}); // for the settings screen and the agent menu: ready before they open
