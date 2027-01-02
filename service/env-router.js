#!/usr/bin/env node
// env-router: per-visitor environment selection, no switch
// (oz 2027-01-01). one property; ?env=dev|preview|prod drops
// the visitor into that channel, cookie stores it until
// ?env=clear, default prod. each environment is a tenant
// serving its channel content from /srv/<env>/<label>/dist —
// one dist per channel on disk. dev/preview html gets a pill
// fixed at viewport bottom-right (oz 2027-01-01 21:06 cst:
// yellow, shiny, stood out, out of the way) naming
// environment + build with a ◆ shape marker, never color
// alone; tap = ?env=clear back to prod.
//
// arbitrary commit lazy serving (oz 2027-01-01 18:49 cst):
// ?commit=<sha|branch> reconstructs that commit on first
// request and serves it from a tenant cache; the channel
// dists stay the only deployed copies, git history is the
// archive. a cookie (casu-commit-<label>) keeps the visitor
// on that ref across asset requests; ?commit=clear (the
// pill) exits back to the default channel. only properties
// allowlisted in commit-serving.json (repo + build argv +
// output, operator-written, never request-derived) can be
// commit-served. refs are validated, git/build run via
// execFile argv (no shell), build env is scrubbed, build is
// time/cpu/file-size limited, cache is LRU-evicted by entry
// count and bytes. no commit param/cookie = channel serving
// exactly as before; prod default unchanged.
// usage: env-router.js <label|*> [port] [srv-root]
// label "*" = multi-property tenant host: label derives from
// the Host header's first component (canonical <label>...,
// <label>.dev..., <label>.preview... all route here), so one
// unit serves every onboarded property. prod channel with no
// index yet serves the honest placeholder (oz 2027-01-01:
// per-property prod record at onboarding, placeholder until
// promotion) — record + tenant exist from birth, prod content
// only when oz calls channel=prod.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFile } = require("node:child_process");

const ENVS = ["dev", "preview", "prod"];
const TYPES = { ".html": "text/html; charset=utf-8",
  ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png",
  ".svg": "image/svg+xml", ".wasm": "application/wasm" };

function resolveEnv(url, cookieHeader, label) {
  const q = url.searchParams.get("env");
  if (q === "clear") return { env: "prod", source: "clear" };
  if (ENVS.includes(q)) return { env: q, source: "query" };
  const m = new RegExp(`casu-env-${label}=(dev|preview|prod)`)
    .exec(cookieHeader || "");
  if (m) return { env: m[1], source: "cookie" };
  return { env: "prod", source: "default" };
}

// --- commit refs -------------------------------------------------
// a ref is a sha (7-40 hex) or a branch/tag name from a tight
// charset. anything else is refused before git sees it; git
// additionally only ever receives it as a single argv element
// behind a refs/heads/ or ^{commit} suffix, never as an option.
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
function validRef(ref) {
  if (typeof ref !== "string" || !ref) return false;
  if (SHA_RE.test(ref)) return true;
  return BRANCH_RE.test(ref) && !ref.includes("..") &&
    !ref.includes("//") && !ref.includes("@{") &&
    !ref.endsWith("/") && !ref.endsWith(".lock") &&
    !ref.split("/").some((p) => p.startsWith("."));
}

function resolveCommit(url, cookieHeader, label) {
  const q = url.searchParams.get("commit");
  if (q === "clear") return { ref: null, source: "clear" };
  if (q) return { ref: q, source: "query" };
  const m = new RegExp(`casu-commit-${label}=([^;]+)`)
    .exec(cookieHeader || "");
  if (m) {
    try {
      return { ref: decodeURIComponent(m[1]), source: "cookie" };
    } catch { return { ref: null, source: "cookie-invalid" }; }
  }
  return { ref: null, source: "none" };
}

