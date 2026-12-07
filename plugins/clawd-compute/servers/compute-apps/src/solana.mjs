// Solana reads and UNSIGNED transfer proposals.
// The server builds a v0 message; the wallet page shows the decoded terms,
// asks for Face ID, signs on the device and submits. Nothing here signs.

import {
  Connection, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, LAMPORTS_PER_SOL,
} from '@solana/web3.js';

export const CLUSTERS = {
  devnet: { rpc: process.env.SOLANA_DEVNET_RPC || 'https://api.devnet.solana.com', caip: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' },
  'mainnet-beta': { rpc: process.env.SOLANA_MAINNET_RPC || 'https://api.mainnet-beta.solana.com', caip: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' },
};

// Hard cap on what a proposal may move, so a bad prompt can't draft a large send.
export const MAX_PROPOSAL_SOL = Number(process.env.CLAWD_MAX_PROPOSAL_SOL || '1');

export function clusterOf(name) {
  const c = CLUSTERS[name === 'mainnet-beta' || name === 'mainnet' ? 'mainnet-beta' : 'devnet'];
  return { name: name === 'mainnet-beta' || name === 'mainnet' ? 'mainnet-beta' : 'devnet', ...c };
}

export function solToLamports(amount) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,9})?$/.test(s)) throw new Error('amount must be a decimal SOL value with at most 9 places');
  const [whole, frac = ''] = s.split('.');
  const lamports = BigInt(whole) * 1_000_000_000n + BigInt((frac + '000000000').slice(0, 9));
  if (lamports <= 0n) throw new Error('amount must be greater than zero');
  return lamports;
}

export async function getBalance(address, clusterName, { connection } = {}) {
  const c = clusterOf(clusterName);
  const conn = connection || new Connection(c.rpc, 'confirmed');
  const lamports = await conn.getBalance(new PublicKey(address));
  return { address, cluster: c.name, lamports, sol: lamports / LAMPORTS_PER_SOL };
}

export async function buildTransferProposal({ from, to, amount, cluster }, { connection } = {}) {
  const c = clusterOf(cluster);
  const lamports = solToLamports(amount);
  if (lamports > BigInt(Math.round(MAX_PROPOSAL_SOL * 1e9))) {
    throw new Error(`proposals are capped at ${MAX_PROPOSAL_SOL} SOL (CLAWD_MAX_PROPOSAL_SOL)`);
  }
  const fromKey = new PublicKey(from);
  const toKey = new PublicKey(to);
  if (fromKey.equals(toKey)) throw new Error('from and to are the same address');
  const conn = connection || new Connection(c.rpc, 'confirmed');
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash('confirmed');
  const msg = new TransactionMessage({
    payerKey: fromKey,
    recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: fromKey, toPubkey: toKey, lamports })],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  return {
    kind: 'unsigned-transfer-proposal',
    cluster: c.name,
    chain_id: c.caip,
    from, to,
    amount_sol: String(amount),
    lamports: lamports.toString(),
    recent_blockhash: blockhash,
    last_valid_block_height: lastValidBlockHeight,
    transaction_base64: Buffer.from(tx.serialize()).toString('base64'),
    signed: false,
    note: 'Unsigned. Review on the wallet page and approve with Face ID; the page signs on your device and submits.',
  };
}
