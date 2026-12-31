#!/usr/bin/env bun
/**
 * registry v1 (flat per-project manifest) -> v2 (components[] /
 * environments{dev,preview,prod} / placement per environment).
 * oz seq rulings 2026-12-31, spec python-port/registry-schema-spec.md.
 * deterministic: same input -> same output + report. every v1 field
 * is mapped or named in report.unmapped / report.dropped; converter
 * refuses (exit 1) on unmapped fields so nothing drops silently.
 * usage: bun tools/convert-registry-v2.mjs [in.json] [out.json]
 * report json goes to stdout; out defaults to registry.json.
 */
import { readFileSync, writeFileSync } from "node:fs";

// environment/component-as-peer entries folded under their parent
// project as components (former_entry preserved for addressing
// resolution). player-prod is the prod environment origin of the
// player component itself, folded into that component's prod env.
export const FOLDINGS = {
  "trackist-projects": { project: "trackist", component: "projects", kind: "backend" },
  "blog-shell": { project: "blog", component: "shell", kind: "shell" },
  "aohell-shell": { project: "aohell", component: "shell", kind: "shell" },
  "tunes-shell": { project: "player", component: "shell", kind: "shell" },
  "dashboard-grammar": { project: "dashboard", component: "grammar", kind: "frontend" },
  "casu-host-cloudzy": { project: "casu-api", component: "host", kind: "backend", serviceEnv: "preview" },
  "player-prod": { project: "player", component: "player", kind: "backend", intoEnvironment: "prod" },
};

const HOST_BY_SSH = [
  [/54\.204\.96\.124/, "ec2"],
  [/cloud\.casuconsulto\.click/, "cloudzy"],
];
export const hostForSsh = (ssh) =>
  HOST_BY_SSH.find(([re]) => re.test(ssh || ""))?.[1] || null;

export function unitForSpec(spec) {
  if (!spec) return null;
  if (typeof spec.unit === "string") return spec.unit;
  if (spec.unit?.name) return spec.unit.name;
  const base = (p) => p.split("/").pop().replace(/\.service$/, "");
  if (spec.unit_file?.endsWith(".service")) return base(spec.unit_file);
  for (const set of spec.sync_sets || [])
    for (const src of set.src || [])
      if (src.endsWith(".service")) return base(src);
  return null;
}

/** kind by evidence: name suffix + shape. thin evidence -> "service"
 * when a service spec exists, else "frontend"; named in report. */
export function kindFor(name, entry) {
  if (/-shell$/.test(name)) return "shell";
  if (/-api$/.test(name)) return "backend";
  if (/(bot|discord-admin)$/.test(name)) return "bot";
  if (/-(relay|renderer|worker)$/.test(name)) return "worker";
  if (entry.hosting === "library") return "library";
  if (entry.service || entry.hosting || entry.instances) return "service";
  return "frontend";
}

/** placement for one environment. pool: shared services tenant by
 * default (lazy-module/static/socket-activated, generic preview);
 * dedicated only when earned (always-on lazy with reason, or an
 * own-unit service with no lazy declaration). placement host is
 * independent of environment; generic preview is ec2 (preview_service
 * ssh override / /srv/preview materialized on ec2 2026-12-31),
 * never assumed cloudzy. */
function placementFor(entry, envName, spec) {
  const lazy = entry.lazy;
  const host = hostForSsh(spec?.ssh_host)
    || (envName !== "prod" && entry[`${envName}_mode`] === "generic" ? "ec2" : null)
    || (envName === "prod" && entry.hosting && !["retired", "library"].includes(entry.hosting)
      ? entry.hosting : null);
  let pool, earned = null;
  if (lazy?.mode === "always-on") {
    pool = "dedicated";
    earned = lazy.reason || lazy.evidence || "always-on";
  } else if (lazy) {
    pool = "shared-services";
  } else if (spec && unitForSpec(spec)) {
    pool = "dedicated";
    earned = "own systemd unit, no lazy/shared-services declaration in v1";
  } else {
    pool = "shared-services";
  }
  const p = { pool, host };
  if (lazy?.host_unit) p.host_unit = lazy.host_unit;
  const unit = unitForSpec(spec);
  if (unit) p.unit = unit;
  if (spec?.socket?.name) p.socket = spec.socket.name;
  if (spec?.remote_dir) p.dir = spec.remote_dir;
  else if (envName === "preview" && entry.preview_mode === "generic" && entry.preview_label)
    p.dir = `/srv/preview/${entry.preview_label}`;
  if (earned) p.earned = earned;
  return p;
}

