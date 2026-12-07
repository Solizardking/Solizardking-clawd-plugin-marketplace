// Real-browser test: Face ID wallet page with a virtual authenticator that supports WebAuthn PRF.
// Run: node test/browser.e2e.mjs   (needs Chromium via playwright)
import http from 'node:http';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { Keypair, Connection } from '@solana/web3.js';
import { createApp } from '../src/server.mjs';
import { WalletStore } from '../src/wallet-store.mjs';
import { buildTransferProposal } from '../src/solana.mjs';

const store = new WalletStore();
const sent = [];
const PORT = 8789; const BASE = `http://localhost:${PORT}`;
const srv = http.createServer(createApp({ publicBaseUrl: BASE, store, env: {} })); await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
const ctx = await browser.newContext();
// Stub Solana JSON-RPC in the page: balance + sendTransaction.
await ctx.route('https://api.devnet.solana.com/**', async (route) => {
  const body = JSON.parse(route.request().postData() || '{}');
  let result;
  if (body.method === 'getBalance') result = { context: { slot: 1 }, value: 3_000_000_000 };
  else if (body.method === 'sendTransaction') { sent.push(body.params[0]); result = '5'.repeat(88); }
  await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) });
});
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE', m.text()); });

// 1) Pairing + create wallet with "Face ID"
const pair = store.startPair({ intent: 'create' });
await page.goto(`${BASE}/wallet?action=create&pair=${pair.id}`);
await page.click('#btn-create');
await page.waitForSelector('#v-done:not(.hidden)', { timeout: 15000 });
const paired = store.getPair(pair.id);
assert.equal(paired.status, 'paired');
const address = paired.address; console.log('created wallet', address);
const vaultKeys = [...store.vaults.keys()]; assert.equal(vaultKeys.length, 1, 'ciphertext vault backed up');
assert.ok(!JSON.stringify([...store.vaults.values()]).match(/secret|private|mnemonic/i), 'no plaintext key reached the server');

// 2) Fresh page load (no localStorage) => unlock via synced passkey + server ciphertext
await page.evaluate(() => localStorage.clear());
await page.goto(`${BASE}/wallet?action=unlock`);
await page.click('#btn-unlock');
await page.waitForSelector('#v-home:not(.hidden)', { timeout: 8000 }).catch(async (e) => { console.log('START-MSG:', await page.textContent('#start-msg')); throw e; });
assert.equal(await page.textContent('#addr'), address);
await page.waitForFunction(() => document.getElementById('bal').textContent.includes('3'));
console.log('unlock + balance OK:', await page.textContent('#bal'));

// 3) Prepared transfer -> review decoded terms -> approve -> signed tx submitted
const to = Keypair.generate().publicKey.toBase58();
const connection = { getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }) };
const proposal = await buildTransferProposal({ from: address, to, amount: '0.5', cluster: 'devnet' }, { connection });
const rec = store.putProposal(proposal);
await page.goto(`${BASE}/wallet?action=sign&proposal=${rec.id}&cluster=devnet`);
await page.waitForSelector('#terms dd');
const terms = await page.$$eval('#terms dd', (els) => els.map((e) => e.textContent));
assert.ok(terms.includes(to) && terms.includes('0.5 SOL'), `terms ${terms}`);
await page.click('#btn-approve');
await page.waitForSelector('#v-done:not(.hidden)', { timeout: 15000 });
assert.equal(sent.length, 1, 'one tx submitted');
assert.equal(store.getProposal(rec.id).status, 'submitted');
// the submitted tx must carry a valid signature from the wallet over the exact message
const { VersionedTransaction } = await import('@solana/web3.js');
const tx = VersionedTransaction.deserialize(Buffer.from(sent[0], 'base64'));
const { createPublicKey, verify } = await import('node:crypto');
const pub = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(tx.message.staticAccountKeys[0].toBytes())]), format: 'der', type: 'spki' });
assert.ok(verify(null, Buffer.from(tx.message.serialize()), pub, Buffer.from(tx.signatures[0])), 'ed25519 signature verifies');
assert.equal(tx.message.staticAccountKeys[0].toBase58(), address);
console.log('signed + submitted OK');

// 4) Tampered proposal is refused by the page (bytes != claimed terms)
const bad = store.putProposal({ ...proposal, to: Keypair.generate().publicKey.toBase58() });
await page.goto(`${BASE}/wallet?action=sign&proposal=${bad.id}&cluster=devnet`);
await page.waitForSelector('#sign-msg.err', { timeout: 8000 });
assert.match(await page.textContent('#sign-msg'), /do not match/);
assert.equal(await page.isDisabled('#btn-approve'), true);
console.log('tamper refusal OK');

await browser.close(); srv.closeAllConnections(); srv.close();
console.log('E2E PASS');
