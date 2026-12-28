// cinatra#7017: the retired extension kind `workflow` is a warning, for a
// package and for a dependency entry; a kind that never was stays an error.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const KIND = "manifest.kind-retired";
const DEPENDENCY = "manifest.dependency-kind-retired";
const UNKNOWN = "manifest.kind-missing-or-unknown";
const MALFORMED = "manifest.dependencies-malformed";
const RULES = [KIND, DEPENDENCY, UNKNOWN, MALFORMED];

const entry = (kind, more = {}) => ({ packageName: "@example-org/other", edgeType: "runtime", requirement: "required", versionConstraint: { kind: "semver-range", range: "*" }, ...(kind === undefined ? {} : { kind }), ...more });
const packed = (cinatra) => ({
  "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.1.0", license: "MIT", files: ["cinatra"], cinatra: { apiVersion: "cinatra.ai/v1", ...cinatra } }),
  "README.md": "# Sample\n",
});
const check = (cinatra) => checkExtensionFiles(Object.entries(packed(cinatra)).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings.filter((f) => RULES.includes(f.rule));
const found = (cinatra) => check(cinatra).map((f) => [f.rule, f.severity ?? "error"]);

describe("the kind of the package", () => {
  it("workflow is a warning that says the kind is retired and names the kinds", () => {
    expect(found({ kind: "workflow" })).toEqual([[KIND, "advisory"]]);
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
  it("workflow is a warning that names the entry", () => {
    expect(of(entry("agent"), entry("workflow", { packageName: "@example-org/flow" }))).toEqual([[DEPENDENCY, "advisory"]]);
    const [f] = check({ kind: "skill", dependencies: [entry("workflow")] });
    expect(f.detail).toContain('cinatra.dependencies[0] names the extension kind "workflow". This kind is retired');
    expect(f.item).toBe("dependencies[0]");
  });
  it("each entry of the retired kind has its own warning", () => {
    expect(of(entry("workflow"), entry("workflow", { packageName: "@example-org/flow" }))).toEqual([[DEPENDENCY, "advisory"], [DEPENDENCY, "advisory"]]);
  });
  it.each(["agent", "connector", "artifact", "skill", undefined])("%s is no finding", (kind) => expect(of(entry(kind))).toEqual([]));
  it.each([null, "", "plugin", "Workflow", ["workflow"]])("%j is the same error as before", (kind) => expect(of(entry(kind))).toEqual([[MALFORMED, "error"]]));
  it("an entry with another fault stays an error beside the warning", () => {
    expect(of(entry("workflow", { edgeType: "sometimes" }))).toEqual([[MALFORMED, "error"], [DEPENDENCY, "advisory"]]);
  });
  it("an entry that is no object is the error alone", () => {
    expect(of(null)).toEqual([[MALFORMED, "error"]]);
    expect(of("workflow")).toEqual([[MALFORMED, "error"]]);
  });
});

it("the gate over a package folder prints both as warnings and refuses neither", () => {
  const packageDir = mkdtempSync(join(tmpdir(), "retired-kind-"));
  try {
    for (const [path, text] of Object.entries(packed({ kind: "workflow", dependencies: [entry("workflow")] }))) {
      mkdirSync(dirname(join(packageDir, path)), { recursive: true });
      writeFileSync(join(packageDir, path), text);
    }
    const { blocking, advisory } = runConformanceGate({ packageDir, sdkRoot: fileURLToPath(new URL("../../../", import.meta.url)), baseline: {} });
    expect(advisory.map((f) => f.rule).filter((rule) => RULES.includes(rule)).sort()).toEqual([DEPENDENCY, KIND]);
    expect(blocking.map((f) => f.rule).filter((rule) => RULES.includes(rule))).toEqual([]);
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}, 60_000);
