// vendored from casu src/log-producer.js (central-logging slice 3:
// bun estate wiring) — keep in sync with casu, do not fork.
// central logging producer helper (spec central-logging slice 2).
// dependency-free single file: copy/vendor into a property, or
// import from casu. javascript, any runtime with fetch (bun/node
// 18+/browser). contract:
// - error/warning/info go central, batched; debug stays local
//   (optional localSink), never sent (ingest rejects it anyway).
// - logging never throws into the producer and never blocks it:
//   send failures buffer (bounded, drop-oldest counted), flush()
//   reports {sent, buffered, dropped, error} instead of raising.
// - producer redaction is the real boundary: msg/fields are
//   scrubbed here before anything leaves the property.
// - one property per logger, token is that property's bearer.
export const DEFAULT_LOGS_URL = "https://api.casuconsulto.click/casu";
const LEVELS = ["error", "warning", "info"];
const ALIASES = { warn: "warning", err: "error", informational: "info" };

export function redactText(s) {
  return String(s ?? "")
    .replace(/\b(bearer|token|secret|password|api[_-]?key)\s*[:=]?\s*\S+/gi,
      "$1 [redacted]")
    .slice(0, 1000);
}
function redactFields(fields) {
  if (fields == null) return undefined;
  if (typeof fields !== "object" || Array.isArray(fields))
    throw new Error("fields must be an object");
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = /token|secret|password|api[_-]?key|authorization/i.test(k)
      ? "[redacted]"
      : typeof v === "string" ? redactText(v) : v;
  }
  return out;
}

export function createLogger({
  property, token, url = DEFAULT_LOGS_URL, fetchFn = globalThis.fetch,
  batchSize = 20, flushMs = 5000, bufferMax = 500, localSink = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (!property) throw new Error("log producer requires property");
  if (!token) throw new Error(`log producer ${property}: token required (per-property bearer, casu logs enroll)`);
  if (typeof fetchFn !== "function") throw new Error("log producer requires fetch");
  let buffer = [], dropped = 0, timer = null, inFlight = null;

  const schedule = () => {
    if (timer || flushMs <= 0) return;
    timer = setTimeout(() => { timer = null; void flush(); }, flushMs);
    timer.unref?.();
  };

  async function flush() {
    if (inFlight) return inFlight;
    if (!buffer.length) return { sent: 0, buffered: 0, dropped };
    const batch = buffer.splice(0, batchSize);
    inFlight = (async () => {
      try {
        const res = await fetchFn(`${url.replace(/\/$/, "")}/logs/ingest`, {
          method: "POST",
          headers: { "content-type": "application/json",
            authorization: `Bearer ${token}` },
          body: JSON.stringify({ events: batch }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.ok === false)
          throw new Error(body.error || `ingest ${res.status}`);
        return { sent: batch.length, buffered: buffer.length, dropped,
          fingerprints: body.fingerprints || [] };
      } catch (e) {
        // store-and-forward: requeue at head, bounded; the failure
        // is reported to flush() callers, never thrown at log sites.
        buffer = [...batch, ...buffer];
        if (buffer.length > bufferMax) {
          dropped += buffer.length - bufferMax;
          buffer = buffer.slice(buffer.length - bufferMax);
        }
        return { sent: 0, buffered: buffer.length, dropped,
          error: String(e?.message || e) };
      } finally { inFlight = null; }
    })();
    return inFlight;
  }

  function log(level, kind, msg, fields, trace) {
    const l = ALIASES[String(level).toLowerCase()] ||
      String(level).toLowerCase();
    if (l === "debug") {
      localSink?.({ ts: now(), property, level: "debug", kind,
        msg: redactText(msg), fields: redactFields(fields) });
      return { queued: false, local: true };
    }
    if (!LEVELS.includes(l)) throw new Error(`unknown level ${level} (${LEVELS.join("|")}|debug-local)`);
    if (!kind) throw new Error("log event requires kind");
    if (!msg) throw new Error("log event requires msg");
    buffer.push({ ts: now(), property, level: l, kind: String(kind),
      msg: redactText(msg), fields: redactFields(fields),
      ...(trace ? { trace: String(trace) } : {}) });
    if (buffer.length > bufferMax) {
      dropped += buffer.length - bufferMax;
      buffer = buffer.slice(buffer.length - bufferMax);
    }
    if (buffer.length >= batchSize) void flush(); else schedule();
    return { queued: true, buffered: buffer.length };
  }

  return {
    property,
    log,
    error: (kind, msg, fields, trace) => log("error", kind, msg, fields, trace),
    warning: (kind, msg, fields, trace) => log("warning", kind, msg, fields, trace),
    warn: (kind, msg, fields, trace) => log("warning", kind, msg, fields, trace),
    info: (kind, msg, fields, trace) => log("info", kind, msg, fields, trace),
    debug: (kind, msg, fields) => log("debug", kind, msg, fields),
    flush,
    async close() {
      if (timer) { clearTimeout(timer); timer = null; }
      let last = { sent: 0, buffered: buffer.length, dropped };
      while (buffer.length) {
        last = await flush();
        if (last.error) break;
      }
      return last;
    },
    stats: () => ({ buffered: buffer.length, dropped }),
  };
}

/** env wiring for a property: CASU_LOGS_TOKEN (its own bearer),
 * CASU_LOGS_URL overrides the central base. */
export function loggerFromEnv(property, env = process.env, opts = {}) {
  return createLogger({ property, token: env.CASU_LOGS_TOKEN,
    url: env.CASU_LOGS_URL || DEFAULT_LOGS_URL, ...opts });
}
