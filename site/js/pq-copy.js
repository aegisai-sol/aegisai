// AGIS "Post-quantum private copy" — client-side only. Nothing is uploaded; no server, no keys in git.
//
// What it is:
//   file --AES-256-GCM(random content key)--> ciphertext
//   content key --AES-256-GCM(KEK)--> wrapped key
//   KEK = HKDF-SHA256( ML-KEM-768 shared secret  ||  PBKDF2-SHA-256(passphrase, 600k) )      (hybrid)
//   ML-KEM-768 (NIST FIPS 203, @noble/post-quantum, vendored) secret key is stored encrypted under the passphrase,
//   either inside the package ("embedded") or in a separate key file ("separate").
//
// Honest limits (keep in sync with the public wording):
//   * Embedded mode: whoever has the package can try passphrases offline -> real strength = passphrase strength.
//   * Separate mode: the package alone is not passphrase-guessable (needs the ML-KEM shared secret too);
//     package + key file + passphrase decrypt.
//   * This protects the secrecy of this private copy. It does NOT change the Solana stamp (Ed25519, not post-quantum).
import { ml_kem768 } from './vendor/noble-ml-kem768.js';

export const PQ_VERSION = 1;
export const PQ_ITERS = 600000;
export const PQ_MIN_PASS = 12;
export const PQ_MAX_BYTES = 100 * 1024 * 1024;
export const PQ_ALG = 'ML-KEM-768+PBKDF2-SHA256>HKDF-SHA256>AES-256-GCM';
export const PQ_EXT = '.aegis-pq';
const MAGIC = new TextEncoder().encode('AGISPQ1\0'); // 8 bytes
const TEX = new TextEncoder(), TDE = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;
const rnd = n => globalThis.crypto.getRandomValues(new Uint8Array(n));
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => { if (typeof s !== 'string') throw new Error('bad'); const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
const hex = u8 => [...u8].map(x => x.toString(16).padStart(2, '0')).join('');
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of a) { o.set(x, p); p += x.length } return o; };
const wipe = (...a) => a.forEach(x => { try { x && x.fill(0) } catch {} });
export class PQError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }
// codes: weak-pass | too-big | bad-package | bad-keyfile | wrong-key | auth (wrong passphrase OR modified)

const normPass = p => String(p ?? '').normalize('NFKC');

async function pbkdf2(pass, salt, iters) {
  const base = await subtle().importKey('raw', TEX.encode(normPass(pass)), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iters }, base, 256));
}
async function hkdfKey(ikm, salt, info, usages) {
  const base = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: TEX.encode(info) }, base, { name: 'AES-GCM', length: 256 }, false, usages);
}
const aesKey = (raw, usages) => subtle().importKey('raw', raw, 'AES-GCM', false, usages);
const gcmEnc = async (key, iv, data, aad) => new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, data));
const gcmDec = async (key, iv, data, aad) => { try { return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, data)) } catch { throw new PQError('auth', 'Wrong passphrase, or the file was modified') } };

async function kidOf(pk) { return hex(new Uint8Array(await subtle().digest('SHA-256', pk)).subarray(0, 8)); }

export function passphraseProblem(p) { return normPass(p).length < PQ_MIN_PASS ? 'weak-pass' : null; }

/**
 * @param {Uint8Array} bytes plaintext file
 * @param {{name?:string,type?:string,passphrase:string,separateKey?:boolean,iters?:number}} o
 * @returns {Promise<{pkg:Uint8Array, keyFile:object|null, kid:string}>}
 */
