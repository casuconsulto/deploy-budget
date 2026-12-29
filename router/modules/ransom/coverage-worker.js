// coverage cache-miss worker: one stats computation per
// spawn, then exit. keeps seconds of sqlite aggregation
// off the router event loop.
import { coverageStats } from './coverage.js';

self.onmessage = (e) => {
  try {
    postMessage({ ok: true, stats: coverageStats(e.data) });
  } catch (err) {
    postMessage({ ok: false, error: String(err?.message || err) });
  }
};
