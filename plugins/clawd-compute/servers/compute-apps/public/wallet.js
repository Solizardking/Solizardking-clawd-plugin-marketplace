// Clawd Wallet page: Face ID passkey wallet, Para, Backpack, and transfer approval.
import {
  b64u, b64, b58encode, prfInput, keyFromSeed, signBytes, sealSeed, openVault,
  splitTransaction, decodeTransfer, lamportsToSol, attachSignature,
} from './wallet-core.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const state = { cfg: null, vault: null, key: null, address: null, provider: null, cluster: params.get('cluster') === 'mainnet-beta' ? 'mainnet-beta' : 'devnet' };
const RPC = { devnet: 'https://api.devnet.solana.com', 'mainnet-beta': 'https://api.mainnet-beta.solana.com' };
const LS_KEY = 'clawd.wallet.vaults.v1';

function show(view) {
  for (const v of ['start', 'para', 'home', 'sign', 'done']) $(`v-${v}`).classList.toggle('hidden', v !== view);
}
function msg(id, text, kind = '') { const el = $(id); el.textContent = text || ''; el.className = `msg ${kind}`; }
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ---------- local vault cache ----------
function localVaults() { try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch { return {}; } }
function saveLocal(v) { const all = localVaults(); all[v.credential_id] = v; try { localStorage.setItem(LS_KEY, JSON.stringify(all)); } catch {} }

// ---------- WebAuthn + PRF ----------
function passkeySupported() { return !!(window.PublicKeyCredential && navigator.credentials); }

async function createPasskey(label) {
  const prf = await prfInput();
  const cred = await navigator.credentials.create({
    publicKey: {
      rp: { id: location.hostname, name: 'Clawd Wallet' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: label, displayName: label },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      extensions: { prf: { eval: { first: prf } } },
      timeout: 120000,
    },
  });
  const ext = cred.getClientExtensionResults();
  if (!ext.prf || ext.prf.enabled === false) {
    throw new Error('This device or browser can\'t derive a key from a passkey (WebAuthn PRF). Use iOS 18+ Safari, recent Chrome, or Continue with Para.');
  }
  const credentialId = b64u.enc(cred.rawId);
  // Some platforms return the PRF result at creation; otherwise ask once more.
  const first = ext.prf.results?.first;
  return { credentialId, prfSecret: first ? new Uint8Array(first) : (await getPrf(credentialId)).prfSecret };
}

async function getPrf(credentialId) {
  const prf = await prfInput();
  const publicKey = {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rpId: location.hostname,
    userVerification: 'required',
    extensions: { prf: { eval: { first: prf } } },
    timeout: 120000,
  };
  if (credentialId) publicKey.allowCredentials = [{ type: 'public-key', id: b64u.dec(credentialId) }];
  const cred = await navigator.credentials.get({ publicKey });
  const out = cred.getClientExtensionResults().prf?.results?.first;
  if (!out) throw new Error('Your passkey did not return a key (PRF). Try Safari on iOS 18+ or recent Chrome.');
  return { credentialId: b64u.enc(cred.rawId), prfSecret: new Uint8Array(out) };
}

async function findVault(credentialId) {
  const local = localVaults()[credentialId];
  if (local) return local;
  try { const v = await api(`/wallet/vault/${credentialId}`); saveLocal(v); return v; } catch { return null; }
}

// ---------- flows ----------
async function createWallet() {
  msg('start-msg', 'Waiting for Face ID…');
  const { credentialId, prfSecret } = await createPasskey('Clawd wallet');
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const vault = await sealSeed({ seed, prfSecret, credentialId, rpId: location.hostname, cluster: state.cluster });
  state.key = await keyFromSeed(seed);
  seed.fill(0); prfSecret.fill(0);
  saveLocal(vault);
  // Ciphertext backup on the server = recovery on a new device with the synced passkey.
  try { await api('/wallet/vault', { method: 'PUT', body: JSON.stringify(vault) }); } catch (e) { console.warn('vault backup failed', e); }
  state.vault = vault; state.address = vault.accounts[0].address; state.provider = 'clawd-passkey';
  await afterReady();
}

