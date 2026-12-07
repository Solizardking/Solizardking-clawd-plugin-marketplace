// Interop with the real Open Wallet Standard library (@open-wallet-standard/core).
// The passkey-sealed seed, once opened on the person's device, must be the same
// Solana key an OWS vault would hold: same address, same signatures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction, PublicKey } from '@solana/web3.js';
import * as core from '../public/wallet-core.js';

let ows = null;
try { ows = (await import('@open-wallet-standard/core')).default; } catch { /* native module unavailable */ }

test('OWS vault and passkey vault agree on address and signature', { skip: !ows && 'OWS native module not available' }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ows-'));
  try {
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const prf = crypto.getRandomValues(new Uint8Array(32));
    // Passkey path: seal, then open with the PRF secret.
    const vault = await core.sealSeed({ seed, prfSecret: prf, credentialId: 'D'.repeat(22), rpId: 'x.test' });
    const opened = await core.openVault(vault, prf);
    // OWS path: import the same seed into a real OWS vault.
    const w = ows.importWalletPrivateKey('interop', Buffer.from(seed).toString('hex'), 'pw', dir, 'solana');
    const owsSol = w.accounts.find((a) => a.chainId.startsWith('solana:'));
    assert.equal(owsSol.address, opened.address, 'same Solana address');
    assert.equal(owsSol.address, vault.accounts[0].address);
    // Same transaction, same signature (Ed25519 is deterministic).
    const payer = new PublicKey(opened.address);
    const msg = new TransactionMessage({ payerKey: payer, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: payer, toPubkey: Keypair.generate().publicKey, lamports: 42n })] }).compileToV0Message();
    const bytes = new VersionedTransaction(msg).serialize();
    const ours = await core.signBytes(opened.privateKey, core.splitTransaction(bytes).message);
    const theirs = ows.signTransaction('interop', 'solana', Buffer.from(bytes).toString('hex'), 'pw', undefined, dir).signature;
    assert.equal(Buffer.from(ours).toString('hex'), theirs, 'identical signature');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
