// Para (getpara.com) integration.
//
// Two keys, two places:
//   PARA_API_KEY     publishable key. Sent to the browser so the wallet page can
//                    run Para's Web SDK (email/phone + passkey auth, MPC wallet
//                    where the user's device holds a key share).
//   PARA_SECRET_KEY  partner secret key (sk_...). Server-side only, sent as the
//                    X-API-Key header to Para's REST API. Never returned to a
//                    caller, never logged.
//   PARA_ENV         BETA (default) or PROD.
//
// This server uses the secret key for READS only: look up a Para wallet by
// address and read its balance. Para REST can also create server-owned wallets
// and sign/transfer from the backend; those are deliberately not wired here,
// because server-side signing is off for this stack unless the owner approves
// that exact scope.

const BASES = { BETA: 'https://api.beta.getpara.com', PROD: 'https://api.getpara.com' };

export function paraConfig(env = process.env) {
  const envName = String(env.PARA_ENV || 'BETA').toUpperCase() === 'PROD' ? 'PROD' : 'BETA';
  return {
    env: envName,
    base: BASES[envName],
    publishableKey: env.PARA_API_KEY || null,
    hasSecret: Boolean(env.PARA_SECRET_KEY),
    secret: env.PARA_SECRET_KEY || null,
  };
}

// What the browser and the cards may see.
export function paraPublicConfig(env = process.env) {
  const c = paraConfig(env);
  return { enabled: Boolean(c.publishableKey), env: c.env, apiKey: c.publishableKey, server_reads: c.hasSecret };
}

async function paraGet(pathAndQuery, { env = process.env, fetchImpl = fetch } = {}) {
  const c = paraConfig(env);
  if (!c.secret) {
    const err = new Error('PARA_SECRET_KEY is not set on the server');
    err.code = 'PARA_NOT_CONFIGURED';
    throw err;
  }
  const res = await fetchImpl(`${c.base}${pathAndQuery}`, {
    headers: { 'X-API-Key': c.secret, accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const err = new Error(`Para ${res.status}: ${body?.message || body?.code || 'request failed'}`);
    err.code = body?.code || `HTTP_${res.status}`;
    throw err;
  }
  return body;
}

export async function paraFindWalletByAddress(address, opts) {
  const q = new URLSearchParams({ type: 'SOLANA', address, limit: '1' });
  const body = await paraGet(`/v1/wallets?${q}`, opts);
  const w = (body.data || body.wallets || body.items || [])[0] || null;
  if (!w) return null;
  return { id: w.id || w.walletId, address: w.address, type: w.type, status: w.status, scheme: w.scheme || null };
}

export async function paraWalletBalance(walletId, opts = {}) {
  const c = paraConfig(opts.env);
  const network = opts.network || (c.env === 'BETA' ? 'SOLANA_DEVNET' : 'SOLANA');
  return paraGet(`/v1/wallets/${encodeURIComponent(walletId)}/balance?network=${network}`, opts);
}