async function unlockWallet() {
  msg('start-msg', 'Waiting for Face ID…');
  const { credentialId, prfSecret } = await getPrf();
  const vault = await findVault(credentialId);
  if (!vault) { prfSecret.fill(0); throw new Error('No wallet is stored for this passkey yet. Create one first.'); }
  state.key = await openVault(vault, prfSecret);
  prfSecret.fill(0);
  state.vault = vault; state.address = state.key.address; state.provider = 'clawd-passkey';
  await afterReady();
}

async function afterReady() {
  const pair = params.get('pair');
  if (pair) {
    await api(`/wallet/pair/${pair}`, { method: 'POST', body: JSON.stringify({ address: state.address, provider: state.provider }) });
  }
  if (params.get('action') === 'sign') return startSign();
  if (pair) {
    $('done-title').textContent = 'Wallet connected';
    $('done-body').textContent = `${state.address} is now linked to your chat.`;
    return show('done');
  }
  showHome();
}

async function showHome() {
  show('home');
  $('addr').textContent = state.address;
  $('net-pill').textContent = state.cluster;
  $('net-pill').className = `pill ${state.cluster === 'mainnet-beta' ? 'main' : ''}`;
  $('provider-line').textContent = { 'clawd-passkey': 'Secured by your passkey (Face ID / Touch ID)', para: 'Secured by Para (MPC + passkey)', backpack: 'Connected Backpack wallet' }[state.provider] || '';
  $('recovery-card').classList.toggle('hidden', state.provider !== 'clawd-passkey');
  await refreshBalance();
}

async function rpc(method, params_) {
  const res = await fetch(RPC[state.cluster], { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params_ }) });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || 'RPC error');
  return j.result;
}

async function refreshBalance() {
  try { const r = await rpc('getBalance', [state.address, { commitment: 'confirmed' }]); $('bal').textContent = `${lamportsToSol(r.value)} SOL`; }
  catch (e) { $('bal').textContent = '—'; msg('home-msg', `Balance unavailable: ${e.message}`, 'err'); }
}

async function addBackupPasskey() {
  if (!state.key || state.provider !== 'clawd-passkey') throw new Error('Unlock the wallet first.');
  msg('home-msg', 'Create the backup passkey on the other device or security key…');
  // Re-open the seed with the current passkey, then seal it under the new one.
  const cur = await getPrf(state.vault.credential_id);
  const seed = await (async () => {
    const c = state.vault.crypto; const subtle = crypto.subtle;
    const ikm = await subtle.importKey('raw', cur.prfSecret, 'HKDF', false, ['deriveKey']);
    const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: b64u.dec(c.salt), info: new TextEncoder().encode(c.hkdf_info) }, ikm, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(c.iv), additionalData: new TextEncoder().encode(state.address) }, key, b64u.dec(c.ciphertext)));
  })();
  cur.prfSecret.fill(0);
  const backup = await createPasskey('Clawd wallet (backup)');
  const vault = await sealSeed({ seed, prfSecret: backup.prfSecret, credentialId: backup.credentialId, rpId: location.hostname, cluster: state.cluster, name: 'Clawd wallet (backup passkey)' });
  seed.fill(0); backup.prfSecret.fill(0);
  saveLocal(vault);
  await api('/wallet/vault', { method: 'PUT', body: JSON.stringify(vault) });
  msg('home-msg', 'Backup passkey added. Either passkey now unlocks this wallet.', 'ok');
}