function pill(env, build, commit) {
  const label = commit
    ? `◆ ${env} · commit ${commit} · tap for default`
    : `◆ ${env}${build ? ` · ${build}` : ""} · tap for prod`;
  const href = commit ? "?commit=clear&env=clear" : "?env=clear";
  return `<a id="casu-env-pill" href="${href}" ` +
    `title="tap to clear selection, back to default" ` +
    `aria-label="${label}; tap to clear selection" ` +
    `style="position:fixed;` +
    `right:max(10px,env(safe-area-inset-right));` +
    `bottom:max(10px,env(safe-area-inset-bottom));` +
    `z-index:2147483647;box-sizing:border-box;` +
    `max-width:calc(100vw - 20px);overflow:hidden;` +
    `text-overflow:ellipsis;white-space:nowrap;` +
    `background:linear-gradient(180deg,#fff6a5 0%,#ffe600 38%,` +
    `#ffc400 72%,#f59e00 100%);color:#fff;` +
    `border:1px solid #7a4d00;border-radius:999px;` +
    `box-shadow:inset 0 1px 0 rgba(255,255,255,.95),` +
    `inset 0 -2px 4px rgba(122,77,0,.35),` +
    `0 2px 10px rgba(0,0,0,.35);` +
    `text-shadow:0 1px 2px rgba(0,0,0,.75),` +
    `0 0 3px rgba(0,0,0,.55);` +
    `padding:6px 14px;` +
    `font:700 13px system-ui,sans-serif;text-decoration:none">` +
    `${label}</a>`;
}

function buildId(root) {
  try {
    const t = fs.readFileSync(path.join(root, ".deploy-token"),
      "utf8");
    const token = /token=(\S+)/.exec(t)?.[1] || "";
    const commit = /commit=(\S+)/.exec(t)?.[1] || "";
    return [token.split("-").slice(0, 1).join("-") + "-" + (token.split("-")[1]||"").slice(0,6),
      commit.slice(0, 7)].filter(Boolean).join(" ");
  } catch { return ""; }
}

const LABEL_RE = /^[a-z0-9][a-z0-9-]*$/;
function labelFromHost(hostHeader) {
  const first = String(hostHeader || "").split(":")[0]
    .split(".")[0].toLowerCase();
  return LABEL_RE.test(first) ? first : null;
}

function placeholder(label) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${label} · casuconsulto</title>` +
    `<meta name="robots" content="noindex"></head>` +
    `<body style="font:16px system-ui,sans-serif;margin:3rem auto;` +
    `max-width:34rem;padding:0 1rem;line-height:1.5">` +
    `<h1 style="font-size:1.4rem">${label}</h1>` +
    `<p>prod channel: nothing promoted yet. this property exists ` +
    `and its dev/preview channels are live; production content ` +
    `lands when it is promoted.</p>` +
    `<p><a href="?env=dev">drop into dev</a> · ` +
    `<a href="?env=preview">drop into preview</a></p>` +
    `</body></html>\n`;
}

// --- commit serving ----------------------------------------------
function run(argv, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), {
      timeout: opts.timeout || 120000,
      cwd: opts.cwd,
      env: opts.env || process.env,
      maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        err.message += `: ${String(stderr || stdout).slice(0, 500)}`;
        reject(err);
      } else resolve(String(stdout));
    });
  });
}

const SCRUB_ENV = () => ({
  PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
  HOME: "/nonexistent",
  LANG: "C.UTF-8",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
});

class CommitServer {
  constructor(srvRoot, opts = {}) {
    this.srvRoot = srvRoot;
    this.configPath = opts.commitConfig ||
      process.env.COMMIT_SERVING_CONFIG ||
      [path.join(srvRoot, "env-router", "commit-serving.json"),
       path.join(srvRoot, "commit-serving.json")]
        .find((p) => fs.existsSync(p)) ||
      path.join(srvRoot, "commit-serving.json");
    this.cacheRoot = opts.commitCache ||
      process.env.COMMIT_CACHE_ROOT ||
      path.join(srvRoot, "commit-cache");
    this.config = null;
    this.configMtime = 0;
    this.building = new Map(); // label/sha -> promise<distDir>
    this.branchMemo = new Map(); // label/ref -> {sha, at}
    this.activeBuilds = 0;
    this.buildWaiters = [];
  }

  loadConfig() {
    try {
      const st = fs.statSync(this.configPath);
      if (!this.config || st.mtimeMs !== this.configMtime) {
        this.config = JSON.parse(
          fs.readFileSync(this.configPath, "utf8"));
        this.configMtime = st.mtimeMs;
      }
    } catch { this.config = { properties: {} }; }
    return this.config;
  }

  property(label) {
    const p = (this.loadConfig().properties || {})[label];
    if (!p || typeof p.repo !== "string") return null;
    return p;
  }

  mirrorDir(label) {
    return path.join(this.cacheRoot, "repos", `${label}.git`);
  }

