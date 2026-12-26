import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { PRIVATE_ORG_REPO_SLUGS, ruleNamesInCode } from "../../../packages/extensions/check/src/conformance-rules.mjs";

// Loaded inside the tests, so that the file also loads in a tree without the two modules.
const publication = () => import("../../../packages/extensions/check/src/publication-rules.mjs");
const recorded = () => import("../../../packages/extensions/check/src/recorded-findings.mjs");

it("finds the moved rules in the checkout after they leave the gate", () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const result = readSharedRules({ repoRoot, sha: "HEAD" });
  expect(result.ok, result.reason).toBe(true);
  const file = "scripts/extensions/conformance-gate.mjs";
  const kept = ruleNamesInCode(file, readFileSync(new URL("../conformance-gate.mjs", import.meta.url), "utf8"));
  for (const rule of [
    "packlist.pack-dry-run-failed", "packlist.forbidden-file", "packlist.no-files-allowlist",
    "hygiene.private-repo-reference", "hygiene.internal-hostname-reference",
    "floor.connector-known-finding-cured", "floor.connector-known-finding-stale",
    "baseline.recorded-finding-gone",
  ]) {
    expect(result.names).toContain(rule);
    expect(kept).not.toContain(rule);
  }
});

it("matches the former env file expression and finishes quickly on a long miss", async () => {
  const { isEnvFile } = await publication();
  const former = /(^|\/)\.env(\..+)?$|\.env$/;
  for (const path of [
    "", ".env", "x.env", ".env.", ".env..", "x.env.dev", "a/.env.local", ".env/a",
    ".env.a/b", ".env./.env.", ".env.\na", ".env.a\r", ".env.a\u2028b", ".env.a\u2029/.env.b",
  ]) expect(isEnvFile(path), path).toBe(former.test(path));
  const long = "/.env.x".repeat(50_000) + "\n";
  const start = performance.now();
  expect(isEnvFile(long)).toBe(false);
  expect(performance.now() - start).toBeLessThan(1000);
});

it("reports only the env file in the published list", async () => {
  const { checkPacklist } = await publication();
  expect(checkPacklist({}, { files: ["src/main.js", ".env.dev"] }, () => true)).toMatchObject([
    { rule: "packlist.forbidden-file", file: ".env.dev" },
  ]);
});

it("reports test and spec files but accepts ordinary modules", async () => {
  const { checkPacklist } = await publication();
  const files = ["src/debug.test.mts", "src/debug.spec.cts", "src/debug.mts", "src/debug.cts"];
  expect(checkPacklist({}, { files }, () => true)).toMatchObject([
    { rule: "packlist.forbidden-file", file: "src/debug.test.mts", detail: expect.stringContaining("a test file") },
    { rule: "packlist.forbidden-file", file: "src/debug.spec.cts", detail: expect.stringContaining("a test file") },
  ]);
});

it("reports a private slug only where an organization name starts", async () => {
  const { checkHygiene } = await publication();
  const [slug] = PRIVATE_ORG_REPO_SLUGS;
  for (const prefix of ["", "/", "@", '"', " "]) {
    expect(checkHygiene(() => prefix + slug, ["a"])).toMatchObject([{ rule: "hygiene.private-repo-reference" }]);
  }
  expect(checkHygiene(() => `other-${slug}`, ["a"])).toEqual([]);
});

it("reports whole names in order and accepts longer names", async () => {
  const { checkHygiene } = await publication();
  const [name] = PRIVATE_ORG_REPO_SLUGS;
  const files = { a: `${name}.git made-up-konsoleh`, b: `${name}.pages console` };
  expect(checkHygiene((file) => files[file], Object.keys(files))).toMatchObject([
    { rule: "hygiene.private-repo-reference", file: "a" },
    { rule: "hygiene.internal-hostname-reference", file: "a" },
  ]);
});

it("holds only the recorded connector finding and marks an unused entry stale", async () => {
  const { applyConnectorKnownFindingsFloor, staleKnownFinding } = await recorded();
  const pkg = { name: "plum", cinatra: { kind: "connector" } };
  const hit = { rule: "fs-ban.direct-filesystem-access", file: "a.js", detail: "read" };
  const other = { ...hit, file: "b.js" };
  const floor = { "plum:a.js:fs-ban.direct-filesystem-access": "plum#1" };
  const result = applyConnectorKnownFindingsFloor(pkg, [hit, other], floor);
  expect(result).toMatchObject({ findings: [other], floored: [{ ...hit, detail: "read Floored: plum#1." }], cured: [] });
  const [note] = applyConnectorKnownFindingsFloor(pkg, [], floor).cured;
  expect(staleKnownFinding(note)).toMatchObject({ rule: "floor.connector-known-finding-stale", file: "a.js" });
});

it("accepts only the recorded item in the same file", async () => {
  const { findingKey, partitionAgainstBaseline } = await recorded();
  const hit = { rule: "plum.entry", file: "a.js", item: "seed", detail: "entry" };
  const other = { ...hit, item: "leaf" };
  expect(findingKey(hit)).toBe("plum.entry::a.js::seed");
  const baseline = { plum: { [findingKey(hit)]: "plum#2" } };
  const result = partitionAgainstBaseline("plum", [hit, other], baseline, false, "list.json");
  expect(result).toMatchObject({ known: [{ ...hit, detail: "entry Recorded; removed by plum#2." }], blocking: [other] });
});
