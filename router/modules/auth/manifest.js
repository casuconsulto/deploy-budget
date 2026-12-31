// unified auth IdP module manifest (slice 1, 2026-12-30):
// host_dispatch auth.casuconsulto.click, code in router tree
// like agenda; data/secrets on box under /home/ubuntu/auth.
export default {
  entry: new URL('./index.js', import.meta.url).pathname,
  name: 'auth',
  isolation: 'in-process',
  cap_mb: 16,
  strip_prefix: '/auth',
  handler_style: 'native',
  host_dispatch: true,
  envs: {
    prod: {
      data_dir: '/home/ubuntu/auth/data',
      secret_dir: '/home/ubuntu/auth/secrets',
      env_file: '/home/ubuntu/auth/.env',
      vars: {
        DEPLOY_TOKEN_FILE: '/home/ubuntu/auth/.deploy-token',
      },
    },
  },
  hosts: ['auth.casuconsulto.click'],
  paths: ['/', '/login', '/setup', '/account', '/authorize',
    '/token', '/userinfo', '/introspect', '/revoke', '/logout',
    '/invite', '/forgot', '/reset', '/verify-email',
    '/healthz', '/jwks.json', '/og.png',
    '/.well-known/openid-configuration'],
  operations: [
    {
      name: 'auth.status',
      description: 'unified auth IdP status: health, discovery issuer, jwks keys, signup mode. read-only.',
      cli: { verb: ['auth', 'status'] },
      api: { method: 'GET', path: '/healthz' },
      surfaces: ['api', 'cli'],
      tier: 'read',
    },
    {
      name: 'auth.sessions',
      description: 'list IdP sessions (admin session or read token). read-only.',
      cli: { verb: ['auth', 'sessions'] },
      api: { method: 'GET', path: '/api/admin/sessions' },
      surfaces: ['api', 'cli'],
      tier: 'operator',
    },
    {
      name: 'auth.grants',
      description: 'list role/scope grants (admin session or read token). read-only.',
      cli: { verb: ['auth', 'grants'] },
      api: { method: 'GET', path: '/api/admin/grants' },
      surfaces: ['api', 'cli'],
      tier: 'operator',
    },
  ],
  env_needs: [
    { name: 'DEPLOY_TOKEN_FILE', secret: false, required: true,
      source: 'vars' },
    { name: 'AUTH_READ_TOKEN', secret: true, required: false,
      source: 'env_file' },
    { name: 'SES_ACCESS_KEY_ID', secret: true, required: false,
      source: 'env_file' },
    { name: 'SES_SECRET_ACCESS_KEY', secret: true, required: false,
      source: 'env_file' },
    { name: 'SES_FROM', secret: false, required: false,
      source: 'env_file' },
  ],
  store: { db: '{data_dir}/auth.db', tables: [
    { name: 'principals', writable: false },
    { name: 'sessions', writable: false },
    { name: 'grants', writable: false },
    { name: 'audit', writable: false } ] },
  embed: {
    title: 'casuconsulto auth',
    description: 'one login for casuconsulto.click',
    og_image: '/og.png',
  },
  pinned_envs: [],
  streaming_paths: [],
  notes: 'unified auth slice 1: oidc-lite code+pkce, username/password + passkey, invite-only. rollback: remove manifest + caddy vhost, store stays.',
};
