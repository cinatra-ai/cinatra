import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { check, readBase, scan } from "../unused-code-ratchet.mjs";

const { reasons } = JSON.parse(readFileSync(
  new URL("../unused-code-ratchet.baseline.json", import.meta.url), "utf8",
));
const list = (...findings) => ({ reasons, findings });
const clean = { status: 0, stdout: '{"issues":[]}', stderr: "" };
const report = (...issues) => scan(() => ({ ...clean, stdout: JSON.stringify({ issues }) }));
const file = "src/example.ts";
const entry = ["exports", file, "example"];
const current = report({ file, exports: [{ name: "example" }] });

for (const kind of [
  "files", "dependencies", "devDependencies", "optionalPeerDependencies",
  "exports", "types", "enumMembers", "namespaceMembers",
]) {
  const name = kind === "files" ? "example.ts" : "example";
  const findings = report({ file, [kind]: [{ name, line: 2 }, { name, line: 30 }] });

  test(`refuses new ${kind} and identifies the finding`, () => {
    const { errors } = check(list(), findings, null);
    expect(errors).toEqual([`New unused ${JSON.stringify([kind, file, name])}. Remove it or use it.`]);
  });

  test(`accepts listed ${kind} independently of position`, () => {
    expect(check(list([kind, file, name]), findings, null).errors).toEqual([]);
  });
}

test("ignores unrelated issues and distinguishes members by namespace", () => {
  const findings = report({
    file, duplicates: [[]], binaries: [{}], unlisted: [{}], unresolved: [{}],
    enumMembers: ["First", "Second"].map((namespace) => ({ namespace, name: "value" })),
  });
  expect(check(list(), findings, null, "--init").findings).toEqual([
    ["enumMembers", file, "First.value"],
    ["enumMembers", file, "Second.value"],
  ]);
});

test("refuses stale entries and offers only the shrinking command", () => {
  const { errors } = check(list(entry), report(), null);
  expect(errors.join("\n")).toContain("Strike stale entry");
  expect(errors).toContain("Run node scripts/audit/unused-code-ratchet.mjs --write");
  expect(errors.join("\n")).not.toContain("--init");
  expect(check(list(entry), report(), null, "--write")).toEqual({ errors: [], findings: [] });
});

test("--write retains matches, drops stale entries and still refuses additions", () => {
  const mixed = report({ file, exports: [{ name: "example" }, { name: "extra" }] });
  const result = check(list(entry, ["types", file, "old"]), mixed, null, "--write");
  expect(result.findings).toEqual([entry]);
  expect(result.errors).toEqual([expect.stringContaining("extra")]);
});

test("the base permits shrinkage and refuses even an equal-size replacement", () => {
  const other = ["types", file, "example"];
  expect(check(list(entry), current, list(entry, other)).errors).toEqual([]);
  expect(check(list(entry), current, list(other)).errors).toEqual([expect.stringContaining("Baseline grew")]);
  expect(check(list(), current, list(), "--init").errors).toHaveLength(1);
});

test("a readable base without the file permits the first list", () => {
  const base = readBase("origin/main", ([command]) => {
    if (command === "rev-parse") return "abc\n";
    if (command === "ls-tree") return "";
    throw new Error("unexpected git command");
  });
  expect(check(list(entry), current, base).errors).toEqual([]);
});

for (const failure of ["rev-parse", "ls-tree", "show"]) {
  test(`fails closed when git ${failure} fails`, () => {
    expect(() => readBase("base", ([command]) => {
      if (command === failure) throw new Error("unreadable base");
      return "abc";
    })).toThrow("unreadable base");
  });
}

test.each([
  { status: 1 },
  { status: null, signal: "SIGTERM" },
  { error: new Error("spawn failed") },
  { stdout: "" },
  { stdout: "not JSON" },
  { stdout: "{}" },
  { stdout: '{"issues":[{"file":"a.ts","types":[{}]}]}' },
  { stderr: "ERROR: Error loading some/other.config.ts (missing environment)" },
  { stdout: 'ERROR: Error loading config.ts\n{"issues":[]}' },
])("rejects unsuccessful or incomplete scans %j", (result) => {
  expect(() => scan(() => ({ ...clean, ...result }))).toThrow();
});
