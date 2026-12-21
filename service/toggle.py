#!/usr/bin/env python3
"""prod/preview toggle: switch state + ssr-router decisions.

oz, dec 12 2026 (~14:42 cst correction): the ssr layer is the
router. no vercel middleware flag-reading, no global config, no
dns flip. canonical url -> vercel shell rewrite -> this service
(ec2, same process as budget+ingest) -> per-project switch read
server-side per request -> prod or preview content, preview
badge injected when preview serves, ?env=preview|prod visitor
override with cookie stickiness (?env=clear drops it),
x-served-from: prod|preview|prod-fallback on every response,
fail-open to prod.

this module owns: the env_switches table, mode resolution
(query > cookie > switch), the shared preview badge snippet,
and html badge injection. app.py owns http; ingest.py owns
bundles (prod content source). preview content is fetched from
the project's preview origin (<label>.preview.casuconsulto.click)
by app.py.

switch flips are ledger-recorded by app.py (channel=switch,
charge unbudgeted) so every flip is auditable with who/why.
"""

import html as _html
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
MODES = ("prod", "preview")
# visitor-override spellings for preview mode (oz dec 13 2026:
# user-facing wording is development, so ?env=dev and
# ?env=development mean preview). normalized to the canonical
# "preview" everywhere downstream — cookie value, mode, headers
# — so old cookies and new aliases interoperate. internal
# identifiers (mode values, hostnames, cookie names) stay
# preview; only visible wording says development.
ENV_ALIASES = {"dev": "preview", "development": "preview"}
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")

SCHEMA = """
CREATE TABLE IF NOT EXISTS env_switches (
    slug TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'prod',
    updated_at TEXT,
    updated_by TEXT,
    reason TEXT
);
"""

# shared preview badge: fixed bottom-right (oz dec 13 2026:
# always visible regardless of scroll, out of document flow so
# it never adds scroll height), small, high contrast,
# lowercase, mobile-safe (safe-area inset, max-width), tap clears
# the visitor override (?env=clear) — when the switch itself is
# preview, clearing just drops any cookie and the badge returns,
# which is honest. injected into html responses only, once.
# ssr-kit lib/badge.js carries the identical snippet for node
# consumers; keep them byte-identical.
BADGE_HTML = (
    '<a id="casu-preview-badge" href="?env=clear" '
    'title="development build serving on the canonical url — '
    'tap to clear your env override" '
    'style="position:fixed;right:max(10px,env(safe-area-inset-right));'
    'bottom:max(10px,env(safe-area-inset-bottom));z-index:2147483647;'
    'background:#ff2e88;color:#fff;font:600 12px/1 ui-monospace,'
    'monospace;letter-spacing:.08em;padding:6px 10px;'
    'border-radius:999px;text-decoration:none;'
    'box-shadow:0 2px 10px rgba(0,0,0,.45)">'
    '(under development)</a>'
)


def init(conn):
    """Create the switch table if needed (idempotent)."""
    conn.executescript(SCHEMA)
    conn.commit()


def valid_slug(slug):
    return bool(slug) and bool(SLUG_RE.match(slug))


def get_switch(conn, slug):
    """Switch row for slug; default prod when never flipped."""
    row = conn.execute(
        "SELECT slug, mode, updated_at, updated_by, reason "
        "FROM env_switches WHERE slug=?", (slug,)).fetchone()
    if row is None:
        return {"slug": slug, "mode": "prod", "updated_at": None,
                "updated_by": None, "reason": None,
                "source": "default"}
    return {**dict(row), "source": "switch"}


def list_switches(conn):
    rows = conn.execute(
        "SELECT slug, mode, updated_at, updated_by, reason "
        "FROM env_switches ORDER BY slug").fetchall()
    return [dict(r) for r in rows]


def set_switch(conn, slug, mode, updated_by, reason, at_iso):
    """Flip (or re-affirm) a switch. returns (before, after)."""
    if mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}")
    before = get_switch(conn, slug)
    conn.execute(
        "INSERT INTO env_switches VALUES (?,?,?,?,?) "
        "ON CONFLICT(slug) DO UPDATE SET mode=excluded.mode, "
        "updated_at=excluded.updated_at, "
        "updated_by=excluded.updated_by, reason=excluded.reason",
        (slug, mode, at_iso, updated_by, reason))
    conn.commit()
    return before, get_switch(conn, slug)


def cookie_name(slug):
    """Per-project override cookie, so previewing one project
    never leaks into another. readable by js on purpose (not
    httpOnly): pages may show their own env state."""
    return f"casu-env-{slug}"


def parse_cookies(header):
    """Cookie header -> dict; tolerant of junk."""
    out = {}
    for part in (header or "").split(";"):
        if "=" in part:
            name, value = part.split("=", 1)
            out[name.strip()] = value.strip()
    return out


