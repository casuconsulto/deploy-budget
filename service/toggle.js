// prod/preview toggle: switch state + ssr-router decisions.
// js port of toggle.py (oz 2026-12-31 python->js); behavior parity
// with the python module, which stays beside this as rollback.
// owns env_switches table, mode resolution (query > cookie >
// switch), preview badge, song-og injection. app.js owns http.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MODES = ["prod", "preview"];
export const ENV_ALIASES = { dev: "preview", development: "preview" };
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS env_switches (
    slug TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'prod',
    updated_at TEXT,
    updated_by TEXT,
    reason TEXT
);
`;

// identical snippet to toggle.py BADGE_HTML / ssr-kit badge.js.
export const BADGE_HTML =
  '<a id="casu-preview-badge" href="?env=clear" ' +
  'title="development build serving on the canonical url — ' +
  'tap to clear your env override" ' +
  'style="position:fixed;right:max(10px,env(safe-area-inset-right));' +
  'bottom:max(10px,env(safe-area-inset-bottom));z-index:2147483647;' +
  'background:#ff2e88;color:#fff;font:600 12px/1 ui-monospace,' +
  'monospace;letter-spacing:.08em;padding:6px 10px;' +
  'border-radius:999px;text-decoration:none;' +
  'box-shadow:0 2px 10px rgba(0,0,0,.45)">' +
  '(under development)</a>';

export function init(db) {
  db.exec(SCHEMA);
}

export function validSlug(slug) {
  return !!slug && SLUG_RE.test(slug);
}

export function getSwitch(db, slug) {
  const row = db.query(
    "SELECT slug, mode, updated_at, updated_by, reason FROM env_switches WHERE slug=?",
  ).get(slug);
  if (!row) {
    return { slug, mode: "prod", updated_at: null, updated_by: null, reason: null, source: "default" };
  }
  return { ...row, source: "switch" };
}

export function listSwitches(db) {
  return db.query(
    "SELECT slug, mode, updated_at, updated_by, reason FROM env_switches ORDER BY slug",
  ).all();
}

export function setSwitch(db, slug, mode, updatedBy, reason, atIso) {
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES}`);
  const before = getSwitch(db, slug);
  db.query(
    "INSERT INTO env_switches VALUES (?,?,?,?,?) ON CONFLICT(slug) DO UPDATE SET mode=excluded.mode, updated_at=excluded.updated_at, updated_by=excluded.updated_by, reason=excluded.reason",
  ).run(slug, mode, atIso, updatedBy, reason);
  return [before, getSwitch(db, slug)];
}

export function cookieName(slug) {
  return `casu-env-${slug}`;
}

export function parseCookies(header) {
  const out = {};
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i >= 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// query: Map/object name -> [values]. returns [mode, setCookie|null, source]
export function resolveMode(slug, switchMode, query, cookieHeader) {
  let env = (query.env || [null])[0];
  env = ENV_ALIASES[env] ?? env;
  const name = cookieName(slug);
  if (MODES.includes(env)) {
    return [env, `${name}=${env}; Path=/; Max-Age=2592000; SameSite=Lax`, "query"];
  }
  if (env === "clear") {
    return [switchMode, `${name}=; Path=/; Max-Age=0; SameSite=Lax`, "query"];
  }
  let stuck = parseCookies(cookieHeader)[name];
  stuck = ENV_ALIASES[stuck] ?? stuck;
  if (MODES.includes(stuck)) return [stuck, null, "cookie"];
  return [switchMode, null, "switch"];
}

export function injectBadge(buf) {
  if (buf.includes("casu-preview-badge")) return buf;
  const badge = Buffer.from(BADGE_HTML);
  const idx = buf.toString("latin1").toLowerCase().lastIndexOf("</body>");
  if (idx === -1) return Buffer.concat([buf, badge]);
  return Buffer.concat([buf.subarray(0, idx), badge, buf.subarray(idx)]);
}

export function ssrProjects() {
  const path = process.env.SSR_PROJECTS_FILE || join(HERE, "ssr-projects.json");
  try {
    return JSON.parse(readFileSync(path, "utf8")).projects || {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------- song og
const lower = (s) => String(s ?? "").trim().toLowerCase();

export function songOgTitle(song, mode) {
  const name = lower(song.title) || "untitled";
  const artist = lower(song.artist);
  const where = mode === "player" ? "trackist player" : "trackist editor";
  return artist ? `${name} — ${artist} · ${where}` : `${name} · ${where}`;
}

export function songOgDescription(song, mode) {
  const bits = [];
  if (song.format) bits.push(`${lower(song.format)} module`);
  if (song.channels) bits.push(`${song.channels} channels`);
  if (song.patterns) bits.push(`${song.patterns} patterns`);
  if (song.instruments) bits.push(`${song.instruments} instruments`);
  if (song.size) bits.push(`${Math.max(1, Math.round(song.size / 1024))} kb`);
  if (song.game) bits.push(`from ${lower(song.game)}`);
  const verb = mode === "player"
    ? "listen in trackist player, multitrack exposed"
    : "open in the trackist editor";
  let desc = bits.join(" · ");
  desc = desc ? `${desc} — ${verb}.` : `${verb}.`;
  if (song.message) desc += ` \u201c${lower(song.message)}\u201d`;
  return desc.length > 300 ? desc.slice(0, 297).trimEnd() + "…" : desc;
}

function escHtml(v) {
  // python html.escape(quote=True)
  return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

export function injectSongOg(buf, data, rawId, mode, origin) {
  const semantic = (data.aliases || {})[rawId];
  const song = semantic ? (data.songs || {})[semantic] : null;
  if (!song) return buf;
  const short = data.shortById[semantic];
  const title = songOgTitle(song, mode);
  const desc = songOgDescription(song, mode);
  const url = mode === "player" ? `${origin}/player/${short}` : `${origin}/${short}`;
  const image = mode === "player"
    ? `${origin}/assets/og-image-player.png` : `${origin}/assets/og-image.png`;
  let page = buf.toString("utf8");
  const subs = [
    [/<title>[^<]*<\/title>/, `<title>${escHtml(title)}</title>`],
    [/(<meta name="description" content=")[^"]*(")/, `$1${escHtml(desc)}$2`],
    [/(<meta property="og:url" content=")[^"]*(")/, `$1${escHtml(url)}$2`],
    [/(<meta property="og:title" content=")[^"]*(")/, `$1${escHtml(title)}$2`],
    [/(<meta property="og:description" content=")[^"]*(")/, `$1${escHtml(desc)}$2`],
    [/(<meta property="og:image" content=")[^"]*(")/, `$1${escHtml(image)}$2`],
    [/(<meta name="twitter:title" content=")[^"]*(")/, `$1${escHtml(title)}$2`],
    [/(<meta name="twitter:description" content=")[^"]*(")/, `$1${escHtml(desc)}$2`],
    [/(<meta name="twitter:image" content=")[^"]*(")/, `$1${escHtml(image)}$2`],
  ];
  for (const [pat, rep] of subs) page = page.replace(pat, rep);
  return Buffer.from(page);
}
