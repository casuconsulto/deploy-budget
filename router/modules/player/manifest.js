// player module manifest: native in-process under pin/lease
// (oz 2026-12-28). content_dir = existing tenant tree;
// radio stream holds ctx.pin, idle player evicts normally.
export default {
 "name": "player",
 "isolation": "in-process",
 "cap_mb": 35,
 "strip_prefix": "/player",
 "handler_style": "native",
 "env_bridge": true,
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "content_dir": "/home/ubuntu/lazy-node-host/tenants/player/preview",
   "data_dir": "/home/ubuntu/lazy-node-host/data/player/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/player/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/player/preview/.env",
   "vars": {
    "ADD_SERVICE_URL": "https://add.casuconsulto.click",
    "LIBRARY_CACHE_FILE": "{data_dir}/.library-cache.json",
    "PLAYER_RADIO_ANNOUNCE": "0",
    "PLAYER_STORE_FILE": "{data_dir}/store.json"
   }
  },
  "prod": {
   "content_dir": "/home/ubuntu/lazy-node-host/tenants/player/prod",
   "data_dir": "/home/ubuntu/lazy-node-host/data/player/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/player/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/player/prod/.env",
   "vars": {
    "ADD_SERVICE_URL": "https://add.casuconsulto.click",
    "LIBRARY_CACHE_FILE": "{data_dir}/.library-cache.json",
    "LIBRARY_SUBSCRIBE": "1",
    "PLAYER_STORE_FILE": "{data_dir}/store.json"
   }
  }
 },
 "hosts": ["api.casuconsulto.click"],
 "paths": [
  "/player"
 ],
 "operations": ["GET /health", "GET /radio.mp3"],
 "env_needs": [{"name": "PLAYER_OZ_PASSCODE_HASH", "secret": true, "required": false, "source": "env_file"}, {"name": "POND_MACHINE_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "BIDIPOQO_SUBMIT_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "PLAYER_COMMAND_KEY", "secret": true, "required": false, "source": "env_file"}],
 "pinned_envs": [],
 "streaming_paths": [
  "/radio.mp3"
 ],
 "notes": "in-process under pin/lease: radio listener holds ctx.pin(radio-stream) with heartbeat, released on last disconnect; subscribe/warm on import; env applied permanent at load (node-host pinned parity, named deviation). rollback: isolation process + handler_style vercel-shim + entry tenant wrapper + pinned_envs [prod], restart."
};
