// Wallet pairing sessions and encrypted vault records.
//
// What this store holds, and what it never holds:
//   - Pairing sessions: a random id the card polls, and the PUBLIC address the
//     wallet page posts back after Face ID. Expire after 10 minutes.
//   - Vault records: the OWS-shaped vault JSON whose secret is AES-256-GCM
//     ciphertext under a key derived from the passkey's WebAuthn PRF output.
//     The server never sees the PRF output, the wrapping key or the seed, so a
//     stored record cannot be decrypted here. Storing it lets a synced passkey
//     (iCloud Keychain) recover the wallet on a new device.
//   - Never: seeds, private keys, PRF outputs, Para shares, API secrets.
//
// Default backend is memory (lost on restart). Set CLAWD_VAULT_DIR to persist
// records as files, one per credential id.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const PAIR_TTL_MS = 10 * 60 * 1000;
const MAX_VAULT_BYTES = 8 * 1024;
const B64URL = /^[A-Za-z0-9_-]{16,512}$/;

export function newPairId() {
  return randomBytes(18).toString('base64url');
}

export function validateVault(v) {
  if (!v || typeof v !== 'object') throw new Error('vault must be an object');
  if (JSON.stringify(v).length > MAX_VAULT_BYTES) throw new Error('vault too large');
  if (v.ows_version !== 1) throw new Error('ows_version must be 1');
  if (typeof v.credential_id !== 'string' || !B64URL.test(v.credential_id)) throw new Error('bad credential_id');
  const acct = v.accounts?.[0];
  if (!acct || typeof acct.address !== 'string' || !/^solana:/.test(acct.chain_id || '')) throw new Error('need a solana account');
  const c = v.crypto;
  if (!c || c.cipher !== 'aes-256-gcm' || c.kdf !== 'webauthn-prf+hkdf-sha256') throw new Error('unsupported crypto block');
  for (const k of ['ciphertext', 'iv', 'salt']) {
    if (typeof c[k] !== 'string' || !/^[A-Za-z0-9_-]+$/.test(c[k])) throw new Error(`bad crypto.${k}`);
  }
  // A plaintext key must never reach the server.
  const flat = JSON.stringify(v).toLowerCase();
  for (const banned of ['secretkey', 'secret_key', 'privatekey', 'private_key', 'mnemonic', 'seed_phrase']) {
    if (flat.includes(banned)) throw new Error('vault contains a plaintext key field');
  }
  return v;
}

export class WalletStore {
  constructor({ dir = process.env.CLAWD_VAULT_DIR, now = () => Date.now() } = {}) {
    this.dir = dir || null;
    this.now = now;
    this.pairs = new Map();
    this.vaults = new Map();
    this.proposals = new Map();
  }

  // ---- pairing ----
  startPair(meta = {}) {
    this.sweep();
    const id = newPairId();
    this.pairs.set(id, { id, created: this.now(), status: 'waiting', address: null, provider: null, intent: meta.intent || 'create' });
    return this.pairs.get(id);
  }

  getPair(id) {
    this.sweep();
    return this.pairs.get(id) || null;
  }

  completePair(id, { address, provider }) {
    const p = this.getPair(id);
    if (!p) throw new Error('pairing expired or unknown');
    if (p.status === 'paired') throw new Error('already paired');
    p.status = 'paired';
    p.address = address;
    p.provider = provider || 'clawd-passkey';
    p.paired_at = this.now();
    return p;
  }

  sweep() {
    const t = this.now();
    for (const [id, p] of this.pairs) if (t - p.created > PAIR_TTL_MS) this.pairs.delete(id);
    for (const [id, p] of this.proposals) if (t - p.created > PAIR_TTL_MS) this.proposals.delete(id);
  }

  // ---- unsigned transfer proposals (what the wallet page shows for approval) ----
  putProposal(proposal) {
    this.sweep();
    const id = newPairId();
    this.proposals.set(id, { id, created: this.now(), status: 'pending', signature: null, proposal });
    return this.proposals.get(id);
  }

  getProposal(id) {
    this.sweep();
    return this.proposals.get(id) || null;
  }

  recordProposalResult(id, { status, signature }) {
    const p = this.getProposal(id);
    if (!p) throw new Error('proposal expired or unknown');
    if (p.status !== 'pending') throw new Error(`proposal already ${p.status}`);
    if (!['submitted', 'rejected'].includes(status)) throw new Error('status must be submitted or rejected');
    if (status === 'submitted' && !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature || '')) throw new Error('bad signature');
    p.status = status;
    p.signature = status === 'submitted' ? signature : null;
    p.done_at = this.now();
    return p;
  }

  // ---- encrypted vault records ----
  async putVault(vault) {
    validateVault(vault);
    const id = vault.credential_id;
    const existing = await this.getVault(id);
    if (existing && existing.accounts[0].address !== vault.accounts[0].address) {
      throw new Error('a different wallet is already stored for this passkey');
    }
    const rec = { ...vault, stored_at: new Date(this.now()).toISOString() };
    if (this.dir) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(rec), { mode: 0o600 });
    } else {
      this.vaults.set(id, rec);
    }
    return rec;
  }

  async getVault(credentialId) {
    if (!B64URL.test(credentialId || '')) return null;
    if (this.dir) {
      try { return JSON.parse(await readFile(path.join(this.dir, `${credentialId}.json`), 'utf8')); } catch { return null; }
    }
    return this.vaults.get(credentialId) || null;
  }
}
