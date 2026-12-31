import { test, expect } from "bun:test";
import { convertRegistry } from "./convert-registry-v2.mjs";

const fixture = { _meta: { scope: "ozmos" }, projects: {
  app: { label: "app", channels: ["preview", "service"], source_dir: "~/app",
    canonical_host: "app.example.click", preview_label: "app",
    preview_host: "app.preview.example.click", preview_mode: "generic",
    verify_urls: ["https://app.example.click/"],
    service: { ssh_host: "ubuntu@54.204.96.124", remote_dir: "/srv/app",
      unit: { name: "app" }, token_verify_base: "https://app.example.click" },
    lazy: { mode: "lazy-module", host_unit: "host-router", cap_mb: 8 },
    notes: "n" },
  "trackist-projects": { channels: ["dev"], dev_host: "tp.dev.example.click",
    dev_mode: "service", source_dir: "~/tp",
    dev_service: { ssh_host: "ubuntu@54.204.96.124", remote_dir: "/srv/dev/tp",
      unit: { name: "dev-tp" } } },
  trackist: { channels: ["preview"], canonical_host: "trackist.example.click",
    preview_host: "trackist.preview.example.click", preview_mode: "generic",
    preview_label: "trackist", source_dir: "~/trackist" },
  mystery: { channels: ["service"], bogus_field: 1 },
} };

test("components/environments/placement shape", () => {
  const { registry, report } = convertRegistry(fixture);
  const app = registry.projects.app.components[0];
  expect(app.environments.prod.host).toBe("app.example.click");
  expect(app.environments.prod.placement).toMatchObject(
    { pool: "shared-services", host: "ec2", host_unit: "host-router" });
  expect(app.environments.prod.tenancy).toBe("resident");
  expect(app.environments.preview.tenancy).toBe("on-demand");
  expect(app.environments.preview.placement.dir).toBe("/srv/preview/app");
  expect(report.unmapped).toEqual(["mystery.bogus_field"]);
});

test("trackist-projects folds as component, not peer", () => {
  const { registry, report } = convertRegistry(fixture);
  expect(registry.projects["trackist-projects"]).toBeUndefined();
  const projects = registry.projects.trackist.components
    .find((c) => c.name === "projects");
  expect(projects.former_entry).toBe("trackist-projects");
  expect(projects.environments.dev.host).toBe("tp.dev.example.click");
  expect(report.foldings).toContain("trackist-projects -> trackist/projects");
});

test("deterministic", () => {
  expect(JSON.stringify(convertRegistry(fixture).registry))
    .toBe(JSON.stringify(convertRegistry(fixture).registry));
});