  async ensureMirror(label, prop) {
    const dir = this.mirrorDir(label);
    if (fs.existsSync(path.join(dir, "HEAD"))) return dir;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const tmp = `${dir}.tmp-${process.pid}`;
    await run(["git", "clone", "--mirror", "--quiet",
      prop.repo, tmp],
      { timeout: 300000, env: SCRUB_ENV() });
    try { fs.renameSync(tmp, dir); }
    catch { fs.rmSync(tmp, { recursive: true, force: true }); }
    return dir;
  }

  async fetchMirror(label, prop) {
    const dir = await this.ensureMirror(label, prop);
    await run(["git", "-C", dir, "fetch", "--prune", "--quiet",
      "origin", "+refs/heads/*:refs/heads/*",
      "+refs/tags/*:refs/tags/*"],
      { timeout: 180000, env: SCRUB_ENV() });
    return dir;
  }

  async revParse(dir, expr) {
    const out = await run(["git", "-C", dir, "rev-parse",
      "--verify", "--quiet", expr],
      { timeout: 30000, env: SCRUB_ENV() });
    const sha = out.trim();
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  // ref -> full sha. branches fetch (memoized 60s) so a branch
  // tracks new commits; shas resolve from the mirror, fetching
  // once on miss (a sha pushed after the last fetch).
  async resolveRef(label, prop, ref) {
    const dir = await this.ensureMirror(label, prop);
    if (SHA_RE.test(ref)) {
      let sha = await this.revParse(dir, `${ref}^{commit}`)
        .catch(() => null);
      if (!sha) {
        await this.fetchMirror(label, prop);
        sha = await this.revParse(dir, `${ref}^{commit}`)
          .catch(() => null);
      }
      return sha;
    }
    const key = `${label}/${ref}`;
    const memo = this.branchMemo.get(key);
    if (memo && Date.now() - memo.at < 60000) return memo.sha;
    await this.fetchMirror(label, prop);
    const sha = await this.revParse(dir,
      `refs/heads/${ref}^{commit}`).catch(() => null) ||
      await this.revParse(dir, `refs/tags/${ref}^{commit}`)
        .catch(() => null);
    if (sha) this.branchMemo.set(key, { sha, at: Date.now() });
    return sha;
  }

  entryDir(label, sha) {
    return path.join(this.cacheRoot, label, sha);
  }

  async acquireBuildSlot() {
    if (this.activeBuilds < 2) { this.activeBuilds++; return; }
    await new Promise((r) => this.buildWaiters.push(r));
    this.activeBuilds++;
  }
  releaseBuildSlot() {
    this.activeBuilds--;
    const next = this.buildWaiters.shift();
    if (next) next();
  }

  // build (or reuse) the cached dist for label@sha.
  async distFor(label, prop, ref, sha) {
    const entry = this.entryDir(label, sha);
    const dist = path.join(entry, "dist");
    if (fs.existsSync(path.join(dist, "index.html"))) {
      this.touch(entry, ref, sha);
      return dist;
    }
    const key = `${label}/${sha}`;
    if (!this.building.has(key)) {
      this.building.set(key, this.build(label, prop, ref, sha)
        .finally(() => this.building.delete(key)));
    }
    return this.building.get(key);
  }

  touch(entry, ref, sha) {
    try {
      const metaPath = path.join(entry, "meta.json");
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (Date.now() - (meta.lastUsed || 0) < 60000) return;
      meta.lastUsed = Date.now();
      fs.writeFileSync(metaPath, JSON.stringify(meta));
    } catch {
      try {
        fs.writeFileSync(path.join(entry, "meta.json"),
          JSON.stringify({ ref, sha, lastUsed: Date.now() }));
      } catch { /* cache meta is best-effort */ }
    }
  }

  async build(label, prop, ref, sha) {
    await this.acquireBuildSlot();
    const entry = this.entryDir(label, sha);
    const tmpRoot = path.join(this.cacheRoot, ".tmp",
      `${label}-${sha}-${process.pid}-${Date.now()}`);
    try {
      const src = path.join(tmpRoot, "src");
      fs.mkdirSync(src, { recursive: true });
      // extract the tree at sha; archive comes from our mirror,
      // tar refuses absolute/parent paths by default.
      await new Promise((resolve, reject) => {
        const git = spawn("git", ["-C", this.mirrorDir(label),
          "archive", sha], { env: SCRUB_ENV() });
        const tar = spawn("tar", ["-x", "--no-same-owner",
          "-C", src], { env: SCRUB_ENV() });
        const timer = setTimeout(() => {
          git.kill("SIGKILL"); tar.kill("SIGKILL");
          reject(new Error("archive extract timed out"));
        }, 120000);
        git.stdout.pipe(tar.stdin);
        let err = "";
        git.stderr.on("data", (d) => err += d);
        tar.stderr.on("data", (d) => err += d);
        tar.on("error", reject);
        tar.on("close", (code) => {
          clearTimeout(timer);
          code === 0 ? resolve()
            : reject(new Error(`extract failed: ${err.slice(0, 300)}`));
        });
      });
      if (Array.isArray(prop.build) && prop.build.length) {
        const argv = prop.build.map(String);
        // resource limits where available; argv from operator
        // config only, scrubbed env, hard timeout, own cwd.
        const limited = fs.existsSync("/usr/bin/prlimit")
          ? ["/usr/bin/prlimit", "--cpu=90",
             "--fsize=268435456", "--nofile=512", "--", ...argv]
          : argv;
        await run(limited, {
          cwd: src,
          timeout: prop.buildTimeoutMs || 180000,
          env: { ...SCRUB_ENV(), HOME: tmpRoot },
        });
      }
      const distTmp = path.join(tmpRoot, "dist");
      fs.mkdirSync(distTmp, { recursive: true });
      if (prop.output) {
        const out = path.normalize(path.join(src, prop.output));
        if (!out.startsWith(src + path.sep) ||
            !fs.existsSync(out))
          throw new Error(`build output missing: ${prop.output}`);
        fs.copyFileSync(out, path.join(distTmp, "index.html"));
      } else {
        const distDir = path.normalize(
          path.join(src, prop.distDir || "dist"));
        if (!distDir.startsWith(src + path.sep) ||
            !fs.existsSync(distDir))
          throw new Error("build dist dir missing");
        fs.cpSync(distDir, distTmp, { recursive: true });
      }
      if (!fs.existsSync(path.join(distTmp, "index.html")))
        throw new Error("build produced no index.html");
      fs.writeFileSync(path.join(distTmp, ".deploy-token"),
        `token=${label}-commit\ncommit=${sha}\n` +
        `ref=${ref}\nserved=lazy-commit-cache\n`);
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.rmSync(entry, { recursive: true, force: true });
      fs.mkdirSync(entry, { recursive: true });
      fs.renameSync(distTmp, path.join(entry, "dist"));
      fs.writeFileSync(path.join(entry, "meta.json"),
        JSON.stringify({ ref, sha, builtAt: Date.now(),
          lastUsed: Date.now() }));
      this.evict(label, prop, sha);
      return path.join(entry, "dist");
    } finally {
      this.releaseBuildSlot();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  dirBytes(dir) {
    let total = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      total += e.isDirectory() ? this.dirBytes(p)
        : fs.statSync(p).size;
    }
    return total;
  }

  // LRU eviction: oldest lastUsed first, never the entry just
  // built or one currently building.
  evict(label, prop, keepSha) {
    const maxEntries = prop.maxCacheEntries || 20;
    const maxBytes = prop.maxCacheBytes || 512 * 1024 * 1024;
    const base = path.join(this.cacheRoot, label);
    let entries;
    try {
      entries = fs.readdirSync(base)
        .filter((n) => /^[0-9a-f]{40}$/.test(n))
        .map((sha) => {
          let lastUsed = 0;
          try {
            lastUsed = JSON.parse(fs.readFileSync(
              path.join(base, sha, "meta.json"), "utf8"))
              .lastUsed || 0;
          } catch { /* oldest */ }
          return { sha, lastUsed,
            bytes: this.dirBytes(path.join(base, sha)) };
        })
        .sort((a, b) => a.lastUsed - b.lastUsed);
    } catch { return; }
    let total = entries.reduce((s, e) => s + e.bytes, 0);
    for (const e of entries) {
      if (entries.length <= maxEntries && total <= maxBytes)
        break;
      if (e.sha === keepSha ||
          this.building.has(`${label}/${e.sha}`)) continue;
      fs.rmSync(path.join(base, e.sha),
        { recursive: true, force: true });
      total -= e.bytes;
      entries = entries.filter((x) => x !== e);
    }
  }
}

function createServer(label, srvRoot = "/srv", opts = {}) {
  const commits = new CommitServer(srvRoot, opts);
  return http.createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (err) {
      if (!res.headersSent)
        res.writeHead(502, { "content-type": "text/plain" });
      res.end(`env-router: ${err.message}\n`);
    }
  });

  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    let prop = label;
    if (prop === "*") {
      prop = labelFromHost(req.headers.host);
      if (!prop) {
        res.writeHead(404, { "content-type": "text/plain" });
        return res.end("env-router: unknown property host\n");
      }
    }
    const { env, source } = resolveEnv(url, req.headers.cookie,
      prop);
    const commitSel = resolveCommit(url, req.headers.cookie,
      prop);
    const headers = { "x-served-from": env,
      "x-env-source": source, "cache-control": "no-cache" };
    const cookies = [];
    if (source === "query")
      cookies.push(
        `casu-env-${prop}=${env}; Path=/; Max-Age=2592000; SameSite=Lax`);
    if (source === "clear")
      cookies.push(
        `casu-env-${prop}=; Path=/; Max-Age=0; SameSite=Lax`);
    if (commitSel.source === "query")
      cookies.push(`casu-commit-${prop}=` +
        `${encodeURIComponent(commitSel.ref)}; Path=/; ` +
        `Max-Age=2592000; SameSite=Lax`);
    if (commitSel.source === "clear")
      cookies.push(
        `casu-commit-${prop}=; Path=/; Max-Age=0; SameSite=Lax`);
    if (cookies.length) headers["set-cookie"] = cookies;

