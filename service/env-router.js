#!/usr/bin/env node
// env-router: per-visitor environment selection, no switch
// (oz 2027-01-01). one property; ?env=dev|preview|prod drops
// the visitor into that channel, cookie stores it until
// ?env=clear, default prod. each environment is a tenant
// serving its channel content from /srv/<env>/<label>/dist.
// dev/preview html gets a pill fixed at viewport bottom
// naming environment + build, tap = ?env=clear back to prod.
// usage: env-router.js <label> [port] [srv-root]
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

function createServer(label, srvRoot = "/srv") {
  return http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const { env, source } = resolveEnv(url, req.headers.cookie,
      label);
    const root = path.join(srvRoot, env, label, "dist");
    let rel = decodeURIComponent(url.pathname);
    if (rel === "/") rel = "/index.html";
    const file = path.normalize(path.join(root, rel));
    const headers = { "x-served-from": env,
      "x-env-source": source, "cache-control": "no-cache" };
    if (source === "query")
      headers["set-cookie"] =
        `casu-env-${label}=${env}; Path=/; Max-Age=2592000; SameSite=Lax`;
    if (source === "clear")
      headers["set-cookie"] =
        `casu-env-${label}=; Path=/; Max-Age=0; SameSite=Lax`;
    if (!file.startsWith(root) || !fs.existsSync(file) ||
        fs.statSync(file).isDirectory()) {
      res.writeHead(404, { ...headers,
        "content-type": "text/plain" });
      return res.end(env === "prod"
        ? `${label}: prod channel, nothing promoted yet ` +
          `(try ?env=dev)\n`
        : `${label}: ${env} channel, not found\n`);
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
module.exports = { resolveEnv, pill, createServer };
