import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction, PublicKey } from '@solana/web3.js';
import * as core from '../public/wallet-core.js';
import { solanaPayUrl, browseLinks, clawdWalletLink, deepLinkBundle, isSolanaAddress } from '../src/deeplinks.mjs';
import { WalletStore, validateVault } from '../src/wallet-store.mjs';
import { solToLamports, buildTransferProposal } from '../src/solana.mjs';

const A = Keypair.generate().publicKey.toBase58();
const B = Keypair.generate().publicKey.toBase58();

test('base58 round-trips and matches web3.js', () => {
  const k = Keypair.generate();
  assert.equal(core.b58encode(k.publicKey.toBytes()), k.publicKey.toBase58());
  assert.deepEqual(core.b58decode(k.publicKey.toBase58()), new Uint8Array(k.publicKey.toBytes()));
  assert.equal(core.b58encode(new Uint8Array([0, 0, 1])), '112');
});

test('WebCrypto Ed25519 address from seed matches web3.js', async () => {
  const kp = Keypair.generate();
  const seed = kp.secretKey.slice(0, 32);
  const k = await core.keyFromSeed(seed);
  assert.equal(k.address, kp.publicKey.toBase58());
});

test('vault seal/open round-trip; wrong PRF secret fails; no plaintext key in vault', async () => {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const vault = await core.sealSeed({ seed, prfSecret: prf, credentialId: 'A'.repeat(22), rpId: 'x.test' });
  validateVault(vault);
  const k = await core.openVault(vault, prf);
  assert.equal(k.address, vault.accounts[0].address);
  const bad = crypto.getRandomValues(new Uint8Array(32));
  await assert.rejects(core.openVault(vault, bad), /does not unlock/);
  assert.ok(!JSON.stringify(vault).includes(core.b64u.enc(seed)));
  // tampering with the address (AAD) must fail
  const forged = structuredClone(vault); forged.accounts[0].address = B;
  await assert.rejects(core.openVault(forged, prf));
});

test('signing a real transfer: bytes decode, signature verifies in web3.js', async () => {
  const kp = Keypair.generate();
  const k = await core.keyFromSeed(kp.secretKey.slice(0, 32));
  const msg = new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(B), lamports: 123456789n })] }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  const bytes = tx.serialize();
  const { message } = core.splitTransaction(bytes);
  const d = core.decodeTransfer(message);
  assert.equal(d.from, kp.publicKey.toBase58()); assert.equal(d.to, B); assert.equal(d.lamports, 123456789n);
  assert.equal(core.lamportsToSol(d.lamports), '0.123456789');
  const sig = await core.signBytes(k.privateKey, message);
  const signed = VersionedTransaction.deserialize(core.attachSignature(bytes, sig));
  assert.ok(signed.signatures[0].some((b) => b !== 0));
  const { default: nacl } = await import('node:crypto').then((c) => ({ default: c }));
  const pub = nacl.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(kp.publicKey.toBytes())]), format: 'der', type: 'spki' });
  assert.ok(nacl.verify(null, Buffer.from(message), pub, Buffer.from(sig)));
});

test('decodeTransfer refuses anything that is not exactly one System transfer', async () => {
  const kp = Keypair.generate();
  const mk = (ix) => new TransactionMessage({ payerKey: kp.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58(), instructions: ix }).compileToV0Message().serialize();
  const two = mk([SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(A), lamports: 1n }), SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: new PublicKey(B), lamports: 1n })]);
  assert.throws(() => core.decodeTransfer(two), /expected 1 instruction/);
  const alloc = mk([SystemProgram.allocate({ accountPubkey: kp.publicKey, space: 10 })]);
  assert.throws(() => core.decodeTransfer(alloc), /not a transfer/);
});

