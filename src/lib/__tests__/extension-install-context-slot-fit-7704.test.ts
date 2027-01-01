// cinatra#7704: the check and the installation read the lines of a composite agent with the
// same functions. The gate of an installation only warns of them, because the pipeline
// refuses them itself (extension-install-context-slot-compat.test.ts).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { checkParentSatisfiedContextSlots, readContextSlotComposition } from "@/lib/extension-host-compat";
import { enforceKindRoleRulesInertly } from "@/lib/extension-kind-role-install-gate";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const NAME = "@example-org/made-up-composite-agent";
const slot = (slotId: string) => ({ slotId, acceptedArtifactExtensions: ["@example-org/made-up-brief-artifact"], selectionMode: "interactive", resolutionMode: "override" });
const OAS = {
  component_type: "Flow",
  agentspec_version: "26.1.0",
  metadata: { cinatra: { packageName: NAME, contextSlots: [slot("brief")], parentSatisfiedContextSlots: ["source", "tone"].map((childSlotId) => ({ parentSlotId: "brief", childPackage: "@example-org/made-up-writer-agent", childSlotId })) } },
};
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: NAME, version: "0.1.0", license: "MIT", cinatra: { kind: "agent" } }),
  "cinatra/oas.json": JSON.stringify(OAS),
};

const root = mkdtempSync(join(tmpdir(), "context-slot-fit-install-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a line that does not fit", () => {
  it("is what the installation refuses and what the check reports, word for word", () => {
    const verdict = checkParentSatisfiedContextSlots(readContextSlotComposition(OAS));
    expect(verdict.compatible === false ? verdict.conflicts.length : 0).toBe(2);
    const found = checkExtensionFiles(Object.entries(FILES).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings;
    expect(found.filter((f: { rule: string }) => f.rule === "manifest.context-slot-fit").map((f: { detail: string }) => f.detail)).toEqual(
      verdict.compatible === false ? verdict.conflicts.map((conflict) => `An installation refuses this agent. ${conflict}`) : [],
    );
  });

  it("is a warning at the gate of an installation, which removes nothing", async () => {
    const folder = mkdtempSync(join(root, "store-"));
    for (const [path, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), content);
    }
    let removed = 0;
    const answer = await enforceKindRoleRulesInertly({ gcStoreDir: async () => void (removed += 1) }, { storeDir: folder, packageName: NAME, isLiveDigest: () => false, expectedKind: "agent" });
    expect(removed).toBe(0);
    const warnings = answer.state === "checked" ? answer.warnings : [];
    expect(warnings.filter((warning) => warning.rule === "manifest.context-slot-fit").map((warning) => warning.severity)).toEqual(["warning", "warning"]);
  });
});
