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
      tenants:['rng','dashboard','hub','themes','music','daily','player'],
      // wave 3b player flip: radio.mp3 is a long-lived stream
      // from the pinned player tenant; router passes it through
      // chunked with no post-header timeout.
      streaming_paths:['/player/radio.mp3'] },
  ],
  // wave 3b slice2 canonical host dispatch: the six vercel-shim
  // tenants flipped cloudzy -> ec2 lazy-node-host. route shapes
  // are the cloudzy caddy vhost blocks verbatim; fn env=prod
  // forced (shim parity), shell = switch-aware ssr bundle on
  // budget :8008 unless a static shell root is named.
  host_tenants: [
    { host:'rng.casuconsulto.click', tenant:'rng',
      fn_prefixes:['/api/','/s/'], shell_ssr:'rng',
      direct_query_redirect:{ param:'direct', value:'1', to:'/api/direct' } },
    { host:'dashboard.casuconsulto.click', tenant:'dashboard',
      fn_prefixes:['/api/'], shell_ssr:'dashboard',
      statics:[{ prefixes:['/assets/'],
                 root:'/srv/canonical-statics/dashboard' }] },
    { host:'casuconsulto.click', tenant:'hub',
      fn_prefixes:['/api/iop/','/api/hub-runtime','/cad-pems/'],
      fn_exact:['/cad-pems'], shell_ssr:'projects-hub',
      redirects:[{ prefix:'/hardchats',
                   to:'https://hardchats.casuconsulto.click{uri}',
                   status:307 }],
      statics:[
        { prefixes:['/assets/fonts/'],
          root:'/srv/canonical-statics/hub',
          cache:'public, max-age=86400, stale-while-revalidate=604800' },
        { prefixes:['/cad-pems/assets/'],
          exact:['/cad-pems/data.json','/cad-pems/lifelog.json'],
          root:'/srv/canonical-statics/hub' } ],
      proxy_prefixes:[{ prefix:'/api/bouncer',
                        upstream:'http://127.0.0.1:8027',
                        no_store:true }] },
    { host:'www.casuconsulto.click', tenant:null,
      redirects:[{ prefix:'/', to:'https://casuconsulto.click{uri}',
                   status:308 }] },
    { host:'iop.casuconsulto.click', tenant:null,
      shell_ssr:'projects-hub', shell_path_map:{ '/':'/iop/' },
      redirects:[{ exact:'/remote', to:'/iop/remote/', status:308 }] },
    { host:'themes.casuconsulto.click', tenant:'themes',
      fn_prefixes:['/v1/','/v2/'],
      fn_exact:['/selector.js','/selector.css','/catalogue.json',
        '/boot-snippet.txt','/material.css','/living-background.js',
        '/living-background.css','/healthz'],
      shell_static_root:'/srv/preview/themes/dist' },
    { host:'music.casuconsulto.click', tenant:'music',
      fn_prefixes:['/api/'], shell_ssr:'music' },
    { host:'daily.casuconsulto.click', tenant:'daily',
      fn_prefixes:['/cad-pems/'], fn_exact:['/','/cad-pems'],
      shell_static_root:'/srv/daily-prod/www' },
  ] };
fs.writeFileSync(new URL('./router.json', import.meta.url), JSON.stringify(cfg, null, 1) + '\n');
console.log(`router.json tenants=${tenants.length} labels=${Object.keys(labels).length} upstream_host=${upHost}`);
