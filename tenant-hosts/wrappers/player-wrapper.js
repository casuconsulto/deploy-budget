'use strict';
// lazy node tenant entry for player (one-box wave 3, cap 35;
// wave 3b pinned-streaming flip): the same
// service/player-api.js route the canonical player-api unit
// ran, mounted under /player by the host's strip_prefix.
// synced beside api/ + service/ in each env tenant dir.
//
// prod is a pinned tenant: preloaded at host start, never
// evicted, env applied permanently, LIBRARY_SUBSCRIBE=1 (the
// held pond SSE stream is the point of pinning), radio.mp3
// served as a real long-lived stream through the host's
// streaming passthrough + router chunked proxy. store/secrets
// migrated from the canonical unit (mode 600) at flip;
// canonical unit stopped after proof, rollback named in
// tenant-hosts/README.md wave 3b player section.
//
// preview stays non-pinned and secretless with a fresh store:
// radio.mp3 refuses 501 there (buffered drive, no flushHeaders
// on the shim res) and no subscribe; the canonical preview
// unit still serves /player-preview + player.preview.
const { route } = require('./service/player-api');

const handler = async (req, res) => {
  const inner = req.url || '/';
  const pathname = new URL(inner, 'http://localhost').pathname;
  if (pathname === '/radio.mp3'
      && typeof res.flushHeaders !== 'function') {
    // buffered dispatch (non-pinned env): a held stream would
    // block the host queue and buffer forever. honest 501
    // pointing at the canonical stream.
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(501).json({ ok: false,
      error: 'radio stream lives on the pinned player tenant, '
        + 'not the buffered tenant drive',
      stream_url: 'https://api.casuconsulto.click/player/radio.mp3' });
  }
  // host req.body is parsed json or a Buffer; player handlers
  // read req.body as an object (readJson) — normalize Buffer.
  // streaming reqs carry no body.
  let body = req.body;
  if (Buffer.isBuffer(body)) {
    try { body = body.length ? JSON.parse(body.toString('utf8')) : {}; }
    catch { body = {}; }
  }
  const adapted = { method: req.method, url: '/player' + inner,
    headers: req.headers || {}, query: req.query || {}, body,
    socket: req.socket };
  return route(adapted, res);
};

// pinned preload warm: load the library once so the pond
// subscribe stream (LIBRARY_SUBSCRIBE=1) starts at host boot,
// not on first listener. delta-sync keeps it current after.
handler.warm = async () => {
  const ssr = require('./api/player/_ssr');
  await ssr.getLibrary();
};

module.exports = handler;
