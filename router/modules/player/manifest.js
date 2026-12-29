// player module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "player",
 "isolation": "process",
 "cap_mb": 35,
 "strip_prefix": "/player",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/player/preview/player-wrapper.js",
  "prod": "/home/ubuntu/lazy-node-host/tenants/player/prod/player-wrapper.js"
 },
 "envs": {
  "preview": {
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
 "pinned_envs": [
  "prod"
 ],
 "streaming_paths": [
  "/radio.mp3"
 ],
 "notes": "pinned prod: timers/subscribe stream + radio.mp3 long-lived stream + warm(); env permanent. stays proxied to node host until process-isolation runner exists."
};
