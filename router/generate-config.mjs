// generate router.json from registry shell units + preview-host labels.
// upstream host override: ROUTER_UPSTREAM_HOST (default 127.0.0.1, the
// one-box end state; wave-1 proof on ec2 may point at cloudzy origins).
import fs from 'node:fs';
const reg = JSON.parse(fs.readFileSync(new URL('../registry.json', import.meta.url), 'utf8')).projects;
const upHost = process.env.ROUTER_UPSTREAM_HOST || '127.0.0.1';
const rewrite = (u) => { const x = new URL(u); x.hostname = upHost; return x.href; };
const tenants = [];
for (const key of ['blog-shell','aohell-shell','tunes-shell']) {
  const p = reg[key], e = p.service.unit.environment;
  tenants.push({ kind:'shell', host:p.canonical_host, slug:e.SHELL_SLUG,
    prod:rewrite(e.SHELL_PROD), preview:rewrite(e.SHELL_PREVIEW),
    token_file:e.SHELL_TOKEN_FILE, badge_cookie:e.SHELL_BADGE_COOKIE||null,
    expire_cookie:e.SHELL_EXPIRE_COOKIE||null, badge_inject:e.SHELL_BADGE_INJECT==='1',
    no_store:e.SHELL_NO_STORE==='1',
    always_prod_prefixes:(e.SHELL_ALWAYS_PROD_PREFIXES||'').split(',').filter(Boolean) });
}
tenants.push({ kind:'proxy', host:'suno-explorer.preview.casuconsulto.click', upstream:'http://127.0.0.1:8032' });
const py = fs.readFileSync(new URL('../../preview-host/preview_host.py', import.meta.url), 'utf8');
const labels = {};
for (const m of py.matchAll(/^\s+"([\w-]+)":\s+"(https:[^"]+)"/gm)) labels[m[1]] = m[2];
const cfg = { preview_root: process.env.ROUTER_PREVIEW_ROOT || '/srv/preview',
  token_file:'/home/ubuntu/host-router/.deploy-token', preview_labels:labels, tenants,
  // wave 2 lazy tenant hosts (tenant-hosts/): router asserts
  // x-casu-tenant/x-casu-env, client copies stripped.
  lazy_routes: [
    { prefix:'/lazy-py', upstream:'http://127.0.0.1:8146',
      tenants:['agenda','digest','affect','registry','discourse','cads','casu','switch-writer','ransom','blog','aohell'] },
    { prefix:'/lazy-node', upstream:'http://127.0.0.1:8147',
      tenants:['rng','dashboard','hub','themes','music','daily','player'] },
  ] };
fs.writeFileSync(new URL('./router.json', import.meta.url), JSON.stringify(cfg, null, 1) + '\n');
console.log(`router.json tenants=${tenants.length} labels=${Object.keys(labels).length} upstream_host=${upHost}`);
