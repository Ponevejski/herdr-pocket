// node test.js — checks the logic that breaks silently: transcript parsing, rendering, access, push signing and encryption.
'use strict';
const assert = require('assert'), crypto = require('crypto'), fs = require('fs'), os = require('os'), path = require('path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'herdr-test-')); // the server keeps its state under HOME: the tests must not touch the real one
const { access, pair, newCode, pairPub, pairSealed, seal, unseal, fresh, state, parseTranscript, toBlocks, diffOf, dialog, quiet, verifyAssertion, stillUnread,
  wantsAttention, vapidAuth, vapidPub, encrypt, notice, toolLabel } = require('./server.js');
const { md, ansi, tidy } = require('./public/render.js');

// --- transcript
const line = o => JSON.stringify({ uuid: 'u' + Math.random(), ...o });
const msgs = parseTranscript([
  '{"обрезанная первая строка',
  line({ type: 'user', origin: { kind: 'human' }, message: { content: 'привет' } }),
  line({ type: 'user', origin: { kind: 'task-notification' }, message: { content: '<task-notification>x</task-notification>' } }),
  line({ type: 'user', isMeta: true, message: { content: 'служебное' } }),
  line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'out' }] } }),
  line({ type: 'user', message: { content: '<command-name>/model</command-name>' } }), // old format without origin
  line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }] } }),
  line({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'читаю код\n\n' }] } }),
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls\n-la', description: 'List files' } }] } }),
  line({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'субагент' }] } }),
  line({ type: 'assistant', message: { content: [{ type: 'text', text: 'готово' }] } }),
  line({ type: 'system', content: '"type":"user"' }),
].join('\n'));
assert.deepStrictEqual(msgs.map(m => [m.role, m.text]), [['user', 'привет'], ['note', 'читаю код'], ['tool', 'Bash  List files'], ['assistant', 'готово']]);
const tool = t => ({ id: t, role: 'tool', text: t });
assert.deepStrictEqual(toBlocks([msgs[0], tool('a'), tool('b'), msgs[3], tool('c')]).blocks.map(b => b.items || b.text), ['привет', ['a', 'b'], 'готово', ['c']]);
assert.deepStrictEqual(toBlocks([msgs[0], tool('a'), msgs[3]], 2), { blocks: [{ id: 'a', role: 'tool', items: ['a'] }, msgs[3]], more: true });

