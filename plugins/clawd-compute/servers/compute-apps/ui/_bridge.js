// Minimal MCP Apps (SEP-1865) view bridge: JSON-RPC over postMessage to the host.
const Bridge = (() => {
  let id = 0; const pending = new Map(); const handlers = {};
  const post = (m) => window.parent.postMessage({ jsonrpc: '2.0', ...m }, '*');
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent) return;
    const m = e.data; if (!m || m.jsonrpc !== '2.0') return;
    if (m.id !== undefined && !m.method) { const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message || 'error')) : p.ok(m.result); } return; }
    if (m.method && handlers[m.method]) handlers[m.method](m.params);
    if (m.method && m.id !== undefined) post({ id: m.id, result: {} }); // ack host requests (e.g. teardown)
  });
  const request = (method, params) => new Promise((ok, rej) => { const i = ++id; pending.set(i, { ok, rej }); post({ id: i, method, params }); setTimeout(() => { if (pending.delete(i)) rej(new Error('host timeout')); }, 30000); });
  const notify = (method, params) => post({ method, params });
  const on = (method, fn) => { handlers[method] = fn; };
  async function init(name) {
    const r = await request('ui/initialize', { appInfo: { name, version: '0.1.0' }, appCapabilities: {}, protocolVersion: '2026-01-26' });
    notify('ui/notifications/initialized', {});
    return r;
  }
  const callTool = (name, args) => request('tools/call', { name, arguments: args || {} });
  const openLink = (url) => request('ui/open-link', { url }).catch(() => { window.open(url, '_blank', 'noopener'); });
  const size = () => notify('ui/notifications/size-changed', { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
  new ResizeObserver(size).observe(document.documentElement);
  return { init, on, callTool, openLink, notify, size };
})();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const BASE_CSS = `:root{color-scheme:light dark;--bg:var(--color-background-primary,#fff);--fg:var(--color-text-primary,#15151d);--dim:var(--color-text-secondary,#6b6b80);--line:var(--color-border-primary,#e3e3ea);--claw:#ff5a3c;--ok:#1aa66b}@media(prefers-color-scheme:dark){:root{--bg:var(--color-background-primary,#15151d);--fg:var(--color-text-primary,#f2f2f5);--dim:var(--color-text-secondary,#9a9aae);--line:var(--color-border-primary,#2a2a38)}}*{box-sizing:border-box}body{margin:0;padding:14px;background:transparent;color:var(--fg);font:14px/1.45 system-ui,-apple-system,sans-serif}button,a.btn{display:inline-block;border:1px solid var(--line);background:transparent;color:var(--fg);border-radius:10px;padding:9px 12px;font:600 13px/1 inherit;cursor:pointer;text-decoration:none}button.primary,a.btn.primary{background:linear-gradient(135deg,#ff5a3c,#ff8a3c);border:0;color:#fff}.dim{color:var(--dim)}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}code,.mono{font:12px ui-monospace,Menlo,monospace;word-break:break-all}.card{border:1px solid var(--line);border-radius:14px;padding:12px;margin:8px 0}h3{margin:0 0 4px;font-size:15px}`;
