// The four scope rows now mount real components. Other rows still use the guard.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const CONF_DIR = path.join(REPO_ROOT, "tests", "e2e", "design", "conformance");
const CONTRACT_TS = path.join(CONF_DIR, "contract.ts");

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const contractSource = readFileSync(CONTRACT_TS, "utf8");

const scopes = [
  ["sidebar-workspace-entry", "app"],
  ["workspace-scope-page", "app"],
  ["workspace-scope-empty-tab", "app"],
  ["scope-dashboards-tab", "app-artifacts"],
];

describe("mounted scope surfaces", () => {
  const contract = readJson(path.join(CONF_DIR, "testid-contract.json"));
  const allow = readJson(path.join(CONF_DIR, "allowlist.json")).allow;

  it.each(scopes)("%s runs without the guard", (id, manifest) => {
    const { surfaces } = readJson(path.join(CONF_DIR, "manifests", `${manifest}.json`));
    expect(surfaces.map((surface) => surface.id)).toContain(id);
    expect(contractSource).toContain(`"${id}": `);
    expect(contractSource).not.toContain(`awaitingMount("${id}"`);
    expect(allow.map((entry) => entry.surface)).not.toContain(id);
    expect(contract.surfaces[id].manifest).toBe(manifest);
  });
});

describe("the awaiting-mount guard is fail-closed", () => {
  it("proves the harness rendered before it is allowed to skip anything", () => {
    expect(
      /HARNESS_ANCHOR_SURFACE_ID[\s\S]{0,600}?toBeAttached/.test(contractSource),
      "awaitingMount() must first assert a surface the harness has mounted all along, so a blank page or a boot error FAILS instead of masquerading as a missing mount.",
    ).toBe(true);
  });

  it("lets an asynchronously mounted surface settle before calling it absent", () => {
    expect(
      contractSource.includes("AWAITING_MOUNT_SETTLE_MS"),
      "awaitingMount() must wait for the mount before concluding absence — the suite navigates with waitUntil: \"domcontentloaded\", so an instantaneous count would skip a surface that mounts a tick later.",
    ).toBe(true);
    expect(
      /const mounted = await page\.locator\([^)]*\)\.count\(\)/.test(contractSource),
      "awaitingMount() still decides on an instantaneous locator count.",
    ).toBe(false);
  });

  it("grades the conditional Settings tab against the mount's own declaration", () => {
    expect(
      contractSource.includes("data-scope-has-settings"),
      "the strip assertion must read each mount's declared data-scope-has-settings rather than accepting either a trailing Settings tab or none — a settings-capable scope that lost its Settings tab would otherwise pass.",
    ).toBe(true);
  });

  it("requires both halves of the conditional strip to be mounted", () => {
    expect(
      /withSettings\.includes\(true\) && withSettings\.includes\(false\)/.test(contractSource),
      "the ratification is conditional, so the driver must require a scope WITH Settings and a scope without; grading one mount proves only half the rule.",
    ).toBe(true);
  });
});