// --- edit diff: context at the edges, what was removed and what was added
const d = diffOf({ name: 'Edit', input: { file_path: '/x/app.js', old_string: 'a\nb\nc\nd', new_string: 'a\nB\nB2\nc\nd' } });
assert.deepStrictEqual(d, { file: '/x/app.js', add: 2, del: 1, lines: [[' ', 'a'], ['-', 'b'], ['+', 'B'], ['+', 'B2'], [' ', 'c'], [' ', 'd']] });
assert.strictEqual(diffOf({ name: 'Write', input: { file_path: '/x/n.md', content: '1\n2' } }).add, 2);
assert.strictEqual(diffOf({ name: 'Bash', input: { command: 'ls' } }), null);
assert.deepStrictEqual(parseTranscript(line({ type: 'user', message: { content: '[Request interrupted by user for tool use]' } })).map(m => m.role), ['stop']);
assert(parseTranscript(line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/a', old_string: 'x', new_string: 'y' } }] } }))[0].diff);

// --- Claude Code dialogs: screens captured from a real terminal
const R = '─'.repeat(40);
const qd = dialog(['❯ задай вопрос', R, ' ☐ Цвет', 'Какой цвет выбрать?', '❯ 1. Красный', '     Яркий, энергичный', '  2. Зелёный',
  '     Спокойный', '  3. Type something.', R, '  4. Chat about this', 'Enter to select · ↑/↓ to navigate · Esc to cancel'].join('\n'));
assert.deepStrictEqual(qd, { title: 'Какой цвет выбрать?', body: [], step: null, header: 'Цвет', options: [
  { label: 'Красный', desc: 'Яркий, энергичный', keys: ['1'] }, { label: 'Зелёный', desc: 'Спокойный', keys: ['2'] },
  { label: 'Type something.', desc: '', keys: ['3'], custom: true }, { label: 'Chat about this', desc: '', keys: ['4'] }] });
const perm = dialog([R, ' Bash command', ' Tip: auto mode handles these prompts', ' Write hello to out.txt', ' ' + '╌'.repeat(30),
  ' echo hello > out.txt', ' ' + '╌'.repeat(30), ' Do you want to proceed?', ' ❯ 1. Yes', '   2. Yes, and always allow access to /tmp',
  '   3. Yes, and switch to auto mode · auto mode handles these prompts for you', '   4. No', ' Esc to cancel · Tab to amend'].join('\n'));
assert.deepStrictEqual([perm.title, perm.body, perm.options.map(o => [o.label, o.desc, o.keys[0]])], ['Do you want to proceed?',
  ['Bash command', 'Write hello to out.txt', 'echo hello > out.txt'],
  [['Yes', '', '1'], ['Yes, and always allow access to /tmp', '', '2'], ['Yes, and switch to auto mode', 'auto mode handles these prompts for you', '3'], ['No', '', '4']]]);
assert.deepStrictEqual(dialog([R, '←  ☒ Цвет  ☐ Размер  ✔ Submit  →', 'Какой размер?', '❯ 1. Малый', '  2. Большой', 'Enter to select · Esc to cancel'].join('\n')).step, { n: 2, of: 2 });
const trust = dialog([R, ' Accessing workspace:', ' /tmp/x', ' Quick safety check: Is this a project you trust?', ' Security guide',
  ' ❯ No, exit', '   Yes, I trust this folder', ' Enter to confirm · Esc to cancel'].join('\n'));
assert.deepStrictEqual(trust.options.map(o => [o.label, o.keys.join(' ')]), [['No, exit', 'enter'], ['Yes, I trust this folder', 'down enter']]);
assert.strictEqual(trust.title, 'Quick safety check: Is this a project you trust?');
assert.strictEqual(dialog('просто текст\n❯ '), null);

// --- quiet hours, including across midnight
const at = (h, m) => new Date(2026, 0, 1, h, m);
assert(quiet('23:00-08:00', at(23, 30)) && quiet('23:00-08:00', at(7, 59)) && !quiet('23:00-08:00', at(8, 0)) && !quiet('23:00-08:00', at(12, 0)));
assert(quiet('13:00-14:00', at(13, 15)) && !quiet('13:00-14:00', at(14, 0)) && !quiet('', at(1, 0)));

// --- Face ID: the device signature is checked with its key; a foreign site or an unconfirmed face doesn't pass
const fk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }), fpub = fk.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
const assertion = (rp, flags) => {
  const authData = Buffer.concat([crypto.createHash('sha256').update(rp).digest(), Buffer.from([flags, 0, 0, 0, 0])]);
  const clientData = Buffer.from('{"type":"webauthn.get"}');
  const sig = crypto.sign('sha256', Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]), fk.privateKey);
  return { authData: authData.toString('base64url'), clientData: clientData.toString('base64url'), sig: sig.toString('base64url') };
};
assert(verifyAssertion(fpub, assertion('herdr.example.com', 5), 'herdr.example.com'), 'own device');
assert(!verifyAssertion(fpub, assertion('evil.com', 5), 'herdr.example.com'), 'foreign site');
assert(!verifyAssertion(fpub, assertion('herdr.example.com', 1), 'herdr.example.com'), 'no face confirmation');
assert(!verifyAssertion(crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  assertion('herdr.example.com', 5), 'herdr.example.com'), 'foreign key');