function exportBackup() {
  const blob = new Blob([JSON.stringify(state.vault, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `clawd-wallet-${state.address.slice(0, 6)}.ows.json`; a.click();
  msg('home-msg', 'Saved. The file is encrypted; only your passkey can open it.', 'ok');
}

// ---------- transfer approval ----------
let pending = null;
async function startSign() {
  show('sign');
  const id = params.get('proposal');
  const pr = await api(`/wallet/proposal/${id}`);
  if (pr.status !== 'pending') throw new Error(`This transfer was already ${pr.status}.`);
  const p = pr.proposal;
  state.cluster = p.cluster;
  const tx = b64.dec(p.transaction_base64);
  const { message } = splitTransaction(tx);
  // Show what the BYTES say, not what the server says, and refuse on any mismatch.
  const d = decodeTransfer(message);
  const mismatch = d.from !== p.from || d.to !== p.to || d.lamports.toString() !== p.lamports || d.feePayer !== p.from;
  const terms = [
    ['Network', p.cluster === 'mainnet-beta' ? 'Solana mainnet (real funds)' : 'Solana devnet (test SOL)'],
    ['From', d.from], ['To', d.to], ['Amount', `${lamportsToSol(d.lamports)} SOL`], ['Fee payer', d.feePayer],
  ];
  $('terms').innerHTML = '';
  for (const [k, v] of terms) { const dt = document.createElement('dt'); dt.textContent = k; const dd = document.createElement('dd'); dd.textContent = v; $('terms').append(dt, dd); }
  if (mismatch) { $('btn-approve').disabled = true; throw new Error('The transaction bytes do not match the proposal. Not signing.'); }
  if (state.address && d.from !== state.address) { $('btn-approve').disabled = true; throw new Error('This transfer is from a different wallet than the one you unlocked.'); }
  $('verify-line').textContent = 'Decoded on this device from the transaction bytes.';
  pending = { id, tx, message, decoded: d };
}

async function approve() {
  if (!pending) return;
  $('btn-approve').disabled = true;
  msg('sign-msg', 'Waiting for approval…');
  let signed;
  state.provider = state.provider || params.get('provider') || 'clawd-passkey';
  if (state.provider === 'para' || state.provider === 'backpack') {
    const W = await loadVendor();
    if (state.provider === 'para') W.initPara(state.cfg.para);
    signed = await W.signWith(state.provider, b64.enc(pending.tx), RPC[state.cluster]);
  } else {
    if (!state.key) {
      const { credentialId, prfSecret } = await getPrf();
      const vault = await findVault(credentialId);
      if (!vault) throw new Error('No wallet for this passkey.');
      state.key = await openVault(vault, prfSecret); prfSecret.fill(0);
      state.vault = vault; state.address = state.key.address;
    } else {
      // Fresh user verification for every signature.
      await getPrf(state.vault.credential_id).then((r) => r.prfSecret.fill(0));
    }
    if (pending.decoded.from !== state.address) throw new Error('Unlocked wallet is not the sender.');
    const sig = await signBytes(state.key.privateKey, pending.message);
    signed = b64.enc(attachSignature(pending.tx, sig));
  }
  msg('sign-msg', 'Sending…');
  const signature = await rpc('sendTransaction', [signed, { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  await api(`/wallet/proposal/${pending.id}/result`, { method: 'POST', body: JSON.stringify({ status: 'submitted', signature }) });
  $('done-title').textContent = 'Sent';
  $('done-body').textContent = `Signature ${signature} (${state.cluster}).`;
  show('done');
}

async function reject() {
  if (pending) await api(`/wallet/proposal/${pending.id}/result`, { method: 'POST', body: JSON.stringify({ status: 'rejected' }) }).catch(() => {});
  $('done-title').textContent = 'Rejected'; $('done-body').textContent = 'Nothing was signed.'; show('done');
}

// ---------- Para + Backpack (vendor bundle) ----------
async function loadVendor() {
  if (window.ClawdWallets) return window.ClawdWallets;
  await new Promise((ok, bad) => { const s = document.createElement('script'); s.src = '/wallet/vendor/wallets.js'; s.onload = ok; s.onerror = () => bad(new Error('Wallet bundle not available on this server.')); document.head.append(s); });
  return window.ClawdWallets;
}

let paraFlow = null;
async function paraStart() {
  const W = await loadVendor();
  W.initPara(state.cfg.para);
  const email = $('para-email').value.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Enter a valid email.');
  paraFlow = await W.paraStart(email);
  $('para-email-step').classList.add('hidden');
  if (paraFlow.stage === 'verify') $('para-code-step').classList.remove('hidden');
  else $('para-passkey-step').classList.remove('hidden');
}
async function paraVerify() {
  paraFlow = await window.ClawdWallets.paraVerify($('para-code').value.trim());
  $('para-code-step').classList.add('hidden'); $('para-passkey-step').classList.remove('hidden');
}
async function paraPasskey() {
  msg('para-msg', 'Finish in the Para window…');
  const address = await window.ClawdWallets.paraFinish(paraFlow);
  state.address = address; state.provider = 'para';
  await afterReady();
}

async function useBackpack() {
  const W = await loadVendor().catch(() => null);
  const inBackpack = !!(window.backpack?.solana || window.backpack);
  if (!inBackpack) {
    // Not inside Backpack: open this same page inside Backpack's in-app browser.
    const here = new URL(location.href); here.searchParams.set('provider', 'backpack');
    location.href = `https://backpack.app/ul/browse/${encodeURIComponent(here.toString())}?ref=${encodeURIComponent(location.origin)}`;
    return;
  }
  if (!W) throw new Error('Wallet bundle not available on this server.');
  state.address = await W.backpackConnect(); state.provider = 'backpack';
  await afterReady();
}

// ---------- wire up ----------
function guard(fn, out) { return async () => { try { await fn(); } catch (e) { msg(out, e.message || String(e), 'err'); } }; }

async function boot() {
  state.cfg = await api('/wallet/config').catch(() => ({ para: { enabled: false } }));
  if (state.cfg.para?.enabled) $('btn-para').classList.remove('hidden');
  if (!passkeySupported()) { $('btn-create').disabled = true; $('btn-unlock').disabled = true; msg('start-msg', 'Passkeys are not available in this browser.', 'err'); }
  $('btn-create').onclick = guard(createWallet, 'start-msg');
  $('btn-unlock').onclick = guard(unlockWallet, 'start-msg');
  $('btn-para').onclick = () => show('para');
  $('btn-para-go').onclick = guard(paraStart, 'para-msg');
  $('btn-para-verify').onclick = guard(paraVerify, 'para-msg');
  $('btn-para-passkey').onclick = guard(paraPasskey, 'para-msg');
  $('btn-backpack').onclick = guard(useBackpack, 'start-msg');
  document.querySelectorAll('[data-back]').forEach((b) => { b.onclick = () => show('start'); });
  $('btn-copy').onclick = () => navigator.clipboard?.writeText(state.address).then(() => msg('home-msg', 'Address copied.', 'ok'));
  $('btn-refresh').onclick = guard(refreshBalance, 'home-msg');
  $('btn-backup-passkey').onclick = guard(addBackupPasskey, 'home-msg');
  $('btn-export').onclick = guard(async () => exportBackup(), 'home-msg');
  $('btn-approve').onclick = guard(approve, 'sign-msg');
  $('btn-reject').onclick = guard(reject, 'sign-msg');

  const action = params.get('action');
  if (params.get('provider') === 'backpack' && (window.backpack || window.backpack?.solana)) return guard(useBackpack, 'start-msg')();
  if (action === 'sign') {
    // Show the terms first; Face ID happens when they tap Approve.
    show('sign');
    return guard(startSign, 'sign-msg')();
  }
  if (action === 'unlock') $('btn-unlock').focus();
  show('start');
}

boot();
export { b58encode };
