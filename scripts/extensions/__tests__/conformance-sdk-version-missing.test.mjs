// cinatra#7023: an agent, a connector or a skill that states no SDK version gets
// a warning that says what to write; the warning turns no check red.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const RULE = "manifest.sdk-abi-range-missing";
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MISSING = [undefined, null, "", "  ", "*", " * ", 2, ["^2"]];

const manifest = (kind, range, more = {}) => ({ name: "@example-org/sample", version: "0.1.0", license: "MIT", files: ["skills", "cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", kind, ...(range === undefined ? {} : { sdkAbiRange: range }), ...more } });
const about = (kind, range, options) => checkExtensionFiles([{ path: "package.json", bytes: Buffer.from(JSON.stringify(manifest(kind, range))) }], options).findings.filter((f) => /sdk-abi-range/.test(f.rule));

describe.each(["agent", "connector", "skill"])("a package of kind %s", (kind) => {
  it.each(MISSING)("with the statement %j gets one warning", (range) => {
    expect(about(kind, range).map((f) => [f.rule, f.severity, f.file])).toEqual([[RULE, "advisory", "package.json"]]);
  });
  it.each(["^2", "2", "2.x", ">=2.4", "~2.19", "^1", "^3.0.0"])("with the statement %j gets none", (range) => expect(about(kind, range)).toEqual([]));
  it("with a statement that does not parse gets the error it had, and no warning", () => {
    expect(about(kind, "latest").map((f) => [f.rule, f.severity])).toEqual([["manifest.sdk-abi-range-malformed", undefined]]);
  });
});

it("the warning says what is there and what to write: the major version of the present SDK", () => {
  const major = builtInRules().sdkAbiVersion.split(".")[0];
  expect(about("agent")[0].detail).toContain(`cinatra.sdkAbiRange is missing, so every version takes it. Write "sdkAbiRange": "^${major}"`);
  expect(about("skill", "*")[0].detail).toContain('cinatra.sdkAbiRange is "*"');
  expect(about("skill", "", { rules: { ...builtInRules(), sdkAbiVersion: "7.1.0" } })[0].detail).toContain('"sdkAbiRange": "^7"');
  expect(about("skill", `^${major}`)).toEqual([]);
});

it("an artifact gets no such warning; its own rule about the statement stays", () => {
  expect(about("artifact")).toEqual([]);
  expect(about("artifact", "*").map((f) => f.rule)).toEqual(["manifest.artifact-sdk-abi-range-present"]);
});
it.each([undefined, "plugin", "workflow"])("the kind %s gets no such warning", (kind) => expect(about(kind)).toEqual([]));

it("the gate prints the warning and ends green, as the check of an extension's own repository runs it", () => {
  const dir = mkdtempSync(join(tmpdir(), "sdk-version-"));
  try {
    const skill = "---\nname: sample\ndescription: Reads the records of a sample account. Use it when a person asks for them.\n---\n\n# Sample\n";
    const readme = "# Sample\n\nThis skill tells an agent how to read the records of a sample account, so that a person gets the answer without opening that account.\n\n## Capabilities\n\n- Read the records of a sample account.\n- Name the record that answers the question of the person.\n";
    const files = { "package.json": JSON.stringify(manifest("skill", undefined, { dependencies: [] })), "README.md": readme, "skills/sample/SKILL.md": skill, "LICENSE": "MIT License\n" };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    const run = spawnSync(process.execPath, [join(ROOT, "scripts/extensions/conformance-gate.mjs"), "--package", dir, "--sdk-root", ROOT], { encoding: "utf8" });
    expect(run.stdout + run.stderr).toContain(RULE);
    expect(run.status, run.stdout + run.stderr).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
