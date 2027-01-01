// js port tests (bun test). differential parity vs python is
// exercised separately; these pin unit behavior of the port.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import * as app from "./app.js";
import * as backup from "./backup.js";
import * as ingest from "./ingest.js";
import * as toggle from "./toggle.js";

function tar(entries) {
  const blocks = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write("0000644\0", 100, 8);
    header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12);
    header.write("00000000000\0", 136, 12);
    header.fill(0x20, 148, 156);
    header.write("0", 156, 1);
    header.write("ustar\0", 257, 6);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

function bundle(files, provenanceExtra = {}) {
  const manifest = {
    form: 1, project: "demo", kinds: ["assets"],
    files: Object.entries(files).map(([path, c]) => ({
      path, sha256: createHash("sha256").update(c).digest("hex"),
      bytes: Buffer.byteLength(c),
    })),
    provenance: {
      requester: "t", reason_what: "w", reason_why_now: "n",
      tests: { suite: "s", passed: 1, failed: 0 }, ...provenanceExtra,
    },
  };
  return tar({ ...files, "manifest.json": JSON.stringify(manifest) });
}

describe("budget math", () => {
  test("allotment/reserve", () => {
    expect(app.allotmentFor(28)).toBe(3);
    expect(app.reserveFor(28)).toBe(16);
    expect(app.allotmentFor(0)).toBe(0);
  });
  test("cache tiers", () => {
    expect(app.cacheControlFor("text/html", "index.html")).toBe("no-cache");
    expect(app.cacheControlFor("text/javascript", "app-abc12345.js"))
      .toBe("public, max-age=31536000, immutable");
    expect(app.cacheControlFor("image/png", "og.png"))
      .toBe("public, max-age=86400, must-revalidate");
    const swr = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
    expect(app.cacheControlFor("text/html", "index.html", "prod", swr)).toBe(swr);
    expect(app.cacheControlFor("text/html", "index.html", "preview", swr)).toBe("no-cache");
    expect(app.cacheControlFor("text/html", "index.html", "prod-fallback", swr)).toBe("no-cache");
    expect(app.htmlCacheFor({ html_cache: swr }, "prod")).toBe(swr);
    expect(app.htmlCacheFor({ html_cache: swr }, "preview")).toBe(null);
    expect(app.htmlCacheFor({}, "prod")).toBe(null);
    expect(app.isProbePath(".git/config")).toBe(true);
    expect(app.isProbePath("index.html")).toBe(false);
  });
  test("parseTs epoch ms + iso", () => {
    expect(app.iso(app.parseTs(1767225600000))).toBe("2026-01-01T00:00:00Z");
    expect(app.iso(app.parseTs("2026-01-01T00:00:00Z"))).toBe("2026-01-01T00:00:00Z");
  });
});

describe("toggle", () => {
  test("resolve mode query>cookie>switch, dev alias", () => {
    expect(toggle.resolveMode("x", "prod", { env: ["dev"] }, "")[0]).toBe("preview");
    expect(toggle.resolveMode("x", "prod", {}, "casu-env-x=preview")[0]).toBe("preview");
    expect(toggle.resolveMode("x", "preview", { env: ["clear"] }, "casu-env-x=preview")[0]).toBe("preview");
    expect(toggle.injectBadge(Buffer.from("<body></body>")).toString()).toContain("casu-preview-badge");
  });
});

describe("ingest", () => {
  test("submit/activate/serve + dedupe", async () => {
    const root = mkdtempSync(join(tmpdir(), "budget-test-"));
    try {
      const db = app.connect(join(root, "budget.db"));
      const store = join(root, "ingest");
      const raw = bundle({ "index.html": "<html>hi</html>" });
      const r1 = await ingest.submit(db, store, "demo", raw);
      expect(r1.deduped).toBe(false);
      const r2 = await ingest.submit(db, store, "demo", raw);
      expect(r2.deduped).toBe(true);
      expect(r2.bundle_id).toBe(r1.bundle_id);
      const act = await ingest.activate(db, store, "demo", r1.bundle_id, null);
      expect(act.ok).toBe(true);
      const info = ingest.activeFileInfo(db, store, "demo", "index.html");
      expect(info.content_type).toBe("text/html; charset=utf-8");
      db.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("secret-shaped content rejected naming file", async () => {
    const raw = bundle({ "x.txt": "ghp_" + "A".repeat(30) });
    await expect(ingest.parseBundle(raw, "demo")).rejects.toThrow(/github token.*x\.txt/);
  });
  test("manifest mismatch rejected", async () => {
    const raw = bundle({ "a.txt": "hello" });
    await expect(ingest.parseBundle(raw, "other")).rejects.toThrow(/does not match/);
  });
});

describe("backup", () => {
  test("run to fake destination + status merge", async () => {
    const root = mkdtempSync(join(tmpdir(), "budget-backup-"));
    try {
      const dbPath = join(root, "budget.db");
      const db = app.connect(dbPath);
      db.close();
      const store = new Map();
      const fake = {
        bucket: "fake",
        async listKeys(prefix) {
          const out = {};
          for (const [k, v] of store) if (k.startsWith(prefix)) out[k] = v.data.length;
          return out;
        },
        async put(key, body, ct, sha) { store.set(key, { data: Buffer.from(body), sha }); return 200; },
        async putFile(key, path, ct, sha) {
          const { readFileSync } = await import("node:fs");
          store.set(key, { data: readFileSync(path), sha }); return 200;
        },
        async head(key) {
          const v = store.get(key);
          return v ? { "x-amz-meta-sha256": v.sha } : null;
        },
        async get(key) { return store.get(key).data; },
      };
      const result = await backup.runBackup(dbPath, join(root, "ingest"), { s3: fake });
      expect(result.ok).toBe(true);
      expect([...store.keys()].some((k) => k.endsWith("manifests/latest.json"))).toBe(true);
      const restored = await backup.restoreFrom(fake, join(root, "restore"));
      expect(restored.manifest.counts.ledger).toBe(0);
      const merged = backup.mergeStatus(null, result);
      expect(backup.backupStatus(merged).stale).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  test("sigv4 url shapes", () => {
    const s3 = new backup.S3Client("bkt", "https://bkt.s3.us-east-1.amazonaws.com", "us-east-1", "ak", "sk");
    expect(s3._url("a/b.json")).toBe("https://bkt.s3.us-east-1.amazonaws.com/a/b.json");
    const r2 = new backup.S3Client("bkt", "https://acct.r2.cloudflarestorage.com", "auto", "ak", "sk");
    expect(r2._url("a/b.json")).toBe("https://acct.r2.cloudflarestorage.com/bkt/a/b.json");
  });
});
