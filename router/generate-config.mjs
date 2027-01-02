// generate router.json from registry shell units + preview-host labels.
// upstream host override: ROUTER_UPSTREAM_HOST (default 127.0.0.1, the
// one-box end state; wave-1 proof on ec2 may point at cloudzy origins).
import fs from 'node:fs';
const reg = JSON.parse(fs.readFileSync(new URL('../registry.json', import.meta.url), 'utf8')).projects;
const upHost = process.env.ROUTER_UPSTREAM_HOST || '127.0.0.1';
const rewrite = (u) => { const x = new URL(u); x.hostname = upHost; return x.href; };
const tenants = [];
// blog-shell + aohell-shell left the shell loop wave 3b:
// canonical + origin hosts are lazy_shell host_tenants
// (blog-web / aohell tenants) below.
for (const key of ['tunes-shell']) {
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
    // lazy-python-host retired 2026-12-31: every tenant below
    // is a bun module in this process (preview/dev on-demand,
    // idle-evicted); upstream :8146 is rollback only (start
    // the python unit, drop module_health). __lazy/health +
    // host deploy token are answered by the router itself.
    { prefix:'/lazy-py', upstream:'http://127.0.0.1:8146',
      module_health:true,
      token_file:'/home/ubuntu/lazy-python-host/.deploy-token',
      tenants:['agenda','digest','affect','registry','discourse','casu','switch-writer','ransom','blog','blog-web','aohell','tasks','paste'],
      // wave 3b aohell unblock: streamed generation (groq
      // retries + baud throttle + incomplete-retry) needs a
      // 240s inactivity bound, not the 30s default; ?env= is
      // the router assertion, never tenant input (artifact
      // keys would fork on it).
      timeouts:{ aohell:240, ransom:120 }, strip_env_query:['aohell'] },
    { prefix:'/lazy-node', upstream:'http://127.0.0.1:8147',
      tenants:['rng','dashboard','hub','themes','music','daily','player','wall'], // wall: tacitus shared wall, registered closed wakeup #549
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
      shell_static_root:'/srv/preview/themes/dist',
      shell_cache:'public, max-age=0, s-maxage=60, stale-while-revalidate=300' },
    { host:'music.casuconsulto.click', tenant:'music',
      fn_prefixes:['/api/'], shell_ssr:'music' },
    { host:'daily.casuconsulto.click', tenant:'daily',
      fn_prefixes:['/cad-pems/'], fn_exact:['/','/cad-pems'],
      shell_static_root:'/srv/daily-prod/www' },
    // wave 3b ransom flip: canonical host is the lazy tenant
    // itself (shell+api one process, cap 40); env resolves
    // query>cookie>switch like the cloudzy unit. preview host
    // forces preview. rollback: dns back to cloudzy +
    // systemctl enable --now ransom ransom-preview there.
    { host:'ransom.casuconsulto.click', tenant:'ransom',
      lazy_shell:true, timeout_s:120,
      lazy_upstream:'http://127.0.0.1:8146' },
    { host:'ransom.preview.casuconsulto.click', tenant:'ransom',
      lazy_shell:true, force_env:'preview', timeout_s:120,
      lazy_upstream:'http://127.0.0.1:8146' },
    // wave 3b blog shell flip: canonical + prod/preview origin
    // hosts are the blog-web ssr lazy tenant (per-env code
    // trees, both read prod api; draft-key links + fresh
    // comments are the ssr handler's, not a static export's).
    // canonical env resolves query>cookie>switch (slug blog,
    // casu-env-blog cookie + blog-env-mode expiry preserved),
    // x-canonical-preview router-set, no-store shell parity;
    // origin hosts force their env. rollback: dns back to
    // cloud.casuconsulto.click (canonical CNAME) + delete the
    // explicit blog.preview/blog-prod.preview A records
    // (wildcard cloudzy resumes); cloudzy shell+web units
    // untouched.
    { host:'blog.casuconsulto.click', tenant:'blog-web',
      slug:'blog', lazy_shell:true, canonical_preview:true,
      no_store:true, expire_cookie:'blog-env-mode',
      token_file:'/home/ubuntu/canonical-shell/blog/.deploy-token',
      lazy_upstream:'http://127.0.0.1:8146' },
    { host:'blog.preview.casuconsulto.click', tenant:'blog-web',
      slug:'blog', lazy_shell:true, force_env:'preview',
      canonical_preview:true,
      token_file:'/home/ubuntu/lazy-python-host/secrets/blog-web/preview/.deploy-token',
      lazy_upstream:'http://127.0.0.1:8146' },
    { host:'blog-prod.preview.casuconsulto.click',
      tenant:'blog-web', slug:'blog', lazy_shell:true,
      force_env:'prod', canonical_preview:true,
      token_file:'/home/ubuntu/lazy-python-host/secrets/blog-web/prod/.deploy-token',
      lazy_upstream:'http://127.0.0.1:8146' },
    // wave 3b aohell flip: canonical + preview/prod origin
    // hosts are the aohell lazy tenant (cap 15, streamed
    // generation through router+host). canonical env resolves
    // query>cookie>switch (switch keeps preview), badge
    // cookie aohell-env-mode, x-canonical-preview router-set,
    // no-store; preview GET/HEAD falls back to prod on
    // error/5xx/header-timeout (30s header budget: groq
    // first-token + retry backoff; body inactivity 240s).
    // origin hosts force their env, no badge cookie.
    // rollback: dns CNAME back to cloud.casuconsulto.click +
    // delete explicit aohell.preview/aohell-prod.preview A
    // records (wildcard cloudzy resumes); cloudzy units
    // stopped+disabled after proof, enable --now to restore
    // (canon writes after flip live only on ec2: copy back
    // before rollback).
    { host:'aohell.casuconsulto.click', tenant:'aohell',
      slug:'aohell', lazy_shell:true, canonical_preview:true,
      no_store:true, badge_cookie:'aohell-env-mode',
      timeout_s:240, preview_timeout_s:30,
      token_file:'/home/ubuntu/canonical-shell/aohell/.deploy-token',
      lazy_upstream:'http://127.0.0.1:8146' },
    { host:'aohell.preview.casuconsulto.click', tenant:'aohell',
      slug:'aohell', lazy_shell:true, force_env:'preview',
      canonical_preview:true, timeout_s:240,
      token_file:'/home/ubuntu/lazy-python-host/secrets/aohell/preview/.deploy-token',
      lazy_upstream:'http://127.0.0.1:8146' },
    { host:'aohell-prod.preview.casuconsulto.click',
      tenant:'aohell', slug:'aohell', lazy_shell:true,
      force_env:'prod', canonical_preview:true, timeout_s:240,
      token_file:'/home/ubuntu/lazy-python-host/secrets/aohell/prod/.deploy-token',
      lazy_upstream:'http://127.0.0.1:8146' },
  ] };
fs.writeFileSync(new URL('./router.json', import.meta.url), JSON.stringify(cfg, null, 1) + '\n');
console.log(`router.json tenants=${tenants.length} labels=${Object.keys(labels).length} upstream_host=${upHost}`);
