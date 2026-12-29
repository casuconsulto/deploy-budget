// shared helpers for native bun tenant modules (slice 4).
// tenant code reads config from ctx.vars only, never the
// process environment; these helpers keep that shape uniform.
// json bodies match the python tenants: indent 1, utf-8,
// no-store unless a tenant says otherwise.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';

// python json.dumps byte shape: separators, ensure_ascii
// escaping, float repr. one known loss: js numbers carry no
// int/float distinction, so a python float 42.0 prints 42.
export function pyJson(obj, { indent = null, ensureAscii = true } = {}) {
  const str = (s) => {
    let out = '"';
    for (const ch of String(s)) {
      const code = ch.codePointAt(0);
      if (ch === '"') out += '\\"';
      else if (ch === '\\') out += '\\\\';
      else if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else if (ch === '\b') out += '\\b';
      else if (ch === '\f') out += '\\f';
      else if (code < 0x20
          || (ensureAscii && (code > 0x7e || code === 0x7f))) {
        if (code > 0xffff) {
          const c = code - 0x10000;
          out += '\\u' + (0xd800 + (c >> 10)).toString(16).padStart(4, '0')
            + '\\u' + (0xdc00 + (c & 0x3ff)).toString(16).padStart(4, '0');
        } else out += '\\u' + code.toString(16).padStart(4, '0');
      } else out += ch;
    }
    return out + '"';
  };
  const num = (v) => {
    if (Number.isNaN(v)) return 'NaN';
    if (v === Infinity) return 'Infinity';
    if (v === -Infinity) return '-Infinity';
    if (Number.isInteger(v) && Math.abs(v) < 1e21)
      return Object.is(v, -0) ? '-0.0' : String(v);
    // python float repr: shortest round-trip, fixed notation
    // for -4 <= exp < 16, else scientific with signed 2-digit exp
    const sign = v < 0 ? '-' : '';
    const [mant, expStr] = Math.abs(v).toExponential().split('e');
    const exp = Number(expStr);
    const digits = mant.replace('.', '');
    if (exp >= -4 && exp < 16) {
      if (exp >= digits.length - 1)
        return sign + digits + '0'.repeat(exp - digits.length + 1) + '.0';
      if (exp >= 0)
        return sign + digits.slice(0, exp + 1) + '.'
          + digits.slice(exp + 1);
      return sign + '0.' + '0'.repeat(-exp - 1) + digits;
    }
    const m = digits.length > 1 ? digits[0] + '.' + digits.slice(1) : digits;
    const e = (exp < 0 ? '-' : '+') + String(Math.abs(exp)).padStart(2, '0');
    return `${sign}${m}e${e}`;
  };
  const enc = (v, depth) => {
    if (v === null || v === undefined) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'number') return num(v);
    if (typeof v === 'string') return str(v);
    const pad = indent === null ? '' : ' '.repeat(indent * (depth + 1));
    const padEnd = indent === null ? '' : ' '.repeat(indent * depth);
    const nl = indent === null ? '' : '\n';
    const sep = indent === null ? ', ' : ',' + nl;
    if (Array.isArray(v)) {
      if (!v.length) return '[]';
      return '[' + nl + v.map((x) => pad + enc(x, depth + 1))
        .join(sep) + nl + padEnd + ']';
    }
    const entries = Object.entries(v)
      .filter(([, x]) => x !== undefined);
    if (!entries.length) return '{}';
    return '{' + nl + entries.map(([k, x]) =>
      pad + str(k) + ': ' + enc(x, depth + 1)).join(sep)
      + nl + padEnd + '}';
  };
  return enc(obj, 0);
}

export function jsonRes(status, obj, extra = {}) {
  const headers = { 'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store' };
  for (const [k, v] of Object.entries(extra))
    if (v === null) delete headers[k]; else headers[k] = v;
  return new Response(pyJson(obj, { indent: 1, ensureAscii: false }),
    { status, headers });
}

