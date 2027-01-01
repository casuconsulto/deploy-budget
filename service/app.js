// deployment budget api — js port of app.py (oz 2026-12-31
// python->js, bun). python stays beside as rollback.
// unlimited mode default on (oz dec 16 2026): every channel
// approved unbudgeted, ledger/tokens/reconcile keep recording.
// BUDGET_UNLIMITED=0 restores legacy vercel-budget math.
// shadow default on. channels vercel/ingest/preview/service/dev
// (+switch/backup ledger-only). bearer auth except health,
// .deploy-token, active-bundle + ssr public surfaces, switch mode.
// env: BUDGET_PORT 8008, BUDGET_DB, BUDGET_TOKEN, VERCEL_TOKEN,
// VERCEL_TEAM_ID, BUDGET_SHADOW, BUDGET_UNLIMITED,
// DEPLOY_TOKEN_FILE, INGEST_ROOT, INGEST_CI_SECRET,
// INGEST_PUBLIC_ORIGIN, SSR_PROJECTS_FILE.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import * as backupChannel from "./backup.js";
import * as ingestChannel from "./ingest.js";
import * as toggle from "./toggle.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const BASE = "/budget";
const MAX_FETCH_BYTES = 32 * 1024 * 1024;
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const LIMIT = 100;
const ALLOCATABLE = 90;
const WINDOW_MS = 24 * 3600 * 1000;
const DENOM_WINDOW_MS = 30 * 24 * 3600 * 1000;
const RECONCILE_EVERY = 15 * 60;
const REASON_FIELDS = ["reason_what", "reason_why_prod", "reason_verified"];
const CHARGED_STATUSES = ["approved", "deployed", "failed", "bypass", "unverified"];
const TOKEN_RE = /^[a-z0-9][a-z0-9-]*-[a-z2-7]{16,64}$/;
const RATE_LIMIT_PREFIXES = ["x-ratelimit-", "ratelimit-", "x-rate-limit-", "rate-limit-"];
const RATE_LIMIT_HEADERS = new Set(["retry-after"]);
const TOKEN_COLUMNS = {
  deploy_token: "TEXT", token_minted_at: "TEXT", token_verified_at: "TEXT",
  token_verify_url: "TEXT", token_observed: "TEXT", verification_note: "TEXT",
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger (
    id TEXT PRIMARY KEY,
    requested_at TEXT NOT NULL,
    requester TEXT,
    project TEXT NOT NULL,
    vercel_project TEXT,
    environment TEXT NOT NULL DEFAULT 'production',
    channel TEXT NOT NULL DEFAULT 'vercel',
    reason_what TEXT, reason_why_prod TEXT, reason_verified TEXT,
    status TEXT NOT NULL,
    charge TEXT,
    justification TEXT,
    confirmed_by TEXT,
    deployment_id TEXT,
    deployment_url TEXT,
    outcome TEXT,
    verified_live INTEGER,
    defect INTEGER NOT NULL DEFAULT 0,
    emergency INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_requested ON ledger(requested_at);
CREATE INDEX IF NOT EXISTS ledger_project ON ledger(project);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_deployment
    ON ledger(deployment_id) WHERE deployment_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS deployments_seen (
    deployment_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    created_at TEXT NOT NULL,
    url TEXT, state TEXT, target TEXT,
    source TEXT NOT NULL,
    first_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS seen_created ON deployments_seen(created_at);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

// ---------------------------------------------------------------- time
export const iso = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

export function parseTs(value) {
  if (typeof value === "number") {
    const seconds = value > 1e11 ? value / 1000 : value;
    return new Date(seconds * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (/^\d+(\.\d+)?$/.test(text)) return parseTs(parseFloat(text));
    const dt = new Date(text.replace("Z", "+00:00").replace(" ", "T"));
    if (Number.isNaN(dt.getTime())) throw new Error(`unparseable timestamp: ${JSON.stringify(value)}`);
    // naive iso treated as utc (python parity): Date parses naive as local;
    // reparse manually when no offset present.
    if (!/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
      const m = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/);
      if (m) {
        return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0),
          Math.round(parseFloat("0." + (m[7] || "0")) * 1000)));
      }
      const dOnly = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (dOnly) return new Date(Date.UTC(+dOnly[1], +dOnly[2] - 1, +dOnly[3]));
    }
    return dt;
  }
  throw new Error(`unparseable timestamp: ${JSON.stringify(value)}`);
}

// ---------------------------------------------------------------- store
export function dbPath() {
  return process.env.BUDGET_DB || join(HERE, "data", "budget.db");
}
export function deployTokenPath() {
  return process.env.DEPLOY_TOKEN_FILE || join(dirname(HERE), ".deploy-token");
}

