// durable off-box backup + restore. js port of backup.py
// (oz 2026-12-31 python->js); python stays beside as rollback.
// dual destination s3 + r2, sigv4 by hand, same layout:
// deploy-backup/v1/{objects,pointers,config,ledger,manifests}.
// credentials env only, never logged.
import { createHash, createHmac } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync, createReadStream,
} from "node:fs";
import { tmpdir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";

export const PREFIX = "deploy-backup/v1/";
export const STALE_AFTER_SECONDS = 2 * 3600;
export const TMP_SNAPSHOT_KEEP = 10;
const HERE = dirname(fileURLToPath(import.meta.url));

export const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
export const stamp = (d) => iso(d).replace(/[-:]/g, "");
export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

export async function sha256File(path) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest("hex");
}

export class S3Error extends Error {
  constructor(message, status = null) { super(message); this.status = status; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class S3Client {
  constructor(bucket, endpoint, region, accessKey, secretKey, sessionToken = null, fetchFn = null) {
    this.bucket = bucket;
    this.endpoint = endpoint.replace(/\/$/, "");
    this.region = region;
    this.accessKey = accessKey;
    this.secretKey = secretKey;
    this.sessionToken = sessionToken;
    this._fetch = fetchFn || fetch;
  }

  _url(key = "", query = "") {
    const host = new URL(this.endpoint).host;
    const enc = key.split("/").map(encodeURIComponent).join("/");
    const url = host.includes(this.bucket)
      ? `${this.endpoint}/${enc}`
      : `${this.endpoint}/${this.bucket}/${enc}`;
    return url + (query ? `?${query}` : "");
  }

  async _request(method, key = "", { body = Buffer.alloc(0), query = "", headers = null, retries = 10, bodyFile = null, bodySha256 = null, bodySize = null } = {}) {
    const url = this._url(key, query);
    let last = null;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        return await this._requestOnce(method, url, body, headers, { bodyFile, bodySha256, bodySize });
      } catch (exc) {
        if (exc instanceof S3Error) throw exc; // http status: no retry (python parity)
        last = exc;
        if (attempt === retries - 1) throw new S3Error(`${method} ${key}: ${exc.message || exc}`);
        await sleep((1 + attempt * 2) * 1000);
      }
    }
    throw new S3Error(`${method} ${key}: ${last}`);
  }

  async _requestOnce(method, url, body, headers, { bodyFile, bodySha256, bodySize }) {
    const parsed = new URL(url);
    const now = new Date();
    const amz = stamp(now);
    const date = amz.slice(0, 8);
    const payloadHash = bodySha256 || sha256Hex(body);
    const hdrs = { host: parsed.host, "x-amz-date": amz, "x-amz-content-sha256": payloadHash };
    if (this.sessionToken) hdrs["x-amz-security-token"] = this.sessionToken;
    if (headers) for (const [k, v] of Object.entries(headers)) hdrs[k.toLowerCase()] = v;
    const signed = Object.keys(hdrs).sort().join(";");
    const canonicalHeaders = Object.keys(hdrs).sort().map((k) => `${k}:${String(hdrs[k]).trim()}\n`).join("");
    const qs = [...parsed.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    const quote = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    const canonicalQuery = qs.map(([k, v]) => `${quote(k)}=${quote(v)}`).join("&");
    const canonical = [method, parsed.pathname || "/", canonicalQuery, canonicalHeaders, signed, payloadHash].join("\n");
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amz, scope, sha256Hex(canonical)].join("\n");
    let key = createHmac("sha256", "AWS4" + this.secretKey).update(date).digest();
    for (const part of [this.region, "s3", "aws4_request"]) {
      key = createHmac("sha256", key).update(part).digest();
    }
    const signature = createHmac("sha256", key).update(toSign).digest("hex");
    hdrs.Authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
    let data;
    if (method === "GET" || method === "HEAD") data = undefined;
    else if (bodyFile !== null) { hdrs["content-length"] = String(bodySize); data = Bun.file(bodyFile); }
    else data = body;
    const resp = await this._fetch(url, { method, headers: hdrs, body: data, signal: AbortSignal.timeout(60000) });
    const buf = Buffer.from(await resp.arrayBuffer());
    if (resp.status >= 400) {
      throw new S3Error(`${method} ${url} -> ${resp.status}: ${buf.subarray(0, 300).toString("utf8")}`, resp.status);
    }
    const outHeaders = {};
    resp.headers.forEach((v, k) => { outHeaders[k] = v; });
    return [resp.status, outHeaders, buf.subarray(0, 8 * 1024 * 1024)];
  }

