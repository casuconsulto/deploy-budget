// themes native module adapter (oz 2026-12-28: "that should
// just be like a content injection thing"): catalogue root is
// injected via ctx.contentDir (manifest env content_dir =
// lazy-node-host/tenants/themes/<env>), the tenant router's
// route(pathname, root) already takes root — no chdir, no
// process-global cwd race, isolation in-process.
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const routeCache = new Map();

async function loadRoute(contentDir) {
  if (!routeCache.has(contentDir)) {
    const mod = await import(pathToFileURL(
      path.join(contentDir, 'api', 'router.js')).href);
    routeCache.set(contentDir, mod.route);
  }
  return routeCache.get(contentDir);
}

const handler = async (req, ctx) => {
  try {
    const route = await loadRoute(ctx.contentDir);
    const { pathname } = new URL(req.url);
    const out = route(pathname, ctx.contentDir);
    const headers = new Headers(out.headers || {});
    headers.set('content-type', out.contentType);
    return new Response(req.method === 'HEAD' ? null : out.body,
      { status: out.status, headers });
  } catch (e) {
    // generation failure must never take a project's page down
    // (parity with tenant handler).
    ctx.log(`themes generation failed: ${e.name}: ${e.message}`,
      'error', 'themes.generation_failed');
    return Response.json({ error: 'generation failed' },
      { status: 500, headers: { 'cache-control': 'no-store' } });
  }
};

handler.dispose = () => { routeCache.clear(); };

export default handler;