export function connect(path = null) {
  path = path || dbPath();
  mkdirSync(dirname(path.startsWith("/") ? path : join(process.cwd(), path)), { recursive: true });
  const db = new Database(path);
  db.exec(SCHEMA);
  const existing = new Set(db.query("PRAGMA table_info(ledger)").all().map((r) => r.name));
  for (const [name, decl] of Object.entries(TOKEN_COLUMNS)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ledger ADD COLUMN ${name} ${decl}`);
  }
  ingestChannel.init(db, ingestChannel.ingestRoot(path));
  toggle.init(db);
  return db;
}

export function seedProjects() {
  return [...JSON.parse(readFileSync(join(HERE, "projects.json"), "utf8")).projects];
}
function metaGet(db, key) {
  const row = db.query("SELECT value FROM meta WHERE key=?").get(key);
  return row ? row.value : null;
}
function metaSet(db, key, value) {
  db.query("INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(key, value);
}

export function extractRateLimitHeaders(headers) {
  if (!headers) return {};
  const items = headers instanceof Headers
    ? [...headers.entries()]
    : Object.entries(headers);
  const out = {};
  for (const [name, value] of items) {
    const key = String(name).trim().toLowerCase();
    if (RATE_LIMIT_HEADERS.has(key) || RATE_LIMIT_PREFIXES.some((p) => key.startsWith(p))) {
      out[key] = String(value);
    }
  }
  return out;
}
function rateLimitObservation(db) {
  const raw = metaGet(db, "vercel_rate_limit");
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
function storeRateLimitObservation(db, observation, at) {
  const obs = { ...observation, observed_at: iso(at) };
  if (!("endpoint" in obs)) obs.endpoint = "GET /v6/deployments";
  // python: observation_at appended after existing keys, endpoint default last;
  // rebuild order: original keys, observed_at, endpoint-if-added
  const ordered = {};
  for (const [k, v] of Object.entries(observation)) ordered[k] = v;
  ordered.observed_at = iso(at);
  if (!("endpoint" in observation)) ordered.endpoint = "GET /v6/deployments";
  metaSet(db, "vercel_rate_limit", JSON.stringify(ordered));
  return ordered;
}

export function entryDict(row) {
  const out = { ...row };
  for (const flag of ["verified_live", "defect", "emergency"]) {
    out[flag] = out[flag] === null || out[flag] === undefined ? null : !!out[flag];
  }
  return out;
}
export function getEntry(db, entryId) {
  const row = db.query("SELECT * FROM ledger WHERE id=?").get(entryId);
  return row ? entryDict(row) : null;
}

// ---------------------------------------------------------------- math
export const allotmentFor = (denom) => (denom > 0 ? Math.floor(ALLOCATABLE / denom) : 0);
export const reserveFor = (denom) => LIMIT - allotmentFor(denom) * denom;

export function denominatorAt(db, at) {
  const raw = metaGet(db, "denominator_projects");
  if (raw) {
    const projects = JSON.parse(raw);
    if (projects.length) return [projects.length, "deployments", projects];
  }
  const seed = seedProjects();
  return [seed.length, "seed", seed];
}

const chargedIn = CHARGED_STATUSES.map(() => "?").join(",");

export function windowCharges(db, at) {
  const rows = db.query(
    `SELECT project, charge FROM ledger WHERE channel='vercel' AND status IN (${chargedIn}) AND charge IS NOT NULL AND requested_at > ? AND requested_at <= ?`,
  ).all(...CHARGED_STATUSES, iso(new Date(at - WINDOW_MS)), iso(at));
  const per = {};
  const slot = (project) => (per[project] ??= { used: 0, borrowed: 0, lent: 0, reserve: 0, overdraft: 0 });
  let reserveUsed = 0, overdraft = 0;
  for (const row of rows) {
    const { charge, project } = row;
    if (charge === "allotment") slot(project).used++;
    else if (charge.startsWith("borrowed:")) {
      slot(project).borrowed++;
      slot(charge.split(":").slice(1).join(":")).lent++;
    } else if (charge === "reserve") { slot(project).reserve++; reserveUsed++; }
    else if (charge === "overdraft") { slot(project).overdraft++; overdraft++; }
  }
  return [per, reserveUsed, overdraft];
}

export function rollingCount(db, at) {
  const seen = db.query(
    "SELECT deployment_id, created_at FROM deployments_seen WHERE created_at > ? AND created_at <= ?",
  ).all(iso(new Date(at - WINDOW_MS)), iso(at));
  const keys = {};
  for (const r of seen) keys[r.deployment_id] = r.created_at;
  const rows = db.query(
    `SELECT id, deployment_id, requested_at FROM ledger WHERE channel='vercel' AND status IN (${chargedIn}) AND charge IS NOT NULL AND requested_at > ? AND requested_at <= ?`,
  ).all(...CHARGED_STATUSES, iso(new Date(at - WINDOW_MS)), iso(at));
  for (const row of rows) {
    const key = row.deployment_id || `ledger:${row.id}`;
    if (!(key in keys)) keys[key] = row.requested_at;
  }
  const values = Object.values(keys);
  const oldest = values.length ? values.sort()[0] : null;
  return [Object.keys(keys).length, oldest ? parseTs(oldest) : null];
}

export function unusedAllotment(per, allotment, project) {
  const slot = per[project] || {};
  return allotment - (slot.used || 0) - (slot.lent || 0);
}

export function proposeDonor(per, allotment, borrower, candidates) {
  let best = null;
  for (const project of [...candidates].sort()) {
    if (project === borrower) continue;
    const unused = unusedAllotment(per, allotment, project);
    if (unused > 0 && (best === null || unused > best[1])) best = [project, unused];
  }
  return best ? best[0] : null;
}

export function shadowMode() {
  return !["0", "false", ""].includes(process.env.BUDGET_SHADOW ?? "1");
}
export function unlimitedMode() {
  return !["0", "false", ""].includes(process.env.BUDGET_UNLIMITED ?? "1");
}

export function budgetState(db, at = null) {
  at = at || new Date();
  const [denom, source, denomProjects] = denominatorAt(db, at);
  const allotment = allotmentFor(denom);
  const reserveTotal = reserveFor(denom);
  const [per, reserveUsed, overdraft] = windowCharges(db, at);
  const [rolling, oldest] = rollingCount(db, at);
  const unlimited = unlimitedMode();
  const projects = {};
  for (const project of [...new Set([...denomProjects, ...Object.keys(per)])].sort()) {
    const slot = per[project] || { used: 0, borrowed: 0, lent: 0, reserve: 0, overdraft: 0 };
    projects[project] = {
      ...slot,
      allotment: unlimited ? null : allotment,
      headroom: unlimited ? null : unusedAllotment(per, allotment, project),
      total: slot.used + slot.borrowed + slot.reserve + slot.overdraft,
    };
  }
  const tokenRows = db.query(
    "SELECT status, deploy_token, token_verified_at FROM ledger WHERE requested_at > ? AND requested_at <= ?",
  ).all(iso(new Date(at - WINDOW_MS)), iso(at));
  const tokens = {
    verified: tokenRows.filter((r) => r.token_verified_at).length,
    unverified: tokenRows.filter((r) => r.status === "unverified").length,
    bypass_without_token: tokenRows.filter((r) => r.status === "bypass" && !r.deploy_token).length,
  };
  const lastRecon = metaGet(db, "last_reconcile_at");
  const reconError = metaGet(db, "last_reconcile_error");
  let stale = true;
  if (lastRecon) stale = (at - parseTs(lastRecon)) / 1000 > RECONCILE_EVERY;
  return {
    generated_at: iso(at),
    shadow: shadowMode(),
    unlimited,
    rolling_count: rolling,
    limit: unlimited ? null : LIMIT,
    hard_gated: unlimited ? false : rolling >= LIMIT,
    next_slot_free_at: unlimited ? null
      : (rolling >= LIMIT && oldest ? iso(new Date(oldest.getTime() + WINDOW_MS)) : null),
    denominator: denom,
    denominator_source: source,
    allotment: unlimited ? null : allotment,
    allocatable: unlimited ? null : ALLOCATABLE,
    reserve_total: unlimited ? null : reserveTotal,
    reserve_used: reserveUsed,
    reserve_remaining: unlimited ? null : reserveTotal - reserveUsed,
    overdraft_count: overdraft,
    deploy_tokens: tokens,
    projects,
    backup: backupChannel.backupStatus(metaGet(db, "backup_status"), at),
    reconciliation: {
      last_at: lastRecon,
      source: metaGet(db, "last_reconcile_source"),
      stale,
      error: reconError,
      vercel_rate_limit: rateLimitObservation(db),
    },
  };
}

export function chargeFor(db, project, at, defect = false) {
  if (unlimitedMode()) return "unbudgeted";
  const [denom] = denominatorAt(db, at);
  const allotment = allotmentFor(denom);
  const [per, reserveUsed] = windowCharges(db, at);
  if (unusedAllotment(per, allotment, project) > 0) return "allotment";
  if (defect && reserveUsed < reserveFor(denom)) return "reserve";
  return "overdraft";
}

// ---------------------------------------------------------------- requests
export class BadRequest extends Error {
  constructor(message, missing = null) { super(message); this.missing = missing || []; }
}
export class LookupError extends Error {}

export function clean(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
const isDict = (v) => v && typeof v === "object" && !Array.isArray(v);

export function validateRequest(payload) {
  if (!isDict(payload)) throw new BadRequest("body must be a json object");
  const fields = {
    project: clean(payload.project),
    requester: clean(payload.requester),
    vercel_project: clean(payload.vercel_project),
    environment: clean(payload.environment) || "production",
    channel: clean(payload.channel) || "vercel",
    justification: clean(payload.justification),
    confirmed_by: clean(payload.confirmed_by),
    defect: !!payload.defect,
    emergency: !!payload.emergency,
    deploy_token: clean(payload.deploy_token),
    token_minted_at: clean(payload.token_minted_at),
  };
  if (fields.deploy_token && !TOKEN_RE.test(fields.deploy_token)) {
    throw new BadRequest("deploy_token must look like <label>-<base32 random>");
  }
  for (const name of REASON_FIELDS) fields[name] = clean(payload[name]);
  const missing = ["project", "requester", ...REASON_FIELDS].filter((n) => !fields[n]);
  if (missing.length) throw new BadRequest("missing required fields", missing);
  if (!["vercel", "ingest", "preview", "service", "dev"].includes(fields.channel)) {
    throw new BadRequest("channel must be vercel, ingest, preview, service, or dev");
  }
  if (!["production", "preview", "dev"].includes(fields.environment)) {
    throw new BadRequest("environment must be production, preview, or dev");
  }
  fields.vercel_project = fields.vercel_project || fields.project;
  return fields;
}

function insertEntry(db, fields, status, charge, at, requester = null, requestedAt = null) {
  const entryId = randomUUID();
  const columns = [
    "id", "requested_at", "requester", "project", "vercel_project",
    "environment", "channel", "reason_what", "reason_why_prod",
    "reason_verified", "status", "charge", "justification", "confirmed_by",
    "deployment_id", "deployment_url", "outcome", "verified_live", "defect",
    "emergency", "deploy_token", "token_minted_at", "token_verified_at",
    "token_verify_url", "token_observed", "verification_note",
    "created_at", "updated_at",
  ];
  const values = [
    entryId, iso(requestedAt || at),
    requester || fields.requester || null, fields.project,
    fields.vercel_project || fields.project,
    fields.environment || "production",
    fields.channel || "vercel",
    fields.reason_what ?? null, fields.reason_why_prod ?? null,
    fields.reason_verified ?? null, status, charge,
    fields.justification ?? null, fields.confirmed_by ?? null,
    fields.deployment_id ?? null, fields.deployment_url ?? null,
    fields.outcome ?? null, fields.verified_live ?? null,
    fields.defect ? 1 : 0, fields.emergency ? 1 : 0,
    fields.deploy_token ?? null, fields.token_minted_at ?? null,
    fields.token_verified_at ?? null, fields.token_verify_url ?? null,
    fields.token_observed ?? null, fields.verification_note ?? null,
    iso(at), iso(at),
  ];
  db.query(`INSERT INTO ledger (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...values);
  return entryId;
}

export function gateDecision(db, fields, at) {
  if (unlimitedMode() || ["ingest", "preview", "service", "dev", "backup", "switch"].includes(fields.channel)) {
    return ["approved", "approved", "unbudgeted", {}];
  }
  const state = budgetState(db, at);
  if (state.hard_gated) {
    return ["hard_gated", "gated", null, {
      next_slot_free_at: state.next_slot_free_at, rolling_count: state.rolling_count,
    }];
  }
  const [per, reserveUsed] = windowCharges(db, at);
  const allotment = state.allotment;
  if (unusedAllotment(per, allotment, fields.project) > 0) {
    return ["approved", "approved", "allotment", {}];
  }
  if (fields.defect || fields.emergency) {
    if (reserveUsed >= state.reserve_total) {
      return ["needs_borrow", "requested", null, {
        proposed_donor: proposeDonor(per, allotment, fields.project, Object.keys(state.projects)),
        reserve_exhausted: true,
        prompt: "reserve is exhausted; borrowing needs a donor, oz's confirmation, and oz's justification",
      }];
    }
    if (!fields.justification) {
      return ["needs_justification", "requested", null, {
        prompt: "defect/emergency reserve draw needs oz's justification, verbatim",
      }];
    }
    return ["approved", "approved", "reserve", {}];
  }
  return ["needs_borrow", "requested", null, {
    proposed_donor: proposeDonor(per, allotment, fields.project, Object.keys(state.projects)),
    prompt: "allotment exhausted; borrowing needs oz's confirmation naming the donor and oz's written justification",
  }];
}

export function createRequest(db, payload, at = null) {
  at = at || new Date();
  const fields = validateRequest(payload);
  const [decision, status, charge, extra] = gateDecision(db, fields, at);
  const entryId = insertEntry(db, fields, status, charge, at);
  return [getEntry(db, entryId), decision, extra];
}

export function borrow(db, entryId, payload, at = null) {
  at = at || new Date();
  const entry = getEntry(db, entryId);
  if (!entry) throw new LookupError("no such request");
  if (!["requested", "gated"].includes(entry.status)) {
    throw new BadRequest(`request is ${entry.status}, not awaiting a borrow`);
  }
  if (unlimitedMode()) {
    db.query("UPDATE ledger SET status='approved', charge='unbudgeted', updated_at=? WHERE id=?")
      .run(iso(at), entryId);
    return [getEntry(db, entryId), "approved", {}];
  }
  if (!isDict(payload)) throw new BadRequest("body must be a json object");
  const justification = clean(payload.justification);
  const donor = clean(payload.donor) || clean(payload.borrow_from);
  const confirmedBy = clean(payload.confirmed_by) || (payload.confirmed ? "oz" : null);
  const missing = [["justification", justification], ["confirmed_by", confirmedBy]]
    .filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) {
    throw new BadRequest("borrow needs oz's justification and confirmation", missing);
  }
  const state = budgetState(db, at);
  if (state.hard_gated) {
    db.query("UPDATE ledger SET status='gated', justification=?, confirmed_by=?, updated_at=? WHERE id=?")
      .run(justification, confirmedBy, iso(at), entryId);
    return [getEntry(db, entryId), "hard_gated", {
      next_slot_free_at: state.next_slot_free_at, rolling_count: state.rolling_count,
    }];
  }
  const [per, reserveUsed] = windowCharges(db, at);
  const allotment = state.allotment;
  let charge;
  if (donor === null && (entry.defect || entry.emergency)) {
    if (reserveUsed >= state.reserve_total) throw new BadRequest("reserve is exhausted");
    charge = "reserve";
  } else if (donor === null) {
    throw new BadRequest("donor required", ["donor"]);
  } else if (donor === entry.project) {
    throw new BadRequest("a project cannot borrow from itself");
  } else if (unusedAllotment(per, allotment, donor) <= 0) {
    const proposal = proposeDonor(per, allotment, entry.project, Object.keys(state.projects));
    db.query("UPDATE ledger SET justification=?, confirmed_by=?, updated_at=? WHERE id=?")
      .run(justification, confirmedBy, iso(at), entryId);
    return [getEntry(db, entryId), "needs_borrow", {
      proposed_donor: proposal,
      prompt: `${donor} has no unused allotment in this window`,
    }];
  } else {
    charge = `borrowed:${donor}`;
  }
  db.query("UPDATE ledger SET status='approved', charge=?, justification=?, confirmed_by=?, updated_at=? WHERE id=?")
    .run(charge, justification, confirmedBy, iso(at), entryId);
  return [getEntry(db, entryId), "approved", {}];
}

