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
    assert.match(html, /dev · w-abc123 deadbee/);
    assert.match(html, /href="\?env=clear"/);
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
