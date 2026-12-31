// cinatra#7999: a connector ships no skill it does not declare.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const RULE = "connector.undeclared-skill";
const DECLARED = { "widget-chat.writer": "writer" };

const files = (skills, block = {}) => ({
  "package.json": JSON.stringify({
    name: "@example-org/report-connector",
    version: "0.1.0",
    license: "MIT",
    files: ["src", "cinatra", "skills"],
    cinatra: { kind: "connector", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", ...block },
  }),
  "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  "src/index.ts": "export {};",
  ...Object.fromEntries(skills.map((path) => [path, "# Writer\n"])),
});

/** The paths the rule refuses, by the check of a list of files. */
const listed = (all) =>
  checkExtensionFiles(Object.entries(all).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) })))
    .findings.filter((f) => f.rule === RULE)
    .map((f) => f.file);

/** The paths the rule refuses, by the check of an extension repository. */
function repository(all) {
  const packageDir = mkdtempSync(join(tmpdir(), "connector-skill-"));
  try {
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const result = runConformanceGate({ packageDir, sdkRoot, strict: true });
    expect(result.infra).toBe(false);
    return result.blocking.filter((f) => f.rule === RULE).map((f) => f.file);
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}

describe.each([
  ["a list of files", listed],
  ["an extension repository", repository],
])("a skill in a connector, read by the check of %s", (_road, refused) => {
  it.each([
    ["with no declaration", "skills/writer/SKILL.md", {}],
    ["with another name declared", "skills/writer/SKILL.md", { capabilities: { "widget-chat.reader": "reader" } }],
    ["with the name as a key only", "skills/writer/SKILL.md", { capabilities: { writer: true } }],
    ["in the source", "src/writer/SKILL.md", { capabilities: DECLARED }],
    ["one folder too deep", "skills/group/writer/SKILL.md", { capabilities: DECLARED }],
    ["in the folder cinatra", "cinatra/skills/writer/SKILL.md", { capabilities: DECLARED }],
    ["in a model provider", "skills/writer/SKILL.md", { llmProvider: { provider: "example" } }],
  ])("is refused %s", (_what, path, block) => {
    expect(refused(files([path], block))).toEqual([path]);
  });

  it("passes where the manifest declares it, and in test data", () => {
    expect(refused(files(["skills/writer/SKILL.md"], { capabilities: DECLARED }))).toEqual([]);
    expect(refused(files(["src/__tests__/SKILL.md", "src/__fixtures__/a/SKILL.md", "skills/writer/notes.md"]))).toEqual([]);
  });

  it("is not looked for in a package of another kind", () => {
    expect(refused(files(["skills/writer/SKILL.md"], { kind: "skill" }))).toEqual([]);
  });
});
