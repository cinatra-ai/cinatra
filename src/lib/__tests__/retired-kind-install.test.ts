// cinatra#7017: a package or a dependency entry of the retired kind `workflow`
// is a warning of the check, so the rules at the installation refuse neither.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { enforceKindRoleRulesInertly, readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const store = (kind: string) => {
  const dir = mkdtempSync(join(tmpdir(), "retired-kind-"));
  dirs.push(dir);
  const dependencies = [{ packageName: "@example-org/other", kind, edgeType: "runtime", requirement: "optional", versionConstraint: { kind: "semver-range", range: "*" } }];
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@example-org/flow", version: "1.0.0", cinatra: { kind, dependencies } }));
  return dir;
};
const enforce = (storeDir: string) => enforceKindRoleRulesInertly({}, { storeDir, packageName: "@example-org/flow", isLiveDigest: () => false });

// red-first-pin: the installation refuses neither the package nor its entry of the retired kind
it("the installation refuses neither the package nor its entry of the retired kind", async () => {
  expect(await readKindRoleFindingsFromStore(store("workflow"))).toEqual([]);
  await enforce(store("workflow"));
});

// red-first-pin: the installation refuses a kind that never was, for the package and for the entry
it("the installation refuses a kind that never was, for the package and for the entry", async () => {
  await expect(enforce(store("plugin"))).rejects.toThrow(/manifest\.dependencies-malformed[^]*manifest\.kind-missing-or-unknown/);
});
