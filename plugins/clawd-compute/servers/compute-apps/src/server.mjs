// HTTP entry: MCP (streamable HTTP, stateless) at /mcp, the Face ID wallet
// page at /wallet, and the small JSON API the page uses.
//
// Mount options:
//   - Standalone:   node src/server.mjs   (PORT, PUBLIC_BASE_URL)
//   - In the portal: import { createApp } and route /apps/mcp + /wallet* to it,
//     or proxy those paths from mcp.clawdcompute.us to this service.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createAppsServer } from './tools.mjs';
import { WalletStore } from './wallet-store.mjs';
import { isSolanaAddress } from './deeplinks.mjs';
import { paraPublicConfig } from './para.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(here, '../public');
const MAX_BODY = 16 * 1024;

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'publickey-credentials-get=(self), publickey-credentials-create=(self)',
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': isJson ? 'application/json' : 'text/plain; charset=utf-8', ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return undefined;
  try { return JSON.parse(raw); } catch { throw Object.assign(new Error('invalid JSON'), { status: 400 }); }
}

const STATIC = {
  '/wallet': ['wallet.html', 'text/html; charset=utf-8'],
  '/wallet/': ['wallet.html', 'text/html; charset=utf-8'],
  '/wallet/wallet.js': ['wallet.js', 'text/javascript; charset=utf-8'],
  '/wallet/wallet-core.js': ['wallet-core.js', 'text/javascript; charset=utf-8'],
  '/wallet/vendor/wallets.js': ['vendor/wallets.js', 'text/javascript; charset=utf-8'],
};

const WALLET_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  // RPC submit from the device, plus Para's APIs/portal when Para is used.
  "connect-src 'self' https://api.devnet.solana.com https://api.mainnet-beta.solana.com https://*.helius-rpc.com https://*.getpara.com wss://*.getpara.com",
  "frame-src https://*.getpara.com",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

export function createApp({ publicBaseUrl = process.env.PUBLIC_BASE_URL || 'https://mcp.clawdcompute.us', store = new WalletStore(), env = process.env, deps = {} } = {}) {
  const base = publicBaseUrl.replace(/\/$/, '');

  async function handleMcp(req, res) {
    // Stateless: a fresh server+transport per request.
    const server = createAppsServer({ store, publicBaseUrl: base, env, deps });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close(); server.close(); });
    await server.connect(transport);
    const body = req.method === 'POST' ? await readBody(req) : undefined;
    await transport.handleRequest(req, res, body);
  }

  return async function handler(req, res) {
    const url = new URL(req.url, base);
    const p = url.pathname;
    try {
      if (p === '/healthz') return send(res, 200, { ok: true, service: 'clawd-compute-apps' });

      if (p === '/mcp' || p === '/apps/mcp') {
        if (req.method === 'POST') return await handleMcp(req, res);
        return send(res, 405, { error: 'POST JSON-RPC to this endpoint (stateless streamable HTTP)' }, { allow: 'POST' });
      }

      if (req.method === 'GET' && STATIC[p]) {
        const [file, type] = STATIC[p];
        try {
          const buf = await readFile(path.join(PUBLIC_DIR, file));
          const extra = file.endsWith('.html') ? { 'content-security-policy': WALLET_CSP, 'cache-control': 'no-store' } : { 'cache-control': 'public, max-age=300' };
          return send(res, 200, buf, { 'content-type': type, ...extra });
        } catch {
          return send(res, 404, { error: file === 'vendor/wallets.js' ? 'wallet bundle not built (npm run build:wallets)' : 'not found' });
        }
      }

      if (p === '/wallet/config' && req.method === 'GET') {
        return send(res, 200, { base_url: base, para: paraPublicConfig(env), default_cluster: 'devnet' }, { 'cache-control': 'no-store' });
      }

      let m;
      if ((m = p.match(/^\/wallet\/pair\/([A-Za-z0-9_-]{16,64})$/))) {
        if (req.method === 'GET') {
          const pair = store.getPair(m[1]);
          return pair ? send(res, 200, { status: pair.status, intent: pair.intent }) : send(res, 404, { error: 'pairing expired' });
        }
        if (req.method === 'POST') {
          const body = await readBody(req) || {};
          if (!isSolanaAddress(body.address)) return send(res, 400, { error: 'address must be a Solana public key' });
          const provider = ['clawd-passkey', 'para', 'backpack'].includes(body.provider) ? body.provider : 'clawd-passkey';
          const pair = store.completePair(m[1], { address: body.address, provider });
          return send(res, 200, { status: pair.status });
        }
      }

      if ((m = p.match(/^\/wallet\/proposal\/([A-Za-z0-9_-]{16,64})(\/result)?$/))) {
        if (!m[2] && req.method === 'GET') {
          const pr = store.getProposal(m[1]);
          return pr ? send(res, 200, { id: pr.id, status: pr.status, signature: pr.signature, proposal: pr.proposal }) : send(res, 404, { error: 'proposal expired' });
        }
        if (m[2] && req.method === 'POST') {
          const body = await readBody(req) || {};
          const pr = store.recordProposalResult(m[1], body);
          return send(res, 200, { status: pr.status, signature: pr.signature });
        }
      }

      if (p === '/wallet/vault' && req.method === 'PUT') {
        const body = await readBody(req);
        const rec = await store.putVault(body);
        return send(res, 200, { stored: true, address: rec.accounts[0].address });
      }
      if ((m = p.match(/^\/wallet\/vault\/([A-Za-z0-9_-]{16,512})$/)) && req.method === 'GET') {
        const rec = await store.getVault(m[1]);
        return rec ? send(res, 200, rec, { 'cache-control': 'no-store' }) : send(res, 404, { error: 'no vault for this passkey' });
      }

      return send(res, 404, { error: 'not found' });
    } catch (e) {
      const status = e.status || (/expired|unknown|already|bad |must|different|contains|unsupported|need a|too large/.test(e.message) ? 400 : 500);
      if (status === 500) console.error('[compute-apps]', e);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : e.message });
    }
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8787);
  http.createServer(createApp()).listen(port, () => console.log(`clawd-compute-apps on :${port}`));
}