    let root = path.join(srvRoot, env, prop, "dist");
    let commitLabel = null;
    if (commitSel.ref) {
      const cfg = commits.property(prop);
      if (!cfg) {
        res.writeHead(404, { ...headers,
          "content-type": "text/plain" });
        return res.end(
          `${prop}: commit serving not allowlisted\n`);
      }
      if (!validRef(commitSel.ref)) {
        res.writeHead(400, { ...headers,
          "content-type": "text/plain" });
        return res.end(`${prop}: invalid commit ref\n`);
      }
      const sha = await commits.resolveRef(prop, cfg,
        commitSel.ref);
      if (!sha) {
        res.writeHead(404, { ...headers,
          "content-type": "text/plain" });
        return res.end(
          `${prop}: commit ref not found: ${commitSel.ref}\n`);
      }
      root = await commits.distFor(prop, cfg, commitSel.ref, sha);
      headers["x-served-from"] = "commit";
      headers["x-commit"] = sha;
      headers["x-commit-ref"] = commitSel.ref;
      commitLabel = SHA_RE.test(commitSel.ref)
        ? sha.slice(0, 7)
        : `${commitSel.ref}@${sha.slice(0, 7)}`;
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    // spa fallback: extensionless app routes (/play/<rom-id>)
    // serve the tenant index; client router resolves the path.
    if (!path.extname(rel) &&
        fs.existsSync(path.join(root, "index.html")))
      rel = "/index.html";
    const file = path.normalize(path.join(root, rel));
    if (!file.startsWith(root) || !fs.existsSync(file) ||
        fs.statSync(file).isDirectory()) {
      // placeholder tenant: prod record + host exist from
      // onboarding, content only at promotion. root serves the
      // honest placeholder; other paths stay 404.
      if (!commitSel.ref && env === "prod" &&
          (rel === "/index.html" ||
           url.pathname.startsWith("/play/"))) {
        res.writeHead(200, { ...headers,
          "content-type": "text/html; charset=utf-8",
          "x-placeholder": "not-promoted" });
        return res.end(placeholder(prop));
      }
      res.writeHead(404, { ...headers,
        "content-type": "text/plain" });
      return res.end(commitSel.ref
        ? `${prop}: commit ${commitLabel}, not found\n`
        : `${prop}: ${env} channel, not found\n`);
    }
    let body = fs.readFileSync(file);
    const type = TYPES[path.extname(file)] ||
      "application/octet-stream";
    if (type.startsWith("text/html") &&
        (env !== "prod" || commitLabel)) {
      const html = body.toString("utf8");
      const p = pill(env, buildId(root), commitLabel);
      body = Buffer.from(html.includes("</body>")
        ? html.replace("</body>", p + "</body>")
        : html + p);
    }
    res.writeHead(200, { ...headers, "content-type": type });
    res.end(body);
  }
}

if (require.main === module) {
  const label = process.argv[2];
  const port = Number(process.argv[3] || 8021);
  createServer(label, process.argv[4] || "/srv")
    .listen(port, "127.0.0.1",
      () => console.log(`env-router ${label} :${port}`));
}
module.exports = { resolveEnv, resolveCommit, validRef, pill,
  createServer, placeholder, labelFromHost, CommitServer };