// prod resident, preview/dev on-demand tenants (oz 2026-12-31);
// socket/lazy activation is placement detail, recorded there.
const tenancyFor = (entry, envName) =>
  envName === "prod" ? "resident" : "on-demand";

const MAPPED = new Set([
  "manifest_version", "label", "channels", "source_dir", "verify_urls",
  "verify_checks", "canonical_host", "preview_label", "preview_host",
  "preview_mode", "preview_set", "preview_service", "preview_verify_urls",
  "preview_verify_checks", "dev_host", "dev_mode", "dev_service",
  "dev_verify_urls", "dev_verify_checks", "service", "deploy_set",
  "build", "auth", "lazy", "notes", "retired", "hosting", "switch_slug",
  "root_directory", "forbidden_items", "deploy_standing_approval",
  "dns_intentional_no_record", "delegate_expected_inactive",
  "instances", "planned_instances",
]);

function convertEntry(name, entry, report) {
  for (const f of Object.keys(entry))
    if (!MAPPED.has(f)) report.unmapped.push(`${name}.${f}`);
  if ("manifest_version" in entry)
    report.dropped.push(`${name}.manifest_version (superseded by _meta.version 2)`);
  const channels = entry.channels || [];
  const fold = FOLDINGS[name];
  const compName = fold?.component || name;
  const comp = { name: compName, kind: fold?.kind || kindFor(name, entry) };
  if (fold) comp.former_entry = name;
  if (entry.label && entry.label !== compName) comp.label = entry.label;
  if (entry.source_dir) comp.source_dir = entry.source_dir;
  if (entry.deploy_set) comp.deploy_set = entry.deploy_set;
  if (entry.build) comp.build = entry.build;
  if (entry.root_directory) comp.root_directory = entry.root_directory;
  if (entry.forbidden_items) comp.forbidden_items = entry.forbidden_items;
  // auth surfaces are per component host -> component level (named call)
  if (entry.auth) comp.auth = entry.auth;
  if (entry.lazy) comp.lazy = entry.lazy;
  // instances are placements of the same component, not components
  if (entry.instances) comp.instances = entry.instances;
  if (entry.planned_instances) comp.planned_instances = entry.planned_instances;
  if (fold && entry.notes) comp.notes = entry.notes;

  const envs = {};
  const mkEnv = (envName, { host, spec, mode, label, verifyUrls, verifyChecks, deploySet }) => {
    const env = { host: host ?? null, placement: placementFor(entry, envName, spec),
      tenancy: tenancyFor(entry, envName) };
    if (label) env.label = label;
    if (mode) env.mode = mode;
    if (deploySet) env.deploy_set = deploySet;
    if (spec) env.service = spec;
    if (verifyUrls) env.verify_urls = verifyUrls;
    if (verifyChecks) env.verify_checks = verifyChecks;
    envs[envName] = env;
    return env;
  };
  // prod: service spec, canonical host, service channel, or a
  // hosting-only entry (no channels: bidipoqo/tcpbot/... are prod
  // placements with no driver channel)
  if (fold?.serviceEnv !== "preview" &&
      (entry.service || entry.canonical_host || channels.includes("service")
      || (!channels.length && entry.hosting))) {
    const env = mkEnv("prod", { host: entry.canonical_host ?? null,
      spec: entry.service, verifyUrls: entry.verify_urls,
      verifyChecks: entry.verify_checks });
    if (entry.dns_intentional_no_record)
      env.dns_intentional_no_record = entry.dns_intentional_no_record;
    if (!entry.service && !channels.includes("service") && entry.canonical_host)
      env.declared_only = true; // canonical named, no prod placement yet
  }
  // preview: host, spec, or channel. manual mode + label only
  // (shells) is not a preview environment.
  if (entry.preview_service || channels.includes("preview")
      || (entry.preview_host && entry.preview_mode !== "manual")
      || fold?.serviceEnv === "preview") {
    mkEnv("preview", { host: entry.preview_host ?? null,
      spec: entry.preview_service || (fold?.serviceEnv === "preview" ? entry.service : undefined), mode: entry.preview_mode || "generic",
      label: entry.preview_label, verifyUrls: entry.preview_verify_urls,
      verifyChecks: entry.preview_verify_checks, deploySet: entry.preview_set });
  } else if (entry.preview_host) {
    // manual mode + nominal preview host, no vhost/spec: preserved
    // as nominal, not an environment (delegate spot rule 2026-12-21)
    comp.nominal_hosts = { preview: entry.preview_host };
    report.notes.push(`${name}: manual preview_host ${entry.preview_host} -> nominal_hosts, no preview environment`);
    if (entry.preview_set) report.unmapped.push(`${name}.preview_set (no preview environment)`);
  } else if (entry.preview_set) {
    report.unmapped.push(`${name}.preview_set (no preview environment)`);
  }
  if (entry.dev_host || entry.dev_service || channels.includes("dev")) {
    mkEnv("dev", { host: entry.dev_host ?? null, spec: entry.dev_service,
      mode: entry.dev_mode || "generic",
      verifyUrls: entry.dev_verify_urls, verifyChecks: entry.dev_verify_checks });
  }
  if (!Object.keys(envs).length) {
    // retired/library entries with no placement evidence still get a
    // declared prod env so the component is addressable
    mkEnv("prod", { host: entry.canonical_host ?? null });
    envs.prod.declared_only = true;
    report.notes.push(`${name}: no environment evidence; declared prod only`);
  }
  // delegate_expected_inactive -> per-environment (its host field
  // becomes placement-host match at delegate time)
  const dei = entry.delegate_expected_inactive;
  if (dei) {
    const target = envs.preview && entry.preview_mode === "generic"
      ? "preview" : (envs.prod ? "prod" : Object.keys(envs)[0]);
    envs[target].expected_inactive = dei;
    report.notes.push(`${name}: delegate_expected_inactive -> ${target} environment`);
  }
  comp.environments = envs;
  return comp;
}

