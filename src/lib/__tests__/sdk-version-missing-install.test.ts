// cinatra#7023: a package without an SDK version is a warning of the check, so
// the rules at the installation do not refuse it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";

import { evaluateHostSdkCompat, readDeclaredHostCompatFromStore } from "@/lib/extension-host-compat";
import { enforceKindRoleRulesInertly, readKindRoleFindingsFromStore } from "@/lib/extension-kind-role-install-gate";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FILES: Record<string, Record<string, string>> = {
  agent: { "cinatra/oas.json": JSON.stringify({ component_type: "Flow", agentspec_version: "26.1.0", name: "sample", nodes: [] }) },
  connector: { "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }) },
  skill: { "skills/sample/SKILL.md": "# Sample\n" },
};

/** What the installation asks before it writes anything: the statement of the stored package, and the host's verdict on it. */
const hostTakes = async (dir: string) => evaluateHostSdkCompat((await readDeclaredHostCompatFromStore(dir)).sdkAbiRange).compatible;

// red-first-pin: the same question refuses a package for another major version
it("the same question refuses a package for another major version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-version-"));
  dirs.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@example-org/sample", version: "1.0.0", cinatra: { kind: "skill", sdkAbiRange: "^99" } }));
  expect(await hostTakes(dir)).toBe(false);
});

// red-first-pin: agent, connector and skill packages without an SDK version pass the rules at the installation, and the host takes them
it("agent, connector and skill packages without an SDK version pass the rules at the installation, and the host takes them", async () => {
  for (const [kind, files] of Object.entries(FILES)) {
    for (const range of [undefined, null, "", "*", 2]) {
      const dir = mkdtempSync(join(tmpdir(), "sdk-version-"));
      dirs.push(dir);
      const cinatra = { kind, ...(range === undefined ? {} : { sdkAbiRange: range }) };
      for (const [path, text] of Object.entries({ ...files, "package.json": JSON.stringify({ name: "@example-org/sample", version: "1.0.0", cinatra }) })) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      expect(await readKindRoleFindingsFromStore(dir), `${kind} ${range}`).toEqual([]);
      await enforceKindRoleRulesInertly({}, { storeDir: dir, packageName: "@example-org/sample", isLiveDigest: () => false, expectedKind: kind });
      expect(await hostTakes(dir), `${kind} ${range}`).toBe(true);
    }
  }
});