export async function encryptPQ(bytes, o) {
  if (passphraseProblem(o.passphrase)) throw new PQError('weak-pass', `Passphrase must be at least ${PQ_MIN_PASS} characters`);
  if (!(bytes instanceof Uint8Array)) throw new PQError('bad-package', 'bytes required');
  if (bytes.length > PQ_MAX_BYTES) throw new PQError('too-big', 'File too large for a private copy in the browser');
  const iters = o.iters || PQ_ITERS, separate = !!o.separateKey;
  const salt = rnd(16);
  const kpw = await pbkdf2(o.passphrase, salt, iters);
  const { publicKey: pk, secretKey: sk } = ml_kem768.keygen();
  const { cipherText: kct, sharedSecret: ss } = ml_kem768.encapsulate(pk);
  const kid = await kidOf(pk);
  // secret-key protection (passphrase)
  const skIv = rnd(12);
  const skKey = await hkdfKey(kpw, salt, 'AGIS-PQ/v1 sk-wrap', ['encrypt']);
  const skAad = TEX.encode('AGIS-PQ/v1 sk|' + kid);
  const skEnc = await gcmEnc(skKey, skIv, sk, skAad);
  // content
  const cek = rnd(32), wrapIv = rnd(12), dataIv = rnd(12);
  const kek = await hkdfKey(cat(ss, kpw), salt, 'AGIS-PQ/v1 hybrid-kek|' + kid, ['encrypt']);
  const header = {
    v: PQ_VERSION, alg: PQ_ALG, norm: 'NFKC',
    kdf: { name: 'PBKDF2-SHA-256', iter: iters, salt: b64(salt) },
    kem: { name: 'ML-KEM-768', ct: b64(kct), kid },
    wrap: { iv: b64(wrapIv) }, data: { iv: b64(dataIv) },
    sk: separate ? { mode: 'separate' } : { mode: 'embedded', iv: b64(skIv), ct: b64(skEnc) },
    created: new Date().toISOString().slice(0, 10),
  };
  // wrapped key lives in the header too, so the header AAD must be computed without it: two-stage.
  const hb0 = TEX.encode(JSON.stringify(header));
  header.wrap.ct = b64(await gcmEnc(kek, wrapIv, cek, hb0));
  const hb = TEX.encode(JSON.stringify(header));
  // AAD for data = final header bytes; wrap AAD = header-without-wrap.ct (reconstructed on open by deleting wrap.ct)
  const meta = TEX.encode(JSON.stringify({ name: String(o.name || 'file').slice(0, 255), type: String(o.type || ''), size: bytes.length }));
  const ml = new Uint8Array(4); new DataView(ml.buffer).setUint32(0, meta.length);
  const plain = cat(ml, meta, bytes);
  const dkey = await aesKey(cek, ['encrypt']);
  const ct = await gcmEnc(dkey, dataIv, plain, hb);
  const hl = new Uint8Array(4); new DataView(hl.buffer).setUint32(0, hb.length);
  const pkg = cat(MAGIC, hl, hb, ct);
  wipe(kpw, sk, ss, cek, plain);
  const keyFile = separate ? { type: 'aegis-pq-key', v: 1, kid, kdf: header.kdf, iv: b64(skIv), ct: b64(skEnc), note: 'Secret key for an AGIS post-quantum private copy. Encrypted with your passphrase. Keep it separate from the package.' } : null;
  return { pkg, keyFile, kid };
}

function parsePkg(pkg) {
  if (!(pkg instanceof Uint8Array) || pkg.length < 8 + 4 + 2) throw new PQError('bad-package', 'Not an AGIS post-quantum package');
  for (let i = 0; i < 8; i++) if (pkg[i] !== MAGIC[i]) throw new PQError('bad-package', 'Not an AGIS post-quantum package');
  const hl = new DataView(pkg.buffer, pkg.byteOffset + 8, 4).getUint32(0);
  if (hl < 2 || hl > 65536 || 12 + hl >= pkg.length) throw new PQError('bad-package', 'Damaged package');
  const hb = pkg.subarray(12, 12 + hl);
  let h; try { h = JSON.parse(TDE.decode(hb)) } catch { throw new PQError('bad-package', 'Damaged package') }
  if (!h || h.v !== PQ_VERSION || h.alg !== PQ_ALG || !h.kdf || !h.kem || !h.wrap || !h.data || !h.sk) throw new PQError('bad-package', 'Unsupported package version');
  if (!(h.kdf.iter >= 100000 && h.kdf.iter <= 5e6)) throw new PQError('bad-package', 'Unsupported package');
  return { h, hb, ct: pkg.subarray(12 + hl) };
}

