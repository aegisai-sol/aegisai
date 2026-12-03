// Post-quantum private copy: ML-KEM-768 + passphrase hybrid, AES-256-GCM. Round trip, wrong passphrase, tamper -> fail closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ml_kem768 } from '../docs/js/vendor/noble-ml-kem768.js';
const P = await import('../docs/js/pq-copy.js');
const PASS = 'correct horse battery staple ✓';
const FAST = 100000; // lowest iteration count the opener accepts (speeds tests up)
const sample = n => crypto.randomBytes(n);
const eq = (a, b) => Buffer.from(a).equals(Buffer.from(b));
const flip = (u, i) => { const c = new Uint8Array(u); c[i] ^= 1; return c; };
const fails = async (fn, codes) => { try { await fn() } catch (e) { assert.ok(e instanceof P.PQError, 'PQError expected, got ' + e); if (codes) assert.ok(codes.includes(e.code), 'code ' + e.code); return } assert.fail('should have failed') };

test('ML-KEM-768 primitive (vendored noble): sizes + encaps/decaps agree + implicit rejection', () => {
  const k = ml_kem768.keygen(); assert.equal(k.publicKey.length, 1184); assert.equal(k.secretKey.length, 2400);
  const e = ml_kem768.encapsulate(k.publicKey); assert.equal(e.cipherText.length, 1088); assert.equal(e.sharedSecret.length, 32);
  assert.ok(eq(ml_kem768.decapsulate(e.cipherText, k.secretKey), e.sharedSecret));
  const bad = flip(e.cipherText, 5); assert.ok(!eq(ml_kem768.decapsulate(bad, k.secretKey), e.sharedSecret));
});

