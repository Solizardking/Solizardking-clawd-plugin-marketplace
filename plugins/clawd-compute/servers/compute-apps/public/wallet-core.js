// Clawd passkey wallet — pure crypto + Solana helpers.
// Runs in the browser and in Node 20+ (WebCrypto with Ed25519). No dependencies.
//
// Model:
//   passkey (Secure Enclave, Face ID)  --WebAuthn PRF-->  32-byte secret
//   secret --HKDF-SHA256(salt, info)-->  AES-256-GCM key
//   random 32-byte Ed25519 seed  --AES-GCM(key, iv, aad=address)-->  ciphertext
//   vault = OWS-shaped JSON { accounts:[solana address], crypto:{...ciphertext} }
// The seed only exists in page memory between Face ID and signing.

const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

export const PRF_INPUT_LABEL = 'clawd-ows-vault-v1/prf';
export const HKDF_INFO = 'clawd-ows-vault-v1/aes-256-gcm';
export const CAIP = {
  devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  'mainnet-beta': 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
};

// ---------- encodings ----------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function b58encode(bytes) {
  bytes = new Uint8Array(bytes);
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) { carry += digits[j] << 8; digits[j] = carry % 58; carry = (carry / 58) | 0; }
    while (carry) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => B58[d]).join('');
}
export function b58decode(str) {
  let zeros = 0; while (zeros < str.length && str[zeros] === '1') zeros++;
  const bytes = [];
  for (let i = zeros; i < str.length; i++) {
    const v = B58.indexOf(str[i]); if (v < 0) throw new Error('bad base58');
    let carry = v;
    for (let j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 0xff; carry >>= 8; }
    while (carry) { bytes.push(carry & 0xff); carry >>= 8; }
  }
  return new Uint8Array([...new Array(zeros).fill(0), ...bytes.reverse()]);
}
export const b64u = {
  enc: (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};
export const b64 = {
  enc: (b) => btoa(String.fromCharCode(...new Uint8Array(b))),
  dec: (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)),
};

export async function prfInput() {
  return new Uint8Array(await subtle.digest('SHA-256', enc.encode(PRF_INPUT_LABEL)));
}

// ---------- Ed25519 via WebCrypto ----------
const PKCS8_ED25519_PREFIX = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

export async function keyFromSeed(seed) {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const pkcs8 = new Uint8Array(48); pkcs8.set(PKCS8_ED25519_PREFIX); pkcs8.set(seed, 16);
  const privateKey = await subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign']);
  const jwk = await subtle.exportKey('jwk', privateKey);
  const publicKey = b64u.dec(jwk.x);
  return { privateKey, publicKey, address: b58encode(publicKey) };
}

export async function signBytes(privateKey, bytes) {
  return new Uint8Array(await subtle.sign({ name: 'Ed25519' }, privateKey, bytes));
}

// ---------- vault ----------
async function aesKey(prfSecret, hkdfSalt) {
  const ikm = await subtle.importKey('raw', prfSecret, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: enc.encode(HKDF_INFO) }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function sealSeed({ seed, prfSecret, credentialId, rpId, cluster = 'devnet', name = 'Clawd wallet' }) {
  const { address } = await keyFromSeed(seed);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(prfSecret, salt);
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(address) }, key, seed));
  return {
    ows_version: 1,
    id: crypto.randomUUID(),
    name,
    created_at: new Date().toISOString(),
    credential_id: credentialId,
    rp_id: rpId,
    accounts: [
      { chain_id: CAIP['mainnet-beta'], address, derivation: 'ed25519-raw-seed' },
      { chain_id: CAIP.devnet, address, derivation: 'ed25519-raw-seed' },
    ],
    preferred_cluster: cluster,
    crypto: {
      cipher: 'aes-256-gcm',
      kdf: 'webauthn-prf+hkdf-sha256',
      prf_input: PRF_INPUT_LABEL,
      hkdf_info: HKDF_INFO,
      salt: b64u.enc(salt),
      iv: b64u.enc(iv),
      ciphertext: b64u.enc(ct),
      aad: 'address',
    },
  };
}

