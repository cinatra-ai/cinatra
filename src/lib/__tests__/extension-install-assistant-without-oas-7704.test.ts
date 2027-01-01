// cinatra#7704: what the check says of an agent that only declares an assistant is what
// each installation road does with it. The intake of an upload and of a repository and the
// build of an agent from its flow run as they are. The gate of an installation passes the
// package with the warning, so the refusal stays where it was.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { SUPPLIED_ARCHIVE_SUBJECT, SUPPLIED_REPOSITORY_SUBJECT, resolveSuppliedPackageTree } from "@cinatra-ai/extension-types";

import { enforceKindRoleRulesInertly } from "@/lib/extension-kind-role-install-gate";
import { buildAgentTemplateInstallSeed } from "../../../packages/agents/src/build-agent-template-seed";
import { parseAgentPackageManifestForInstall } from "../../../packages/agents/src/verdaccio/package-contract";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const RULE = "manifest.agent-assistant-without-oas";
const NAME = "@example-org/made-up-assistant";
const MANIFEST = {
  name: NAME,
  version: "0.1.0",
  license: "MIT",
  files: ["cinatra"],
  cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", sdkAbiRange: "^2", packageType: "agent", manifestVersion: 1, sourceTemplateId: "t", sourceVersionId: "v", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null },
};
const FILES: Record<string, string> = {
  "package.json": JSON.stringify(MANIFEST),
  "README.md": "# Made up\n",
  "cinatra/config.json": JSON.stringify({
    formatVersion: 1,
    assistant: { abiVersion: 1, displayName: "Made up", preferredTag: "made-up", persona: "Helps.", skillBundle: [], launch: { kind: "local" }, delivery: { kind: "host-runtime" } },
  }),
};

const root = mkdtempSync(join(tmpdir(), "assistant-without-oas-install-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function folderOf(files: Record<string, string>) {
  const folder = mkdtempSync(join(root, "store-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
  }
  return folder;
}

const bytesOf = (files: Record<string, string>) => new Map(Object.entries(files).map(([path, text]) => [path, new TextEncoder().encode(text)]));

/** The rules of the check's findings for the same files. */
const said = (files: Record<string, string>) =>
  checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings.map((f: { rule: string }) => f.rule);

describe("an agent that declares an assistant and holds no flow", () => {
  it.each([
    ["an upload", SUPPLIED_ARCHIVE_SUBJECT],
    ["a repository", SUPPLIED_REPOSITORY_SUBJECT],
  ])("is refused by %s, and the check says so", async (_road, subject) => {
    await expect(resolveSuppliedPackageTree(bytesOf(FILES), subject)).rejects.toThrow("does not contain an OAS Flow document");
    expect(said(FILES)).toContain(RULE);
    // With the flow the intake takes it, and the check says nothing of this kind.
    const withFlow = { ...FILES, "cinatra/oas.json": "{}" };
    await expect(resolveSuppliedPackageTree(bytesOf(withFlow), subject)).resolves.toMatchObject({ kind: "agent" });
    expect(said(withFlow)).not.toContain(RULE);
  });

  it("is refused where an agent from the registry is built from its flow, and the check says so", async () => {
    await expect(
      buildAgentTemplateInstallSeed({ extractedTempDir: folderOf(FILES), packageName: NAME, packageVersion: "0.1.0", manifest: parseAgentPackageManifestForInstall(MANIFEST, NAME) }),
    ).rejects.toThrow(/failed to compile cinatra\/oas\.json .*could not be read/);
    expect(said(FILES)).toContain(RULE);
  });

  it("passes the gate of an installation, which gives the warning", async () => {
    let removed = 0;
    const answer = await enforceKindRoleRulesInertly({ gcStoreDir: async () => void (removed += 1) }, { storeDir: folderOf(FILES), packageName: NAME, isLiveDigest: () => false, expectedKind: "agent" });
    expect(removed).toBe(0);
    const warnings = answer.state === "checked" ? answer.warnings : [];
    expect(warnings.filter((warning) => warning.rule === RULE)).toEqual([
      { rule: RULE, severity: "warning", file: "cinatra/oas.json", message: expect.stringContaining("cannot be installed: the package holds no cinatra/oas.json."), fix: expect.stringContaining("cinatra/oas.json") },
    ]);
  });
});
