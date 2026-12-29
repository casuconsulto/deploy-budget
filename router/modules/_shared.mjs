// shared helpers for native estate modules (slice 3,
// specs/one-process-bun-estate.md). not a tenant: no manifest,
// enumeration skips it. tenant code reads ctx.vars only, never
// the process env; this file reads neither.
//
// pyJson replicates python json.dumps byte shape (separators,
// ensure_ascii escaping, float repr) so responses and stored
// json match the python tenants they replace. one known loss:
// javascript numbers carry no int/float distinction, so a
// python float 42.0 prints as 42 here.
import { timingSafeEqual } from 'node:crypto';

export function pyFloat(v) {
  if (Number.isNaN(v)) return 'NaN';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0';
  if (Number.isInteger(v) && Math.abs(v) < 1e21) return String(v);
  const sign = v < 0 ? '-' : '';
  const [mant, expStr] = Math.abs(v).toExponential().split('e');
  const exp = Number(expStr);
  const digits = mant.replace('.', '');
  if (exp >= -4 && exp < 16) {
    // python repr fixed notation in this range
    if (exp >= digits.length - 1)
      return sign + digits + '0'.repeat(exp - digits.length + 1) + '.0';
    if (exp >= 0)
      return sign + digits.slice(0, exp + 1) + '.' + digits.slice(exp + 1);
    return sign + '0.' + '0'.repeat(-exp - 1) + digits;
  }
  const m = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits;
  const e = (exp < 0 ? '-' : '+') + String(Math.abs(exp)).padStart(2, '0');
  return `${sign}${m}e${e}`;
}

const ESCAPES = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r',
  '\t': '\\t', '\b': '\\b', '\f': '\\f' };
function pyString(s, ensureAscii) {
  let out = '"';
  for (const ch of String(s)) {
    const code = ch.codePointAt(0);
    if (ESCAPES[ch]) out += ESCAPES[ch];
    else if (code < 0x20 || (ensureAscii && (code > 0x7e || code === 0x7f))) {
      if (code > 0xffff) {
        const c = code - 0x10000;
        out += '\\u' + (0xd800 + (c >> 10)).toString(16).padStart(4, '0')
          + '\\u' + (0xdc00 + (c & 0x3ff)).toString(16).padStart(4, '0');
      } else {
        out += '\\u' + code.toString(16).padStart(4, '0');
      }
    } else out += ch;
  }
  return out + '"';
}

export function pyJson(obj, { indent = null, ensureAscii = true } = {}) {
  const enc = (v, depth) => {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'number') return pyFloat(v);
    if (typeof v === 'string') return pyString(v, ensureAscii);
    const pad = indent === null ? '' : '\n' + ' '.repeat(indent * (depth + 1));
    const closePad = indent === null ? '' : '\n' + ' '.repeat(indent * depth);
    const sep = indent === null ? ', ' : ',';
    if (Array.isArray(v)) {
      if (!v.length) return '[]';
      return '[' + v.map((x) => pad + enc(x, depth + 1)).join(sep)
        + closePad + ']';
    }
    const entries = v instanceof Map ? [...v.entries()]
      : Object.entries(v).filter(([, x]) => x !== undefined);
    if (!entries.length) return '{}';
    return '{' + entries.map(([k, x]) =>
      pad + pyString(k, ensureAscii) + ': ' + enc(x, depth + 1)).join(sep)
      + closePad + '}';
  };
  return enc(obj, 0);
}

// python html.escape(s, quote=True)
export function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;')
    .replaceAll("'", '&#x27;');
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a ?? '')), bb = Buffer.from(String(b ?? ''));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// inner path after the module host strips /<tenant>: python
// tenants matched /<tenant>/... after rstrip('/'); the root is
// '/' here where python saw '/<tenant>'.
export function innerPath(req) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return { url, path };
}

export function respond(status, body, contentType, headers = {}) {
  const data = typeof body === 'string' ? Buffer.from(body) : body;
  return new Response(data, { status, headers: {
    'content-type': contentType,
    'content-length': String(data.length),
    'cache-control': 'no-store', ...headers } });
}

export function jsonRespond(status, obj, opts = {}) {
  const { indent = 1, ensureAscii = true, trailingNewline = true,
    headers = {} } = opts;
  return respond(status,
    pyJson(obj, { indent, ensureAscii }) + (trailingNewline ? '\n' : ''),
    opts.contentType || 'application/json', headers);
}

// BaseHTTPRequestHandler default for unimplemented methods.
// body shape follows cpython's error_message_format (3.13+;
// older pythons differ in doctype/head, same code + message).
export function unsupportedMethod(method) {
  const body = '<!DOCTYPE HTML>\n<html lang="en">\n    <head>\n'
    + '        <meta charset="utf-8">\n'
    + '        <title>Error response</title>\n    </head>\n    <body>\n'
    + '        <h1>Error response</h1>\n'
    + '        <p>Error code: 501</p>\n'
    + `        <p>Message: Unsupported method ('${method}').</p>\n`
    + '        <p>Error code explanation: 501 - Server does not '
    + 'support this operation.</p>\n    </body>\n</html>\n';
  return new Response(body, { status: 501, headers: {
    'content-type': 'text/html;charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    connection: 'close' } });
}

const centralFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit',
  day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23' });

export function centralParts(date) {
  const p = {};
  for (const part of centralFmt.formatToParts(date))
    if (part.type !== 'literal') p[part.type] = part.value;
  // h23 can still yield 24 at midnight in some icu builds
  if (p.hour === '24') p.hour = '00';
  return { date: `${p.year}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}`, hour: p.hour, minute: p.minute,
    second: p.second, year: p.year, month: p.month, day: p.day };
}

function micros(date) {
  const ms = date.getMilliseconds();
  return ms ? '.' + String(ms * 1000).padStart(6, '0') : '';
}

// datetime.now(timezone.utc).isoformat()
export function isoUtc(date = new Date()) {
  return date.toISOString().slice(0, 19) + micros(date) + '+00:00';
}

// datetime.now(ZoneInfo('America/Chicago')).isoformat()
export function isoCentral(date = new Date()) {
  const p = centralParts(date);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1,
    Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  const offsetMin = Math.round((asUtc - Math.floor(date.getTime() / 1000)
    * 1000) / 60000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  const off = sign + String(Math.floor(abs / 60)).padStart(2, '0')
    + ':' + String(abs % 60).padStart(2, '0');
  return `${p.date}T${p.time}:${p.second}${micros(date)}${off}`;
}

export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export const isPlainObject = (v) =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