export async function openVault(vault, prfSecret) {
  const c = vault.crypto;
  const address = vault.accounts[0].address;
  const key = await aesKey(prfSecret, b64u.dec(c.salt));
  let seed;
  try {
    seed = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(c.iv), additionalData: enc.encode(address) }, key, b64u.dec(c.ciphertext)));
  } catch {
    throw new Error('This passkey does not unlock this wallet.');
  }
  const k = await keyFromSeed(seed);
  seed.fill(0);
  if (k.address !== address) throw new Error('Vault address mismatch — refusing to use it.');
  return k;
}

// ---------- Solana v0 / legacy transfer decoding ----------
const SYSTEM_PROGRAM = '11111111111111111111111111111111';

function readCompactU16(buf, o) {
  let len = 0, size = 0;
  for (;;) {
    const b = buf[o + size]; len |= (b & 0x7f) << (7 * size); size++;
    if ((b & 0x80) === 0) break;
    if (size > 3) throw new Error('bad compact-u16');
  }
  return [len, size];
}

// Split a serialized transaction into its signature slots and message bytes.
export function splitTransaction(txBytes) {
  const [n, sz] = readCompactU16(txBytes, 0);
  const sigStart = sz;
  const msgStart = sz + n * 64;
  return { numSignatures: n, sigStart, message: txBytes.slice(msgStart), msgStart };
}

// Decode a message that must be exactly one System transfer. Anything else is refused.
export function decodeTransfer(message) {
  let o = 0;
  const versioned = (message[0] & 0x80) !== 0;
  if (versioned) { if ((message[0] & 0x7f) !== 0) throw new Error('unsupported message version'); o = 1; }
  const header = { required: message[o], roSigned: message[o + 1], roUnsigned: message[o + 2] }; o += 3;
  const [nKeys, s1] = readCompactU16(message, o); o += s1;
  const keys = [];
  for (let i = 0; i < nKeys; i++) { keys.push(b58encode(message.slice(o, o + 32))); o += 32; }
  const blockhash = b58encode(message.slice(o, o + 32)); o += 32;
  const [nIx, s2] = readCompactU16(message, o); o += s2;
  if (nIx !== 1) throw new Error(`expected 1 instruction, found ${nIx}`);
  const prog = keys[message[o]]; o += 1;
  const [nAcc, s3] = readCompactU16(message, o); o += s3;
  const acc = Array.from(message.slice(o, o + nAcc)).map((i) => keys[i]); o += nAcc;
  const [dLen, s4] = readCompactU16(message, o); o += s4;
  const data = message.slice(o, o + dLen); o += dLen;
  if (versioned) {
    const [nLookups] = readCompactU16(message, o);
    if (nLookups !== 0) throw new Error('address lookup tables are not allowed here');
  }
  if (prog !== SYSTEM_PROGRAM) throw new Error('not a System Program instruction');
  if (dLen !== 12 || new DataView(data.buffer, data.byteOffset).getUint32(0, true) !== 2) throw new Error('not a transfer');
  const lamports = new DataView(data.buffer, data.byteOffset).getBigUint64(4, true);
  if (header.required !== 1) throw new Error('transfer must have exactly one signer');
  return { feePayer: keys[0], from: acc[0], to: acc[1], lamports, blockhash };
}

export function lamportsToSol(l) {
  const s = BigInt(l).toString().padStart(10, '0');
  return `${s.slice(0, -9)}.${s.slice(-9)}`.replace(/\.?0+$/, '') || '0';
}

// Put a signature into slot 0 and return base64 of the full transaction.
export function attachSignature(txBytes, signature) {
  const { sigStart, numSignatures } = splitTransaction(txBytes);
  if (numSignatures !== 1) throw new Error('expected one signature slot');
  const out = new Uint8Array(txBytes); out.set(signature, sigStart);
  return out;
}
