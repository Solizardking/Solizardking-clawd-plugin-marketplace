// Plugin marketplace reads: the live marketplace.json from GitHub, with the
// copy bundled next to this server as a fallback when GitHub is unreachable.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const MARKETPLACE_REPO = 'Solizardking/Solizardking-clawd-plugin-marketplace';
const RAW = `https://raw.githubusercontent.com/${MARKETPLACE_REPO}/main`;
const here = path.dirname(fileURLToPath(import.meta.url));
// servers/compute-apps/src -> repo root
const LOCAL_ROOT = path.resolve(here, '../../../../..');

let cache = { at: 0, data: null };
const TTL_MS = 5 * 60 * 1000;

async function fetchJson(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function readLocal(rel) {
  return JSON.parse(await readFile(path.join(LOCAL_ROOT, rel), 'utf8'));
}

export async function loadMarketplace({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (cache.data && now - cache.at < TTL_MS) return cache.data;
  let manifest; let source;
  try {
    manifest = await fetchJson(`${RAW}/.claude-plugin/marketplace.json`, fetchImpl);
    source = 'github';
  } catch {
    manifest = await readLocal('.claude-plugin/marketplace.json');
    source = 'bundled';
  }
  const plugins = (manifest.plugins || []).map((p) => ({
    name: p.name,
    version: p.version || null,
    description: p.description || '',
    source: p.source,
    category: p.category || null,
    install: `/plugin install ${p.name}@${manifest.name}`,
  }));
  const data = {
    marketplace: manifest.name,
    owner: manifest.owner?.name || null,
    repo: `https://github.com/${MARKETPLACE_REPO}`,
    add_command: `/plugin marketplace add ${MARKETPLACE_REPO}`,
    showcase: 'https://plugin.musebook.trade',
    source,
    plugins,
  };
  cache = { at: now, data };
  return data;
}

export async function getPlugin(name, opts = {}) {
  const mk = await loadMarketplace(opts);
  const p = mk.plugins.find((x) => x.name === name);
  if (!p) return null;
  const fetchImpl = opts.fetchImpl || fetch;
  const rel = String(p.source || '').replace(/^\.\//, '');
  let mcp = null;
  try {
    mcp = await fetchJson(`${RAW}/${rel}/.mcp.json`, fetchImpl);
  } catch {
    try { mcp = await readLocal(`${rel}/.mcp.json`); } catch { mcp = null; }
  }
  const servers = Object.entries(mcp?.mcpServers || {}).map(([id, s]) => ({ id, type: s.type || 'stdio', url: s.url || null }));
  return {
    ...p,
    marketplace: mk.marketplace,
    add_command: mk.add_command,
    repo_path: `${mk.repo}/tree/main/${rel}`,
    mcp_servers: servers,
  };
}

export function _resetMarketplaceCache() { cache = { at: 0, data: null }; }