/** Read non-secret info from a package (for the UI). */
export function inspectPQ(pkg) { const { h } = parsePkg(pkg); return { kid: h.kem.kid, separateKey: h.sk.mode === 'separate', created: h.created || '' }; }

/**
 * @param {Uint8Array} pkg
 * @param {string} passphrase
 * @param {object|null} keyFile  required when the package says separate
 * @returns {Promise<{bytes:Uint8Array,name:string,type:string}>}
 */
export async function decryptPQ(pkg, passphrase, keyFile) {
  const { h, hb, ct } = parsePkg(pkg);
  let skIv, skEnc;
  try {
    if (h.sk.mode === 'embedded') { skIv = unb64(h.sk.iv); skEnc = unb64(h.sk.ct) }
    else if (h.sk.mode === 'separate') {
      if (!keyFile || keyFile.type !== 'aegis-pq-key' || keyFile.v !== 1) throw new PQError('bad-keyfile', 'This package needs its key file');
      if (keyFile.kid !== h.kem.kid) throw new PQError('wrong-key', 'This key file belongs to a different package');
      skIv = unb64(keyFile.iv); skEnc = unb64(keyFile.ct);
    } else throw new PQError('bad-package', 'Unsupported package');
  } catch (e) { if (e instanceof PQError) throw e; throw new PQError('bad-keyfile', 'Damaged key data') }
  let salt, kct, wrapIv, dataIv, wrapCt;
  try { salt = unb64(h.kdf.salt); kct = unb64(h.kem.ct); wrapIv = unb64(h.wrap.iv); dataIv = unb64(h.data.iv); wrapCt = unb64(h.wrap.ct) } catch { throw new PQError('bad-package', 'Damaged package') }
  if (kct.length !== 1088 || salt.length < 8 || wrapIv.length !== 12 || dataIv.length !== 12) throw new PQError('bad-package', 'Damaged package');
  const kpw = await pbkdf2(passphrase, salt, h.kdf.iter);
  const kid = h.kem.kid;
  const skKey = await hkdfKey(kpw, salt, 'AGIS-PQ/v1 sk-wrap', ['decrypt']);
  const sk = await gcmDec(skKey, skIv, skEnc, TEX.encode('AGIS-PQ/v1 sk|' + kid));
  if (sk.length !== 2400) { wipe(kpw, sk); throw new PQError('bad-keyfile', 'Damaged key data') }
  let ss;
  try { ss = ml_kem768.decapsulate(kct, sk) } catch { wipe(kpw, sk); throw new PQError('bad-package', 'Damaged package') }
  const kek = await hkdfKey(cat(ss, kpw), salt, 'AGIS-PQ/v1 hybrid-kek|' + kid, ['decrypt']);
  // reconstruct header-without-wrap.ct bytes (same key order as at creation)
  const h0 = JSON.parse(TDE.decode(hb)); delete h0.wrap.ct;
  const cek = await gcmDec(kek, wrapIv, wrapCt, TEX.encode(JSON.stringify(h0)));
  const plain = await gcmDec(await aesKey(cek, ['decrypt']), dataIv, ct, hb);
  wipe(kpw, sk, ss, cek);
  if (plain.length < 4) throw new PQError('auth', 'Wrong passphrase, or the file was modified');
  const ml = new DataView(plain.buffer, plain.byteOffset, 4).getUint32(0);
  if (ml > plain.length - 4 || ml > 4096) throw new PQError('auth', 'Wrong passphrase, or the file was modified');
  let meta; try { meta = JSON.parse(TDE.decode(plain.subarray(4, 4 + ml))) } catch { throw new PQError('auth', 'Wrong passphrase, or the file was modified') }
  const bytes = plain.subarray(4 + ml);
  if (meta.size !== bytes.length) throw new PQError('auth', 'Wrong passphrase, or the file was modified');
  return { bytes, name: String(meta.name || 'file'), type: String(meta.type || '') };
}
