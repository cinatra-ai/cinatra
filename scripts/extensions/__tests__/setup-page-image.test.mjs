// cinatra#7704: a connector whose setup page is its own React page can only come with the
// image of the application: an installation from the registry refuses it
// (packages/extensions/src/connector-handler.ts). A submission says so. Every package here
// is made up.

import { describe, expect, it, vi } from "vitest";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { declaredUiSurface } from "../../../packages/extensions/check/src/constants.mjs";
import { FIXES, formatFindings } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";
import { checkSubmissionFiles } from "../../../packages/extensions/check/src/submission-rules.mjs";
import { resolveConnectorUiSurfaceForPackage } from "../../../src/lib/connector-runtime-install-surface";

// The registry answers the installation with the manifest of the case.
const published = vi.hoisted(() => ({ manifest: null, asked: [] }));
vi.mock("@cinatra-ai/registries", () => ({
  getPublishedExtensionSummary: async ({ packageName }) => {
    published.asked.push(packageName);
    return { manifest: published.manifest };
  },
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => undefined }));

const RULE = "connector.setup-page-only-in-image";
const WARNING = {
  rule: RULE,
  file: "package.json",
  severity: "warning",
  detail: 'This connector can only come with the image of the application: an installation from the registry refuses it, because cinatra.uiSurface is "bundled-react".',
};
const manifest = (cinatra) => ({ name: "@example-org/made-up-connector", version: "0.1.0", license: "Apache-2.0", cinatra });
const filesOf = (entries) => Object.entries(entries).map(([path, value]) => ({ path, bytes: Buffer.from(JSON.stringify(value)) }));
const connector = (uiSurface) => filesOf({ "package.json": manifest({ kind: "connector", ...(uiSurface === undefined ? {} : { uiSurface }) }) });
const ofRule = (findings) => findings.filter((f) => f.rule === RULE);

// A connector as it is published: a start file, a described configuration, another scope.
const PUBLISHED = [
  ...filesOf({ "package.json": { ...manifest({ kind: "connector", uiSurface: "bundled-react", serverEntry: "./register.mjs", displayName: "Made Up", configSchema: { type: "object", properties: {} } }), name: "@another-org/made-up-connector" } }),
  { path: "register.mjs", bytes: Buffer.from("export function register() {}\n") },
];
const ONLY_IN_IMAGE = [
  ["a manifest with the surface alone", connector("bundled-react")],
  ["a connector with a start file and a configuration", PUBLISHED],
];

describe("a connector with a setup page of its own", () => {
  it.each(ONLY_IN_IMAGE)("is a warning in a submission, and not an error, for %s", async (_case, files) => {
    expect(ofRule(await findingsOf({ files }))).toEqual([WARNING]);
    expect(ofRule((await checkSubmissionFiles(files, { road: "install" })).findings)).toEqual([WARNING]);
    expect(formatFindings([WARNING]).map((f) => f.severity)).toEqual(["warning"]);
    expect(FIXES[RULE]).toContain("schema-config");
    expect(RULE_DAYS["2027-01-01"]).toContain(RULE);
  });

  it.each([
    ["a page that the manifest describes", connector("schema-config")],
    ["no page", connector(undefined)],
    ["another word for the surface", connector("Bundled-React")],
    ["a package of another kind", filesOf({ "package.json": manifest({ kind: "agent", uiSurface: "bundled-react" }) })],
    ["a package of a third kind", filesOf({ "package.json": manifest({ kind: "skill", uiSurface: "bundled-react" }) })],
    ["a package.json below the top level", filesOf({ "package.json": manifest({ kind: "connector" }), "fixtures/package.json": manifest({ kind: "connector", uiSurface: "bundled-react" }) })],
  ])("is not reported for %s", async (_case, files) => {
    expect(ofRule(await findingsOf({ files }))).toEqual([]);
  });

  it.each(ONLY_IN_IMAGE)("is not part of the check of a repository, for %s", (_case, files) => {
    expect(ofRule(checkExtensionFiles(files).findings)).toEqual([]);
  });

  it("reads the surface as the installation reads it", async () => {
    for (const [cinatra, surface] of [[{ uiSurface: "bundled-react" }, "bundled-react"], [{ uiSurface: "schema-config" }, "schema-config"], [{ uiSurface: "other" }, null], [{}, null]]) {
      expect(declaredUiSurface(manifest(cinatra))).toBe(surface);
      published.manifest = manifest(cinatra);
      expect(await resolveConnectorUiSurfaceForPackage("@example-org/made-up-connector")).toBe(surface);
    }
    expect(declaredUiSurface(null)).toBe(null);
    expect(published.asked).toEqual(Array(4).fill("@example-org/made-up-connector"));
  });
});
