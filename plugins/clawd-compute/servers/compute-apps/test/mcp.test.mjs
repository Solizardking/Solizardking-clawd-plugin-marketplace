import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Keypair } from '@solana/web3.js';
import { createApp } from '../src/server.mjs';
import { WalletStore } from '../src/wallet-store.mjs';
import { browseLinks } from '../src/deeplinks.mjs';
import { _resetMarketplaceCache } from '../src/marketplace.mjs';

const ADDR = Keypair.generate().publicKey.toBase58();
const TO = Keypair.generate().publicKey.toBase58();
const fakeManifest = { name: 'percolator', owner: { name: 'cheshire' }, plugins: [{ name: 'clawd-compute', version: '0.3.5', description: 'Gateway', source: './plugins/clawd-compute' }, { name: 'musebook-chess', version: '0.1.0', description: 'Chess reads', source: './plugins/musebook-chess' }] };
const fetchStub = async (url, init) => {
  if (String(url).includes('marketplace.json')) return new Response(JSON.stringify(fakeManifest));
  if (String(url).includes('.mcp.json')) return new Response(JSON.stringify({ mcpServers: { 'clawd-compute': { type: 'http', url: 'https://mcp.clawdcompute.us/mcp' } } }));
  if (String(url).includes('api.beta.getpara.com/v1/wallets?')) { assert.equal(init.headers['X-API-Key'], 'sk_test_secret'); return new Response(JSON.stringify({ data: [{ id: 'w1', address: ADDR, type: 'SOLANA', status: 'ready' }], pagination: {} })); }
  if (String(url).includes('/balance')) return new Response(JSON.stringify({ balance: '1000000000' }));
  return new Response('{}', { status: 404 });
};
const connection = { getBalance: async () => 2_500_000_000, getLatestBlockhash: async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 }) };