test('deep links: browse formats, solana pay, validation', () => {
  const l = browseLinks('https://mcp.clawdcompute.us/wallet?action=create', 'https://mcp.clawdcompute.us');
  assert.match(l.phantom.url, /^https:\/\/phantom\.app\/ul\/browse\/https%3A%2F%2Fmcp\.clawdcompute\.us%2Fwallet%3Faction%3Dcreate\?ref=/);
  assert.match(l.backpack.url, /^https:\/\/backpack\.app\/ul\/browse\//);
  assert.match(l.solflare.url, /^https:\/\/solflare\.com\/ul\/v1\/browse\//);
  assert.throws(() => browseLinks('http://insecure.example', 'https://x.y'), /https/);
  assert.doesNotThrow(() => browseLinks('http://localhost:8787/wallet', 'http://localhost:8787'));
  assert.throws(() => browseLinks('javascript:alert(1)', 'https://x.y'));
  assert.equal(solanaPayUrl({ recipient: A, amount: '0.5', label: 'L' }), `solana:${A}?amount=0.5&label=L`);
  assert.throws(() => solanaPayUrl({ recipient: 'nope' }), /Solana address/);
  assert.throws(() => solanaPayUrl({ recipient: A, amount: '-1' }), /amount/);
  assert.throws(() => solanaPayUrl({ recipient: A, amount: '0' }), /greater/);
  assert.equal(isSolanaAddress(A), true); assert.equal(isSolanaAddress('0OIl'), false);
  const u = clawdWalletLink('https://h.test', { action: 'send', to: A, amount: '1', pair: 'p', cluster: 'mainnet-beta' });
  assert.match(u, /action=send/); assert.match(u, /cluster=mainnet-beta/);
  const b = deepLinkBundle('https://h.test', { action: 'send', to: A, amount: '2' });
  assert.ok(b.solana_pay.startsWith('solana:'));
});

test('store: pairing, expiry, vault rules', async () => {
  let t = 1000; const s = new WalletStore({ now: () => t });
  const p = s.startPair(); assert.equal(s.getPair(p.id).status, 'waiting');
  s.completePair(p.id, { address: A }); assert.equal(s.getPair(p.id).address, A);
  assert.throws(() => s.completePair(p.id, { address: B }), /already paired/);
  t += 11 * 60 * 1000; assert.equal(s.getPair(p.id), null);
  const seed = crypto.getRandomValues(new Uint8Array(32)); const prf = crypto.getRandomValues(new Uint8Array(32));
  const v = await core.sealSeed({ seed, prfSecret: prf, credentialId: 'C'.repeat(22), rpId: 'x' });
  await s.putVault(v); assert.equal((await s.getVault(v.credential_id)).accounts[0].address, v.accounts[0].address);
  const evil = structuredClone(v); evil.secretKey = 'abc';
  await assert.rejects(s.putVault(evil), /plaintext/);
  const other = await core.sealSeed({ seed: crypto.getRandomValues(new Uint8Array(32)), prfSecret: prf, credentialId: v.credential_id, rpId: 'x' });
  await assert.rejects(s.putVault(other), /different wallet/);
});

test('proposals: lamports math, caps, same-address refusal, unsigned', async () => {
  assert.equal(solToLamports('1.5'), 1_500_000_000n);
  assert.throws(() => solToLamports('1e3')); assert.throws(() => solToLamports('0.0000000001'));
  const connection = { getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 99 }) };
  const p = await buildTransferProposal({ from: A, to: B, amount: '0.25', cluster: 'devnet' }, { connection });
  assert.equal(p.signed, false); assert.equal(p.lamports, '250000000');
  const d = core.decodeTransfer(core.splitTransaction(core.b64.dec(p.transaction_base64)).message);
  assert.equal(d.from, A); assert.equal(d.to, B); assert.equal(d.lamports, 250000000n);
  await assert.rejects(buildTransferProposal({ from: A, to: B, amount: '5', cluster: 'devnet' }, { connection }), /capped/);
  await assert.rejects(buildTransferProposal({ from: A, to: A, amount: '0.1', cluster: 'devnet' }, { connection }), /same address/);
  const s = new WalletStore(); const rec = s.putProposal(p);
  assert.throws(() => s.recordProposalResult(rec.id, { status: 'submitted', signature: 'short' }), /bad signature/);
  s.recordProposalResult(rec.id, { status: 'rejected' });
  assert.throws(() => s.recordProposalResult(rec.id, { status: 'rejected' }), /already/);
});
