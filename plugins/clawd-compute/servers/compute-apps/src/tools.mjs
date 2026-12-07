// MCP tools + MCP Apps (ui://) card resources for the Clawd Compute apps shelf.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadMarketplace, getPlugin } from './marketplace.mjs';
import { deepLinkBundle, isSolanaAddress, solanaPayUrl, browseLinks } from './deeplinks.mjs';
import { buildTransferProposal, getBalance, clusterOf } from './solana.mjs';
import { paraPublicConfig, paraFindWalletByAddress, paraWalletBalance } from './para.mjs';

export const UI_MIME = 'text/html;profile=mcp-app';
const here = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(here, '../ui');

export const CARDS = {
  marketplace: 'ui://clawd-compute/marketplace-card.html',
  wallet: 'ui://clawd-compute/wallet-card.html',
  deeplinks: 'ui://clawd-compute/deeplink-card.html',
};

function uiMeta(uri, { appOnly = false } = {}) {
  const ui = { resourceUri: uri };
  if (appOnly) ui.visibility = ['app'];
  // `ui/resourceUri` is the older flat key some hosts still read.
  return { ui, 'ui/resourceUri': uri };
}

function result(structured, text) {
  return { structuredContent: structured, content: [{ type: 'text', text: text || JSON.stringify(structured, null, 2) }] };
}

