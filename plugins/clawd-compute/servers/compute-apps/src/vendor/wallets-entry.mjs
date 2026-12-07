// Browser bundle for the optional wallet providers (Para, Backpack).
// Built into public/vendor/wallets.js by `npm run build:wallets`.
// The Face ID passkey wallet does not need this file.
import { ParaWeb, Environment } from '@getpara/web-sdk';
import { ParaSolanaWeb3Signer } from '@getpara/solana-web3.js-v1-integration';
import { Connection, VersionedTransaction } from '@solana/web3.js';

let para = null;
function b64ToBytes(b64) { return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)); }
function bytesToB64(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); }

function initPara(cfg) {
  if (!cfg?.enabled || !cfg.apiKey) throw new Error('Para is not configured on this server.');
  if (!para) para = new ParaWeb(cfg.env === 'PROD' ? Environment.PROD : Environment.BETA, cfg.apiKey);
  return para;
}

// Step 1: email -> either a code step ('verify') or a passkey step ('login').
async function paraStart(email) {
  const r = await para.signUpOrLogIn({ auth: { email } });
  return r;
}
// Step 2: code -> passkey step (signup/login) or already done.
async function paraVerify(code) {
  return para.verifyNewAccount({ verificationCode: code });
}
// Step 3: open Para's passkey window, wait for it, make sure a Solana wallet exists, return its address.
async function paraFinish(flow) {
  if (flow?.stage === 'signup' || flow?.stage === 'login') {
    const url = flow.passkeyUrl || flow.passkeyFullUrl;
    if (!url) throw new Error('Para did not offer a passkey step for this account.');
    const popup = window.open(url, 'para-passkey', 'popup,width=480,height=720');
    if (!popup) throw new Error('Allow pop-ups for this page, then tap again.');
    if (flow.stage === 'signup') {
      await para.waitForSignup({ popupWindow: popup });
      await para.waitForWalletCreation({});
    } else {
      const r = await para.waitForLogin({ popupWindow: popup });
      if (r?.needsWallet) { await para.createWallet({ type: 'SOLANA' }); }
    }
  }
  let wallets = para.getWalletsByType('SOLANA');
  if (!wallets?.length) { await para.createWallet({ type: 'SOLANA' }); wallets = para.getWalletsByType('SOLANA'); }
  const addr = wallets?.[0]?.address;
  if (!addr) throw new Error('Para did not return a Solana address.');
  return addr;
}

async function signWith(provider, txBase64, rpcUrl) {
  const tx = VersionedTransaction.deserialize(b64ToBytes(txBase64));
  if (provider === 'para') {
    const signer = new ParaSolanaWeb3Signer(para, new Connection(rpcUrl, 'confirmed'));
    const signed = await signer.signVersionedTransaction(tx);
    return bytesToB64(signed.serialize());
  }
  if (provider === 'backpack') {
    const bp = window.backpack?.solana || window.backpack;
    const signed = await bp.signTransaction(tx);
    return bytesToB64(signed.serialize());
  }
  throw new Error(`unknown provider ${provider}`);
}

async function backpackConnect() {
  const bp = window.backpack?.solana || window.backpack;
  if (!bp) throw new Error('Backpack was not found in this browser.');
  const r = await bp.connect();
  const pk = r?.publicKey || bp.publicKey;
  return pk.toString();
}

window.ClawdWallets = { initPara, paraStart, paraVerify, paraFinish, signWith, backpackConnect };
