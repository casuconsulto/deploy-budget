// per-visitor env selection (oz 2027-01-01): query drops in,
// cookie stores, clear exits to prod, default prod, pill on
// dev/preview carries exit + build identification.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createServer, resolveEnv } =
  require("../service/env-router.js");

test("resolve: default prod, query, cookie, clear", () => {
  const u = (s) => new URL(s, "http://x");
  assert.deepEqual(resolveEnv(u("/"), "", "w"),
    { env: "prod", source: "default" });
  assert.deepEqual(resolveEnv(u("/?env=dev"), "", "w"),
    { env: "dev", source: "query" });
  assert.deepEqual(resolveEnv(u("/"), "casu-env-w=preview", "w"),
    { env: "preview", source: "cookie" });
  assert.deepEqual(resolveEnv(u("/?env=clear"),
    "casu-env-w=dev", "w"), { env: "prod", source: "clear" });
});

test("serves channel content, pill + cookie + clear", async () => {
  const srv = fs.mkdtempSync(path.join(os.tmpdir(), "env-"));
  for (const env of ["dev", "preview", "prod"]) {
    const d = path.join(srv, env, "w", "dist");
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "index.html"),
      `<html><body>${env} build</body></html>`);
    fs.writeFileSync(path.join(d, ".deploy-token"),
      `token=w-abc123\ncommit=deadbeefcafe\n`);
  }
  const server = createServer("w", srv);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(base + "/");
    assert.match(await r.text(), /prod build/);
    assert.equal(r.headers.get("x-served-from"), "prod");
    r = await fetch(base + "/?env=dev");
    const html = await r.text();
    assert.match(html, /dev build/);
    assert.match(html, /casu-env-pill/);
    assert.match(html, /◆ dev · w-abc123 deadbee/);
    assert.match(html, /href="\?env=clear"/);
    // oz 2027-01-01 21:06 cst: bottom-right, yellow shiny,
    // white text, shape+label never color alone, tap exits.
    assert.match(html,
      /right:max\(10px,env\(safe-area-inset-right\)\)/);
    assert.match(html,
      /bottom:max\(10px,env\(safe-area-inset-bottom\)\)/);
    assert.doesNotMatch(html, /left:50%/);
    assert.match(html, /linear-gradient\(180deg,#fff6a5/);
    assert.match(html, /#ffe600/);
    assert.match(html, /color:#fff/);
    assert.match(html, /aria-label="◆ dev/);
    assert.match(r.headers.get("set-cookie"), /casu-env-w=dev/);
    r = await fetch(base + "/",
      { headers: { cookie: "casu-env-w=preview" } });
    assert.match(await r.text(), /preview build/);
    r = await fetch(base + "/?env=clear",
      { headers: { cookie: "casu-env-w=dev" } });
    assert.match(await r.text(), /prod build/);
    assert.match(r.headers.get("set-cookie"), /Max-Age=0/);
  } finally { server.close(); }
});

test("placeholder tenant + multi-property host routing", async () => {
  const srv = fs.mkdtempSync(path.join(os.tmpdir(), "env-"));
  // alpha: dev content only, prod empty (onboarded, unpromoted)
  const d = path.join(srv, "dev", "alpha", "dist");
  fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(path.join(srv, "prod", "alpha", "dist"),
    { recursive: true });
  fs.writeFileSync(path.join(d, "index.html"),
    "<html><body>alpha dev</body></html>");
  const server = createServer("*", srv);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const http = require("node:http");
  const get = (path, host) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path,
      headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => body += c);
      res.on("end", () => resolve({ status: res.statusCode,
        headers: { get: (n) => [].concat(res.headers[n] || []).join("; ") },
        text: async () => body }));
    });
    req.on("error", reject); req.end();
  });
  const host = "alpha.casuconsulto.click";
  try {
    let r = await get("/", host);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-placeholder"), "not-promoted");
    assert.match(await r.text(), /nothing promoted yet/);
    r = await get("/?env=dev", host);
    const html = await r.text();
    assert.match(html, /alpha dev/);
    assert.match(html, /casu-env-pill/);
    assert.match(r.headers.get("set-cookie"), /casu-env-alpha=dev/);
    r = await get("/nope", host);
    assert.equal(r.status, 404);
    // second property on same unit, no cross-talk
    r = await get("/", "beta.dev.casuconsulto.click");
    assert.equal(r.status, 200);
    assert.match(await r.text(), /beta/);
  } finally { server.close(); }
});