export function convertRegistry(v1) {
  const report = { entries_in: 0, projects_out: 0, components: 0,
    environments: { dev: 0, preview: 0, prod: 0 }, foldings: [],
    unmapped: [], dropped: [], notes: [], kinds: {}, pools: {} };
  const projects = {};
  const ensureProject = (name, entry) => {
    if (!projects[name]) {
      projects[name] = {};
      if (entry?.label) projects[name].label = entry.label;
      if (entry?.source_dir) projects[name].source_dir = entry.source_dir;
      if (entry?.notes) projects[name].notes = entry.notes;
      if (entry?.switch_slug) projects[name].switch_slug = entry.switch_slug;
      if (entry?.deploy_standing_approval)
        projects[name].deploy_standing_approval = entry.deploy_standing_approval;
      if (entry?.retired || entry?.hosting === "retired") projects[name].retired = true;
      projects[name].components = [];
    }
    return projects[name];
  };
  // parents first so foldings land in existing projects
  const names = Object.keys(v1.projects || {});
  report.entries_in = names.length;
  for (const name of names.filter((n) => !FOLDINGS[n]))
    ensureProject(name, v1.projects[name]);
  for (const name of names) {
    const entry = v1.projects[name];
    const fold = FOLDINGS[name];
    const comp = convertEntry(name, entry, report);
    if (!fold) {
      ensureProject(name, entry).components.push(comp);
      continue;
    }
    report.foldings.push(`${name} -> ${fold.project}/${fold.component}` +
      (fold.intoEnvironment ? `@${fold.intoEnvironment}` : ""));
    const parent = ensureProject(fold.project, v1.projects[fold.project]);
    if (fold.intoEnvironment) {
      // environment-as-peer: merge into the existing component's env
      const target = parent.components.find((c) => c.name === fold.component);
      if (!target) { report.unmapped.push(`${name} (fold target component missing)`); continue; }
      const src = comp.environments[fold.intoEnvironment];
      const dst = target.environments[fold.intoEnvironment] || {};
      const { declared_only, ...dstRest } = dst;
      target.environments[fold.intoEnvironment] = { ...dstRest, ...src,
        host: dst.host || src.host,
        ...(comp.nominal_hosts?.preview
          ? { origin_host: comp.nominal_hosts.preview } : {}) };
      target.former_entries = [...(target.former_entries || []), name];
      if (comp.notes) target.notes = comp.notes;
      if (comp.lazy && !target.lazy) target.lazy = comp.lazy;
      // any other envs on the folded entry would be unmapped
      for (const e of Object.keys(comp.environments))
        if (e !== fold.intoEnvironment && e !== "preview")
          report.unmapped.push(`${name}.environments.${e} (folded entry)`);
      continue;
    }
    parent.components.push(comp);
  }
  // explicit mixed-environment wiring, declared per instance only
  // (evidence: shell notes switch prod/preview origins; trackist
  // projects dev holds auth client secrets for prod+preview clients)
  const wiring = {
    "blog/shell": [
      { from: "blog/shell@prod", to: "blog/blog@prod", via: "switch" },
      { from: "blog/shell@prod", to: "blog/blog@preview", via: "switch" }],
    "aohell/shell": [
      { from: "aohell/shell@prod", to: "aohell/aohell@prod", via: "switch" },
      { from: "aohell/shell@prod", to: "aohell/aohell@preview", via: "switch" }],
    "player/shell": [
      { from: "player/shell@prod", to: "player/player@prod", via: "switch" },
      { from: "player/shell@prod", to: "player/player@preview", via: "switch" }],
    "trackist/projects": [
      { from: "trackist/projects@dev", to: "auth/auth@prod", via: "oidc client (trackist + trackist-preview secrets)" }],
  };
  for (const [addr, wires] of Object.entries(wiring)) {
    const [proj, compName] = addr.split("/");
    const comp = projects[proj]?.components.find((c) => c.name === compName);
    if (comp) comp.wiring = wires;
    else report.notes.push(`wiring target ${addr} absent; skipped`);
  }
  for (const p of Object.values(projects))
    for (const c of p.components) {
      report.components++;
      report.kinds[c.kind] = (report.kinds[c.kind] || 0) + 1;
      for (const [envName, env] of Object.entries(c.environments)) {
        report.environments[envName]++;
        report.pools[env.placement.pool] = (report.pools[env.placement.pool] || 0) + 1;
      }
    }
  report.projects_out = Object.keys(projects).length;
  const out = {
    _meta: {
      schema: "casu.registry", version: 2,
      note: "components[] per project; environments{dev,preview,prod} per component; placement per environment (pool shared-services|dedicated + host, independent of environment). addressing project/component@environment. mixed-environment wiring explicit per instance only, no implicit fallback. preview/dev on-demand tenants, prod resident. converted 2026-12-31 from v1 flat manifests (archive/registry-v1-2026-12-31-pre-v2.json) by tools/convert-registry-v2.mjs; oz seq rulings 2026-12-31.",
      scope: v1._meta?.scope || "ozmos",
      addressing: "project/component@environment",
      vocabulary: "project pieces = components; the pool = shared services",
    },
    projects,
  };
  return { registry: out, report };
}

if (import.meta.main) {
  const inPath = process.argv[2] || "registry.json";
  const outPath = process.argv[3] || "registry.json";
  const v1 = JSON.parse(readFileSync(inPath, "utf8"));
  if (v1._meta?.version === 2) {
    console.error("input already registry v2; refusing");
    process.exit(1);
  }
  const { registry, report } = convertRegistry(v1);
  console.log(JSON.stringify(report, null, 2));
  if (report.unmapped.length) {
    console.error(`unmapped fields: ${report.unmapped.join(", ")}`);
    process.exit(1);
  }
  writeFileSync(outPath, JSON.stringify(registry, null, 1) + "\n");
}
