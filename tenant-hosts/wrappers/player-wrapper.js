'use strict';
// lazy node tenant entry for player (one-box wave 3, cap 35):
// the same service/player-api.js route the canonical player-api
// unit runs, mounted under /player by the host's strip_prefix.
// synced beside api/ + service/ in each env tenant dir;
// canonical player-api / player-api-preview untouched = rollback.
//
// named limits of the tenant shape, not silent gaps:
// - radio.mp3 is a long-lived stream; the buffered, host-wide
//   serialized tenant host cannot hold it (it would block every
//   tenant and buffer forever). refused 501 pointing at the
//   canonical stream, same shape as the vercel-era refusal.
//   radio.pls (a text playlist) serves fine.
// - no LIBRARY_SUBSCRIBE: a held pond SSE stream would pin the
//   corpus past idle eviction and duplicate on re-import. the
//   tenant delta-syncs on hit instead; subscribe stays in the
//   canonical unit until the flip decision (pinned tenant vs
//   hot-cap accounting) is oz's.
// - store/secrets are partitioned fresh per env (no secret copy
//   without oz authority); passkey/store state does not fork
//   canonical because nothing canonical routes here yet.
const { route } = require('./service/player-api');

module.exports = async (req, res) => {
  const inner = req.url || '/';
  const pathname = new URL(inner, 'http://localhost').pathname;
  if (pathname === '/radio.mp3') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(501).json({ ok: false,
      error: 'radio stream lives on the canonical player-api, '
        + 'not the lazy tenant host',
      stream_url: 'https://api.casuconsulto.click/player/radio.mp3' });
  }
  // host req.body is parsed json or a Buffer; player handlers
  // read req.body as an object (readJson) — normalize Buffer.
  let body = req.body;
  if (Buffer.isBuffer(body)) {
    try { body = body.length ? JSON.parse(body.toString('utf8')) : {}; }
    catch { body = {}; }
  }
  const adapted = { method: req.method, url: '/player' + inner,
    headers: req.headers || {}, query: req.query || {}, body };
  return route(adapted, res);
};