// python csv.writer default dialect: \r\n rows, quote minimal.
export function csvText(rows) {
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function textRes(status, body, ctype = 'text/plain; charset=utf-8',
                        extra = {}) {
  return new Response(body, { status,
    headers: { 'content-type': ctype, ...extra } });
}

// python html.escape(s, quote=True)
export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

export function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function sha256hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function timingEq(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function bearer(req) {
  const auth = req.headers.get('authorization') || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

export function bearerOk(req, token) {
  return Boolean(token) && timingEq(bearer(req), token);
}

// read a request body with a byte cap; returns Buffer, or null
// when over cap (caller sends its own 413 shape).
export async function readBody(req, cap) {
  const buf = Buffer.from(await req.arrayBuffer());
  return buf.length > cap ? null : buf;
}

// json parse with python json.loads error wording: tenants
// echo str(exc) in 400 bodies, so the wording is observable
// api surface. accepts NaN/Infinity like python does.
export function parseJson(raw) {
  if (!raw || !raw.length) return { payload: {} };
  const s = raw.toString('utf8');
  let i = 0;
  const err = (msg, at = i) => {
    const before = s.slice(0, at);
    const line = before.split('\n').length;
    const col = at - before.lastIndexOf('\n');
    throw new Error(`${msg}: line ${line} column ${col} (char ${at})`);
  };
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  function value() {
    ws();
    if (i >= s.length) err('Expecting value');
    const c = s[i];
    if (c === '{') return object();
    if (c === '[') return array();
    if (c === '"') return string();
    if (s.startsWith('true', i)) { i += 4; return true; }
    if (s.startsWith('false', i)) { i += 5; return false; }
    if (s.startsWith('null', i)) { i += 4; return null; }
    if (s.startsWith('NaN', i)) { i += 3; return NaN; }
    if (s.startsWith('Infinity', i)) { i += 8; return Infinity; }
    if (s.startsWith('-Infinity', i)) { i += 9; return -Infinity; }
    const m = s.slice(i).match(/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/);
    if (m) { i += m[0].length; return Number(m[0]); }
    err('Expecting value');
  }
  function string() {
    const start = i;
    i++;
    let out = '';
    while (i < s.length) {
      const c = s[i];
      if (c === '"') { i++; return out; }
      if (c === '\\') {
        const e = s[i + 1];
        const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b',
          f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e in simple) { out += simple[e]; i += 2; continue; }
        if (e === 'u') {
          const hex = s.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex))
            err('Invalid \\uXXXX escape', i);
          let code = parseInt(hex, 16);
          i += 6;
          if (code >= 0xd800 && code <= 0xdbff
              && s.slice(i, i + 2) === '\\u') {
            const hex2 = s.slice(i + 2, i + 6);
            if (/^[0-9a-fA-F]{4}$/.test(hex2)) {
              const low = parseInt(hex2, 16);
              if (low >= 0xdc00 && low <= 0xdfff) {
                code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
                i += 6;
              }
            }
          }
          out += String.fromCodePoint(code);
          continue;
        }
        err('Invalid \\escape', i);
      }
      if (c < ' ') err('Invalid control character at', i);
      out += c;
      i++;
    }
    err('Unterminated string starting at', start);
  }
  function object() {
    i++;
    const out = {};
    ws();
    if (s[i] === '}') { i++; return out; }
    for (;;) {
      ws();
      if (s[i] !== '"')
        err('Expecting property name enclosed in double quotes');
      const key = string();
      ws();
      if (s[i] !== ':') err("Expecting ':' delimiter");
      i++;
      out[key] = value();
      ws();
      if (s[i] === '}') { i++; return out; }
      if (s[i] !== ',') err("Expecting ',' delimiter");
      i++;
    }
  }
  function array() {
    i++;
    const out = [];
    ws();
    if (s[i] === ']') { i++; return out; }
    for (;;) {
      out.push(value());
      ws();
      if (s[i] === ']') { i++; return out; }
      if (s[i] !== ',') err("Expecting ',' delimiter");
      i++;
    }
  }
  try {
    const payload = value();
    ws();
    if (i < s.length) err('Extra data');
    return { payload };
  } catch (e) { return { error: e.message }; }
}

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new Database(dbPath);
  db.exec('PRAGMA busy_timeout = 10000');
  return db;
}

export function tableCols(db, table) {
  return new Set(db.query(`PRAGMA table_info(${table})`).all()
    .map((r) => r.name));
}

// deploy-token file serve shape shared by the api tenants:
// GET /<tenant>/.deploy-token serves the driver-injected token
// file verbatim, no-store; absent file is a plain 404.
export function deployTokenRes(tokenPath) {
  try {
    const data = fs.readFileSync(tokenPath);
    return new Response(data, { status: 200, headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store' } });
  } catch {
    return textRes(404, 'not found\n');
  }
}

export function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// query params as python parse_qs: name -> [values], blank kept.
export function parseQs(searchParams) {
  const out = {};
  for (const [k, v] of searchParams.entries())
    (out[k] ||= []).push(v);
  return out;
}
