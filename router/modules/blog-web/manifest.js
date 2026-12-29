// blog-web module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "blog-web",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "/blog-web",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/blog-web/preview",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/blog-web/preview",
   "vars": {
    "BLOG_API_BASE": "https://api.casuconsulto.click/blog",
    "BLOG_TOKEN_FILE": "/home/ubuntu/lazy-python-host/secrets/blog-web/preview/.deploy-token",
    "BLOG_WEB_ENV": "preview",
    "BLOG_WEB_ROOT": "/home/ubuntu/lazy-python-host/tenants/blog-web/preview/web"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/blog-web/prod",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/blog-web/prod",
   "vars": {
    "BLOG_API_BASE": "https://api.casuconsulto.click/blog",
    "BLOG_TOKEN_FILE": "/home/ubuntu/lazy-python-host/secrets/blog-web/prod/.deploy-token",
    "BLOG_WEB_ENV": "prod",
    "BLOG_WEB_ROOT": "/home/ubuntu/lazy-python-host/tenants/blog-web/prod/web"
   }
  }
 },
 "hosts": [
  "blog.casuconsulto.click",
  "blog.preview.casuconsulto.click",
  "blog-prod.preview.casuconsulto.click"
 ],
 "paths": [
  "/blog-web"
 ],
 "operations": [
  "GET /",
  "GET /health",
  "GET /tacitus",
  "GET /oz",
  "GET /autosummaries",
  "GET /posts/:slug",
  "GET /publications/:slug",
  "GET /feed.xml",
  "GET /assets/*"
 ],
 "env_needs": [{"name": "BLOG_WEB_ROOT", "secret": false, "required": true, "source": "vars"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "ssr tier, stateless; both envs read the prod api. BLOG_WEB_ROOT is slice-4-only: assets + boot-snippet.html stay in the per-env tenant code tree, the module reads them from there."
};
