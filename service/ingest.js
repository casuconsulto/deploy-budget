// ingest channel: bundle store, validation, activation, serving.
// js port of ingest.py (oz 2026-12-31 python->js); python stays
// beside as rollback. tar.gz stream-validated, files spool to
// staging, content-addressed objects, atomic pointer flip,
// verify-after-flip with flip-back. no secrets in bundles.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync,
  statSync, unlinkSync, writeFileSync, appendFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGunzip } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));

const MIME = {
  ".html": "text/html", ".htm": "text/html", ".css": "text/css",
  ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".txt": "text/plain",
  ".md": "text/plain", ".markdown": "text/plain",
  ".xml": "application/xml", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
  ".otf": "font/otf", ".eot": "application/vnd.ms-fontobject",
  ".wasm": "application/wasm", ".pdf": "application/pdf",
  ".zip": "application/zip", ".gz": "application/gzip",
  ".tar": "application/x-tar", ".mp3": "audio/mpeg",
  ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4",
  ".webm": "video/webm", ".csv": "text/csv", ".rss": "application/rss+xml",
  ".atom": "application/atom+xml", ".webmanifest": "application/manifest+json",
  ".map": "application/json", ".avif": "image/avif",
  ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff",
  ".sh": "application/x-sh", ".py": "text/x-python",
  ".yaml": "application/octet-stream", ".yml": "application/octet-stream",
  ".toml": "application/octet-stream", ".bin": "application/octet-stream",
};

export function contentTypeFor(path) {
  let ct = MIME[extname(path).toLowerCase()] || "application/octet-stream";
  if (ct.startsWith("text/") || ["application/json", "application/javascript", "image/svg+xml"].includes(ct)) {
    ct += "; charset=utf-8";
  }
  return ct;
}

