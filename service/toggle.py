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
