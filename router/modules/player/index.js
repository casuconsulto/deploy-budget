// player native module adapter (pin/lease, oz 2026-12-28):
// wraps the existing tenant tree (ctx.contentDir =
// lazy-node-host/tenants/player/<env>) service/player-api.js
// route() behind a native (req, ctx) handler with a streaming
// node-like res, so radio.mp3 is a real long-lived stream
// in-process instead of proxied to the node host.
//
// pin: while a radio listener is connected the module holds
// ctx.pin('radio-stream') (renewed on a heartbeat, released
// when the last listener leaves) — eviction waits for the
// stream, not forever. idle player is a normal lazy module.
//
// env: player code reads process.env (timers/subscribe/radio),
// so ctx.vars are applied to process.env at first load and
// stay (parity with the node host's pinned env). other shim
// tenants scrub foreign secret keys around their calls and
// restore them; native tenants are doctor-banned from
// process.env. named deviation from ctx-only partition.
//
// dispose: no stop hook exists in the tenant tree for the
// library subscribe loop; evict drops the handler ref and
// require.cache under this dir, the subscribe loop in the
// tenant tree may outlive eviction (named, same class as
// esm-graph-lingers). pin keeps eviction from happening
// mid-stream regardless.
import { createRequire } from 'node:module';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
let routeFn = null;
let loadedContentDir = null;
let listeners = 0;
let pinHandle = null;
let heartbeat = null;

function load(ctx) {
  if (routeFn && loadedContentDir === ctx.contentDir) return routeFn;
  for (const [k, v] of Object.entries(ctx.vars || {}))
    process.env[k] = v;
  const mod = require(path.join(ctx.contentDir, 'service', 'player-api.js'));
  routeFn = mod.route || mod;
  loadedContentDir = ctx.contentDir;
  // warm: library load starts pond subscribe (prod) on import,
  // not on first listener — parity with wrapper.warm.
  try {
    const ssr = require(path.join(
      ctx.contentDir, 'api', 'player', '_ssr.js'));
    Promise.resolve(ssr.getLibrary()).catch(() => {});
  } catch { /* warm is best-effort; first hit retries */ }
  return routeFn;
}

function acquirePin(ctx) {
  listeners += 1;
  if (!pinHandle) {
    pinHandle = ctx.pin('radio-stream', { ttl_s: 300 });
    heartbeat = setInterval(() => pinHandle?.renew(), 60000);
    heartbeat.unref?.();
  }
}

function releasePin() {
  listeners = Math.max(0, listeners - 1);
  if (listeners === 0 && pinHandle) {
    clearInterval(heartbeat);
    heartbeat = null;
    pinHandle.release();
    pinHandle = null;
  }
}

// streaming node-like res over a web ReadableStream.
function makeRes(onClose) {
  const emitter = new EventEmitter();
  const headers = new Headers();
  let controller = null;
  let closed = false;
  let headSent = false;
  const queue = [];
  const stream = new ReadableStream({
    start(c) {
      controller = c;
      for (const chunk of queue.splice(0)) c.enqueue(chunk);
    },
    pull() { emitter.emit('drain'); },
    cancel() { close(); },
  });
  function close() {
    if (closed) return;
    closed = true;
    emitter.emit('close');
    onClose?.();
  }
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    on: (ev, fn) => { emitter.on(ev, fn); return res; },
    once: (ev, fn) => { emitter.once(ev, fn); return res; },
    removeListener: (ev, fn) => {
      emitter.removeListener(ev, fn); return res;
    },
    setTimeout() { return res; },
    setHeader(k, v) { headers.set(k, String(v)); return res; },
    getHeader(k) { return headers.get(k) ?? undefined; },
    hasHeader(k) { return headers.has(k); },
    removeHeader(k) { headers.delete(k); return res; },
    writeHead(code, hdrs) {
      res.statusCode = code;
      for (const [k, v] of Object.entries(hdrs || {}))
        headers.set(k, String(v));
      res.flushHeaders();
      return res;
    },
    flushHeaders() {
      headSent = true;
      res.headersSent = true;
      return res;
    },
    status(code) { res.statusCode = code; return res; },
    write(data) {
      if (closed) return false;
      const chunk = Buffer.isBuffer(data)
        ? new Uint8Array(data) : new TextEncoder().encode(String(data));
      if (controller) {
        try { controller.enqueue(chunk); }
        catch { close(); return false; }
        return (controller.desiredSize ?? 1) > 0;
      }
      queue.push(chunk);
      return true;
    },
    end(data) {
      if (data !== undefined) res.write(data);
      res.writableEnded = true;
      if (controller) { try { controller.close(); } catch { /* gone */ } }
      close();
      return res;
    },
    json(obj) {
      if (!headers.has('content-type'))
        headers.set('content-type', 'application/json');
      return res.end(JSON.stringify(obj));
    },
    send(body) { return res.end(body); },
  };
  return { res, stream, headers,
    get headSent() { return headSent; },
    get closed() { return closed; } };
}

const handler = async (req, ctx) => {
  const route = load(ctx);
  const url = new URL(req.url);
  const isRadio = url.pathname === '/radio.mp3'
    && req.method !== 'HEAD';
  let pinHeld = false;
  const { res, stream, headers } = makeRes(() => {
    if (pinHeld) { pinHeld = false; releasePin(); }
  });
  let body = {};
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const text = await req.text().catch(() => '');
    if (text) { try { body = JSON.parse(text); } catch { body = {}; } }
  }
  const adapted = {
    method: req.method,
    url: '/player' + url.pathname + url.search,
    headers: Object.fromEntries(req.headers.entries()),
    query: Object.fromEntries(url.searchParams),
    body,
    socket: { remoteAddress: ctx.clientIp || 'unknown',
      setTimeout() {} },
  };
  if (isRadio) { acquirePin(ctx); pinHeld = true; }
  const done = Promise.resolve()
    .then(() => route(adapted, res))
    .catch((e) => {
      ctx.log(`player route failed: ${e.name}: ${e.message}`,
        'error', 'player.route_failed');
      if (!res.headersSent && !res.writableEnded) {
        res.statusCode = 502;
        res.end(JSON.stringify({ ok: false,
          error: 'player handler failed' }));
      } else {
        res.end();
      }
    })
    .finally(() => {
      if (!res.writableEnded) res.end();
    });
  // non-streaming routes finish before head matters; radio
  // flushes headers then streams. wait for either.
  await Promise.race([
    done,
    new Promise((r) => {
      const check = () => (res.headersSent ? r() : setTimeout(check, 5));
      check();
    }),
  ]);
  return new Response(req.method === 'HEAD' ? null : stream,
    { status: res.statusCode, headers });
};

handler.dispose = () => {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (pinHandle) { pinHandle.release(); pinHandle = null; }
  listeners = 0;
  routeFn = null;
  loadedContentDir = null;
};

export default handler;