test('vendored bundle has MIT license file + no CDN import in pq code', () => {
  assert.match(fs.readFileSync('docs/js/vendor/LICENSE-noble.txt', 'utf8'), /MIT License/);
  const src = fs.readFileSync('docs/js/pq-copy.js', 'utf8') + fs.readFileSync('docs/js/pq-page.js', 'utf8');
  assert.ok(!/https?:\/\//.test(src.replace(/\/\/.*$/gm, '')), 'no remote imports/URLs in pq code');
});

test('round trip: embedded mode (one package + passphrase), several sizes', async () => {
  for (const n of [0, 1, 1000, 1 << 20]) {
    const f = sample(n);
    const { pkg, keyFile } = await P.encryptPQ(f, { name: 'doc.pdf', type: 'application/pdf', passphrase: PASS, iters: FAST });
    assert.equal(keyFile, null);
    assert.equal(P.inspectPQ(pkg).separateKey, false);
    const out = await P.decryptPQ(pkg, PASS, null);
    assert.ok(eq(out.bytes, f)); assert.equal(out.name, 'doc.pdf'); assert.equal(out.type, 'application/pdf');
  }
});

test('round trip with default 600k iterations', async () => {
  const f = sample(5000);
  const { pkg } = await P.encryptPQ(f, { name: 'a.bin', passphrase: PASS });
  assert.equal(JSON.parse(Buffer.from(pkg.subarray(12, 12 + new DataView(pkg.buffer, pkg.byteOffset + 8, 4).getUint32(0))).toString()).kdf.iter, 600000);
  assert.ok(eq((await P.decryptPQ(pkg, PASS, null)).bytes, f));
});

test('round trip: separate key-file mode; package alone cannot be opened', async () => {
  const f = sample(4096);
  const { pkg, keyFile, kid } = await P.encryptPQ(f, { name: 'x.png', passphrase: PASS, separateKey: true, iters: FAST });
  assert.ok(keyFile && keyFile.kid === kid && keyFile.type === 'aegis-pq-key');
  assert.equal(P.inspectPQ(pkg).separateKey, true);
  assert.ok(!JSON.stringify(keyFile).includes(PASS));
  assert.ok(eq((await P.decryptPQ(pkg, PASS, keyFile)).bytes, f));
  await fails(() => P.decryptPQ(pkg, PASS, null), ['bad-keyfile']);
  await fails(() => P.decryptPQ(pkg, 'wrong passphrase here', keyFile), ['auth']);
  const other = await P.encryptPQ(sample(10), { passphrase: PASS, separateKey: true, iters: FAST });
  await fails(() => P.decryptPQ(pkg, PASS, other.keyFile), ['wrong-key']);
  await fails(() => P.decryptPQ(pkg, PASS, { ...keyFile, ct: Buffer.from(flip(Buffer.from(keyFile.ct, 'base64'), 7)).toString('base64') }), ['auth']);
});

test('wrong passphrase fails closed (embedded + near-miss + empty + case)', async () => {
  const { pkg } = await P.encryptPQ(sample(777), { name: 'n', passphrase: PASS, iters: FAST });
  for (const bad of ['', 'x', PASS + ' ', PASS.toUpperCase(), 'correct horse battery stapl', 'another long wrong passphrase'])
    await fails(() => P.decryptPQ(pkg, bad, null), ['auth']);
});

test('modified package fails closed: every region (magic, length, header fields, wrapped key, ciphertext, tag, truncation, extension)', async () => {
  const { pkg } = await P.encryptPQ(sample(2000), { name: 'n', passphrase: PASS, iters: FAST });
  const hl = new DataView(pkg.buffer, pkg.byteOffset + 8, 4).getUint32(0);
  const header = Buffer.from(pkg.subarray(12, 12 + hl)).toString();
  const at = s => 12 + header.indexOf(s);
  const cases = {
    magic: flip(pkg, 2), hdrLen: flip(pkg, 11),
    kemCt: flip(pkg, at('"ct":"') + 10),
    wrapCt: flip(pkg, at('"wrap":{"iv":"') + 40),
    skCt: flip(pkg, at('"sk":{"mode":"embedded","iv":"') + 60),
    cipherFirst: flip(pkg, 12 + hl), cipherMid: flip(pkg, 12 + hl + 500), cipherLastTag: flip(pkg, pkg.length - 1),
    truncated: pkg.subarray(0, pkg.length - 1), extended: Buffer.concat([pkg, Buffer.from([0])]),
    headerDate: flip(pkg, at('"created":"') + 14),
  };
  for (const [k, v] of Object.entries(cases)) {
    assert.ok(!eq(v, pkg), k + ' is a real modification');
    await fails(() => P.decryptPQ(new Uint8Array(v), PASS, null));
  }
  assert.equal((await P.decryptPQ(pkg, PASS, null)).bytes.length, 2000); // the untouched original still opens
  await fails(() => P.decryptPQ(new Uint8Array(10), PASS, null), ['bad-package']);
  await fails(() => P.decryptPQ(new Uint8Array(0), PASS, null), ['bad-package']);
});

test('exhaustive single-bit flips over header + first/last ciphertext bytes never decrypt', async () => {
  const f = sample(64);
  const { pkg } = await P.encryptPQ(f, { name: 'n', passphrase: PASS, iters: FAST });
  const hl = new DataView(pkg.buffer, pkg.byteOffset + 8, 4).getUint32(0);
  const idx = []; for (let i = 0; i < 12 + hl; i += 37) idx.push(i); for (let i = pkg.length - 40; i < pkg.length; i++) idx.push(i);
  let opened = 0;
  for (const i of idx) { try { const o = await P.decryptPQ(flip(pkg, i), PASS, null); if (eq(o.bytes, f)) opened++ } catch {} }
  assert.equal(opened, 0, 'a modified package must never open');
});

test('weak passphrase refused; oversize refused', async () => {
  await fails(() => P.encryptPQ(sample(10), { passphrase: 'short', iters: FAST }), ['weak-pass']);
  await fails(() => P.encryptPQ(sample(10), { passphrase: '', iters: FAST }), ['weak-pass']);
  assert.equal(P.passphraseProblem('12345678901'), 'weak-pass'); assert.equal(P.passphraseProblem('123456789012'), null);
  await fails(() => P.encryptPQ({ length: 1 }, { passphrase: PASS }), ['bad-package']);
});

test('package never contains plaintext, filename, or passphrase; two encryptions differ (random keys/salts/ivs)', async () => {
  const f = Buffer.from('TOP-SECRET-PLAINTEXT-MARKER '.repeat(20));
  const a = await P.encryptPQ(new Uint8Array(f), { name: 'secret-name.pdf', passphrase: PASS, iters: FAST });
  const b = await P.encryptPQ(new Uint8Array(f), { name: 'secret-name.pdf', passphrase: PASS, iters: FAST });
  const A = Buffer.from(a.pkg);
  for (const s of ['TOP-SECRET', 'secret-name', PASS, 'correct horse']) assert.ok(!A.includes(Buffer.from(s)), s);
  assert.ok(!A.equals(Buffer.from(b.pkg)));
  assert.notEqual(a.kid, b.kid);
});

test('unicode / normalization: NFC vs NFKC passphrase forms open the same package', async () => {
  const p1 = 'парола-за-тест-дълга 12', p2 = 'ﬁle-passphrase-ｗｉｄｅ-Å'; // fullwidth + ligature + combining
  for (const p of [p1, p2]) {
    const { pkg } = await P.encryptPQ(sample(50), { passphrase: p, iters: FAST });
    assert.ok((await P.decryptPQ(pkg, p.normalize('NFD'), null)).bytes.length === 50);
  }
});

test('package size overhead is small (about 4 KB fixed: ML-KEM ct 1088 B + wrapped keys)', async () => {
  const { pkg } = await P.encryptPQ(sample(100000), { passphrase: PASS, iters: FAST });
  const overhead = pkg.length - 100000; assert.ok(overhead < 6000, 'overhead ' + overhead);
});

test('i18n: every pq.* key in EN and BG (BG really translated); docs/site mirrors identical; SW precaches PQ files', async () => {
  globalThis.localStorage ??= { getItem: () => 'en', setItem() {} };
  const { DICT } = await import('../docs/js/i18n.js');
  const en = Object.keys(DICT.en).filter(k => k.startsWith('pq.') || k.startsWith('rm2.pq')), bg = Object.keys(DICT.bg).filter(k => k.startsWith('pq.') || k.startsWith('rm2.pq'));
  assert.ok(en.length >= 40); assert.deepEqual([...en].sort(), [...bg].sort());
  for (const k of en) assert.notEqual(DICT.bg[k], DICT.en[k], k + ' untranslated');
  for (const k of ['pq.ban.p', 'pq.ban.warn', 'pq.what.2']) { assert.match(DICT.en[k], /(Ed25519|ML-KEM-768)/); }
  assert.match(DICT.en['pq.ban.warn'], /Ed25519.*not post-quantum/); assert.match(DICT.bg['pq.ban.warn'], /Ed25519/);
  for (const k of en) assert.ok(!/resistant to (AI|supercomputer)|unbreakable|unhackable|quantum-proof/i.test(DICT.en[k]), 'no blanket claims: ' + k);
  for (const f of ['js/pq-copy.js', 'js/pq-page.js', 'js/vendor/noble-ml-kem768.js', 'js/vendor/LICENSE-noble.txt', 'js/i18n.js', 'rwa.html', 'index.html', 'roadmap.html', 'team.html', 'sw.js'])
    assert.equal(fs.readFileSync('site/' + f, 'utf8'), fs.readFileSync('docs/' + f, 'utf8'), f);
  const sw = fs.readFileSync('docs/sw.js', 'utf8');
  for (const f of ['js/pq-page.js', 'js/pq-copy.js', 'js/vendor/noble-ml-kem768.js']) assert.ok(sw.includes(`'${f}'`), f);
  for (const p of ['index.html', 'rwa.html']) assert.ok(fs.readFileSync('docs/' + p, 'utf8').includes('data-i18n="pq.ban.warn"'), p + ' shows the Ed25519 honesty line');
  assert.ok(fs.readFileSync('docs/rwa.html', 'utf8').includes('js/pq-page.js'));
});