export function recordOutcome(db, entryId, payload, at = null) {
  at = at || new Date();
  const entry = getEntry(db, entryId);
  if (!entry) throw new LookupError("no such request");
  if (!isDict(payload)) throw new BadRequest("body must be a json object");
  const outcome = clean(payload.outcome);
  if (outcome !== null && !["ready", "error"].includes(outcome)) {
    throw new BadRequest("outcome must be ready or error");
  }
  const deploymentId = clean(payload.deployment_id);
  const deploymentUrl = clean(payload.deployment_url);
  const verified = payload.verified_live ?? null;
  const tokenVerified = payload.token_verified ?? null;
  const tokenObserved = clean(payload.token_observed);
  const tokenVerifyUrl = clean(payload.token_verify_url);
  const verificationNote = clean(payload.verification_note) || clean(payload.note);
  const tokenOk = tokenVerified === true &&
    (tokenObserved === null || tokenObserved === entry.deploy_token);
  const tokenBad = tokenVerified === false ||
    (tokenObserved !== null && entry.deploy_token && tokenObserved !== entry.deploy_token);
  let charge = entry.charge;
  if (entry.channel === "vercel" && charge === null) {
    charge = chargeFor(db, entry.project, at, !!(entry.defect || entry.emergency));
  }
  const status = outcome === "error" ? "failed" : tokenBad ? "unverified" : "deployed";
  db.query(
    `UPDATE ledger SET status=?, charge=?,
     deployment_id=COALESCE(?, deployment_id),
     deployment_url=COALESCE(?, deployment_url),
     outcome=COALESCE(?, outcome),
     verified_live=COALESCE(?, verified_live),
     token_verified_at=COALESCE(?, token_verified_at),
     token_verify_url=COALESCE(?, token_verify_url),
     token_observed=COALESCE(?, token_observed),
     verification_note=COALESCE(?, verification_note),
     updated_at=? WHERE id=?`,
  ).run(status, charge, deploymentId, deploymentUrl, outcome,
    verified === null ? null : verified ? 1 : 0,
    tokenOk ? iso(at) : null, tokenVerifyUrl, tokenObserved,
    verificationNote, iso(at), entryId);
  if (deploymentId && entry.channel === "vercel") {
    upsertSeen(db, {
      deployment_id: deploymentId,
      project: entry.vercel_project || entry.project,
      created_at: at, url: deploymentUrl,
      state: outcome, target: entry.environment,
    }, "outcome", at);
  }
  return getEntry(db, entryId);
}

