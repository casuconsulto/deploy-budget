#!/usr/bin/env node
// env-router: per-visitor environment selection, no switch
// (oz 2027-01-01). one property; ?env=dev|preview|prod drops
// the visitor into that channel, cookie stores it until
// ?env=clear, default prod. each environment is a tenant
// serving its channel content from /srv/<env>/<label>/dist.
// dev/preview html gets a pill fixed at viewport bottom
// naming environment + build, tap = ?env=clear back to prod.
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

function pill(env, build) {
  return `<a id="casu-env-pill" href="?env=clear" ` +
    `title="tap to clear env, back to prod" ` +
    `style="position:fixed;left:50%;transform:translateX(-50%);` +
    `bottom:max(10px,env(safe-area-inset-bottom));` +
    `z-index:2147483647;background:#111;color:#fff;` +
    `padding:6px 14px;border-radius:999px;` +
    `font:13px system-ui,sans-serif;text-decoration:none">` +
    `${env}${build ? ` · ${build}` : ""} · tap for prod</a>`;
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

function createServer(label, srvRoot = "/srv") {
  return http.createServer((req, res) => {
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
    const root = path.join(srvRoot, env, prop, "dist");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    const file = path.normalize(path.join(root, rel));
    const headers = { "x-served-from": env,
      "x-env-source": source, "cache-control": "no-cache" };
    if (source === "query")
      headers["set-cookie"] =
        `casu-env-${prop}=${env}; Path=/; Max-Age=2592000; SameSite=Lax`;
    if (source === "clear")
      headers["set-cookie"] =
        `casu-env-${prop}=; Path=/; Max-Age=0; SameSite=Lax`;
    if (!file.startsWith(root) || !fs.existsSync(file) ||
        fs.statSync(file).isDirectory()) {
      // placeholder tenant: prod record + host exist from
      // onboarding, content only at promotion. root serves the
      // honest placeholder; other paths stay 404.
      if (env === "prod" && rel === "/index.html") {
        res.writeHead(200, { ...headers,
          "content-type": "text/html; charset=utf-8",
          "x-placeholder": "not-promoted" });
        return res.end(placeholder(prop));
      }
      res.writeHead(404, { ...headers,
        "content-type": "text/plain" });
      return res.end(`${prop}: ${env} channel, not found\n`);
    }
    let body = fs.readFileSync(file);
    const type = TYPES[path.extname(file)] ||
      "application/octet-stream";
    if (type.startsWith("text/html") && env !== "prod") {
      const html = body.toString("utf8");
      body = Buffer.from(html.includes("</body>")
        ? html.replace("</body>", pill(env, buildId(root)) +
            "</body>")
        : html + pill(env, buildId(root)));
    }
    res.writeHead(200, { ...headers, "content-type": type });
    res.end(body);
  });
}

if (require.main === module) {
  const label = process.argv[2];
  const port = Number(process.argv[3] || 8021);
  createServer(label, process.argv[4] || "/srv")
    .listen(port, "127.0.0.1",
      () => console.log(`env-router ${label} :${port}`));
}
module.exports = { resolveEnv, pill, createServer, placeholder, labelFromHost };