def resolve_mode(slug, switch_mode, query, cookie_header):
    """Decide what serves this visitor.

    query: parsed query dict (name -> [values]).
    returns (mode, set_cookie_header_or_None, source) where
    source is query|cookie|switch. ?env=preview|prod wins and
    sticks via cookie (30d, SameSite=Lax, path=/); dev and
    development are preview aliases, normalized before the
    cookie is written; ?env=clear
    drops the cookie and falls back to the switch. an invalid
    env value is ignored, never an error page.
    """
    env = (query.get("env") or [None])[0]
    env = ENV_ALIASES.get(env, env)
    name = cookie_name(slug)
    if env in MODES:
        cookie = (f"{name}={env}; Path=/; Max-Age=2592000; "
                  "SameSite=Lax")
        return env, cookie, "query"
    if env == "clear":
        cookie = f"{name}=; Path=/; Max-Age=0; SameSite=Lax"
        return switch_mode, cookie, "query"
    stuck = parse_cookies(cookie_header).get(name)
    stuck = ENV_ALIASES.get(stuck, stuck)
    if stuck in MODES:
        return stuck, None, "cookie"
    return switch_mode, None, "switch"


def inject_badge(html_bytes):
    """Insert the preview badge before </body> (else append).
    idempotent: a page already carrying the badge is unchanged."""
    if b"casu-preview-badge" in html_bytes:
        return html_bytes
    badge = BADGE_HTML.encode()
    idx = html_bytes.lower().rfind(b"</body>")
    if idx == -1:
        return html_bytes + badge
    return html_bytes[:idx] + badge + html_bytes[idx:]


def ssr_projects():
    """Router config: service/ssr-projects.json beside this file.

    {slug: {canonical_host, preview_origin, prod_bundle}}.
    prod_bundle names the ingest project whose active bundle is
    the prod content source (distinct from canonical, so the
    shell rewrite can never loop). env SSR_PROJECTS_FILE
    overrides the path (tests).
    """
    path = os.environ.get(
        "SSR_PROJECTS_FILE", os.path.join(HERE, "ssr-projects.json"))
    try:
        with open(path) as fh:
            return json.load(fh).get("projects", {})
    except (OSError, ValueError):
        return {}


# ---------------------------------------------------------- song og
# per-song embed injection (oz dec 21 2026: track/player pages
# unfurled with generic editor copy). ported from trackist
# tools/preview-server.py, which had it right on preview; the
# canonical ssr bundle path never injected. config-driven:
# ssr-projects.json project "og": {data: bundle path to
# song-data.json, origin}. data shape {songs, aliases, shortById}.

def _lower(s):
    return str(s or "").strip().lower()


def song_og_title(song, mode):
    name = _lower(song.get("title")) or "untitled"
    artist = _lower(song.get("artist"))
    where = "trackist player" if mode == "player" else "trackist editor"
    return f"{name} — {artist} · {where}" if artist else f"{name} · {where}"


def song_og_description(song, mode):
    bits = []
    if song.get("format"):
        bits.append(f"{_lower(song['format'])} module")
    if song.get("channels"):
        bits.append(f"{song['channels']} channels")
    if song.get("patterns"):
        bits.append(f"{song['patterns']} patterns")
    if song.get("instruments"):
        bits.append(f"{song['instruments']} instruments")
    if song.get("size"):
        bits.append(f"{max(1, round(song['size'] / 1024))} kb")
    if song.get("game"):
        bits.append(f"from {_lower(song['game'])}")
    verb = ("listen in trackist player, multitrack exposed"
            if mode == "player" else "open in the trackist editor")
    desc = " · ".join(bits)
    desc = f"{desc} — {verb}." if desc else f"{verb}."
    if song.get("message"):
        desc += f" \u201c{_lower(song['message'])}\u201d"
    return desc[:297].rstrip() + "…" if len(desc) > 300 else desc


def inject_song_og(html_bytes, data, raw_id, mode, origin):
    """Rewrite title/description/og/twitter meta for one song.
    unknown id: page unchanged (generic embed, honest fallback)."""
    semantic = data.get("aliases", {}).get(raw_id)
    song = data.get("songs", {}).get(semantic) if semantic else None
    if not song:
        return html_bytes
    short = data["shortById"][semantic]
    title = song_og_title(song, mode)
    desc = song_og_description(song, mode)
    url = (f"{origin}/player/{short}" if mode == "player"
           else f"{origin}/{short}")
    image = (f"{origin}/assets/og-image-player.png" if mode == "player"
             else f"{origin}/assets/og-image.png")
    esc = lambda v: _html.escape(str(v), quote=True)
    page = html_bytes.decode("utf-8", "replace")
    subs = [
        (r"<title>[^<]*</title>", f"<title>{esc(title)}</title>"),
        (r'(<meta name="description" content=")[^"]*(")',
         rf"\g<1>{esc(desc)}\g<2>"),
        (r'(<meta property="og:url" content=")[^"]*(")',
         rf"\g<1>{esc(url)}\g<2>"),
        (r'(<meta property="og:title" content=")[^"]*(")',
         rf"\g<1>{esc(title)}\g<2>"),
        (r'(<meta property="og:description" content=")[^"]*(")',
         rf"\g<1>{esc(desc)}\g<2>"),
        (r'(<meta property="og:image" content=")[^"]*(")',
         rf"\g<1>{esc(image)}\g<2>"),
        (r'(<meta name="twitter:title" content=")[^"]*(")',
         rf"\g<1>{esc(title)}\g<2>"),
        (r'(<meta name="twitter:description" content=")[^"]*(")',
         rf"\g<1>{esc(desc)}\g<2>"),
        (r'(<meta name="twitter:image" content=")[^"]*(")',
         rf"\g<1>{esc(image)}\g<2>"),
    ]
    for pat, rep in subs:
        page = re.sub(pat, rep, page, count=1)
    return page.encode()