export function ledgerQuery(db, filters) {
  const clauses = [], params = [];
  for (const key of ["project", "requester", "status", "channel"]) {
    if (filters[key]) { clauses.push(`${key}=?`); params.push(filters[key]); }
  }
  let since = null;
  if (filters.since) {
    since = parseTs(filters.since);
  } else if (filters.window) {
    const raw = String(filters.window).trim().toLowerCase();
    const match = raw.match(/^(\d+(?:\.\d+)?)([hd])?$/);
    if (!match) throw new BadRequest("window must be hours, 24h, or 7d");
    const hours = parseFloat(match[1]) * (match[2] === "d" ? 24 : 1);
    since = new Date(Date.now() - hours * 3600 * 1000);
  }
  if (since) { clauses.push("requested_at > ?"); params.push(iso(since)); }
  const limitRaw = filters.limit || 200;
  const limitNum = Number(limitRaw);
  if (!Number.isFinite(limitNum) || String(limitRaw).trim() === "" ||
      (typeof limitRaw === "string" && !/^-?\d+$/.test(limitRaw.trim()))) {
    throw new BadRequest("limit must be an integer");
  }
  const limit = Math.min(Math.trunc(limitNum), 1000);
  const where = clauses.length ? " WHERE " + clauses.join(" AND ") : "";
  const rows = db.query(
    `SELECT * FROM ledger${where} ORDER BY requested_at DESC, created_at DESC LIMIT ?`,
  ).all(...params, limit);
  return rows.map(entryDict);
}

// ---------------------------------------------------------------- reconcile
export function normalizeDeployment(raw) {
  if (!isDict(raw)) return null;
  const deploymentId = clean(raw.uid) || clean(raw.id) || clean(raw.deployment_id);
  const project = clean(raw.name) || clean(raw.project) || clean(raw.vercel_project);
  const createdRaw = raw.created ?? raw.createdAt ?? raw.created_at ?? null;
  if (!deploymentId || !project || createdRaw === null) return null;
  let created;
  try { created = parseTs(createdRaw); } catch { return null; }
  let url = clean(raw.url) || clean(raw.deployment_url);
  if (url && !url.startsWith("http")) url = "https://" + url;
  return {
    deployment_id: deploymentId, project, created_at: created, url,
    state: clean(raw.state) || clean(raw.readyState) || clean(raw.outcome),
    target: clean(raw.target) || clean(raw.environment),
  };
}

function upsertSeen(db, dep, source, at) {
  const cur = db.query(
    "INSERT OR IGNORE INTO deployments_seen (deployment_id, project, created_at, url, state, target, source, first_seen_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(dep.deployment_id, dep.project, iso(dep.created_at),
    dep.url ?? null, dep.state ?? null, dep.target ?? null, source, iso(at));
  return cur.changes > 0;
}

export function reconcile(db, deployments, source = "manual", at = null) {
  at = at || new Date();
  const normalized = [];
  let skipped = 0;
  for (const raw of deployments || []) {
    const dep = normalizeDeployment(raw);
    if (!dep) skipped++;
    else normalized.push(dep);
  }
  normalized.sort((a, b) => a.created_at - b.created_at);
  let matched = 0, bypassCreated = 0, newlySeen = 0;
  for (const dep of normalized) {
    if (upsertSeen(db, dep, source, at)) newlySeen++;
    const row = db.query("SELECT id, deployment_url FROM ledger WHERE deployment_id=?")
      .get(dep.deployment_id);
    if (row) {
      matched++;
      if (dep.url && !row.deployment_url) {
        db.query("UPDATE ledger SET deployment_url=?, updated_at=? WHERE id=?")
          .run(dep.url, iso(at), row.id);
      }
      continue;
    }
    const charge = chargeFor(db, dep.project, dep.created_at, true);
    insertEntry(db, {
      project: dep.project,
      vercel_project: dep.project,
      environment: ["production", "preview"].includes(dep.target) ? dep.target : "production",
      channel: "vercel",
      deployment_id: dep.deployment_id,
      deployment_url: dep.url,
      outcome: ["ERROR", "error"].includes(dep.state) ? "error" : dep.state ? "ready" : null,
    }, "bypass", charge, at, "unaccounted", dep.created_at);
    bypassCreated++;
  }
  if (source === "vercel") {
    const projects = [...new Set(normalized
      .filter((d) => at - DENOM_WINDOW_MS < d.created_at && d.created_at <= at)
      .map((d) => d.project))].sort();
    metaSet(db, "denominator_projects", JSON.stringify(projects));
    metaSet(db, "denominator_at", iso(at));
  }
  metaSet(db, "last_reconcile_at", iso(at));
  metaSet(db, "last_reconcile_source", source);
  metaSet(db, "last_reconcile_error", null);
  const state = budgetState(db, at);
  return {
    ok: true, source, stale: false, error: null,
    received: (deployments || []).length, skipped,
    newly_seen: newlySeen, matched, bypass_created: bypassCreated,
    rolling_count: state.rolling_count,
    denominator: state.denominator,
    denominator_source: state.denominator_source,
    reconciled_at: iso(at),
  };
}

export async function fetchVercelDeployments(since, capPages = 10, token = null, teamId = null, fetchFn = null, headersOut = null) {
  token = token !== null ? token : (process.env.VERCEL_TOKEN || "");
  if (!token) throw new Error("VERCEL_TOKEN not configured");
  teamId = teamId !== null ? teamId : (process.env.VERCEL_TEAM_ID || "");
  const doFetch = fetchFn || fetch;
  const deployments = [];
  let nextCursor = null;
  if (headersOut) Object.assign(headersOut, { headers: {}, pages: [], status: null });
  for (let page = 0; page < capPages; page++) {
    const params = new URLSearchParams({
      limit: "100", since: String(Math.floor(since.getTime())),
    });
    if (teamId) params.set("teamId", teamId);
    if (nextCursor) params.set("until", String(nextCursor));
    const url = "https://api.vercel.com/v6/deployments?" + params.toString();
    const resp = await doFetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30000),
    });
    if (headersOut) {
      const pageHeaders = extractRateLimitHeaders(resp.headers);
      headersOut.headers = pageHeaders;
      headersOut.pages.push(pageHeaders);
      headersOut.status = resp.status;
    }
    if (resp.status >= 400) {
      const err = new Error(`HTTP Error ${resp.status}: ${resp.statusText || ""}`.trim());
      err.code = resp.status;
      throw err;
    }
    const payload = await resp.json();
    deployments.push(...(payload.deployments || []));
    nextCursor = (payload.pagination || {}).next;
    if (!nextCursor) break;
  }
  return deployments;
}

export async function reconcileFromVercel(db, at = null, fetcher = null) {
  at = at || new Date();
  const fetchFn = fetcher || fetchVercelDeployments;
  const headersOut = {};
  let deployments;
  try {
    deployments = fetchFn.length >= 6 || fetcher === null
      ? await fetchFn(new Date(at - DENOM_WINDOW_MS), 10, null, null, null, headersOut)
      : await fetchFn(new Date(at - DENOM_WINDOW_MS), 10);
  } catch (exc) {
    metaSet(db, "last_reconcile_error", String(exc.message || exc));
    let observation = null;
    if (headersOut.pages?.length) {
      observation = storeRateLimitObservation(db, headersOut, at);
    }
    const state = budgetState(db, at);
    return {
      ok: false, source: "vercel", stale: true,
      error: String(exc.message || exc),
      rolling_count: state.rolling_count,
      denominator: state.denominator,
      denominator_source: state.denominator_source,
      vercel_rate_limit: observation,
      last_reconcile_at: metaGet(db, "last_reconcile_at"),
    };
  }
  const result = reconcile(db, deployments, "vercel", at);
  if (headersOut.pages !== undefined && "headers" in headersOut) {
    result.vercel_rate_limit = storeRateLimitObservation(db, headersOut, at);
  }
  return result;
}

