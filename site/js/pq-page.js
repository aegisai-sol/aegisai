// Post-quantum private copy UI (Seal page). Everything runs in this browser tab. No network calls, no storage of file/passphrase/keys.
import { encryptPQ, decryptPQ, inspectPQ, passphraseProblem, PQError, PQ_MAX_BYTES, PQ_EXT } from './pq-copy.js';
import { t } from './i18n.js';
const $ = i => document.getElementById(i);
if ($('pq')) {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const tick = () => new Promise(r => setTimeout(r, 30));
  const hex = u => [...new Uint8Array(u)].map(x => x.toString(16).padStart(2, '0')).join('');
  let lockFile = null, openPkg = null, openInfo = null, openKey = null, outUrls = [];
  const say = (id, msg, cls = 'text-cyan') => { $(id).innerHTML = msg ? `<span class="${cls}">${esc(msg)}</span>` : ''; };
  const clearOut = id => { $(id).innerHTML = ''; outUrls.forEach(u => URL.revokeObjectURL(u)); outUrls = []; };
  async function save(blob, name) {
    const mob = /iP(hone|ad|od)|Android/i.test(navigator.userAgent);
    if (mob) try { const f = new File([blob], name, { type: blob.type }); if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return } } catch (e) { if (e && e.name === 'AbortError') return }
    const u = URL.createObjectURL(blob), a = document.createElement('a'); a.href = u; a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 6e4);
  }
  const dlBtn = (box, label, blob, name) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'btn2 w-full'; b.textContent = label + ' · ' + name; b.onclick = () => save(blob, name); box.appendChild(b); };
  const dnd = (el, fn) => { el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('over') }); el.addEventListener('dragleave', () => el.classList.remove('over')); el.addEventListener('drop', e => { e.preventDefault(); el.classList.remove('over'); fn(e.dataTransfer.files[0]) }) };
  const errMsg = e => {
    if (e instanceof PQError) return t({ 'weak-pass': 'pq.err.weak', 'too-big': 'pq.err.big', 'bad-package': 'pq.err.pkg', 'bad-keyfile': 'pq.err.keyfile', 'wrong-key': 'pq.err.keyfile', auth: 'pq.err.auth' }[e.code] || 'pq.err.generic');
    return t('pq.err.generic');
  };

  // ── lock ──
  function pickLock(f) { if (!f) return; lockFile = f; $('pqfn').textContent = (f.name || 'file') + ' · ' + Math.max(1, Math.round(f.size / 1024)) + ' KB'; clearOut('pqlo'); say('pqls', ''); }
  $('pqf').onchange = e => { const f = e.target.files[0]; e.target.value = ''; pickLock(f) }; dnd($('pqdz'), pickLock);
  $('pqgo').onclick = async () => {
    clearOut('pqlo'); say('pqls', '');
    if (!lockFile) return say('pqls', t('pq.err.nofile'), 'text-amber-300');
    if (lockFile.size > PQ_MAX_BYTES) return say('pqls', t('pq.err.big'), 'text-amber-300');
    const p1 = $('pqp1').value, p2 = $('pqp2').value;
    if (passphraseProblem(p1)) return say('pqls', t('pq.err.weak'), 'text-amber-300');
    if (p1 !== p2) return say('pqls', t('pq.err.mismatch'), 'text-amber-300');
    $('pqgo').disabled = true; say('pqls', t('pq.lock.work')); await tick();
    try {
      const bytes = new Uint8Array(await lockFile.arrayBuffer());
      const sep = $('pqsep').checked;
      const { pkg, keyFile, kid } = await encryptPQ(bytes, { name: lockFile.name, type: lockFile.type, passphrase: p1, separateKey: sep });
      // self-check before offering anything: it must open with this passphrase and give back identical bytes
      const back = await decryptPQ(pkg, p1, keyFile);
      let same = back.bytes.length === bytes.length; for (let i = 0; same && i < bytes.length; i++) if (back.bytes[i] !== bytes[i]) same = false;
      if (!same) throw new PQError('selftest');
      const box = $('pqlo');
      box.innerHTML = `<div class="text-sm text-emerald-300">✓ ${esc(t('pq.lock.done'))}</div>`;
      dlBtn(box, t('pq.lock.dl.pkg'), new Blob([pkg], { type: 'application/octet-stream' }), (lockFile.name || 'file') + PQ_EXT);
      if (keyFile) { dlBtn(box, t('pq.lock.dl.key'), new Blob([JSON.stringify(keyFile)], { type: 'application/json' }), `aegis-pq-key-${kid}.json`); box.insertAdjacentHTML('beforeend', `<p class="text-xs text-amber-200">${esc(t('pq.lock.sepnote'))}</p>`); }
      say('pqls', '');
    } catch (e) { say('pqls', e instanceof PQError && e.code === 'selftest' ? t('pq.err.selftest') : errMsg(e), 'text-amber-300'); }
    $('pqgo').disabled = false;
  };

  // ── open ──
  async function pickPkg(f) {
    if (!f) return; clearOut('pqoo'); say('pqos', ''); openPkg = null; openInfo = null; openKey = null; $('pqkfn').textContent = '';
    $('pqofn').textContent = f.name || 'file';
    try {
      if (f.size > PQ_MAX_BYTES + 65536) throw new PQError('too-big');
      openPkg = new Uint8Array(await f.arrayBuffer()); openInfo = inspectPQ(openPkg);
      $('pqkdz').classList.toggle('hidden', !openInfo.separateKey);
    } catch (e) { openPkg = null; $('pqkdz').classList.add('hidden'); say('pqos', errMsg(e), 'text-amber-300'); }
  }
  $('pqof').onchange = e => { const f = e.target.files[0]; e.target.value = ''; pickPkg(f) }; dnd($('pqodz'), pickPkg);
  async function pickKey(f) {
    if (!f) return; openKey = null; $('pqkfn').textContent = f.name || '';
    try { if (f.size > 20000) throw new Error('big'); openKey = JSON.parse(await f.text()) } catch { say('pqos', t('pq.err.keyfile'), 'text-amber-300') }
  }
  $('pqkf').onchange = e => { const f = e.target.files[0]; e.target.value = ''; pickKey(f) };
  $('pqopen').onclick = async () => {
    clearOut('pqoo'); say('pqos', '');
    if (!openPkg) return say('pqos', t('pq.err.nofile'), 'text-amber-300');
    $('pqopen').disabled = true; say('pqos', t('pq.open.work')); await tick();
    try {
      const out = await decryptPQ(openPkg, $('pqp3').value, openKey);
      const h = hex(await crypto.subtle.digest('SHA-256', out.bytes));
      const box = $('pqoo');
      box.innerHTML = `<div class="text-sm text-emerald-300">✓ ${esc(t('pq.open.ok'))}</div><div class="font-mono text-[11px] break-all text-slate-200">${h}</div>`;
      dlBtn(box, t('pq.open.save'), new Blob([out.bytes], { type: out.type || 'application/octet-stream' }), out.name.replace(/[\\/:*?"<>|]/g, '_'));
      say('pqos', '');
    } catch (e) { say('pqos', errMsg(e), 'text-amber-300'); }
    $('pqopen').disabled = false;
  };
}