// --- markdown: formatting works, HTML from the agent's text is not executed
const html = md('# Заголовок\n**жирный** и `a<b>` https://x.dev/a?b=1&c=2.\n- пункт [ссылка](https://y.dev)\n\n```js\nif (a < b) {}\n```\n|a|b|\n|-|-|\n|1|`2`|\n<img src=x onerror=alert(1)> [x](javascript:alert(1))');
assert(html.includes('<h1>Заголовок</h1>') && html.includes('<b>жирный</b>') && html.includes('<code>a&lt;b&gt;</code>'));
assert(html.includes('<a href="https://x.dev/a?b=1&amp;c=2" target="_blank" rel="noopener">'), 'trailing period is not part of the link');
assert(html.includes('<pre><code>if (a &lt; b) {}</code></pre>') && html.includes('<td><code>2</code></td>'));
assert(!/<img|href="javascript/.test(html), 'XSS');

// --- ANSI: colors carry over, dark text on a dark theme is lightened, foreign tags are escaped
assert.strictEqual(ansi('\x1b[1m\x1b[38;2;210;98;0mA\x1b[0m<b>', false), '<span style="color:rgb(210,98,0);font-weight:600">A</span>&lt;b&gt;');
assert.strictEqual(ansi('\x1b[38;2;102;102;102mx', false), '<span style="color:rgb(102,102,102)">x</span>');
assert.strictEqual(ansi('\x1b[38;2;102;102;102mx', true), '<span style="color:rgb(153,153,153)">x</span>');
assert.strictEqual(ansi('\x1b[38;2;255;255;255m\x1b[48;2;87;105;247mx', false), '<span style="color:rgb(255,255,255);background:rgb(87,105,247)">x</span>', 'text+background pair is left alone');
assert.strictEqual(ansi('\x1b[38;2;0;0;0m\x1b[48;2;240;240;240mx', true), '<span style="color:rgb(255,255,255);background:rgb(15,15,15)">x</span>', 'light input line on a dark theme');
assert.strictEqual(ansi('\x1b[38;2;87;105;247mx', true), '<span style="color:rgb(87,105,247)">x</span>', 'bright blue on dark is readable as is');
assert.strictEqual(ansi('\x1b[38;2;87;105;247m\x1b[48;2;240;240;240mx', true), '<span style="color:rgb(87,105,247);background:rgb(15,15,15)">x</span>', 'background inverted, bright text kept');
assert.strictEqual(ansi('\x1b]0;title\x07\x1b[2K\x1b[31mr\x1b[39m.', false), '<span style="color:#d14b4b">r</span>.');
assert.strictEqual(tidy('a   \r\n' + '─'.repeat(80) + '\nx' + ' '.repeat(40) + 'y\n\n\n'), 'a\n' + '─'.repeat(12) + '\nx   y');

// --- access
const st = { devices: [{ id: crypto.createHash('sha256').update('good').digest('hex') }] };
const L = '127.0.0.1', LAN = '::ffff:192.168.0.50';
assert.strictEqual(access({ host: 'localhost:8737' }, L, st), 'mac', 'the mac itself');
assert.strictEqual(access({ host: 'localhost:8737', origin: 'http://localhost:8737' }, L, st), 'mac', 'own origin');
assert.strictEqual(access({ host: 'localhost:8737', origin: 'https://evil.com' }, L, st), 'deny', 'CSRF');
assert.strictEqual(access({ host: 'evil.com:8737' }, L, st), 'pair', 'DNS rebinding in the mac browser');
assert.strictEqual(access({ host: 'localhost:8737' }, LAN, st), 'pair', 'spoofed Host from the network');
assert.strictEqual(access({ host: '192.168.1.20:8737' }, LAN, st), 'pair', 'phone without a code');
assert.strictEqual(access({ host: '192.168.1.20:8737', cookie: 'a=1; hp=bad' }, LAN, st), 'pair', 'unknown cookie');
assert.strictEqual(access({ host: '192.168.1.20:8738', cookie: 'a=1; hp=good' }, LAN, st), 'ok', 'paired phone');
assert.strictEqual(access({ host: 'mac.local:8738', origin: 'https://mac.local:8738', cookie: 'hp=good' }, LAN, st), 'ok', 'own https origin');
assert.strictEqual(access({ host: 'localhost:8738', 'cf-connecting-ip': '1.2.3.4' }, L, st), 'pair', 'from the tunnel — not the mac, even with Host: localhost');
assert.strictEqual(access({ host: 'herdr.example.com', origin: 'https://herdr.example.com', 'cf-connecting-ip': '1.2.3.4', cookie: 'hp=good' }, L, st), 'ok', 'phone via the tunnel');

// --- pairing: closed until the mac opens it; after 5 failures closed even for the right code
assert.throws(() => pair('000000'), /Pairing is closed/, 'closed by default');
const code = newCode();
for (let i = 0; i < 5; i++) assert.throws(() => pair('x'), /Wrong code/);
assert.throws(() => pair(code), /Pairing is closed/);

{
  // --- pairing as the phone does it: ECDH against the mac's one-time key, the code sealed with the agreed key
  const sha256 = b => crypto.createHash('sha256').update(b).digest();
  const phonePair = (code, macPub) => {
    const me = crypto.createECDH('prime256v1'), pub = me.generateKeys('base64url'), k = sha256(me.computeSecret(Buffer.from(macPub, 'base64url')));
    return { pub, k, box: seal(k, JSON.stringify({ code, name: 'Test' })).toString('base64url') };
  };
  let good = newCode(), ph = phonePair(good, pairPub());
  assert.throws(() => pairSealed(ph.pub, phonePair(good, crypto.createECDH('prime256v1').generateKeys('base64url')).box), /Wrong code/, 'sealed with another key');
  assert.throws(() => pair(good), /Wrong code/, 'the bare code without a key pairs nothing');
  const token = pairSealed(ph.pub, ph.box), dev = state.devices.at(-1);
  assert.strictEqual(dev.id, sha256(token).toString('hex'));
  assert.ok(Buffer.from(dev.k, 'base64').equals(ph.k), 'both sides hold the same key');
  assert.throws(() => pairSealed(ph.pub, ph.box), /Pairing is closed/, 'the code is single-use and pairing closes behind the phone');

  // --- sealing: what one side seals only the other opens, and only untouched and for the same request
  const k = crypto.randomBytes(32), boxed = seal(k, 'привет', 'req');
  assert.strictEqual(unseal(k, boxed, 'req').toString(), 'привет');
  assert.ok(!boxed.includes('привет'), 'no plain text inside');
  assert.throws(() => unseal(crypto.randomBytes(32), boxed, 'req'), 'another key');
  assert.throws(() => unseal(k, boxed, 'other'), 'an answer to another request');
  assert.throws(() => unseal(k, Buffer.concat([boxed.subarray(0, 20), Buffer.from([boxed[20] ^ 1]), boxed.subarray(21)]), 'req'), 'tampered');
  assert.throws(() => unseal(k, Buffer.alloc(5)), 'garbage');
  // a request is accepted once and only with a fresh time
  const iv = crypto.randomBytes(12);
  assert.ok(fresh(iv, Date.now()), 'first time');
  assert.ok(!fresh(iv, Date.now()), 'replayed');
  assert.ok(!fresh(crypto.randomBytes(12), Date.now() - 300e3), 'old');
  assert.ok(!fresh(crypto.randomBytes(12), undefined), 'no time');
}

// --- icon badge: only notified agents that are still waiting; done after working again or closed — gone
const ag = (id, status) => ({ id, status });
assert.deepStrictEqual(stillUnread(['a', 'b', 'c', 'd'], [ag('a', 'done'), ag('b', 'working'), ag('c', 'blocked')]), ['a', 'c']);

// --- when to send a push
assert(wantsAttention('working', 'done') && wantsAttention('working', 'idle') && wantsAttention('idle', 'blocked'));
assert(!wantsAttention('done', 'idle') && !wantsAttention('idle', 'working') && !wantsAttention('blocked', 'working'));

// --- VAPID: the signature is verified with the public key the phone receives
const [, t, k] = vapidAuth('https://web.push.apple.com/abc').match(/^vapid t=(\S+), k=(\S+)$/);
const [h, p, sig] = t.split('.');
assert.strictEqual(k, vapidPub);
assert.strictEqual(JSON.parse(Buffer.from(p, 'base64url')).aud, 'https://web.push.apple.com');
const raw = Buffer.from(k, 'base64url');
const pub = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') } });
assert(raw.length === 65 && crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));