  async put(key, body, contentType = "application/octet-stream", sha256 = null) {
    const headers = { "content-type": contentType };
    if (sha256) headers["x-amz-meta-sha256"] = sha256;
    const [status] = await this._request("PUT", key, { body, headers });
    return status;
  }

  async putFile(key, path, contentType = "application/octet-stream", sha256 = null) {
    const headers = { "content-type": contentType };
    if (sha256) headers["x-amz-meta-sha256"] = sha256;
    const [status] = await this._request("PUT", key, {
      headers, bodyFile: path, bodySha256: sha256, bodySize: statSync(path).size,
    });
    return status;
  }

  async head(key) {
    try {
      const [, headers] = await this._request("HEAD", key);
      const out = {};
      for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
      return out;
    } catch (exc) {
      if (exc instanceof S3Error && exc.status === 404) return null;
      throw exc;
    }
  }

  async get(key) {
    const headers = await this.head(key);
    if (headers === null) throw new S3Error(`GET ${key} -> 404`, 404);
    const size = parseInt(headers["content-length"] || "0", 10);
    if (size <= 32768) {
      const [, , data] = await this._request("GET", key);
      return data;
    }
    const chunks = [];
    let offset = 0;
    while (offset < size) {
      const end = Math.min(offset + 32767, size - 1);
      const [, , data] = await this._request("GET", key, { headers: { range: `bytes=${offset}-${end}` } });
      if (data.length !== end - offset + 1) {
        throw new S3Error(`GET ${key} range ${offset}-${end} returned ${data.length} bytes`);
      }
      chunks.push(data);
      offset = end + 1;
    }
    return Buffer.concat(chunks);
  }

  async listKeys(prefix) {
    const keys = {};
    let token = null;
    const unescapeXml = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    while (true) {
      const params = new URLSearchParams({ "list-type": "2", prefix });
      if (token) params.set("continuation-token", token);
      const [, , data] = await this._request("GET", "", { query: params.toString() });
      const xml = data.toString("utf8");
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const k = m[1].match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
        const size = m[1].match(/<Size>(\d+)<\/Size>/)?.[1];
        if (k !== undefined) keys[unescapeXml(k)] = parseInt(size || "0", 10);
      }
      if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return keys;
      token = unescapeXml(xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)[1]);
    }
  }
}

export function destinationsFromEnv(env = process.env) {
  const dests = {};
  let bucket = env.BACKUP_S3_BUCKET;
  if (bucket) {
    const region = env.BACKUP_S3_REGION || "us-east-1";
    const endpoint = env.BACKUP_S3_ENDPOINT || `https://${bucket}.s3.${region}.amazonaws.com`;
    dests.s3 = new S3Client(bucket, endpoint, region,
      env.BACKUP_S3_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID || "",
      env.BACKUP_S3_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY || "",
      env.AWS_SESSION_TOKEN || null);
  }
  bucket = env.BACKUP_R2_BUCKET;
  if (bucket && env.BACKUP_R2_ENDPOINT) {
    dests.r2 = new S3Client(bucket, env.BACKUP_R2_ENDPOINT, "auto",
      env.BACKUP_R2_ACCESS_KEY_ID || "", env.BACKUP_R2_SECRET_ACCESS_KEY || "");
  }
  return dests;
}

// ---------------------------------------------------------------- collect

export function snapshotDb(dbPath, destPath) {
  const src = new Database(dbPath, { readonly: true });
  try {
    src.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  } finally { src.close(); }
}

export function pruneTmpSnapshots(keep = TMP_SNAPSHOT_KEEP, parent = null) {
  parent = parent || tmpdir();
  let names;
  try { names = readdirSync(parent).filter((n) => n.startsWith("deploy-backup-")); }
  catch { return 0; }
  const dirs = [];
  for (const name of names) {
    const path = join(parent, name);
    try { if (statSync(path).isDirectory()) dirs.push([statSync(path).mtimeMs, path]); } catch {}
  }
  dirs.sort((a, b) => b[0] - a[0]);
  let removed = 0;
  for (const [, path] of dirs.slice(Math.max(keep, 0))) {
    try { rmSync(path, { recursive: true }); removed++; } catch {}
  }
  return removed;
}

function jsonItem(obj) {
  // python json.dumps(indent=1, sort_keys=True)
  const raw = Buffer.from(stableStringify(obj));
  return [raw, sha256Hex(raw)];
}

