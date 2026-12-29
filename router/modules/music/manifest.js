// music module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "music",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/music",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/music/preview/api/music/router.js",
  "prod": "/home/ubuntu/lazy-node-host/tenants/music/prod/api/music/router.js"
 },
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/music/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/music/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/music/preview/.env",
   "vars": {
    "MUSIC_KV_FILE": "{data_dir}/music-kv.json"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/music/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/music/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/music/prod/.env",
   "vars": {
    "MUSIC_KV_FILE": "{data_dir}/music-kv.json"
   }
  }
 },
 "hosts": ["music.casuconsulto.click"],
 "paths": [
  "/music"
 ],
 "operations": ["GET /api/music/counts"],
 "env_needs": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "vercel-shim tenant (slice 2), node-host parity env partition; secretless env_file."
};