export async function maybeLazyReconcile(db, at = null) {
  at = at || new Date();
  if (!process.env.VERCEL_TOKEN) return;
  const last = metaGet(db, "last_reconcile_at");
  if (last && (at - parseTs(last)) / 1000 <= RECONCILE_EVERY) return;
  await reconcileFromVercel(db, at);
}

// ---------------------------------------------------------------- http logic

export function flipSwitch(db, slug, payload, at = null) {
  at = at || new Date();
  if (!toggle.validSlug(slug)) throw new BadRequest("invalid slug");
  const mode = clean(payload.mode);
  const reason = clean(payload.reason);
  const updatedBy = clean(payload.updated_by) || clean(payload.requester);
  const missing = [["mode", mode], ["reason", reason], ["updated_by", updatedBy]]
    .filter(([, v]) => !v).map(([n]) => n);
  if (missing.length) throw new BadRequest("missing required fields", missing);
  if (!toggle.MODES.includes(mode)) throw new BadRequest("mode must be prod or preview");
  const [before, after] = toggle.setSwitch(db, slug, mode, updatedBy, reason, iso(at));
  const entryId = insertEntry(db, {
    project: slug, requester: updatedBy, channel: "switch",
    environment: mode === "preview" ? "preview" : "production",
    reason_what: `switch ${slug}: ${before.mode} -> ${mode}`,
    reason_why_prod: reason,
    reason_verified: "switch api flip; ssr router reads the switch per request",
  }, "deployed", "unbudgeted", at);
  return { before, after, ledger_id: entryId };
}

export async function runBackupNow(db, payload = null, at = null) {
  at = at || new Date();
  payload = payload || {};
  const dbFile = dbPath();
  const result = await backupChannel.runBackup(
    dbFile, ingestChannel.ingestRoot(dbFile), null, at);
  if (result.at) {
    metaSet(db, "backup_status",
      backupChannel.mergeStatus(metaGet(db, "backup_status"), result));
  }
  const dests = result.destinations;
  const okDests = Object.keys(dests).filter((n) => dests[n].ok).sort();
  const failed = Object.keys(dests).filter((n) => !dests[n].ok).sort();
  const entryId = insertEntry(db, {
    project: "deploy-budget",
    requester: clean(payload.requester) || "backup",
    channel: "backup",
    reason_what: "off-box backup to " + (okDests.join(", ") || "no destination") +
      (failed.length ? `; failed: ${failed.join(", ")}` : ""),
    reason_why_prod: clean(payload.reason) ||
      "durable storage outside the cloud boxes (oz dec 12 2026)",
    reason_verified: okDests.length
      ? "manifest + ledger snapshot head-verified per destination"
      : "no destination succeeded; see backup status",
    outcome: result.ok ? "deployed" : "failed",
  }, result.ok ? "deployed" : "failed", "unbudgeted", at);
  const summary = {
    ok: result.ok, at: result.at ?? null, ledger_id: entryId,
    counts: result.counts ?? null,
    destinations: Object.fromEntries(Object.entries(dests).map(([n, r]) => {
      const { manifest, ...rest } = r;
      return [n, rest];
    })),
    status: backupChannel.backupStatus(metaGet(db, "backup_status"), at),
  };
  if (result.error) summary.error = result.error;
  return summary;
}

// ------------------------------------------------------------ caching
const HASHED_ASSET = /[-.]([A-Za-z0-9_-]{8,})\.[A-Za-z0-9]+$/;

export function isHashedAsset(relpath) {
  if (!relpath) return false;
  const match = relpath.split("/").pop().match(HASHED_ASSET);
  if (!match) return false;
  const seg = match[1];
  return /\d/.test(seg) && /[A-Za-z]/.test(seg);
}

// per-slug html_cache opt-in (ssr-projects.json, profiling item 4
// 2026-12-31): public static-ish shells may ship daily's swr
// template instead of no-cache. prod mode only -- preview carries
// the badge + env cookie variant and must revalidate; authed or
// personal slugs (dashboard) simply never opt in.
export function htmlCacheFor(config, mode) {
  return mode === "prod" && typeof config?.html_cache === "string"
    ? config.html_cache : null;
}

export function cacheControlFor(contentType, relpath = null, servedFrom = "prod", htmlCache = null) {
  const ctype = (contentType || "").split(";")[0].trim().toLowerCase();
  if ((relpath || "").split("/").pop() === ".deploy-token") return "no-store";
  if (ctype === "text/html")
    return servedFrom === "prod" && htmlCache ? htmlCache : "no-cache";
  if (ctype.startsWith("text/plain")) return "no-store";
  if (isHashedAsset(relpath)) return "public, max-age=31536000, immutable";
  if (servedFrom === "preview") return "public, max-age=60, must-revalidate";
  if (ctype.startsWith("font/") || ["application/wasm", "application/font-woff",
      "application/font-woff2", "application/vnd.ms-fontobject"].includes(ctype)) {
    return "public, max-age=604800, must-revalidate";
  }
  if (ctype.startsWith("image/") || ctype.startsWith("audio/") || ctype.startsWith("video/")) {
    return "public, max-age=86400, must-revalidate";
  }
  return "public, max-age=60, must-revalidate";
}

export const etagFor = (data) =>
  '"' + createHash("sha256").update(data).digest("hex") + '"';

export function ifNoneMatchMatches(header, etag) {
  if (!header) return false;
  for (let candidate of header.split(",")) {
    candidate = candidate.trim();
    if (candidate === "*") return true;
    if (candidate.startsWith("W/")) candidate = candidate.slice(2);
    if (candidate === etag) return true;
    if (candidate.length > 2 && candidate[0] === '"' && candidate.endsWith('"')) {
      const inner = candidate.slice(1, -1);
      for (const suffix of ["-gzip", "-zstd", "-br"]) {
        if (inner.endsWith(suffix) &&
            '"' + inner.slice(0, -suffix.length) + '"' === etag) return true;
      }
    }
  }
  return false;
}

export function isProbePath(relpath) {
  return (relpath || "").split("/").some((seg) => seg && (seg.startsWith(".") || seg.startsWith("@")));
}

// ------------------------------------------------------------ http server