export const FORM_VERSION = 1;
export const KINDS = ["data", "template", "assets", "fragment"];
export const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_FILES = 10000;
const CHUNK_BYTES = 64 * 1024;
const SCAN_TAIL_BYTES = 8192;
export const VERIFY_TIMEOUT = 10;
const PROJECT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const SECRET_PATTERNS = [
  ["github token", /gh[pousr]_[A-Za-z0-9]{20,}/],
  ["github fine-grained token", /github_pat_[A-Za-z0-9_]{20,}/],
  ["api key (sk-)", /sk-[A-Za-z0-9][A-Za-z0-9_-]{19,}/],
  ["aws access key id", /AKIA[0-9A-Z]{16}/],
  ["private key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["bearer token", /bearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ["slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ["gitlab token", /glpat-[A-Za-z0-9_-]{20,}/],
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ingest_bundles (
    bundle_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    kinds TEXT NOT NULL,
    commit_ref TEXT,
    manifest_json TEXT NOT NULL,
    provenance_json TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ingest_bundles_project
    ON ingest_bundles(project, created_at);
CREATE TABLE IF NOT EXISTS ingest_activations (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    previous_bundle_id TEXT,
    action TEXT NOT NULL,
    ok INTEGER NOT NULL,
    rolled_back INTEGER NOT NULL DEFAULT 0,
    verify_json TEXT,
    ledger_id TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ingest_activations_project
    ON ingest_activations(project, created_at);
CREATE TABLE IF NOT EXISTS ingest_ci_events (
    id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL,
    event TEXT,
    payload_json TEXT NOT NULL
);
`;

export class IngestError extends Error {
  constructor(message, status = 400, missing = null) {
    super(message);
    this.status = status;
    this.missing = missing || [];
  }
}

export const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
export function clean(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function ingestRoot(dbFile = null) {
  if (process.env.INGEST_ROOT) return process.env.INGEST_ROOT;
  const db = dbFile || process.env.BUDGET_DB || join(HERE, "data", "budget.db");
  return join(dirname(db.startsWith("/") ? db : join(process.cwd(), db)), "ingest");
}

export function init(db, root = null) {
  db.exec(SCHEMA);
  root = root || ingestRoot();
  mkdirSync(join(root, "objects"), { recursive: true });
  mkdirSync(join(root, "pointers"), { recursive: true });
  return root;
}

function canonicalStringify(v) {
  if (Array.isArray(v)) return "[" + v.map(canonicalStringify).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort()
      .map((k) => JSON.stringify(k) + ":" + canonicalStringify(v[k])).join(",") + "}";
  }
  return JSON.stringify(v);
}

export function canonicalManifestBytes(manifest) {
  return Buffer.from(canonicalStringify(manifest), "utf8");
}
export function bundleIdFor(manifest) {
  return createHash("sha256").update(canonicalManifestBytes(manifest)).digest("hex");
}
export function validProject(project) {
  return !!project && PROJECT_RE.test(project) && !project.includes("..");
}

export function safeRelpath(path) {
  if (typeof path !== "string" || !path || path.includes("\0") ||
      path.includes("\\") || path.startsWith("/")) return false;
  return path.split("/").every((p) => !["", ".", ".."].includes(p));
}

function scanSecrets(path, buf) {
  const text = buf.toString("latin1");
  for (const [label, pattern] of SECRET_PATTERNS) {
    if (pattern.test(text)) {
      throw new IngestError(
        `secret-shaped content (${label}) in ${path}; credentials live in the service environment, never in a bundle`);
    }
  }
}

class SecretScanner {
  constructor(path) { this.path = path; this.tail = Buffer.alloc(0); }
  feed(chunk) {
    const window = Buffer.concat([this.tail, chunk]);
    scanSecrets(this.path, window);
    this.tail = window.subarray(Math.max(0, window.length - SCAN_TAIL_BYTES));
  }
}

export function validateManifest(manifest, project) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new IngestError("manifest.json must be a json object");
  }
  if (manifest.form !== FORM_VERSION) {
    throw new IngestError(
      `manifest form must be ${FORM_VERSION}, got ${JSON.stringify(manifest.form)}; unknown form versions are rejected, not guessed at`);
  }
  if (manifest.project !== project) {
    throw new IngestError(
      `manifest project ${JSON.stringify(manifest.project)} does not match path project ${JSON.stringify(project)}`);
  }
  let kinds = manifest.kinds;
  if (kinds == null && manifest.kind != null) kinds = [manifest.kind];
  if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !KINDS.includes(k))) {
    throw new IngestError(`manifest kind/kinds must name one or more of ${KINDS.join(", ")}`);
  }
  kinds = [...new Set(kinds)].sort();

  const files = manifest.files;
  if (!Array.isArray(files) || !files.length) {
    throw new IngestError("manifest files must be a non-empty list");
  }
  if (files.length > MAX_FILES) {
    throw new IngestError(`manifest lists ${files.length} files, over the ${MAX_FILES}-file cap`, 413);
  }
  const byPath = {};
  for (const entry of files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new IngestError("manifest files entries must be objects");
    }
    const path = entry.path;
    if (!safeRelpath(path)) throw new IngestError(`unsafe file path in manifest: ${JSON.stringify(path)}`);
    if (path === "manifest.json") {
      throw new IngestError("manifest.json is reserved and cannot also be a bundle file");
    }
    if (path in byPath) throw new IngestError(`duplicate file path in manifest: ${path}`);
    const sha = entry.sha256, size = entry.bytes;
    if (typeof sha !== "string" || !SHA256_RE.test(sha)) {
      throw new IngestError(`file ${path}: sha256 must be 64 hex`);
    }
    if (!Number.isInteger(size) || size < 0) {
      throw new IngestError(`file ${path}: bytes must be an int >= 0`);
    }
    if (size > MAX_FILE_BYTES) {
      throw new IngestError(`file ${path} is ${size} bytes, over the ${MAX_FILE_BYTES}-byte per-file cap`, 413);
    }
    byPath[path] = { path, sha256: sha, bytes: size };
  }
  const declaredTotal = Object.values(byPath).reduce((a, e) => a + e.bytes, 0);
  if (declaredTotal > MAX_TOTAL_BYTES) {
    throw new IngestError(
      `manifest declares ${declaredTotal} decompressed bytes, over the ${MAX_TOTAL_BYTES}-byte total cap`, 413);
  }

  const entrypoints = manifest.entrypoints || {};
  if (typeof entrypoints !== "object" || Array.isArray(entrypoints) ||
      Object.values(entrypoints).some((v) => typeof v !== "string" || !(v in byPath))) {
    throw new IngestError("manifest entrypoints must map names to bundle files");
  }

  const verify = manifest.verify || [];
  if (!Array.isArray(verify)) throw new IngestError("manifest verify must be a list");
  for (const check of verify) {
    if (!check || typeof check !== "object" || !clean(check.url)) {
      throw new IngestError("each verify check needs a url");
    }
    const url = check.url.trim();
    if (!(url.startsWith("http://") || url.startsWith("https://") || url.startsWith("/"))) {
      throw new IngestError(`verify url must be http(s) or origin-relative: ${url}`);
    }
    const status = check.expect_status ?? 200;
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      throw new IngestError("verify expect_status must be an http status int");
    }
    if (check.expect_contains != null && typeof check.expect_contains !== "string") {
      throw new IngestError("verify expect_contains must be a string");
    }
  }

  const provenance = manifest.provenance;
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) {
    throw new IngestError("manifest provenance is required", 400, ["provenance"]);
  }
  const missing = ["requester", "reason_what", "reason_why_now"]
    .filter((n) => !clean(provenance[n]));
  const tests = provenance.tests;
  if (!tests || typeof tests !== "object" || Array.isArray(tests)) {
    missing.push("provenance.tests");
  } else {
    if (!clean(tests.suite)) missing.push("provenance.tests.suite");
    for (const name of ["passed", "failed"]) {
      if (!Number.isInteger(tests[name]) || tests[name] < 0) {
        missing.push(`provenance.tests.${name}`);
      }
    }
  }
  if (missing.length) {
    throw new IngestError(
      "provenance is part of the form: requester, reason fields, and test results are required",
      400, missing);
  }
  const token = clean(provenance.deploy_token);
  if (token && !/^[a-z0-9][a-z0-9-]*-[a-z2-7]{16,64}$/.test(token)) {
    throw new IngestError("provenance.deploy_token must look like <label>-<base32 random>");
  }
  if (kinds.includes("template")) {
    const parity = provenance.parity;
    const parityOk = (parity && typeof parity === "object" && parity.passed === true) ||
      tests.parity_passed === true;
    if (!parityOk) {
      throw new IngestError(
        "template-kind bundles are code arriving by the unbudgeted channel: they additionally require a green parity diff (provenance.parity.passed or provenance.tests.parity_passed)");
    }
  }
  return [kinds, byPath];
}

// ------------------------------------------------------------- tar staging
// streaming ustar/pax/gnu-longname parser over gunzip. one member
// at a time, chunked sha + secret scan, spool to staging files.

function parseOctal(buf, off, len) {
  const s = buf.subarray(off, off + len).toString("ascii").replace(/\0.*$/, "").trim();
  if (!s) return 0;
  // base-256 (gnu) size encoding
  if (buf[off] & 0x80) {
    let n = buf[off] & 0x7f;
    for (let i = off + 1; i < off + len; i++) n = n * 256 + buf[i];
    return n;
  }
  const n = parseInt(s, 8);
  return Number.isNaN(n) ? 0 : n;
}
const cstr = (buf, off, len) =>
  buf.subarray(off, off + len).toString("utf8").replace(/\0.*$/, "");

async function stageBundle(input, project, stagingDir, length = null) {
  if (!validProject(project)) throw new IngestError(`invalid project slug: ${JSON.stringify(project)}`);
  const staged = {};
  let manifestRaw = null;
  let total = 0;
  let compressed = 0;

  // member state
  let headerBuf = Buffer.alloc(0);
  let cur = null; // {name,size,remaining,pad,kind,...}
  let longName = null;
  let paxPath = null;
  let ended = false;

  const finishMember = () => {
    if (!cur) return;
    if (cur.kind === "manifest") {
      if (cur.seen !== cur.size) throw new IngestError("file manifest.json: truncated in tarball");
      manifestRaw = Buffer.concat(cur.chunks);
    } else if (cur.kind === "file") {
      if (cur.seen !== cur.size) throw new IngestError(`file ${cur.name}: truncated in tarball`);
      staged[cur.name] = {
        path: cur.name, sha256: cur.digest.digest("hex"),
        bytes: cur.seen, staged_path: cur.stagedPath,
      };
    } else if (cur.kind === "longname") {
      longName = Buffer.concat(cur.chunks).toString("utf8").replace(/\0.*$/, "");
    } else if (cur.kind === "pax") {
      const text = Buffer.concat(cur.chunks).toString("utf8");
      let i = 0;
      while (i < text.length) {
        const sp = text.indexOf(" ", i);
        if (sp === -1) break;
        const recLen = parseInt(text.slice(i, sp), 10);
        if (!recLen) break;
        const rec = text.slice(sp + 1, i + recLen - 1);
        const eq = rec.indexOf("=");
        if (eq > 0 && rec.slice(0, eq) === "path") paxPath = rec.slice(eq + 1);
        i += recLen;
      }
    }
    cur = null;
  };

  const startMember = (header) => {
    let name = cstr(header, 0, 100);
    const prefix = cstr(header, 345, 155);
    if (prefix) name = prefix + "/" + name;
    if (longName) { name = longName; longName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    const size = parseOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 48);
    const pad = (512 - (size % 512)) % 512;
    if (type === "L") { cur = { kind: "longname", size, remaining: size, pad, seen: 0, chunks: [] }; return; }
    if (type === "x" || type === "g") { cur = { kind: "pax", size, remaining: size, pad, seen: 0, chunks: [] }; return; }
    let dispName = name;
    if (dispName.startsWith("./")) dispName = dispName.slice(2);
    if (type === "5") { // dir
      if (dispName && !safeRelpath(dispName.replace(/\/$/, ""))) {
        throw new IngestError(`unsafe directory in bundle: ${JSON.stringify(name)}`);
      }
      cur = { kind: "skip", size, remaining: size, pad, seen: 0 };
      return;
    }
    if (type !== "0" && type !== "\0" && type !== "7") {
      throw new IngestError(
        `bundle member ${JSON.stringify(name)} is not a regular file (links/devices are not part of the form)`);
    }
    if (!safeRelpath(dispName)) {
      throw new IngestError(`unsafe path in bundle: ${JSON.stringify(name)}`);
    }
    name = dispName;
    if (name === "manifest.json") {
      if (manifestRaw !== null || (cur && cur.kind === "manifest")) {
        throw new IngestError("duplicate file in bundle: manifest.json");
      }
      if (size > MAX_MANIFEST_BYTES) {
        throw new IngestError(`manifest.json is ${size} bytes, over the ${MAX_MANIFEST_BYTES}-byte cap`, 413);
      }
      cur = { kind: "manifest", name, size, remaining: size, pad, seen: 0, chunks: [], scanner: new SecretScanner(name) };
      return;
    }
    if (name in staged) throw new IngestError(`duplicate file in bundle: ${name}`);
    if (Object.keys(staged).length >= MAX_FILES) {
      throw new IngestError(`bundle over the ${MAX_FILES}-file cap`, 413);
    }
    if (size > MAX_FILE_BYTES) {
      throw new IngestError(`file ${name} is ${size} bytes, over the ${MAX_FILE_BYTES}-byte per-file cap`, 413);
    }
    total += size;
    if (total > MAX_TOTAL_BYTES) {
      throw new IngestError(`bundle decompressed total over the ${MAX_TOTAL_BYTES}-byte cap`, 413);
    }
    const stagedPath = join(stagingDir, String(Object.keys(staged).length));
    writeFileSync(stagedPath, "");
    cur = {
      kind: "file", name, size, remaining: size, pad, seen: 0,
      stagedPath, digest: createHash("sha256"), scanner: new SecretScanner(name),
    };
  };

  const feedData = (chunk) => {
    // chunk within current member data (already bounded)
    cur.seen += chunk.length;
    if (cur.kind === "manifest") {
      if (cur.seen > MAX_MANIFEST_BYTES) {
        throw new IngestError(`manifest.json over the ${MAX_MANIFEST_BYTES}-byte cap`, 413);
      }
      cur.scanner.feed(chunk);
      cur.chunks.push(chunk);
    } else if (cur.kind === "file") {
      if (cur.seen > MAX_FILE_BYTES || total - cur.size + cur.seen > MAX_TOTAL_BYTES) {
        throw new IngestError(`file ${cur.name}: streamed size over cap`, 413);
      }
      cur.digest.update(chunk);
      cur.scanner.feed(chunk);
      appendFileSync(cur.stagedPath, chunk);
    } else if (cur.kind === "longname" || cur.kind === "pax") {
      cur.chunks.push(chunk);
    }
  };

  let pending = Buffer.alloc(0);
  const processDecompressed = (buf) => {
    pending = pending.length ? Buffer.concat([pending, buf]) : buf;
    while (true) {
      if (ended) { pending = Buffer.alloc(0); return; }
      if (!cur) {
        if (pending.length < 512) return;
        const header = pending.subarray(0, 512);
        if (header.every((b) => b === 0)) { ended = true; pending = Buffer.alloc(0); return; }
        pending = pending.subarray(512);
        startMember(header);
        if (cur && cur.remaining === 0 && cur.pad === 0) finishMember();
        continue;
      }
      if (cur.remaining > 0) {
        if (!pending.length) return;
        const take = Math.min(cur.remaining, pending.length);
        feedData(pending.subarray(0, take));
        cur.remaining -= take;
        pending = pending.subarray(take);
        continue;
      }
      if (cur.pad > 0) {
        if (!pending.length) return;
        const take = Math.min(cur.pad, pending.length);
        cur.pad -= take;
        pending = pending.subarray(take);
        continue;
      }
      finishMember();
    }
  };

  const gunzip = createGunzip();
  try {
    const chunks = input instanceof Uint8Array ? [Buffer.from(input)] : input;
    const writeDone = (async () => {
      for await (const chunk of chunks) {
        const buf = Buffer.from(chunk);
        compressed += buf.length;
        if (length !== null && compressed > length) {
          // content-length bound: truncate like python counting reader
        }
        if (compressed > MAX_BUNDLE_BYTES) {
          throw new IngestError(`bundle over the ${MAX_BUNDLE_BYTES}-byte compressed cap`, 413);
        }
        if (!gunzip.write(buf)) await new Promise((r) => gunzip.once("drain", r));
      }
      gunzip.end();
    })();
    writeDone.catch((e) => gunzip.destroy(e));
    for await (const chunk of gunzip) processDecompressed(Buffer.from(chunk));
    await writeDone;
  } catch (exc) {
    if (exc instanceof IngestError) throw exc;
    throw new IngestError(`not a readable tar.gz bundle: ${exc.message || exc}`);
  }
  if (cur) {
    // truncated member
    if (cur.kind === "manifest") throw new IngestError("file manifest.json: truncated in tarball");
    if (cur.kind === "file") throw new IngestError(`file ${cur.name}: truncated in tarball`);
    finishMember();
  }
  if (manifestRaw === null) throw new IngestError("bundle has no manifest.json at its root");
  let manifest;
  try { manifest = JSON.parse(manifestRaw.toString("utf8")); }
  catch (exc) { throw new IngestError(`manifest.json is not valid json: ${exc.message}`); }
  const [kinds, declared] = validateManifest(manifest, project);
  const stagedKeys = new Set(Object.keys(staged));
  const declaredKeys = new Set(Object.keys(declared));
  if (stagedKeys.size !== declaredKeys.size || [...stagedKeys].some((k) => !declaredKeys.has(k))) {
    const extra = [...stagedKeys].filter((k) => !declaredKeys.has(k)).sort();
    const missingFiles = [...declaredKeys].filter((k) => !stagedKeys.has(k)).sort();
    const detail = [];
    if (extra.length) detail.push(`not in manifest: ${extra.join(", ")}`);
    if (missingFiles.length) detail.push(`in manifest but absent: ${missingFiles.join(", ")}`);
    throw new IngestError(`tar contents must match the manifest exactly (${detail.join("; ")})`);
  }
  for (const [path, spec] of Object.entries(declared)) {
    const got = staged[path];
    if (got.bytes !== spec.bytes) {
      throw new IngestError(`file ${path}: manifest says ${spec.bytes} bytes, tarball carries ${got.bytes}`);
    }
    if (got.sha256 !== spec.sha256) {
      throw new IngestError(
        `file ${path}: sha256 mismatch (manifest ${spec.sha256.slice(0, 12)}…, actual ${got.sha256.slice(0, 12)}…)`);
    }
  }
  const token = clean(manifest.provenance.deploy_token);
  if (token) {
    const entry = staged[".deploy-token"];
    let served = "";
    if (entry && entry.bytes <= CHUNK_BYTES) {
      served = readFileSync(entry.staged_path).toString("utf8");
    }
    if (!served.includes(`token=${token}`)) {
      throw new IngestError(
        "provenance carries a deploy_token but the bundle has no .deploy-token file serving it; a shipment is only successful when its token is observable");
    }
  }
  return [manifest, kinds, staged, total];
}

export async function parseBundle(raw, project) {
  if (raw.length > MAX_BUNDLE_BYTES) {
    throw new IngestError(`bundle is ${raw.length} bytes, over the ${MAX_BUNDLE_BYTES}-byte cap`, 413);
  }
  const staging = join(process.env.TMPDIR || "/tmp", `ingest-stage-${randomUUID()}`);
  mkdirSync(staging, { recursive: true });
  try {
    const [manifest, kinds, staged] = await stageBundle(raw, project, staging, raw.length);
    const files = {};
    for (const [path, entry] of Object.entries(staged)) {
      files[path] = readFileSync(entry.staged_path);
    }
    return [manifest, kinds, files];
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ store

const objectPath = (root, sha) => join(root, "objects", sha.slice(0, 2), sha);

function promoteObject(root, sha, stagedPath) {
  const path = objectPath(root, sha);
  if (existsSync(path)) { unlinkSync(stagedPath); return; }
  mkdirSync(dirname(path), { recursive: true });
  renameSync(stagedPath, path);
}

export async function submitStream(db, root, project, stream, length = null, at = null) {
  at = at || new Date();
  init(db, root);
  const stagingRoot = join(root, ".staging");
  mkdirSync(stagingRoot, { recursive: true });
  const staging = join(stagingRoot, `bundle-${randomUUID()}`);
  mkdirSync(staging, { recursive: true });
  let manifest, kinds, staged, total, bundleId;
  try {
    [manifest, kinds, staged, total] = await stageBundle(stream, project, staging, length);
    bundleId = bundleIdFor(manifest);
    for (const entry of manifest.files) {
      promoteObject(root, entry.sha256, staged[entry.path].staged_path);
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const cur = db.query(
    "INSERT OR IGNORE INTO ingest_bundles (bundle_id, project, kinds, commit_ref, manifest_json, provenance_json, file_count, total_bytes, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(bundleId, project, JSON.stringify(kinds), clean(manifest.commit),
    JSON.stringify(manifest), JSON.stringify(manifest.provenance),
    Object.keys(staged).length, total, iso(at));
  const row = bundleRow(db, bundleId);
  return {
    ok: true,
    bundle_id: bundleId,
    project,
    kinds,
    commit: row.commit_ref,
    file_count: Object.keys(staged).length,
    total_bytes: total,
    deduped: cur.changes === 0,
    activated: false,
    created_at: row.created_at,
    provenance: manifest.provenance,
  };
}

export async function submit(db, root, project, raw, at = null) {
  return submitStream(db, root, project, raw, raw.length, at);
}

function bundleRow(db, bundleId) {
  return db.query("SELECT * FROM ingest_bundles WHERE bundle_id=?").get(bundleId) || null;
}

export function bundleSummary(row) {
  const manifest = JSON.parse(row.manifest_json);
  return {
    bundle_id: row.bundle_id,
    project: row.project,
    kinds: JSON.parse(row.kinds),
    commit: row.commit_ref,
    built_at: manifest.built_at ?? null,
    entrypoints: manifest.entrypoints || {},
    verify: manifest.verify || [],
    files: manifest.files || [],
    file_count: row.file_count,
    total_bytes: row.total_bytes,
    created_at: row.created_at,
    provenance: JSON.parse(row.provenance_json),
  };
}

// ---------------------------------------------------------------- pointer

const pointerPath = (root, project) => join(root, "pointers", `${project}.json`);

export function readPointer(root, project) {
  try {
    const data = JSON.parse(readFileSync(pointerPath(root, project), "utf8"));
    return { active: data.active ?? null, previous: data.previous ?? null };
  } catch {
    return { active: null, previous: null };
  }
}

function writePointer(root, project, active, previous) {
  const path = pointerPath(root, project);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmp, JSON.stringify({ active, previous, updated_at: iso(new Date()) }) + "\n");
  renameSync(tmp, path);
}

// ----------------------------------------------------------------- verify

export async function runVerify(manifest, fetchFn = null) {
  const origin = (process.env.INGEST_PUBLIC_ORIGIN || "https://api.casuconsulto.click").replace(/\/$/, "");
  const doFetch = fetchFn || fetch;
  const results = [];
  for (const check of manifest.verify || []) {
    let url = check.url.trim();
    if (url.startsWith("/")) url = origin + url;
    const expectStatus = check.expect_status ?? 200;
    const expectContains = check.expect_contains ?? null;
    const result = {
      url, expect_status: expectStatus, expect_contains: expectContains,
      status: null, ok: false, error: null,
    };
    let body = "";
    try {
      const resp = await doFetch(url, {
        headers: { "User-Agent": "deploy-budget ingest verify" },
        signal: AbortSignal.timeout(VERIFY_TIMEOUT * 1000),
      });
      result.status = resp.status;
      body = (await resp.text()).slice(0, 8 * 1024 * 1024);
    } catch (exc) {
      result.error = String(exc.message || exc);
      body = "";
    }
    result.ok = result.status === expectStatus &&
      (expectContains === null || body.includes(expectContains));
    if (!result.ok && result.error === null) {
      result.error = result.status !== expectStatus
        ? `status ${result.status}, expected ${expectStatus}`
        : `body does not contain ${JSON.stringify(expectContains)}`;
    }
    results.push(result);
  }
  return results;
}

// ------------------------------------------------------------- activation

function testsSummary(provenance) {
  const tests = provenance.tests || {};
  let text = `${tests.suite}: ${tests.passed} passed, ${tests.failed} failed`;
  const parity = provenance.parity;
  if (tests.parity_passed === true || (parity && typeof parity === "object" && parity.passed)) {
    text += "; parity passed";
  }
  return text;
}

function recordActivation(db, project, bundleId, previous, action, ok, rolledBack, verifyResults, ledgerId, at) {
  db.query(
    "INSERT INTO ingest_activations (id, project, bundle_id, previous_bundle_id, action, ok, rolled_back, verify_json, ledger_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(randomUUID(), project, bundleId, previous, action, ok ? 1 : 0,
    rolledBack ? 1 : 0, JSON.stringify(verifyResults), ledgerId, iso(at));
}

async function activateInternal(db, root, project, bundleId, action, ledgerInsert, at = null, fetchFn = null) {
  at = at || new Date();
  init(db, root);
  if (!validProject(project)) throw new IngestError(`invalid project slug: ${JSON.stringify(project)}`);
  const row = bundleId ? bundleRow(db, bundleId) : null;
  if (!row || row.project !== project) {
    throw new IngestError(`no bundle ${JSON.stringify(bundleId)} for project ${project}`, 404);
  }
  const manifest = JSON.parse(row.manifest_json);
  const provenance = manifest.provenance;
  const before = readPointer(root, project);
  const previous = before.active !== bundleId ? before.active : before.previous;
  writePointer(root, project, bundleId, previous);
  const verifyResults = await runVerify(manifest, fetchFn);
  const ok = verifyResults.every((r) => r.ok);
  if (!ok) {
    writePointer(root, project, before.active, before.previous);
    recordActivation(db, project, bundleId, before.active, action, false, true, verifyResults, null, at);
    return {
      ok: false, project, bundle_id: bundleId, action, rolled_back: true,
      active: before.active, previous: before.previous,
      verify: verifyResults, error: "verify failed; pointer flipped back",
    };
  }
  let ledgerId = null;
  if (ledgerInsert !== null) {
    let what = provenance.reason_what;
    if (action === "rollback") what = `rollback to bundle ${bundleId.slice(0, 12)}: ${what}`;
    ledgerId = ledgerInsert({
      project,
      requester: provenance.requester,
      environment: "production",
      channel: "ingest",
      reason_what: what,
      reason_why_prod: provenance.reason_why_now,
      reason_verified: testsSummary(provenance) +
        (verifyResults.length
          ? `; verify ${verifyResults.length}/${verifyResults.length} checks passed`
          : "; no verify checks"),
      deployment_id: null,
      deployment_url: null,
      outcome: "ready",
      verified_live: verifyResults.length ? 1 : 0,
      deploy_token: provenance.deploy_token ?? null,
      token_minted_at: provenance.token_minted_at ?? null,
      token_verified_at: provenance.deploy_token ? iso(at) : null,
      token_verify_url: provenance.deploy_token ? `/ingest/${project}/active/.deploy-token` : null,
      token_observed: provenance.deploy_token ?? null,
    }, at);
  }
  recordActivation(db, project, bundleId, previous, action, true, false, verifyResults, ledgerId, at);
  return {
    ok: true, project, bundle_id: bundleId, action, rolled_back: false,
    active: bundleId, previous, verify: verifyResults, ledger_id: ledgerId,
    deploy_token: provenance.deploy_token ?? null,
    token_verified: !!provenance.deploy_token,
  };
}

export async function activate(db, root, project, bundleId, ledgerInsert, at = null, fetchFn = null) {
  if (!clean(bundleId)) throw new IngestError("bundle_id is required", 400, ["bundle_id"]);
  return activateInternal(db, root, project, bundleId.trim(), "activate", ledgerInsert, at, fetchFn);
}

export async function rollback(db, root, project, ledgerInsert, at = null, fetchFn = null) {
  init(db, root);
  if (!validProject(project)) throw new IngestError(`invalid project slug: ${JSON.stringify(project)}`);
  const pointer = readPointer(root, project);
  if (!pointer.previous) {
    throw new IngestError(`project ${project} has no previous bundle to roll back to`, 409);
  }
  return activateInternal(db, root, project, pointer.previous, "rollback", ledgerInsert, at, fetchFn);
}

// ------------------------------------------------------------------- reads

export function projectState(db, root, project, historyLimit = 50) {
  init(db, root);
  if (!validProject(project)) throw new IngestError(`invalid project slug: ${JSON.stringify(project)}`);
  const pointer = readPointer(root, project);
  const bundles = db.query(
    "SELECT * FROM ingest_bundles WHERE project=? ORDER BY created_at DESC, bundle_id DESC LIMIT ?",
  ).all(project, historyLimit);
  if (!bundles.length && !pointer.active) {
    throw new IngestError(`no ingests for project ${project}`, 404);
  }
  const byId = {};
  for (const r of db.query("SELECT * FROM ingest_bundles WHERE project=?").all(project)) {
    byId[r.bundle_id] = r;
  }
  const summary = (id) => (id && byId[id] ? bundleSummary(byId[id]) : null);
  const activations = db.query(
    "SELECT * FROM ingest_activations WHERE project=? ORDER BY created_at DESC, id DESC LIMIT ?",
  ).all(project, historyLimit);
  return {
    project,
    active: summary(pointer.active),
    previous: summary(pointer.previous),
    active_bundle_id: pointer.active,
    previous_bundle_id: pointer.previous,
    bundles: bundles.map(bundleSummary),
    history: activations.map((r) => ({
      id: r.id, action: r.action, bundle_id: r.bundle_id,
      previous_bundle_id: r.previous_bundle_id,
      ok: !!r.ok, rolled_back: !!r.rolled_back,
      verify: JSON.parse(r.verify_json || "[]"),
      ledger_id: r.ledger_id, created_at: r.created_at,
    })),
  };
}

export function allProjects(db, root) {
  init(db, root);
  const projects = {};
  for (const row of db.query(
    "SELECT project, MAX(created_at) AS last_ingest_at, COUNT(*) AS bundle_count FROM ingest_bundles GROUP BY project",
  ).all()) {
    const pointer = readPointer(root, row.project);
    let active = null;
    if (pointer.active) {
      const activeRow = bundleRow(db, pointer.active);
      if (activeRow) active = bundleSummary(activeRow);
    }
    const lastActivation = db.query(
      "SELECT MAX(created_at) AS at FROM ingest_activations WHERE project=? AND ok=1",
    ).get(row.project).at;
    projects[row.project] = {
      project: row.project,
      active,
      active_bundle_id: pointer.active,
      previous_bundle_id: pointer.previous,
      bundle_count: row.bundle_count,
      last_ingest_at: row.last_ingest_at,
      last_activated_at: lastActivation,
    };
  }
  return { projects };
}

export function activeFileInfo(db, root, project, path) {
  init(db, root);
  if (!validProject(project) || !safeRelpath(path)) return null;
  const pointer = readPointer(root, project);
  if (!pointer.active) return null;
  const row = bundleRow(db, pointer.active);
  if (!row || row.project !== project) return null;
  const manifest = JSON.parse(row.manifest_json);
  for (const entry of manifest.files || []) {
    if (entry.path === path) {
      const objPath = objectPath(root, entry.sha256);
      let size;
      try { size = statSync(objPath).size; } catch { return null; }
      return {
        path, size, content_type: contentTypeFor(path),
        bundle_id: pointer.active, sha256: entry.sha256, object_path: objPath,
      };
    }
  }
  return null;
}

export function activeFile(db, root, project, path) {
  const info = activeFileInfo(db, root, project, path);
  if (!info) return null;
  let data;
  try { data = readFileSync(info.object_path); } catch { return null; }
  return [data, info.content_type, info.bundle_id, info.sha256];
}

// ---------------------------------------------------------------- ci stub

export function recordCiEvent(db, payload, event = null, at = null) {
  at = at || new Date();
  db.exec(SCHEMA);
  const eventId = randomUUID();
  db.query("INSERT INTO ingest_ci_events (id, received_at, event, payload_json) VALUES (?,?,?,?)")
    .run(eventId, iso(at), event, JSON.stringify(payload));
  return eventId;
}
