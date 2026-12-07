// Wallet deep links for Clawd Compute cards.
//
// Every link here only OPENS something (a wallet's in-app browser, a Solana Pay
// request, the Clawd wallet page). Nothing here signs: the person reviews and
// approves inside their own wallet. Formats follow each wallet's public docs:
//   Phantom   https://phantom.app/ul/browse/<url>?ref=<ref>
//   Backpack  https://backpack.app/ul/browse/<url>?ref=<ref>
//   Solflare  https://solflare.com/ul/v1/browse/<url>?ref=<ref>
//   Solana Pay solana:<recipient>?amount=&spl-token=&reference=&label=&message=&memo=

import { PublicKey } from '@solana/web3.js';

export const WALLET_BROWSE = {
  phantom: { name: 'Phantom', base: 'https://phantom.app/ul/browse/' },
  backpack: { name: 'Backpack', base: 'https://backpack.app/ul/browse/' },
  solflare: { name: 'Solflare', base: 'https://solflare.com/ul/v1/browse/' },
};

export function isSolanaAddress(value) {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  try {
    // Any valid 32-byte base58 key; PDAs (off-curve) are valid recipients too.
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

function assertHttps(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`not a URL: ${url}`); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(loopback && u.protocol === 'http:')) throw new Error('deep links only open https pages');
  return u.toString();
}

export function browseLinks(targetUrl, ref) {
  const target = assertHttps(targetUrl);
  const refUrl = assertHttps(ref || new URL(target).origin);
  const out = {};
  for (const [id, w] of Object.entries(WALLET_BROWSE)) {
    out[id] = { wallet: w.name, url: `${w.base}${encodeURIComponent(target)}?ref=${encodeURIComponent(refUrl)}` };
  }
  return out;
}

// Decimal amount check that never goes through float math for validation.
function cleanAmount(amount) {
  if (amount === undefined || amount === null || amount === '') return undefined;
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,9})?$/.test(s)) throw new Error('amount must be a positive decimal with at most 9 places');
  if (/^0+(\.0+)?$/.test(s)) throw new Error('amount must be greater than zero');
  return s;
}

export function solanaPayUrl({ recipient, amount, splToken, reference, label, message, memo }) {
  if (!isSolanaAddress(recipient)) throw new Error('recipient is not a Solana address');
  const params = new URLSearchParams();
  const amt = cleanAmount(amount);
  if (amt) params.set('amount', amt);
  if (splToken) {
    if (!isSolanaAddress(splToken)) throw new Error('spl-token is not a mint address');
    params.set('spl-token', splToken);
  }
  if (reference) {
    if (!isSolanaAddress(reference)) throw new Error('reference is not a public key');
    params.set('reference', reference);
  }
  if (label) params.set('label', String(label).slice(0, 64));
  if (message) params.set('message', String(message).slice(0, 140));
  if (memo) params.set('memo', String(memo).slice(0, 120));
  const q = params.toString();
  return `solana:${recipient}${q ? `?${q}` : ''}`;
}

// The Clawd wallet page deep links. `action` is one of create | unlock | send | receive.
export function clawdWalletLink(baseUrl, { action = 'create', pair, to, amount, cluster } = {}) {
  const u = new URL('/wallet', assertHttps(baseUrl));
  u.searchParams.set('action', action);
  if (pair) u.searchParams.set('pair', pair);
  if (to) {
    if (!isSolanaAddress(to)) throw new Error('to is not a Solana address');
    u.searchParams.set('to', to);
  }
  const amt = cleanAmount(amount);
  if (amt) u.searchParams.set('amount', amt);
  if (cluster) u.searchParams.set('cluster', cluster === 'mainnet-beta' ? 'mainnet-beta' : 'devnet');
  return u.toString();
}

// Bundle: everything a card needs to show for one intent.
export function deepLinkBundle(baseUrl, intent) {
  const walletUrl = clawdWalletLink(baseUrl, intent);
  const bundle = {
    clawd: walletUrl,
    open_in: browseLinks(walletUrl, baseUrl),
  };
  if (intent.action === 'send' && intent.to) {
    bundle.solana_pay = solanaPayUrl({ recipient: intent.to, amount: intent.amount, label: 'Clawd Compute', message: intent.message });
  }
  if (intent.action === 'receive' && intent.address) {
    bundle.solana_pay = solanaPayUrl({ recipient: intent.address, amount: intent.amount, label: 'Clawd wallet' });
  }
  return bundle;
}