function jsonResponse(code, obj) {
  return new Response(JSON.stringify(obj, null, 1), {
    status: code,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function authed(req) {
  const token = process.env.BUDGET_TOKEN || "";
  if (!token) return false;
  const auth = req.headers.get("Authorization") || "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const a = Buffer.from(supplied), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function bodyJson(req) {
  const length = parseInt(req.headers.get("Content-Length") || "0", 10);
  if (length > MAX_JSON_BYTES) throw new BadRequest(`body over the ${MAX_JSON_BYTES}-byte cap`);
  const raw = await req.text();
  if (!raw) return {};
  const payload = JSON.parse(raw);
  if (!isDict(payload)) throw new BadRequest("body must be a json object");
  return payload;
}

const decisionResponse = (entry, decision, extra, code = 201) =>
  jsonResponse(code, { decision, shadow: shadowMode(), request: entry, ...extra });

const ingestRoot = () => ingestChannel.ingestRoot(dbPath());

function ingestLedgerInsert(db) {
  return (fields, at) => insertEntry(db, fields, "deployed", "unbudgeted", at);
}

function sendFile(req, info, servedFrom, source, { setCookie = null, headOnly = false, extraHeaders = null, slug = null, relpath = null, ssrHeaders = true, htmlCache = null } = {}) {
  const cache = cacheControlFor(info.content_type, relpath || info.path, servedFrom, htmlCache);
  // env cookie selects prod/preview variant of the same url; a
  // cached prod shell must not answer a preview-cookie request.
  const varyCookie = cache === htmlCache && htmlCache !== null;
  const etag = `"${info.sha256}"`;
  const headers = new Headers();
  if (cache !== "no-store" && ifNoneMatchMatches(req.headers.get("If-None-Match"), etag)) {
    headers.set("ETag", etag);
    headers.set("Cache-Control", cache);
    if (varyCookie) headers.set("Vary", "Cookie");
    headers.set("Content-Length", "0");
    if (ssrHeaders) {
      headers.set("X-Served-From", servedFrom);
      headers.set("X-Env-Source", source);
    }
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Type", info.content_type);
  headers.set("Content-Length", String(info.size));
  headers.set("Cache-Control", cache);
  if (varyCookie) headers.set("Vary", "Cookie");
  if (cache !== "no-store") headers.set("ETag", etag);
  if (ssrHeaders) {
    headers.set("X-Served-From", servedFrom);
    headers.set("X-Env-Source", source);
  }
  if (setCookie) headers.append("Set-Cookie", setCookie);
  if (slug) {
    const badgeMode = servedFrom === "preview" ? "preview" : "prod";
    headers.append("Set-Cookie", `${slug}-env-mode=${badgeMode}; Path=/; SameSite=Lax`);
  }
  for (const [name, value] of Object.entries(extraHeaders || {})) headers.set(name, value);
  return new Response(headOnly || info.size === 0 ? null : Bun.file(info.object_path),
    { status: 200, headers });
}

function serveActive(req, project, relpath, headOnly = false) {
  const db = connect();
  let info;
  try { info = ingestChannel.activeFileInfo(db, ingestRoot(), project, relpath); }
  finally { db.close(); }
  if (!info) return jsonResponse(404, { error: "no such file in the active bundle" });
  return sendFile(req, info, "prod", "switch", {
    headOnly, relpath, ssrHeaders: false,
    extraHeaders: { "X-Ingest-Bundle": info.bundle_id },
  });
}

function doIngestGet(req, rawPath, headOnly = false) {
  const path = rawPath.replace(/\/+$/, "") || "/";
  if (path === "/ingest/health") {
    if (headOnly) {
      return new Response(null, {
        status: 200,
        headers: { "Content-Type": "application/json", "Content-Length": "0" },
      });
    }
    return jsonResponse(200, { ok: true, service: "deploy-budget-ingest" });
  }
  const match = rawPath.match(/^\/ingest\/([^/]+)\/active\/(.+)$/);
  if (match) {
    return serveActive(req, decodeURIComponent(match[1]),
      decodeURIComponent(match[2]), headOnly);
  }
  if (headOnly) return null;
  if (path !== "/ingest" && !/^\/ingest\/[^/]+$/.test(path)) return null;
  if (!authed(req)) return jsonResponse(401, { error: "bearer token required" });
  const db = connect();
  try {
    if (path === "/ingest") {
      return jsonResponse(200, ingestChannel.allProjects(db, ingestRoot()));
    }
    const project = decodeURIComponent(path.split("/")[2]);
    return jsonResponse(200, ingestChannel.projectState(db, ingestRoot(), project));
  } catch (exc) {
    if (exc instanceof ingestChannel.IngestError) {
      return jsonResponse(exc.status, { error: exc.message, missing: exc.missing });
    }
    throw exc;
  } finally { db.close(); }
}

function ciAuthed(req) {
  if (authed(req)) return true;
  const secret = process.env.INGEST_CI_SECRET || "";
  const supplied = req.headers.get("X-CI-Secret") || "";
  if (!secret) return false;
  const a = Buffer.from(supplied), b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

let ingestInFlight = false;

async function doIngestPost(req, rawPath) {
  const path = rawPath.replace(/\/+$/, "") || "/";
  const submitMatch = path.match(/^\/ingest\/([^/]+)$/);
  const actionMatch = path.match(/^\/ingest\/([^/]+)\/(activate|rollback)$/);
  if (path !== "/ingest/ci/webhook" && !submitMatch && !actionMatch) return null;
  if (path === "/ingest/ci/webhook") {
    if (!ciAuthed(req)) return jsonResponse(401, { error: "bearer token or X-CI-Secret required" });
  } else if (!authed(req)) {
    return jsonResponse(401, { error: "bearer token required" });
  }
  const db = connect();
  try {
    const root = ingestRoot();
    if (path === "/ingest/ci/webhook") {
      let payload;
      try { payload = await bodyJson(req); }
      catch (exc) { return jsonResponse(400, { error: exc.message }); }
      const event = req.headers.get("X-GitHub-Event") || payload.event;
      const eventId = ingestChannel.recordCiEvent(db, payload, event);
      return jsonResponse(202, {
        ok: true, queued: true, executed: false, event_id: eventId,
        note: "stub: event recorded, no ci execution yet (driver/ci.py is the runner; see docs/ingest.md)",
      });
    }
    if (submitMatch) {
      const project = decodeURIComponent(submitMatch[1]);
      const length = parseInt(req.headers.get("Content-Length") || "0", 10);
      if (length > ingestChannel.MAX_BUNDLE_BYTES) {
        return jsonResponse(413, { error: `bundle over the ${ingestChannel.MAX_BUNDLE_BYTES}-byte cap` });
      }
      if (ingestInFlight) return jsonResponse(503, { error: "another ingest is in flight" });
      ingestInFlight = true;
      try {
        const result = await ingestChannel.submitStream(db, root, project, req.body, length);
        return jsonResponse(result.deduped ? 200 : 201, result);
      } finally { ingestInFlight = false; }
    }
    const project = decodeURIComponent(actionMatch[1]);
    const action = actionMatch[2];
    let payload;
    try { payload = await bodyJson(req); }
    catch (exc) { return jsonResponse(400, { error: exc.message }); }
    const insert = ingestLedgerInsert(db);
    const result = action === "activate"
      ? await ingestChannel.activate(db, root, project, payload.bundle_id, insert)
      : await ingestChannel.rollback(db, root, project, insert);
    return jsonResponse(result.ok ? 200 : 409, result);
  } catch (exc) {
    if (exc instanceof ingestChannel.IngestError) {
      return jsonResponse(exc.status, { error: exc.message, missing: exc.missing });
    }
    throw exc;
  } finally { db.close(); }
}

function sendBytes(req, code, data, contentType, servedFrom, source,
                   { setCookie = null, headOnly = false, extraHeaders = null, slug = null, relpath = null, htmlCache = null } = {}) {
  const cache = code === 200 ? cacheControlFor(contentType, relpath, servedFrom, htmlCache) : "no-store";
  const etag = cache !== "no-store" ? etagFor(data) : null;
  let status = code, body = data;
  if (etag && ifNoneMatchMatches(req.headers.get("If-None-Match"), etag)) {
    status = 304; body = Buffer.alloc(0);
  }
  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Content-Length", headOnly ? "0" : String(body.length));
  headers.set("X-Served-From", servedFrom);
  headers.set("X-Env-Source", source);
  headers.set("Cache-Control", cache);
  if (htmlCache && cache === htmlCache) headers.set("Vary", "Cookie");
  if (etag) headers.set("ETag", etag);
  if (setCookie) headers.append("Set-Cookie", setCookie);
  if (slug) {
    const badgeMode = servedFrom === "preview" ? "preview" : "prod";
    headers.append("Set-Cookie", `${slug}-env-mode=${badgeMode}; Path=/; SameSite=Lax`);
  }
  for (const [name, value] of Object.entries(extraHeaders || {})) headers.set(name, value);
  return new Response(headOnly ? null : body, { status, headers });
}

async function fetchUrl(url) {
  try {
    const resp = await fetch(url, {
      headers: {
        "User-Agent": "casu-ssr-router/1.0",
        "Accept-Encoding": "identity",
        "X-Canonical-Preview": "1",
      },
      signal: AbortSignal.timeout(6000),
      redirect: "follow",
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length > MAX_FETCH_BYTES) return null;
    return [resp.status, resp.headers.get("Content-Type") || "application/octet-stream", buf, resp.headers];
  } catch {
    return null;
  }
}

async function fetchPreview(origin, path, query) {
  const params = new URLSearchParams();
  for (const [k, values] of Object.entries(query)) {
    if (k === "env") continue;
    for (const v of values) params.append(k, v);
  }
  const qs = params.toString();
  const url = origin.replace(/\/$/, "") + path + (qs ? "?" + qs : "");
  const fetched = await fetchUrl(url);
  return fetched ? fetched.slice(0, 3) : null;
}

async function fetchRuntime(config, mode, path) {
  const runtime = config.runtime || {};
  if (!(runtime.paths || []).includes(path)) return null;
  let url = mode === "preview" ? runtime.preview_url : runtime.prod_url;
  if (!url) return null;
  if (path.endsWith(".json")) url += (url.includes("?") ? "&" : "?") + "format=json";
  else if (path.endsWith(".txt")) url += (url.includes("?") ? "&" : "?") + "format=txt";
  const fetched = await fetchUrl(url);
  if (!fetched || fetched[0] >= 400) return null;
  return fetched;
}

function bundleCandidates(config, relpath) {
  const candidates = relpath ? [relpath] : ["index.html"];
  if (relpath && !isProbePath(relpath) && !relpath.split("/").pop().includes(".")) {
    if (!relpath.endsWith("/")) candidates.push(relpath + ".html");
    candidates.push(relpath.replace(/\/$/, "") + "/index.html");
    if (!config.not_found) candidates.push("index.html");
  }
  return candidates;
}

function serveProdBundle(db, config, relpath) {
  const root = ingestRoot();
  for (const candidate of bundleCandidates(config, relpath)) {
    const found = ingestChannel.activeFile(db, root, config.prod_bundle, candidate);
    if (found) return [200, found[1], found[0], found[2]];
  }
  if (config.not_found) {
    const found = ingestChannel.activeFile(db, root, config.prod_bundle, config.not_found);
    if (found) return [404, found[1], found[0], found[2]];
  }
  return [404, "text/html; charset=utf-8",
    Buffer.from("<!doctype html><title>not found</title><p>not found in the prod bundle.</p>"), null];
}

function prodBundleInfo(db, config, relpath) {
  const root = ingestRoot();
  for (const candidate of bundleCandidates(config, relpath)) {
    const info = ingestChannel.activeFileInfo(db, root, config.prod_bundle, candidate);
    if (info) return info;
  }
  return null;
}

const ogDataCache = new Map();

function serveSongOg(db, config, rest) {
  const og = config.og;
  if (!og || !config.prod_bundle) return null;
  const m = (rest || "").match(/^(player|tracker)\/([^/]+)\/?$/);
  const rootId = (rest || "").match(/^([0-9A-Za-z]{8}|[a-z0-9]+(?:-[a-z0-9]+)+)\/?$/);
  let mode, rawId;
  if (m) { mode = m[1] === "player" ? "player" : "editor"; rawId = m[2]; }
  else if (rootId && !rest.includes(".")) { mode = "editor"; rawId = rootId[1]; }
  else if (rest === "player" || rest === "player/") { mode = "player"; rawId = null; }
  else return null;
  const root = ingestRoot();
  const pageName = mode === "player" ? "player.html" : "index.html";
  const found = ingestChannel.activeFile(db, root, config.prod_bundle, pageName);
  if (!found) return null;
  let [data, ctype, bundleId] = found;
  if (rawId) {
    const cacheKey = config.prod_bundle + "\0" + bundleId;
    let songData = ogDataCache.get(cacheKey);
    if (!songData) {
      const dataInfo = ingestChannel.activeFileInfo(
        db, root, config.prod_bundle, og.data || "api/song-data.json");
      if (!dataInfo || dataInfo.size > 8 * 1024 * 1024) return null;
      const raw = ingestChannel.activeFile(
        db, root, config.prod_bundle, og.data || "api/song-data.json");
      if (!raw) return null;
      try { songData = JSON.parse(raw[0].toString("utf8")); } catch { return null; }
      ogDataCache.clear();
      ogDataCache.set(cacheKey, songData);
    }
    const origin = og.origin || ("https://" + (config.canonical_host || ""));
    data = toggle.injectSongOg(data, songData, rawId, mode, origin);
  }
  return [200, ctype, data, bundleId];
}

function serveBundleSurface(req, db, config, rest, mode, source, setCookie, headOnly, slug, htmlCache = null) {
  const ogResult = serveSongOg(db, config, rest);
  if (ogResult) {
    const [status, ctype, body, bundleId] = ogResult;
    return sendBytes(req, status, body, ctype, mode, source, {
      relpath: rest, setCookie, headOnly, slug, htmlCache,
      extraHeaders: bundleId ? { "X-Ingest-Bundle": bundleId } : null,
    });
  }
  const info = prodBundleInfo(db, config, rest);
  if (info) {
    return sendFile(req, info, mode, source, {
      setCookie, headOnly, slug, relpath: info.path, htmlCache,
      extraHeaders: { "X-Ingest-Bundle": info.bundle_id },
    });
  }
  const [status, ctype, body, bundleId] = serveProdBundle(db, config, rest);
  return sendBytes(req, status, body, ctype, mode, source, {
    relpath: rest, setCookie, headOnly, slug, htmlCache,
    extraHeaders: bundleId ? { "X-Ingest-Bundle": bundleId } : null,
  });
}

async function serveSsr(req, slug, rest, query, headOnly = false) {
  const config = toggle.ssrProjects()[slug];
  if (!config) {
    return sendBytes(req, 404, Buffer.from('{"error": "no ssr project for slug"}'),
      "application/json", "prod", "switch", { headOnly, slug });
  }
  const db = connect();
  try {
    const sw = toggle.getSwitch(db, slug);
    const [mode, setCookie, source] = toggle.resolveMode(
      slug, sw.mode, query, req.headers.get("Cookie") || "");
    const path = rest ? "/" + rest : "/";
    const htmlCache = htmlCacheFor(config, mode);
    if (isProbePath(rest) && rest !== ".deploy-token" &&
        !rest.startsWith(".well-known/") &&
        (mode === "preview" || !config.prod_bundle)) {
      return sendBytes(req, 404, Buffer.from('{"error": "not found"}'),
        "application/json", mode, source, { headOnly, slug });
    }
    const runtime = await fetchRuntime(config, mode, path);
    if (runtime) {
      let [status, ctype, body, rheaders] = runtime;
      if (mode === "preview" && ctype.includes("text/html")) body = toggle.injectBadge(body);
      const extra = {};
      if (rheaders?.get("X-Hub-Runtime")) extra["X-Hub-Runtime"] = rheaders.get("X-Hub-Runtime");
      return sendBytes(req, status, body, ctype, mode, source, {
        relpath: rest, setCookie, headOnly, slug, htmlCache,
        extraHeaders: Object.keys(extra).length ? extra : null,
      });
    }
    if (mode === "preview") {
      const fetched = await fetchPreview(config.preview_origin, path, query);
      if (fetched && fetched[0] < 500) {
        let [status, ctype, body] = fetched;
        if (ctype.includes("text/html")) body = toggle.injectBadge(body);
        return sendBytes(req, status, body, ctype, "preview", source, {
          relpath: rest, setCookie, headOnly, slug,
        });
      }
      if (config.prod_fallback_url) {
        return sendBytes(req, 302, Buffer.alloc(0), "text/html", "prod-fallback", source, {
          setCookie, slug,
          extraHeaders: { Location: config.prod_fallback_url + path + "?env=prod" },
        });
      }
      return serveBundleSurface(req, db, config, rest, "prod-fallback", source, setCookie, headOnly, slug);
    }
    if (!config.prod_bundle && config.prod_fallback_url) {
      return sendBytes(req, 302, Buffer.alloc(0), "text/html", "prod", source, {
        setCookie, slug,
        extraHeaders: { Location: config.prod_fallback_url + path },
      });
    }
    return serveBundleSurface(req, db, config, rest, "prod", source, setCookie, headOnly, slug, htmlCache);
  } finally { db.close(); }
}

function parseQuery(searchParams) {
  const query = {};
  for (const [k, v] of searchParams.entries()) (query[k] ??= []).push(v);
  return query;
}

function sendDeployToken(headOnly = false) {
  let data;
  try { data = readFileSync(deployTokenPath()).subarray(0, 4096); }
  catch { return jsonResponse(404, { error: "no deploy token file" }); }
  return new Response(headOnly ? null : data, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": headOnly ? "0" : String(data.length),
      "Cache-Control": "no-store",
    },
  });
}

async function handleGet(req, url) {
  const ssrMatch = url.pathname.match(/^\/ssr\/([^/]+)(?:\/(.*))?$/);
  if (ssrMatch) {
    return serveSsr(req, decodeURIComponent(ssrMatch[1]),
      decodeURIComponent(ssrMatch[2] || ""), parseQuery(url.searchParams));
  }
  if (url.pathname === "/ingest" || url.pathname.startsWith("/ingest/")) {
    return doIngestGet(req, url.pathname) || jsonResponse(404, { error: "no such route" });
  }
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const modeMatch = path.match(new RegExp(`^${BASE}/switch/([^/]+)/mode$`));
  if (modeMatch) {
    const slug = decodeURIComponent(modeMatch[1]);
    if (!toggle.validSlug(slug)) return jsonResponse(400, { error: "invalid slug" });
    const db = connect();
    try {
      const sw = toggle.getSwitch(db, slug);
      return jsonResponse(200, { slug, mode: sw.mode });
    } finally { db.close(); }
  }
  if (path === `${BASE}/health`) return jsonResponse(200, { ok: true, service: "deploy-budget" });
  if (path === `${BASE}/.deploy-token`) return sendDeployToken();
  if (!authed(req)) return jsonResponse(401, { error: "bearer token required" });
  const db = connect();
  try {
    if (path === BASE) {
      await maybeLazyReconcile(db);
      return jsonResponse(200, budgetState(db));
    }
    if (path === `${BASE}/ledger`) {
      const filters = {};
      for (const [k, v] of Object.entries(parseQuery(url.searchParams))) filters[k] = v[0];
      return jsonResponse(200, { entries: ledgerQuery(db, filters) });
    }
    if (path === `${BASE}/reconcile`) {
      const state = budgetState(db);
      return jsonResponse(200, {
        reconciliation: state.reconciliation,
        rolling_count: state.rolling_count,
        denominator: state.denominator,
        denominator_source: state.denominator_source,
      });
    }
    if (path === `${BASE}/backup`) {
      return jsonResponse(200, { backup: backupChannel.backupStatus(metaGet(db, "backup_status")) });
    }
    if (path === `${BASE}/switch`) {
      return jsonResponse(200, {
        switches: toggle.listSwitches(db),
        ssr_projects: Object.keys(toggle.ssrProjects()).sort(),
      });
    }
    const switchMatch = path.match(new RegExp(`^${BASE}/switch/([^/]+)$`));
    if (switchMatch) {
      const slug = decodeURIComponent(switchMatch[1]);
      if (!toggle.validSlug(slug)) return jsonResponse(400, { error: "invalid slug" });
      return jsonResponse(200, { switch: toggle.getSwitch(db, slug) });
    }
    const match = path.match(new RegExp(`^${BASE}/requests/([^/]+)$`));
    if (match) {
      const entry = getEntry(db, match[1]);
      if (!entry) return jsonResponse(404, { error: "no such request" });
      return jsonResponse(200, { request: entry });
    }
    return jsonResponse(404, { error: "no such route" });
  } catch (exc) {
    if (exc instanceof BadRequest) {
      return jsonResponse(400, { error: exc.message, missing: exc.missing });
    }
    throw exc;
  } finally { db.close(); }
}

async function handlePost(req, url) {
  const rawPath = url.pathname;
  if (rawPath === "/ingest" || rawPath.startsWith("/ingest/")) {
    return (await doIngestPost(req, rawPath)) || jsonResponse(404, { error: "no such route" });
  }
  const path = rawPath.replace(/\/+$/, "") || "/";
  if (!authed(req)) return jsonResponse(401, { error: "bearer token required" });
  const db = connect();
  try {
    let payload;
    try { payload = await bodyJson(req); }
    catch (exc) {
      if (exc instanceof BadRequest) throw exc;
      return jsonResponse(400, { error: exc.message });
    }
    if (path === `${BASE}/requests`) {
      const [entry, decision, extra] = createRequest(db, payload);
      return decisionResponse(entry, decision, extra);
    }
    const switchMatch = path.match(new RegExp(`^${BASE}/switch/([^/]+)$`));
    if (switchMatch) {
      return jsonResponse(200, flipSwitch(db, decodeURIComponent(switchMatch[1]), payload));
    }
    const match = path.match(new RegExp(`^${BASE}/requests/([^/]+)/(borrow|outcome)$`));
    if (match) {
      const [, entryId, action] = match;
      if (action === "borrow") {
        const [entry, decision, extra] = borrow(db, entryId, payload);
        return decisionResponse(entry, decision, extra, 200);
      }
      return jsonResponse(200, { request: recordOutcome(db, entryId, payload) });
    }
    if (path === `${BASE}/backup`) {
      const result = await runBackupNow(db, payload);
      return jsonResponse(result.ok ? 200 : 502, result);
    }
    if (path === `${BASE}/reconcile`) {
      const result = Array.isArray(payload.deployments)
        ? reconcile(db, payload.deployments, "manual")
        : await reconcileFromVercel(db);
      return jsonResponse(200, result);
    }
    return jsonResponse(404, { error: "no such route" });
  } catch (exc) {
    if (exc instanceof BadRequest) {
      return jsonResponse(400, { error: exc.message, missing: exc.missing });
    }
    if (exc instanceof LookupError) return jsonResponse(404, { error: exc.message });
    throw exc;
  } finally { db.close(); }
}

async function handleHead(req, url) {
  const rawPath = url.pathname;
  const ssrMatch = rawPath.match(/^\/ssr\/([^/]+)(?:\/(.*))?$/);
  if (ssrMatch) {
    return serveSsr(req, decodeURIComponent(ssrMatch[1]),
      decodeURIComponent(ssrMatch[2] || ""), parseQuery(url.searchParams), true);
  }
  if (rawPath.startsWith("/ingest/")) {
    const resp = doIngestGet(req, rawPath, true);
    if (resp) return resp;
  }
  const path = rawPath.replace(/\/+$/, "") || "/";
  if (path === `${BASE}/.deploy-token`) return sendDeployToken(true);
  const code = path === `${BASE}/health` ? 200 : 404;
  return new Response(null, {
    status: code,
    headers: { "Content-Type": "application/json", "Content-Length": "0" },
  });
}

export async function handle(req) {
  const url = new URL(req.url);
  console.error(`${req.method} ${url.pathname}${url.search}`);
  if (req.method === "GET") return handleGet(req, url);
  if (req.method === "POST") return handlePost(req, url);
  if (req.method === "HEAD") return handleHead(req, url);
  return jsonResponse(404, { error: "no such route" });
}

function main() {
  const port = parseInt(process.env.BUDGET_PORT || "8008", 10);
  connect().close();
  if (process.env.VERCEL_TOKEN) {
    setInterval(async () => {
      try {
        const db = connect();
        try { await reconcileFromVercel(db); } finally { db.close(); }
      } catch (exc) {
        console.error(`reconcile timer: ${exc.message || exc}`);
      }
    }, RECONCILE_EVERY * 1000);
  }
  Bun.serve({ hostname: "127.0.0.1", port, fetch: handle });
}

if (import.meta.main) main();