export function stableStringify(obj) {
  if (Array.isArray(obj)) return "[" + obj.map(stableStringify).join(", ") + "]";
  if (obj && typeof obj === "object") {
    const keys = Object.keys(obj).sort();
    if (!keys.length) return "{}";
    // match python indent=1 nested shape loosely: use JSON with sorted keys
    const sorted = {};
    for (const k of keys) sorted[k] = sortDeep(obj[k]);
    return JSON.stringify(sorted, null, 1);
  }
  return JSON.stringify(obj);
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = sortDeep(v[k]);
    return o;
  }
  return v;
}

export async function collect(dbPath, ingestRoot, configFiles = null) {
  const items = {};
  const tmp = join(tmpdir(), `deploy-backup-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(tmp, { recursive: true });
  const snap = join(tmp, "budget.db");
  snapshotDb(dbPath, snap);
  const snapSha = await sha256File(snap);
  const snapSize = statSync(snap).size;
  const conn = new Database(snap, { readonly: true });
  const counts = {};
  for (const table of ["ledger", "ingest_bundles", "ingest_activations", "deployments_seen"]) {
    try { counts[table] = conn.query(`SELECT COUNT(*) AS c FROM ${table}`).get().c; }
    catch { counts[table] = null; }
  }
  let switches = [];
  try { switches = conn.query("SELECT * FROM env_switches ORDER BY slug").all(); } catch {}
  conn.close();
  items["config/switches.json"] = jsonItem({ switches });
  const pointers = {};
  const pointerDir = join(ingestRoot, "pointers");
  if (existsSync(pointerDir)) {
    for (const name of readdirSync(pointerDir).sort()) {
      if (name.endsWith(".json")) {
        const raw = readFileSync(join(pointerDir, name));
        items[`pointers/${name}`] = [raw, sha256Hex(raw)];
        pointers[name.slice(0, -5)] = JSON.parse(raw.toString());
      }
    }
  }
  const objects = {};
  const objectsDir = join(ingestRoot, "objects");
  if (existsSync(objectsDir)) {
    for (const aa of readdirSync(objectsDir).sort()) {
      const sub = join(objectsDir, aa);
      if (!statSync(sub).isDirectory()) continue;
      for (const name of readdirSync(sub).sort()) {
        const path = join(sub, name);
        if (statSync(path).isFile()) objects[name] = path;
      }
    }
  }
  for (const [label, path] of Object.entries(configFiles || {})) {
    if (path && existsSync(path) && statSync(path).isFile()) {
      const raw = readFileSync(path);
      items[`config/${label}`] = [raw, sha256Hex(raw)];
    }
  }
  return {
    items, objects, counts, pointers, switches,
    snapshot: { path: snap, sha256: snapSha, size: snapSize }, tmp,
  };
}

export function defaultConfigFiles() {
  const files = { "ssr-projects.json": join(HERE, "ssr-projects.json") };
  for (const cand of [join(dirname(HERE), "registry.json"), process.env.BACKUP_REGISTRY || ""]) {
    if (cand && existsSync(cand) && statSync(cand).isFile()) { files["registry.json"] = cand; break; }
  }
  return files;
}

// ---------------------------------------------------------------- backup

export async function backupTo(client, collected, at, host) {
  const ts = stamp(at);
  const existing = await client.listKeys(PREFIX + "objects/");
  let uploaded = 0, skipped = 0;
  const objectHashes = {};
  for (const sha of Object.keys(collected.objects).sort()) {
    const path = collected.objects[sha];
    const key = `${PREFIX}objects/${sha.slice(0, 2)}/${sha}`;
    objectHashes[sha] = statSync(path).size;
    if (key in existing) { skipped++; continue; }
    const actual = await sha256File(path);
    if (actual !== sha) {
      throw new S3Error(`object ${sha} on disk hashes to ${actual} — store corrupt, refusing to back up corruption`);
    }
    if (client.putFile) await client.putFile(key, path, undefined, sha);
    else await client.put(key, readFileSync(path), undefined, sha);
    uploaded++;
  }
  const written = {};
  const snapshot = collected.snapshot;
  const snapSha = snapshot.sha256;
  const ledgerKey = `${PREFIX}ledger/${ts}.db`;
  if (client.putFile) await client.putFile(ledgerKey, snapshot.path, undefined, snapSha);
  else await client.put(ledgerKey, readFileSync(snapshot.path), undefined, snapSha);
  written[ledgerKey] = snapSha;
  for (const key of Object.keys(collected.items).sort()) {
    const [data, sha] = collected.items[key];
    const full = PREFIX + key;
    await client.put(full, data, "application/json", sha);
    written[full] = sha;
  }
  const manifest = {
    form: 1,
    created_at: iso(at),
    source_host: host,
    ledger_key: ledgerKey,
    ledger_sha256: snapSha,
    ledger_bytes: snapshot.size,
    counts: collected.counts,
    pointers: collected.pointers,
    switches: collected.switches,
    objects_total: Object.keys(collected.objects).length,
    objects_uploaded: uploaded,
    objects_skipped: skipped,
    object_bytes: Object.values(objectHashes).reduce((a, b) => a + b, 0),
    written,
  };
  const [raw, manifestSha] = jsonItem(manifest);
  const manifestKey = `${PREFIX}manifests/${ts}.json`;
  await client.put(manifestKey, raw, "application/json", manifestSha);
  const [latest] = jsonItem({
    manifest_key: manifestKey, manifest_sha256: manifestSha,
    ledger_key: ledgerKey, ledger_sha256: snapSha, created_at: iso(at),
  });
  await client.put(`${PREFIX}manifests/latest.json`, latest, "application/json");
  await client.put(`${PREFIX}ledger/latest.json`, latest, "application/json");
  for (const [key, sha] of [[manifestKey, manifestSha], [ledgerKey, snapSha]]) {
    const headers = await client.head(key);
    if (!headers) throw new S3Error(`verify failed: ${key} missing after put`);
    const metaSha = headers["x-amz-meta-sha256"];
    if (metaSha && metaSha !== sha) {
      throw new S3Error(`verify failed: ${key} sha metadata ${metaSha} != ${sha}`);
    }
  }
  manifest.manifest_key = manifestKey;
  manifest.manifest_sha256 = manifestSha;
  return manifest;
}

export async function runBackup(dbPath, ingestRoot, destinations = null, at = null, configFiles = null) {
  at = at || new Date();
  destinations = destinations !== null ? destinations : destinationsFromEnv();
  if (!Object.keys(destinations).length) {
    return { ok: false, error: "no backup destination configured (BACKUP_S3_BUCKET / BACKUP_R2_BUCKET)", destinations: {} };
  }
  pruneTmpSnapshots();
  const collected = await collect(dbPath, ingestRoot, configFiles || defaultConfigFiles());
  try {
    const host = hostname();
    const results = {};
    for (const name of Object.keys(destinations).sort()) {
      const client = destinations[name];
      try {
        const manifest = await backupTo(client, collected, at, host);
        results[name] = { ok: true, bucket: client.bucket, manifest };
      } catch (exc) {
        results[name] = { ok: false, bucket: client.bucket, error: `${exc.constructor.name}: ${exc.message}` };
      }
    }
    return {
      ok: Object.values(results).some((r) => r.ok),
      at: iso(at), destinations: results, counts: collected.counts,
    };
  } finally {
    if (collected.tmp) rmSync(collected.tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- restore

export async function restoreFrom(client, targetDir) {
  const latest = JSON.parse((await client.get(`${PREFIX}manifests/latest.json`)).toString());
  const manifestRaw = await client.get(latest.manifest_key);
  if (sha256Hex(manifestRaw) !== latest.manifest_sha256) throw new S3Error("manifest hash mismatch on restore");
  const manifest = JSON.parse(manifestRaw.toString());
  const dataDir = join(targetDir, "data");
  const ingestDir = join(dataDir, "ingest");
  mkdirSync(join(ingestDir, "objects"), { recursive: true });
  mkdirSync(join(ingestDir, "pointers"), { recursive: true });
  mkdirSync(join(targetDir, "config"), { recursive: true });
  const ledger = await client.get(manifest.ledger_key);
  if (sha256Hex(ledger) !== manifest.ledger_sha256) throw new S3Error("ledger snapshot hash mismatch on restore");
  writeFileSync(join(dataDir, "budget.db"), ledger);
  const objects = await client.listKeys(PREFIX + "objects/");
  let restoredObjects = 0;
  for (const key of Object.keys(objects).sort()) {
    const sha = key.split("/").pop();
    const data = await client.get(key);
    if (sha256Hex(data) !== sha) throw new S3Error(`object ${sha} hash mismatch on restore`);
    const sub = join(ingestDir, "objects", sha.slice(0, 2));
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, sha), data);
    restoredObjects++;
  }
  const restoredFiles = [];
  for (const key of Object.keys(manifest.written).sort()) {
    const sha = manifest.written[key];
    if (key === manifest.ledger_key) continue;
    const rel = key.slice(PREFIX.length);
    const data = await client.get(key);
    if (sha256Hex(data) !== sha) throw new S3Error(`${key} hash mismatch on restore`);
    const dest = rel.startsWith("pointers/") ? join(ingestDir, rel) : join(targetDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, data);
    restoredFiles.push(rel);
  }
  manifest.manifest_sha256 = latest.manifest_sha256;
  return { manifest, objects_restored: restoredObjects, files_restored: restoredFiles, target: targetDir };
}

// ---------------------------------------------------------------- status

export function backupStatus(metaValue, at = null) {
  at = at || new Date();
  if (!metaValue) {
    return {
      configured: Object.keys(destinationsFromEnv()).length > 0,
      last_run_at: null, stale: true, destinations: {},
      note: "no backup has run yet",
    };
  }
  let stored;
  try { stored = JSON.parse(metaValue); } catch {
    return { configured: true, last_run_at: null, stale: true, destinations: {}, error: "stored backup status unreadable" };
  }
  const dests = {};
  for (const [name, result] of Object.entries(stored.destinations || {})) {
    const entry = {
      ok: result.ok ?? null, bucket: result.bucket ?? null,
      last_success_at: result.last_success_at ?? null,
    };
    if (result.error) entry.error = result.error;
    const last = result.last_success_at;
    entry.stale = !last || (at - new Date(last)) / 1000 > STALE_AFTER_SECONDS;
    dests[name] = entry;
  }
  return {
    configured: true,
    last_run_at: stored.at ?? null,
    stale: Object.keys(dests).length ? Object.values(dests).every((d) => d.stale) : true,
    destinations: dests,
  };
}

export function mergeStatus(previousJson, runResult) {
  let previous = {};
  if (previousJson) { try { previous = JSON.parse(previousJson); } catch { previous = {}; } }
  const dests = {};
  for (const [name, result] of Object.entries(runResult.destinations)) {
    const prev = (previous.destinations || {})[name] || {};
    dests[name] = {
      ok: result.ok,
      bucket: result.bucket ?? null,
      error: result.error ?? null,
      last_success_at: result.ok ? runResult.at : (prev.last_success_at ?? null),
    };
  }
  return JSON.stringify({ at: runResult.at, destinations: dests });
}

// ---------------------------------------------------------------- cli

function defaultDb() {
  return process.env.BUDGET_DB || join(HERE, "data", "budget.db");
}
function defaultIngest(dbPath) {
  return process.env.INGEST_ROOT || join(dirname(dbPath), "ingest");
}

async function main(argv) {
  if (!argv.length || !["backup", "restore", "status"].includes(argv[0])) {
    console.error("backup [--db PATH] [--ingest-root PATH]\nrestore --dest s3|r2 --target DIR\nstatus");
    return 6;
  }
  const cmd = argv[0];
  const dests = destinationsFromEnv();
  if (cmd === "status") {
    const out = {};
    for (const [n, c] of Object.entries(dests)) out[n] = c.bucket;
    console.log(JSON.stringify({ destinations: out }, null, 1));
    return Object.keys(dests).length ? 0 : 4;
  }
  if (cmd === "backup") {
    const db = defaultDb();
    const result = await runBackup(db, defaultIngest(db), dests);
    const summary = { ok: result.ok, at: result.at ?? null, counts: result.counts ?? null, destinations: {} };
    for (const [n, r] of Object.entries(result.destinations)) {
      const { manifest, ...rest } = r;
      summary.destinations[n] = rest;
    }
    console.log(JSON.stringify(summary, null, 1));
    return result.ok ? 0 : 5;
  }
  let destName = null, target = null;
  const args = argv.slice(1);
  while (args.length) {
    const flag = args.shift();
    if (flag === "--dest") destName = args.shift();
    else if (flag === "--target") target = args.shift();
  }
  if (!(destName in dests) || !target) {
    console.error("restore needs --dest <configured> --target DIR");
    return 6;
  }
  const evidence = await restoreFrom(dests[destName], target);
  const manifest = evidence.manifest;
  delete evidence.manifest;
  evidence.manifest_created_at = manifest.created_at;
  evidence.counts = manifest.counts;
  console.log(JSON.stringify(evidence, null, 1));
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