function fail(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const address = z.string().refine(isSolanaAddress, 'not a Solana address');
const cluster = z.enum(['devnet', 'mainnet-beta']).default('devnet');

export function createAppsServer({ store, publicBaseUrl, env = process.env, deps = {} }) {
  const server = new McpServer(
    { name: 'clawd-compute-apps', version: '0.1.0' },
    { instructions: 'Clawd Compute apps shelf: plugin marketplace, interactive cards and a Face ID passkey Solana wallet. The server never holds keys and never signs: wallets are created and transactions are approved on the person\'s device. Transfer tools return UNSIGNED proposals only.' },
  );
  const base = publicBaseUrl;

  // ---------- card resources ----------
  for (const [name, uri] of Object.entries(CARDS)) {
    server.registerResource(`${name}-card`, uri, {
      title: `Clawd ${name} card`,
      mimeType: UI_MIME,
      _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } },
    }, async () => {
      const [bridge, html0] = await Promise.all([readFile(path.join(UI_DIR, '_bridge.js'), 'utf8'), readFile(path.join(UI_DIR, uri.split('/').pop()), 'utf8')]);
      // Split the shared bridge into its CSS constant and script, and inline both.
      const cssMatch = bridge.match(/const BASE_CSS = `([\s\S]*?)`;/);
      const html = html0.replace('/*CSS*/', cssMatch ? cssMatch[1] : '').replace('/*BRIDGE*/', bridge);
      return { contents: [{ uri, mimeType: UI_MIME, text: html, _meta: { ui: { prefersBorder: true } } }] };
    });
  }

  // ---------- plugin marketplace ----------
  server.registerTool('marketplace_list_plugins', {
    title: 'Clawd plugin marketplace',
    description: 'List the plugins in the Clawd plugin marketplace (github.com/Solizardking/Solizardking-clawd-plugin-marketplace) with install commands. Renders an interactive card where hosts support MCP Apps.',
    inputSchema: { query: z.string().max(80).optional().describe('Filter by name or description') },
    annotations: READ,
    _meta: uiMeta(CARDS.marketplace),
  }, async ({ query }) => {
    const mk = await loadMarketplace({ fetchImpl: deps.fetch || fetch });
    const q = (query || '').toLowerCase();
    const plugins = q ? mk.plugins.filter((p) => `${p.name} ${p.description}`.toLowerCase().includes(q)) : mk.plugins;
    const text = [`${mk.marketplace} marketplace — ${plugins.length} plugin(s). Add it with: ${mk.add_command}`,
      ...plugins.map((p) => `• ${p.name} ${p.version || ''} — ${p.install}`)].join('\n');
    return result({ ...mk, plugins, query: query || null }, text);
  });

  server.registerTool('marketplace_get_plugin', {
    title: 'Clawd plugin details',
    description: 'One plugin from the Clawd marketplace: version, description, install command and the MCP servers it registers.',
    inputSchema: { name: z.string().min(1).max(80) },
    annotations: READ,
  }, async ({ name }) => {
    const p = await getPlugin(name, { fetchImpl: deps.fetch || fetch });
    if (!p) return fail(`No plugin named ${name} in the marketplace.`);
    return result(p, `${p.name} ${p.version}\n${p.description}\n\n${p.add_command}\n${p.install}\nMCP servers: ${p.mcp_servers.map((s) => s.url || s.id).join(', ') || 'none'}`);
  });

  // ---------- wallet ----------
  server.registerTool('wallet_open', {
    title: 'Clawd passkey wallet',
    description: 'Open the Clawd wallet card: create a Solana wallet with Face ID or Touch ID (no seed phrase at setup, recovery through the synced passkey), continue with Para, or use Backpack. If an address is given, shows its balance with send and receive. Keys stay on the person\'s device.',
    inputSchema: { address: address.optional(), cluster },
    annotations: READ,
    _meta: uiMeta(CARDS.wallet),
  }, async ({ address: addr, cluster: cl }) => {
    const c = clusterOf(cl);
    const state = {
      base_url: base,
      cluster: c.name,
      address: addr || null,
      providers: {
        clawd_passkey: { enabled: true, label: 'Face ID / Touch ID', features: ['Authenticate with Face ID or fingerprint', 'No seed phrase required at setup', 'Built-in wallet recovery'] },
        para: paraPublicConfig(env).enabled ? { enabled: true, label: 'Continue with Para', env: paraPublicConfig(env).env } : { enabled: false, reason: 'PARA_API_KEY not set' },
        backpack: { enabled: true, label: 'Open in Backpack', link: browseLinks(`${base}/wallet?action=create&provider=backpack`, base).backpack.url },
      },
      balance: null,
    };
    if (addr) {
      try { state.balance = await getBalance(addr, c.name, deps); } catch (e) { state.balance_error = e.message; }
    }
    const text = addr
      ? `Clawd wallet ${addr} on ${c.name}${state.balance ? `: ${state.balance.sol} SOL` : ''}. Open ${base}/wallet to send or receive.`
      : `Create a Clawd wallet with Face ID at ${base}/wallet?action=create — no seed phrase, keys stay on your device.`;
    return result(state, text);
  });

  server.registerTool('wallet_pair_start', {
    title: 'Start wallet pairing',
    description: 'Start a pairing session so the wallet card can learn the address created on the wallet page. Returns the link to open. Used by the wallet card.',
    inputSchema: { intent: z.enum(['create', 'unlock']).default('create'), cluster },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: uiMeta(CARDS.wallet, { appOnly: true }),
  }, async ({ intent, cluster: cl }) => {
    const p = store.startPair({ intent });
    const links = deepLinkBundle(base, { action: intent, pair: p.id, cluster: cl });
    return result({ pair_id: p.id, expires_in_s: 600, links }, `Open ${links.clawd} and approve with Face ID.`);
  });

  server.registerTool('wallet_pair_status', {
    title: 'Wallet pairing status',
    description: 'Poll a pairing session. Returns the public address once the wallet page finishes.',
    inputSchema: { pair_id: z.string().min(16).max(64) },
    annotations: READ,
    _meta: uiMeta(CARDS.wallet, { appOnly: true }),
  }, async ({ pair_id }) => {
    const p = store.getPair(pair_id);
    if (!p) return fail('Pairing expired or unknown. Start again.');
    return result({ pair_id, status: p.status, address: p.address, provider: p.provider });
  });

  server.registerTool('wallet_balance', {
    title: 'Solana balance',
    description: 'SOL balance for an address on devnet or mainnet-beta.',
    inputSchema: { address, cluster },
    annotations: READ,
  }, async ({ address: addr, cluster: cl }) => {
    try {
      const b = await getBalance(addr, cl, deps);
      return result(b, `${addr}: ${b.sol} SOL on ${b.cluster}`);
    } catch (e) { return fail(`Balance read failed: ${e.message}`); }
  });

  server.registerTool('wallet_prepare_transfer', {
    title: 'Prepare a SOL transfer (unsigned)',
    description: 'Draft an UNSIGNED SOL transfer and return a link to review it on the wallet page, where the person approves with Face ID and their device signs and submits. Capped per proposal (CLAWD_MAX_PROPOSAL_SOL, default 1 SOL). Never signs or broadcasts.',
    inputSchema: { from: address, to: address, amount_sol: z.string().max(24), cluster },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    _meta: uiMeta(CARDS.wallet),
  }, async ({ from, to, amount_sol, cluster: cl }) => {
    try {
      const proposal = await buildTransferProposal({ from, to, amount: amount_sol, cluster: cl }, deps);
      const rec = store.putProposal(proposal);
      const review = `${base}/wallet?action=sign&proposal=${rec.id}&cluster=${proposal.cluster}`;
      const out = { proposal_id: rec.id, review_url: review, open_in: browseLinks(review, base), ...proposal };
      return result(out, `Unsigned: send ${amount_sol} SOL from ${from} to ${to} on ${proposal.cluster}. Review and approve with Face ID: ${review}`);
    } catch (e) { return fail(`Could not prepare transfer: ${e.message}`); }
  });

  server.registerTool('wallet_proposal_status', {
    title: 'Transfer proposal status',
    description: 'Whether a prepared transfer was approved and submitted from the wallet page, with its signature.',
    inputSchema: { proposal_id: z.string().min(16).max(64) },
    annotations: READ,
    _meta: uiMeta(CARDS.wallet, { appOnly: true }),
  }, async ({ proposal_id }) => {
    const p = store.getProposal(proposal_id);
    if (!p) return fail('Proposal expired or unknown.');
    return result({ proposal_id, status: p.status, signature: p.signature, cluster: p.proposal.cluster });
  });

  // ---------- deep links ----------
  server.registerTool('wallet_deeplinks', {
    title: 'Wallet deep links',
    description: 'Interactive deep links: open the Clawd wallet page (create, unlock, send, receive) inside Phantom, Backpack or Solflare\'s in-app browser, plus a Solana Pay request URL. Links only open; the person approves in their wallet.',
    inputSchema: {
      action: z.enum(['create', 'unlock', 'send', 'receive']).default('create'),
      to: address.optional().describe('Recipient for send'),
      address: address.optional().describe('Your address, for receive'),
      amount: z.string().max(24).optional(),
      message: z.string().max(140).optional(),
      cluster,
    },
    annotations: READ,
    _meta: uiMeta(CARDS.deeplinks),
  }, async (args) => {
    try {
      if (args.action === 'send' && !args.to) return fail('send needs a recipient (to).');
      const bundle = deepLinkBundle(base, args);
      return result({ action: args.action, cluster: args.cluster, ...bundle }, [`Clawd: ${bundle.clawd}`,
        ...Object.values(bundle.open_in).map((l) => `${l.wallet}: ${l.url}`),
        bundle.solana_pay ? `Solana Pay: ${bundle.solana_pay}` : ''].filter(Boolean).join('\n'));
    } catch (e) { return fail(e.message); }
  });

  server.registerTool('solana_pay_link', {
    title: 'Solana Pay request',
    description: 'Build a Solana Pay transfer-request URL (solana:...) for a recipient, optional amount and SPL token mint.',
    inputSchema: { recipient: address, amount: z.string().max(24).optional(), spl_token: address.optional(), label: z.string().max(64).optional(), message: z.string().max(140).optional() },
    annotations: READ,
  }, async ({ recipient, amount, spl_token, label, message }) => {
    try {
      const url = solanaPayUrl({ recipient, amount, splToken: spl_token, label, message });
      return result({ url }, url);
    } catch (e) { return fail(e.message); }
  });

  // ---------- Para (server reads with the secret key) ----------
  server.registerTool('para_wallet_lookup', {
    title: 'Para wallet lookup',
    description: 'Look up a Para Solana wallet by address and read its balance, using the server\'s Para secret key. Read-only: this server does not create, sign or transfer with Para server wallets.',
    inputSchema: { address },
    annotations: READ,
  }, async ({ address: addr }) => {
    try {
      const w = await paraFindWalletByAddress(addr, { env, fetchImpl: deps.fetch || fetch });
      if (!w) return result({ found: false, address: addr }, `No Para wallet with address ${addr} in this project.`);
      let balance = null;
      try { balance = await paraWalletBalance(w.id, { env, fetchImpl: deps.fetch || fetch }); } catch (e) { balance = { error: e.message }; }
      return result({ found: true, wallet: w, balance });
    } catch (e) {
      return fail(e.code === 'PARA_NOT_CONFIGURED' ? 'Para server reads are off: PARA_SECRET_KEY is not set on this server.' : `Para lookup failed: ${e.message}`);
    }
  });

  return server;
}
