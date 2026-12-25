'use strict';
// lazy node tenant entry for projects-hub (one-box wave 2c): the
// shim dispatched hub by path (iop state, cad-pems page,
// hub-runtime); bouncer is not shim-hosted and not here. synced
// beside api/ in each env tenant dir; canonical shim untouched.
const iopState = require('./api/iop/state');
const cadPems = require('./api/cad-pems/router');
const hubRuntime = require('./api/hub-runtime');

module.exports = async (req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname.startsWith('/api/iop/')) return iopState(req, res);
  if (pathname.startsWith('/cad-pems')) return cadPems(req, res);
  if (pathname.startsWith('/api/hub-runtime')) return hubRuntime(req, res);
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');
  return res.end(JSON.stringify({ ok: false, error: 'unknown hub route' }));
};
