// worker bootstrap (one-process bun estate slice 5): runs inside
// a bun Worker thread per (module, env). imports the tenant entry
// once, serves native (req, ctx) => Response handlers, streams
// response chunks back to the module host. ctx.vars arrive by
// message at init (re-posted on rotation) — secrets never enter
// process env, and this thread's heap is the tenant's own.
// client cancel: abort req.signal and drain the handler stream
// without posting chunks, so generation can still canonize
// (aohell disconnect parity with the python tenant).
let handler = null;
let ctxBase = null;
const cancelled = new Set();
const controllers = new Map();

self.onmessage = async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      ctxBase = { tenant: msg.tenant, env: msg.env, vars: msg.vars,
        dataDir: msg.dataDir, secretDir: msg.secretDir };
      const mod = await import(msg.entry);
      handler = mod.default ?? mod;
      if (typeof handler !== 'function')
        throw new Error('module does not export a handler function');
      self.postMessage({ type: 'ready' });
      return;
    }
    if (msg.type === 'vars') {
      if (ctxBase) ctxBase.vars = msg.vars;
      return;
    }
    if (msg.type === 'cancel') {
      cancelled.add(msg.id);
      controllers.get(msg.id)?.abort();
      return;
    }
    if (msg.type === 'request') {
      const ctl = new AbortController();
      controllers.set(msg.id, ctl);
      const ctx = { ...ctxBase, clientIp: msg.clientIp || null,
        log: (m, level, kind, fields) => self.postMessage(
          { type: 'log', msg: String(m), level, kind, fields }),
        accounting: () => msg.accounting || null };
      try {
        const req = new Request(`http://modules.local${msg.path}`, {
          method: msg.method, headers: msg.headers,
          body: msg.body && msg.body.length ? msg.body : undefined,
          signal: ctl.signal,
        });
        const res = await handler(req, ctx);
        if (!(res instanceof Response))
          throw new Error('native module handler did not return a Response');
        self.postMessage({ type: 'head', id: msg.id,
          status: res.status, headers: [...res.headers.entries()] });
        if (res.body) {
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!cancelled.has(msg.id))
              self.postMessage({ type: 'chunk', id: msg.id, data: value });
            // cancelled: keep draining, post nothing
          }
        }
        self.postMessage({ type: 'end', id: msg.id });
      } catch (err) {
        self.postMessage({ type: 'error', id: msg.id,
          error: `${err.name}: ${err.message}` });
      } finally {
        controllers.delete(msg.id);
        cancelled.delete(msg.id);
      }
    }
  } catch (err) {
    if (msg.type === 'init')
      self.postMessage({ type: 'init_error',
        error: `${err.name}: ${err.message}` });
    else if (msg.id !== undefined)
      self.postMessage({ type: 'error', id: msg.id,
        error: `${err.name}: ${err.message}` });
  }
};
