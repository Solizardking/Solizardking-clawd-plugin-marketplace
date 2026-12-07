---
name: clawd-passkey-wallet
description: Use when the user wants to create or use a Clawd Solana wallet with Face ID, open wallet deep links, prepare a transfer for approval, or browse the Clawd plugin marketplace through the compute-apps MCP shelf.
---

# Clawd passkey wallet (compute-apps)

Tools: `wallet_open`, `wallet_deeplinks`, `wallet_prepare_transfer`, `wallet_balance`, `solana_pay_link`, `marketplace_list_plugins`, `marketplace_get_plugin`, `para_wallet_lookup`.

Rules:
- Wallet creation and approval happen on the person's device with Face ID / fingerprint. Never ask for or accept a seed phrase, private key, passkey material or password.
- `wallet_prepare_transfer` returns an UNSIGNED proposal and a review link. You cannot sign or send. State amount, recipient and network back to the person and let them approve on the wallet page.
- Default to devnet. Mainnet only when the person says so; call out that it moves real funds.
- A proposal is not a payment. Check `wallet_proposal_status` for the signature before saying it was sent.
- Do not give price predictions or trading advice.
