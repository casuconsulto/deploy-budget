// blog module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "blog",
 "isolation": "in-process",
 "cap_mb": 10,
 "strip_prefix": "/blog",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/blog-preview/data",
   "secret_dir": "/home/ubuntu/blog-preview",
   "env_file": "/home/ubuntu/blog-preview/.env",
   "vars": {
    "BLOG_DB": "/home/ubuntu/blog-preview/data/blog.db",
    "BLOG_DEPLOY_TOKEN_FILE": "/home/ubuntu/blog-preview/.deploy-token"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/blog/data",
   "secret_dir": "/home/ubuntu/blog",
   "env_file": "/home/ubuntu/blog/.env",
   "vars": {
    "BLOG_DB": "/home/ubuntu/blog/data/blog.db",
    "BLOG_DEPLOY_TOKEN_FILE": "/home/ubuntu/blog/.deploy-token"
   }
  }
 },
 "hosts": ["api.casuconsulto.click"],
 "paths": [
  "/blog",
  "/blog-preview"
 ],
 "operations": [
  "GET /blog/health",
  "GET /blog/manifest.json",
  "GET /blog/posts.json",
  "GET /blog/posts.txt",
  "GET /blog/:slug.json",
  "GET /blog/feed.xml",
  "GET /blog/atom.xml",
  "GET /blog/publications.json",
  "POST /blog/posts",
  "PUT /blog/posts/:slug",
  "POST /blog/posts/:slug/publish",
  "POST /blog/comments",
  "GET /blog/comments/queue.json",
  "POST /blog/comments/:id/moderate"
 ],
 "env_needs": [{"name": "BLOG_WRITE_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "BLOG_DB", "secret": false, "required": true, "source": "vars"}, {"name": "BLOG_DEPLOY_TOKEN_FILE", "secret": false, "required": true, "source": "vars"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "native port of blog/api app.py; same sqlite db/schema, draft gate by auth or draft_key, etag conditional reads."
};
