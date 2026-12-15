// Renders agent text to HTML. Everything is escaped first, then marked up — XSS is impossible by construction.
(function (root) {
  'use strict';
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ponytail: mini-markdown for what agents actually write (code, lists, tables, links).
  // No nested lists inside quotes, footnotes, or HTML. If full CommonMark is ever needed, use marked.
  function inline(s) {
    const keep = [], stash = h => `\u0001${keep.push(h) - 1}\u0001`;
    const link = (url, text) => stash(`<a href="${url}" target="_blank" rel="noopener">${text}</a>`);
    s = s.replace(/`([^`\n]+)`/g, (_, c) => stash(`<code>${c}</code>`))
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, t, u) => link(u, t))
      .replace(/https?:\/\/(?:(?!&(?:gt|lt|quot);)[^\s<])+(?<![.,;:!?)])/g, u => link(u, u))
      .replace(/\*\*([^\n]+?)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^\w*])\*([^\s*][^*\n]*?)\*(?![\w*])/g, '$1<i>$2</i>');
    while (s.includes('\u0001')) s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => keep[i]);
    return s;
  }

  function md(src) {
    const L = esc(String(src).replace(/\u0001/g, '')).split('\n'), out = [];
    const isRow = l => /^\s*\|.*\|\s*$/.test(l || '');
    let para = [];
    const flush = () => { if (para.length) out.push(`<p>${inline(para.join('<br>'))}</p>`); para = []; };
    for (let i = 0; i < L.length; i++) {
      const l = L[i];
      let m;
      if ((m = l.match(/^\s*(```|~~~)/))) {
        flush();
        const body = [];
        while (++i < L.length && !L[i].trim().startsWith(m[1])) body.push(L[i]);
        out.push(`<pre><code>${body.join('\n')}</code></pre>`);
      } else if (isRow(l) && /^\s*\|[\s:|-]+\|\s*$/.test(L[i + 1] || '')) {
        flush();
        const row = (r, tag) => `<tr>${r.trim().slice(1, -1).split('|').map(c => `<${tag}>${inline(c.trim())}</${tag}>`).join('')}</tr>`;
        let rows = row(l, 'th');
        i++;
        while (isRow(L[i + 1])) rows += row(L[++i], 'td');
        out.push(`<div class="tbl"><table>${rows}</table></div>`);
      } else if ((m = l.match(/^(#{1,6})\s+(.*)/))) {
        flush();
        out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
      } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) {
        flush();
        out.push('<hr>');
      } else if ((m = l.match(/^(\s*)([-*+•]|\d+[.)])\s+(.*)/))) {
        flush();
        out.push(`<div class="li" style="margin-left:${Math.min(m[1].length, 8) / 2}em"><span>${/\d/.test(m[2]) ? m[2] : '•'}</span><div>${inline(m[3])}</div></div>`);
      } else if ((m = l.match(/^\s*&gt;\s?(.*)/))) {
        flush();
        out.push(`<blockquote>${inline(m[1])}</blockquote>`);
      } else if (!l.trim()) flush();
      else para.push(l.trim());
    }
    flush();
    return out.join('');
  }

  // --- Terminal snapshot with ANSI colors -> HTML
  const P16 = ['#555', '#d14b4b', '#3fa45b', '#c08a1e', '#4a7fd6', '#a260c9', '#2e9aa8', '#a8a8a8',
    '#7a7a7a', '#ef6b6b', '#5fc27a', '#dba93a', '#6b9cf0', '#bd82e0', '#4fb8c6', '#999'];
  const cube = n => n < 16 ? null : n < 232
    ? [(n - 16) / 36 | 0, ((n - 16) / 6 | 0) % 6, (n - 16) % 6].map(v => v ? v * 40 + 55 : 0)
    : Array(3).fill((n - 232) * 10 + 8);

  // The agent colors text for the mac's terminal theme, but the phone's theme may differ.
  // A color that blends into the background gets its lightness inverted, keeping the hue.
  const lightness = c => (Math.max(...c) + Math.min(...c)) / 510;
  const flip = c => c.map(v => v + 255 - Math.max(...c) - Math.min(...c));
  const css = c => typeof c === 'string' ? c : `rgb(${c})`; // a string is a palette color, it works for both themes
  function adapt(fg, bg, dark) {
    const F = Array.isArray(fg), B = Array.isArray(bg);
    const faint = c => dark ? lightness(c) < 0.45 : lightness(c) > 0.6; // text would blend into the theme background
    // A "terminal-like" background from the other theme gets inverted; colored badges (text set, mid-lightness background) are left alone.
    const alien = B && (dark ? lightness(bg) > (fg ? 0.75 : 0.5) : lightness(bg) < (fg ? 0.25 : 0.5));
    if (alien) bg = flip(bg);
    if (F && (alien || !bg) && faint(fg)) fg = flip(fg);
    return [fg && css(fg), bg && css(bg)];
  }

  function ansi(src, dark) {
    const parts = esc(String(src)
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')    // OSC (titles, hyperlinks)
      .replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, '')            // everything except SGR
    ).split(/\x1b\[([0-9;]*)m/);
    let out = '', st = {};
    for (let i = 0; i < parts.length; i++) {
      if (i % 2 === 0) {
        if (!parts[i]) continue;
        const [fg, bg] = adapt(st.fg, st.bg, dark);
        const css = [fg && `color:${fg}`, bg && `background:${bg}`, st.b && 'font-weight:600',
          st.d && 'opacity:.6', st.i && 'font-style:italic', st.u && 'text-decoration:underline'].filter(Boolean).join(';');
        out += css ? `<span style="${css}">${parts[i]}</span>` : parts[i];
        continue;
      }
      const p = parts[i].split(';').map(Number);
      for (let j = 0; j < p.length; j++) {
        const n = p[j];
        if (n === 0) st = {};
        else if (n === 1) st.b = 1;
        else if (n === 2) st.d = 1;
        else if (n === 3) st.i = 1;
        else if (n === 4) st.u = 1;
        else if (n === 22) st.b = st.d = 0;
        else if (n === 23) st.i = 0;
        else if (n === 24) st.u = 0;
        else if (n === 38 || n === 48) {
          const rgb = p[j + 1] === 2 ? p.slice(j + 2, j + 5).map(v => v & 255) : cube(p[j + 2]);
          st[n === 38 ? 'fg' : 'bg'] = rgb || P16[p[j + 2] & 15];
          j += p[j + 1] === 2 ? 4 : 2;
        }
        else if (n === 39) st.fg = 0;
        else if (n === 49) st.bg = 0;
        else if (n >= 30 && n <= 37) st.fg = P16[n - 30];
        else if (n >= 90 && n <= 97) st.fg = P16[n - 82];
        else if (n >= 40 && n <= 47) st.bg = P16[n - 40];
        else if (n >= 100 && n <= 107) st.bg = P16[n - 92];
      }
    }
    return out;
  }

  // A 200-column terminal on a 50-column screen: strip what turns into garbage when wrapped.
  const tidy = s => String(s).replace(/\r/g, '')
    .replace(/[ \t]+((?:\x1b\[[0-9;]*m)*)$/gm, '$1')        // trailing spaces
    .replace(/([─━═╌▔▁])\1{11,}/g, (_, c) => c.repeat(12))  // long rules
    .replace(/(?<=\S) {10,}/g, '   ')                       // right alignment
    .replace(/(?:\n(?:\x1b\[[0-9;]*m)*)+$/, '');            // blank lines at the end

  const api = { esc, md, ansi, tidy };
  if (typeof module !== 'undefined') module.exports = api;
  else root.R = api;
})(this);