// arbitrary commit lazy serving (oz 2027-01-01 18:49 cst):
// ?commit=<sha|branch> reconstructs + caches, cookie sticks,
// pill names commit and exits to default, allowlist + ref
// validation refuse everything else, prod default unchanged.
test("commit serving: two commits, branch, cookie, clear, refusals", async () => {
  const { execFileSync } = require("node:child_process");
  const srv = fs.mkdtempSync(path.join(os.tmpdir(), "env-"));
  const repo = path.join(srv, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a) => execFileSync("git", a,
    { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t"); git("config", "user.name", "t");
  fs.mkdirSync(path.join(repo, "dist"));
  fs.writeFileSync(path.join(repo, "dist", "index.html"),
    "<html><body>build one</body></html>");
  git("add", "-A"); git("commit", "-qm", "one");
  const sha1 = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "dist", "index.html"),
    "<html><body>build two</body></html>");
  git("add", "-A"); git("commit", "-qm", "two");
  const sha2 = git("rev-parse", "HEAD");
  // channel dists: prod default must stay untouched
  const prod = path.join(srv, "prod", "w", "dist");
  fs.mkdirSync(prod, { recursive: true });
  fs.writeFileSync(path.join(prod, "index.html"),
    "<html><body>prod channel</body></html>");
  const cfg = path.join(srv, "commit-serving.json");
  fs.writeFileSync(cfg, JSON.stringify({ properties: { w: {
    repo, distDir: "dist", maxCacheEntries: 2 } } }));
  const server = createServer("w", srv,
    { commitConfig: cfg, commitCache: path.join(srv, "cache") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await fetch(base + "/");
    assert.match(await r.text(), /prod channel/);
    r = await fetch(`${base}/?commit=${sha1}`);
    let html = await r.text();
    assert.match(html, /build one/);
    assert.match(html, new RegExp(`commit ${sha1.slice(0, 7)}`));
    assert.match(html, /tap for default/);
    assert.equal(r.headers.get("x-served-from"), "commit");
    assert.equal(r.headers.get("x-commit"), sha1);
    assert.match(r.headers.get("set-cookie"), /casu-commit-w=/);
    r = await fetch(`${base}/?commit=${sha2.slice(0, 7)}`);
    assert.match(await r.text(), /build two/);
    // cookie sticks across requests
    r = await fetch(base + "/",
      { headers: { cookie: `casu-commit-w=${sha1}` } });
    assert.match(await r.text(), /build one/);
    // branch resolves to head
    r = await fetch(`${base}/?commit=main`);
    html = await r.text();
    assert.match(html, /build two/);
    assert.match(html, new RegExp(`main@${sha2.slice(0, 7)}`));
    // clear exits to prod default
    r = await fetch(`${base}/?commit=clear&env=clear`,
      { headers: { cookie: `casu-commit-w=${sha1}` } });
    assert.match(await r.text(), /prod channel/);
    assert.match(r.headers.get("set-cookie"),
      /casu-commit-w=; Path=\/; Max-Age=0/);
    // refusals: bad ref, unknown sha, traversal-shaped ref
    r = await fetch(`${base}/?commit=${encodeURIComponent("../etc")}`);
    assert.equal(r.status, 400);
    r = await fetch(`${base}/?commit=${"0".repeat(40)}`);
    assert.equal(r.status, 404);
    r = await fetch(`${base}/?commit=${encodeURIComponent("-upload-pack=touch")}`);
    assert.equal(r.status, 400);
  } finally { server.close(); }
});

test("commit serving: non-allowlisted property refused", async () => {
  const srv = fs.mkdtempSync(path.join(os.tmpdir(), "env-"));
  const server = createServer("nope", srv,
    { commitConfig: path.join(srv, "absent.json"),
      commitCache: path.join(srv, "cache") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(
      `http://127.0.0.1:${server.address().port}/?commit=abc1234`);
    assert.equal(r.status, 404);
    assert.match(await r.text(), /not allowlisted/);
  } finally { server.close(); }
});
