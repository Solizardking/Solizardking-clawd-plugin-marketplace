# compute-apps — Clawd Compute apps shelf

An MCP server (streamable HTTP, stateless) that adds to the Clawd Compute gateway:

- **Plugin marketplace tools** — `marketplace_list_plugins`, `marketplace_get_plugin` (live from GitHub, bundled copy as fallback).
- **Interactive cards** (MCP Apps, `text/html;profile=mcp-app`): `ui://clawd-compute/marketplace-card.html`, `wallet-card.html`, `deeplink-card.html`. Hosts that don't render MCP Apps get the same data as text.
- **A Solana wallet unlocked by Face ID / Touch ID** at `/wallet`:
  - Authenticate with Face ID or fingerprint
  - No seed phrase required at setup
  - Built-in wallet recovery
- **Deep links** — open the Clawd wallet page in Phantom, Backpack or Solflare's in-app browser; Solana Pay URLs.
- **Para** (email + passkey, MPC) as a second way in, with the server-side secret key used for read-only lookups.

## How the wallet works

```
iPhone passkey (Secure Enclave)  --WebAuthn PRF-->  32-byte secret (never leaves the page)
secret --HKDF-SHA256--> AES-256-GCM key
random Ed25519 seed --AES-GCM(aad = address)--> ciphertext  =  OWS-shaped vault JSON
```

- The Solana key pair is the Ed25519 key sealed under the passkey. A passkey itself is P-256 and cannot sign Solana transactions, so the passkey *unlocks* the Ed25519 key rather than being it.
- Setup creates the passkey and derives the key in one Face ID prompt. The vault ciphertext is stored on the device and on this server; the server cannot decrypt it (no PRF output, no key, no seed ever reach it, and `PUT /wallet/vault` rejects any plaintext key field).
- **Recovery:** the passkey syncs through iCloud Keychain, so a new iPhone on the same Apple ID can unlock the vault fetched from the server. A second passkey (other device or security key) can be added as an independent backup, and the encrypted vault can be downloaded as a file.
- **Signing:** the server only builds *unsigned* v0 System transfers (capped by `CLAWD_MAX_PROPOSAL_SOL`, default 1). The wallet page decodes the transaction **from its bytes**, refuses anything that isn't exactly one System transfer or that differs from the proposal, asks for Face ID, signs on the device and submits to RPC. No tool in this server signs or broadcasts.
- Devnet is the default cluster. Mainnet is selectable per request and always labelled "real funds" on the review screen.

OWS: the sealed key is the same Ed25519 key an OWS vault holds. `test/ows-interop.test.mjs` imports the seed into a real OWS vault (`@open-wallet-standard/core` 1.4.5) and checks the Solana address and the signature over the same transaction are identical. There is no page button that exports the seed to OWS, on purpose: that would put the raw key on screen. Moving a wallet into a local OWS vault needs a deliberate, owner-approved export step that isn't built.

## Run

```
npm install
npm run build:wallets      # optional: Para + Backpack bundle -> public/vendor/wallets.js
PUBLIC_BASE_URL=https://mcp.clawdcompute.us PORT=8787 npm start
npm test                   # unit + MCP client tests
node test/browser.e2e.mjs  # real-browser passkey flow (needs Chromium via playwright)
```

WebAuthn requires the wallet page to be served over HTTPS on the final hostname (or `localhost`). Passkeys are bound to that hostname: keep `PUBLIC_BASE_URL`'s host stable, because changing it orphans existing passkeys.

## Environment

| Variable | Where it goes | Notes |
|---|---|---|
| `PARA_API_KEY` | server env; sent to the browser | Publishable key (`BETA_…` / `PROD_…`). |
| `PARA_SECRET_KEY` | server env **only** | Partner secret (`sk_…`), sent as `X-API-Key` to Para REST. Never returned to callers or logged. |
| `PARA_ENV` | server env | `BETA` (default) or `PROD`. |
| `PUBLIC_BASE_URL` | server env | Public origin of this service. |
| `CLAWD_VAULT_DIR` | server env | Persist encrypted vault records as files (default: memory). |
| `CLAWD_MAX_PROPOSAL_SOL` | server env | Per-proposal cap, default `1`. |
| `SOLANA_DEVNET_RPC`, `SOLANA_MAINNET_RPC` | server env | RPC overrides. |

Set secrets through your host's secret store (Railway variables). Do not paste them into chat or commit them.

## Mounting on mcp.clawdcompute.us

This service answers `POST /mcp` (also `/apps/mcp`), `GET /wallet*` and `/healthz`. Either point a route for `/apps/mcp` and `/wallet*` at it from the gateway, or call `createApp()` from the portal process. The gateway source is not in this repo, so mounting is a deploy step for the owner.

## Not covered

- Para's browser SDK needs a real API key to exercise; the bundle builds, but the Para email/passkey flow was not run end to end here.
- Backpack in-app signing was not tested on a device.
- Reading an on-chain balance and sending use the public RPC from the browser; configure a private RPC and add it to the page CSP for production.