// --- push encryption: decrypt independently, step by step per RFC 8291 with bare HMAC, the way the phone does
const ua = crypto.createECDH('prime256v1'), uaPub = ua.generateKeys(), authSecret = crypto.randomBytes(16);
const msg = JSON.stringify({ title: 'Агент', body: 'Готово ✓' });
const enc = encrypt({ p256dh: uaPub.toString('base64url'), auth: authSecret.toString('base64url') }, msg);
const salt = enc.subarray(0, 16), rs = enc.readUInt32BE(16), idlen = enc[20], asPub = enc.subarray(21, 21 + idlen), ct = enc.subarray(21 + idlen);
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const prkKey = hmac(authSecret, ua.computeSecret(asPub));
const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub, Buffer.from([1])]));
const prk = hmac(salt, ikm);
const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
const dec = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
dec.setAuthTag(ct.subarray(-16));
const plainBuf = Buffer.concat([dec.update(ct.subarray(0, -16)), dec.final()]);
assert(rs === 4096 && idlen === 65 && plainBuf[plainBuf.length - 1] === 2, 'header and record delimiter');
assert.strictEqual(plainBuf.subarray(0, -1).toString(), msg);

// --- notification text
const ask = toolLabel({ name: 'AskUserQuestion', input: { questions: [{ question: 'Какой цвет выбрать?' }] } });
assert.strictEqual(notice('blocked', [{ role: 'tool', text: ask }], 'ru'), 'Спрашивает: Какой цвет выбрать?');
assert.strictEqual(notice('blocked', [{ role: 'tool', text: ask }], 'en'), 'Asks: Какой цвет выбрать?');
assert.strictEqual(notice('blocked', [{ role: 'tool', text: 'Bash  rm -rf build' }], 'ru'), 'Просит разрешение: Bash  rm -rf build');
assert.strictEqual(notice('blocked', [{ role: 'tool', text: 'Bash  rm -rf build' }]), 'Needs permission: Bash  rm -rf build');
assert.strictEqual(notice('blocked', null, 'ru'), 'Ждёт твоего ответа');
assert.strictEqual(notice('done', [{ role: 'assistant', text: '**Готово.** Тесты [проходят](https://x)\n\n```\nlog\n```' }, { role: 'tool', text: 'Bash' }]), 'Готово. Тесты проходят');
assert.strictEqual(notice('done', [{ role: 'assistant', text: 'а'.repeat(300) }]).length, 180);
assert.strictEqual(notice('idle', [], 'ru'), 'Закончил работу');
assert.strictEqual(notice('idle', []), 'Finished');

// --- UI texts: both languages have the same keys, and the same kinds of values
const I18N = require('./public/i18n.js'), kinds = o => Object.entries(o).map(([k, v]) => `${k}:${typeof v}`).sort();
assert.deepStrictEqual(kinds(I18N.ru), kinds(I18N.en));

console.log('ok');