async function boot(env = {}) {
  _resetMarketplaceCache();
  const store = new WalletStore();
  const app = createApp({ publicBaseUrl: 'https://mcp.clawdcompute.us', store, env: { PARA_API_KEY: 'pk_test', PARA_SECRET_KEY: 'sk_test_secret', ...env }, deps: { fetch: fetchStub, connection } });
  const srv = http.createServer(app); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const client = new Client({ name: 't', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  return { srv, client, store, base };
}

test('tools/list advertises tools and UI resource links', async () => {
  const { srv, client } = await boot();
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  for (const n of ['marketplace_list_plugins', 'marketplace_get_plugin', 'wallet_open', 'wallet_prepare_transfer', 'wallet_deeplinks', 'solana_pay_link', 'para_wallet_lookup']) assert.ok(names.includes(n), n);
  const wo = tools.find((t) => t.name === 'wallet_open');
  assert.equal(wo._meta.ui.resourceUri, 'ui://clawd-compute/wallet-card.html');
  assert.equal(tools.find((t) => t.name === 'wallet_pair_start')._meta.ui.visibility[0], 'app');
  // no tool can sign or broadcast
  assert.ok(!names.some((n) => /sign|send|broadcast|submit/.test(n)));
  await client.close(); srv.closeAllConnections(); srv.close();
});

test('card resources serve self-contained HTML with the bridge inlined', async () => {
  const { srv, client } = await boot();
  const { resources } = await client.listResources();
  assert.equal(resources.length, 3);
  for (const r of resources) {
    assert.equal(r.mimeType, 'text/html;profile=mcp-app');
    const out = await client.readResource({ uri: r.uri });
    const html = out.contents[0].text;
    assert.ok(html.includes('ui/initialize') && html.includes('2026-01-26'));
    assert.ok(!html.includes('/*BRIDGE*/') && !html.includes('/*CSS*/'));
    assert.ok(!/https?:\/\/(?!backpack|phantom|solflare)[a-z]/i.test(html.replace(/https:\/\/(backpack\.app|phantom\.app|solflare\.com)/g, '')), 'card must not load remote resources');
  }
  await client.close(); srv.closeAllConnections(); srv.close();
});

test('marketplace tools', async () => {
  const { srv, client } = await boot();
  const r = await client.callTool({ name: 'marketplace_list_plugins', arguments: { query: 'chess' } });
  assert.equal(r.structuredContent.plugins.length, 1); assert.match(r.content[0].text, /plugin install musebook-chess@percolator/);
  const g = await client.callTool({ name: 'marketplace_get_plugin', arguments: { name: 'clawd-compute' } });
  assert.equal(g.structuredContent.mcp_servers[0].url, 'https://mcp.clawdcompute.us/mcp');
  const miss = await client.callTool({ name: 'marketplace_get_plugin', arguments: { name: 'nope' } });
  assert.equal(miss.isError, true);
  await client.close(); srv.closeAllConnections(); srv.close();
});

test('wallet: open, pair via HTTP, unsigned proposal, result recording', async () => {
  const { srv, client, base } = await boot();
  const open = await client.callTool({ name: 'wallet_open', arguments: {} });
  assert.equal(open.structuredContent.providers.clawd_passkey.features[1], 'No seed phrase required at setup');
  assert.equal(open.structuredContent.providers.para.enabled, true);
  assert.ok(!JSON.stringify(open).includes('sk_test_secret'));
  const withAddr = await client.callTool({ name: 'wallet_open', arguments: { address: ADDR } });
  assert.equal(withAddr.structuredContent.balance.sol, 2.5);

  const ps = (await client.callTool({ name: 'wallet_pair_start', arguments: { intent: 'create' } })).structuredContent;
  assert.equal((await client.callTool({ name: 'wallet_pair_status', arguments: { pair_id: ps.pair_id } })).structuredContent.status, 'waiting');
  let r = await fetch(`${base}/wallet/pair/${ps.pair_id}`, { method: 'POST', body: JSON.stringify({ address: 'not-an-address' }) });
  assert.equal(r.status, 400);
  r = await fetch(`${base}/wallet/pair/${ps.pair_id}`, { method: 'POST', body: JSON.stringify({ address: ADDR, provider: 'clawd-passkey' }) });
  assert.equal(r.status, 200);
  assert.equal((await client.callTool({ name: 'wallet_pair_status', arguments: { pair_id: ps.pair_id } })).structuredContent.address, ADDR);

  const prep = await client.callTool({ name: 'wallet_prepare_transfer', arguments: { from: ADDR, to: TO, amount_sol: '0.1', cluster: 'devnet' } });
  assert.equal(prep.structuredContent.signed, false);
  const big = await client.callTool({ name: 'wallet_prepare_transfer', arguments: { from: ADDR, to: TO, amount_sol: '50', cluster: 'devnet' } });
  assert.equal(big.isError, true);
  const id = prep.structuredContent.proposal_id;
  const bad = await fetch(`${base}/wallet/proposal/${id}/result`, { method: 'POST', body: JSON.stringify({ status: 'submitted', signature: 'x' }) });
  assert.equal(bad.status, 400);
  const sig = '5'.repeat(88);
  const ok = await fetch(`${base}/wallet/proposal/${id}/result`, { method: 'POST', body: JSON.stringify({ status: 'submitted', signature: sig }) });
  assert.equal(ok.status, 200);
  assert.equal((await client.callTool({ name: 'wallet_proposal_status', arguments: { proposal_id: id } })).structuredContent.signature, sig);
  await client.close(); srv.closeAllConnections(); srv.close();
});

test('deep links + Solana Pay tools', async () => {
  assert.throws(() => browseLinks('http://evil.example/x', 'https://a.b'), /https/);
  const { srv, client } = await boot();
  const d = await client.callTool({ name: 'wallet_deeplinks', arguments: { action: 'send', to: TO, amount: '0.2' } });
  assert.match(d.structuredContent.open_in.phantom.url, /^https:\/\/phantom\.app\/ul\/browse\//);
  assert.ok(d.structuredContent.solana_pay.startsWith(`solana:${TO}`));
  const bad = await client.callTool({ name: 'wallet_deeplinks', arguments: { action: 'send' } });
  assert.equal(bad.isError, true);
  await client.close(); srv.closeAllConnections(); srv.close();
});

test('Para lookup uses the secret key server-side and never leaks it; off without a secret', async () => {
  const on = await boot();
  const r = await on.client.callTool({ name: 'para_wallet_lookup', arguments: { address: ADDR } });
  assert.equal(r.structuredContent.found, true);
  assert.ok(!JSON.stringify(r).includes('sk_test_secret'));
  const cfg = await (await fetch(`${on.base}/wallet/config`)).json();
  assert.equal(cfg.para.apiKey, 'pk_test'); assert.ok(!JSON.stringify(cfg).includes('sk_test_secret'));
  await on.client.close(); on.srv.closeAllConnections(); on.srv.close();
  const off = await boot({ PARA_SECRET_KEY: '' });
  const r2 = await off.client.callTool({ name: 'para_wallet_lookup', arguments: { address: ADDR } });
  assert.equal(r2.isError, true); assert.match(r2.content[0].text, /PARA_SECRET_KEY is not set/);
  await off.client.close(); off.srv.closeAllConnections(); off.srv.close();
});

test('wallet page: headers, CSP, healthz, vault PUT rejects plaintext', async () => {
  const { srv, client, base } = await boot();
  const page = await fetch(`${base}/wallet`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  const r = await fetch(`${base}/wallet/vault`, { method: 'PUT', body: JSON.stringify({ ows_version: 1, secretKey: 'x' }) });
  assert.equal(r.status, 400);
  assert.equal((await fetch(`${base}/mcp`)).status, 405);
  await client.close(); srv.closeAllConnections(); srv.close();
});
