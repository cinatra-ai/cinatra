// cinatra#7017, cinatra#7019: the retired extension kind `workflow` is an error of its own
// rule, for a package and for a dependency entry; a kind that never was has another rule.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const KIND = "manifest.kind-retired";
const DEPENDENCY = "manifest.dependency-kind-retired";
const UNKNOWN = "manifest.kind-missing-or-unknown";
const MALFORMED = "manifest.dependencies-malformed";
const RULES = [KIND, DEPENDENCY, UNKNOWN, MALFORMED];

const entry = (kind, more = {}) => ({ packageName: "@example-org/other", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" }, ...(kind === undefined ? {} : { kind }), ...more });
const packed = (cinatra) => ({
  "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", ...cinatra } }),
  "README.md": `# Sample\n\n${"This made-up package shows what the check says about a retired kind. ".repeat(4)}\n\n## Capabilities\n\n- Shows a retired kind.\n- Shows an entry of a retired kind.\n`,
});
const check = (cinatra) => checkExtensionFiles(Object.entries(packed(cinatra)).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings.filter((f) => RULES.includes(f.rule));
const found = (cinatra) => check(cinatra).map((f) => [f.rule, f.severity ?? "error"]);

describe("the kind of the package", () => {
  it("workflow is an error that says the kind is retired and names the kinds", () => {
    expect(found({ kind: "workflow" })).toEqual([[KIND, "error"]]);
    const [f] = check({ kind: "workflow" });
    expect(f.file).toBe("package.json");
    expect(f.detail).toContain('names the extension kind "workflow". This kind is retired');
    expect(f.detail).toContain("The kinds are: agent, connector, artifact, skill.");
  });
  it.each(["agent", "connector", "artifact", "skill"])("%s is no finding", (kind) => expect(found({ kind })).toEqual([]));
  it.each([undefined, null, "", "plugin", "Workflow", "workflows", " workflow", 5, ["workflow"]])("%j is the same error as before", (kind) => {
    expect(found({ kind })).toEqual([[UNKNOWN, "error"]]);
  });
  it("the error names the four kinds only", () => expect(check({ kind: "plugin" })[0].detail).toMatch(/one of: agent, connector, artifact, skill\.$/));
});

describe("the kind of a dependency entry", () => {
  const of = (...dependencies) => found({ kind: "skill", dependencies });
  it("workflow is an error that names the entry", () => {
    expect(of(entry("agent"), entry("workflow", { packageName: "@example-org/flow" }))).toEqual([[DEPENDENCY, "error"]]);
    const [f] = check({ kind: "skill", dependencies: [entry("workflow")] });
    expect(f.detail).toContain('cinatra.dependencies[0] names the extension kind "workflow". This kind is retired');
    expect(f.item).toBe("dependencies[0]");
  });
  it("each entry of the retired kind has its own error", () => {
    const findings = check({ kind: "skill", dependencies: [entry("workflow"), entry("agent", { packageName: "@example-org/drafter" }), entry("workflow", { packageName: "@example-org/flow" })] });
    expect(findings.map((f) => [f.rule, f.severity ?? "error", f.item, f.detail.split(" ")[0]])).toEqual([
      [DEPENDENCY, "error", "dependencies[0]", "cinatra.dependencies[0]"],
      [DEPENDENCY, "error", "dependencies[2]", "cinatra.dependencies[2]"],
    ]);
  });
  it.each(["agent", "connector", "artifact", "skill", undefined])("%s is no finding", (kind) => expect(of(entry(kind))).toEqual([]));
  it.each([null, "", "plugin", "Workflow", ["workflow"]])("%j is the same error as before", (kind) => expect(of(entry(kind))).toEqual([[MALFORMED, "error"]]));
  it("an entry with another fault has both errors", () => {
    expect(of(entry("workflow", { edgeType: "sometimes" }))).toEqual([[MALFORMED, "error"], [DEPENDENCY, "error"]]);
  });
  it("an entry that is no object is the error alone", () => {
    expect(of(null)).toEqual([[MALFORMED, "error"]]);
    expect(of("workflow")).toEqual([[MALFORMED, "error"]]);
  });
});

it("the gate, run as a program over a package folder, prints both as failures and refuses the package", () => {
  const packageDir = mkdtempSync(join(tmpdir(), "retired-kind-"));
  try {
    for (const [path, text] of Object.entries(packed({ kind: "workflow", dependencies: [entry("workflow")] }))) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const root = fileURLToPath(new URL("../../../", import.meta.url));
    const run = spawnSync(process.execPath, [join(root, "scripts/extensions/conformance-gate.mjs"), "--package", packageDir, "--sdk-root", root], { encoding: "utf8" });
    const lines = run.stdout.split("\n").filter((line) => RULES.some((rule) => line.includes(`[${rule}]`)));
    expect(lines.sort(), run.stdout + run.stderr).toEqual([
      expect.stringMatching(/^ {2}FAIL {2}\[manifest\.dependency-kind-retired\] package\.json: cinatra\.dependencies\[0\] names the extension kind "workflow"/),
      expect.stringMatching(/^ {2}FAIL {2}\[manifest\.kind-retired\] package\.json: .*names the extension kind "workflow"/),
    ]);
    expect(run.status, run.stdout + run.stderr).toBe(1);
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}, 60_000);
