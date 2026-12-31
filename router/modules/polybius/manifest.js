// polybius module manifest (spec polybius-log-viewer slice B,
// mount 1): host_dispatch polybius.casuconsulto.click, code in
// router tree like auth/tasks; client component loaded from
// casu src/logs-viewer.js on the box (one implementation,
// infra panel renders the same file). logs.casuconsulto.click
// redirects here at caddy; no separate logs property.
export default {
  entry: new URL('./index.js', import.meta.url).pathname,
  name: 'polybius',
  isolation: 'in-process',
  cap_mb: 12,
  strip_prefix: '/polybius',
  handler_style: 'native',
  host_dispatch: true,
  envs: {
    prod: {
      data_dir: '/home/ubuntu/polybius/data',
      secret_dir: '/home/ubuntu/polybius/secrets',
      env_file: '/home/ubuntu/polybius/.env',
      vars: {
        DEPLOY_TOKEN_FILE: '/home/ubuntu/polybius/.deploy-token',
        POLYBIUS_VIEWER_PATH:
          '/home/ubuntu/casu/src/logs-viewer.js',
        CASU_LOGS_URL: 'https://api.casuconsulto.click/casu',
        CASU_LOGS_TOKENS_FILE: '/home/ubuntu/casu/logs-tokens.json',
      },
    },
  },
  hosts: ['polybius.casuconsulto.click'],
  paths: ['/', '/healthz', '/og.png', '/auth/login',
    '/auth/callback', '/auth/logout', '/api/logs/query'],
  operations: [
    {
      name: 'polybius.query',
      description: 'structured log stream/problems query over polybius central (filter object + state envelope), logs:read gated. read-only.',
      api: { method: 'POST', path: '/api/logs/query' },
      surfaces: ['api'],
      tier: 'operator',
    },
    {
      name: 'polybius.health',
      description: 'polybius shell health: auth + read token configured (names only). read-only.',
      api: { method: 'GET', path: '/healthz' },
      surfaces: ['api'],
      tier: 'read',
    },
  ],
  env_needs: [
    { name: 'AUTH_CLIENT_POLYBIUS_SECRET', secret: true,
      required: true, source: 'env_file' },
    { name: 'DEPLOY_TOKEN_FILE', secret: false, required: true,
      source: 'vars' },
    { name: 'POLYBIUS_VIEWER_PATH', secret: false, required: true,
      source: 'vars' },
    { name: 'CASU_LOGS_URL', secret: false, required: false,
      source: 'vars' },
    { name: 'CASU_LOGS_TOKENS_FILE', secret: false, required: false,
      source: 'vars' },
  ],
  embed: {
    title: 'polybius — central log viewer',
    description: 'one stream of all structured events, filterable by property, level, kind, and object fields.',
    og_image: '/og.png',
  },
  pinned_envs: [],
  streaming_paths: [],
  notes: 'polybius log viewer slice B mount 1: unified-auth logs:read shell around casu src/logs-viewer.js; server component query api is slice A. rollback: remove manifest + caddy vhosts, redeploy host-router.',
};
