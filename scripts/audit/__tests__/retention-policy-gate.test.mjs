// Recurrence guard for the retention-policy gate
// (scripts/audit/retention-policy-gate.mjs). Verifies that:
//   1. The discovery walk EXCLUDES test files (`**/__tests__/**`, `*.test.ts`)
//      so test-fixture object types never get flagged. A naïve git-grep
//      without test exclusion is the bug class this guard prevents.
//   2. A type with no entry falls to the default policy and passes; an entry
//      of core's own types still works.
//   3. An unknown or malformed policy, a bad default, or a lost fallback fails.
//   4. Core's table names no type of an extension, and the live tree runs the
//      gate clean (smoke).

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadDiscoveredTypes,
  loadDeclaredTypes,
  runGate,
  policyProblems,
  stripComments,
} from "../retention-policy-gate.mjs";

describe("retention-policy-gate — discovery excludes tests (recurrence guard)", () => {
  let synthRoot;

  beforeAll(async () => {
    // Build a synthetic mini-tree under a tempdir that mirrors the real
    // repo's shape, so we can exercise the walker without affecting the
    // live repo. Two siblings: a production file with one type, and a
    // test file with a different type. The test file's type MUST NOT
    // appear in the discovered set.
    synthRoot = await mkdtemp(join(tmpdir(), "retention-gate-test-"));
    // Production registration — must be discovered.
    await mkdir(join(synthRoot, "src", "lib", "prod"), { recursive: true });
    await writeFile(
      join(synthRoot, "src", "lib", "prod", "register.ts"),
      `objectTypeRegistry.register({\n  type: "@cinatra-ai/synthetic-prod:thing",\n});\n`,
    );
    // Test fixture under __tests__/ — must NOT be discovered.
    await mkdir(join(synthRoot, "src", "lib", "prod", "__tests__"), { recursive: true });
    await writeFile(
      join(synthRoot, "src", "lib", "prod", "__tests__", "register.test.ts"),
      `// fixture\nconst spec = { type: "@cinatra-ai/synthetic-test:fixture" };\n`,
    );
    // Sibling *.test.ts (NOT in __tests__/) — must also be skipped.
    await writeFile(
      join(synthRoot, "src", "lib", "prod", "smoke.test.ts"),
      `const spec = { type: "@cinatra-ai/synthetic-smoke:fixture" };\n`,
    );
    // `.d.ts` declarations — must also be skipped (they're not source).
    await writeFile(
      join(synthRoot, "src", "lib", "prod", "shape.d.ts"),
      `export const x = { type: "@cinatra-ai/synthetic-dts:fixture" };\n`,
    );
  });

  afterAll(async () => {
    if (synthRoot) await rm(synthRoot, { recursive: true, force: true });
  });

  it("discovers production `type: \"...\"` registrations under src/", async () => {
    const discovered = await loadDiscoveredTypes(synthRoot, ["src"]);
    expect(discovered.has("@cinatra-ai/synthetic-prod:thing")).toBe(true);
  });

  it("EXCLUDES test files (`__tests__/`, `*.test.ts`, `.d.ts`)", async () => {
    const discovered = await loadDiscoveredTypes(synthRoot, ["src"]);
    expect(discovered.has("@cinatra-ai/synthetic-test:fixture")).toBe(false);
    expect(discovered.has("@cinatra-ai/synthetic-smoke:fixture")).toBe(false);
    expect(discovered.has("@cinatra-ai/synthetic-dts:fixture")).toBe(false);
  });
});

// A synthetic repo with a policy file shaped like the real one. `entries` are
// the table lines, `defaultLine` the default policy, `fallback` the return line.
async function makePolicyTree({
  entries = [],
  defaultLine = '{ kind: "indefinite" }',
  fallback = "return RETENTION_POLICIES[objectType] ?? DEFAULT_POLICY;",
  registered = [],
}) {
  const root = await mkdtemp(join(tmpdir(), "retention-gate-policy-"));
  await mkdir(join(root, "src", "lib", "object-history"), { recursive: true });
  await writeFile(
    join(root, "src", "lib", "object-history", "retention-policy.ts"),
    [
      'import type { RetentionPolicy } from "./types";',
      "// A type with no entry gets the default.",
      "const RETENTION_POLICIES: Record<string, RetentionPolicy> = {",
      ...entries.map((e) => `  ${e}`),
      "};",
      `const DEFAULT_POLICY: RetentionPolicy = ${defaultLine};`,
      "export function getRetentionPolicy(objectType: string): RetentionPolicy {",
      `  ${fallback}`,
      "}",
      "",
    ].join("\n"),
  );
  await mkdir(join(root, "src", "lib", "prod"), { recursive: true });
  await writeFile(
    join(root, "src", "lib", "prod", "register.ts"),
    registered.map((t) => `register({ type: "${t}" });`).join("\n") + "\n",
  );
  return root;
}

describe("retention-policy-gate — a type with no entry falls to the default", () => {
  const roots = [];
  afterAll(async () => {
    for (const r of roots) await rm(r, { recursive: true, force: true });
  });

  it("accepts a registered type that has no entry and lists it as defaulted", async () => {
    const root = await makePolicyTree({
      entries: ['"system.note": { kind: "indefinite" },'],
      registered: ["@cinatra-ai/synthetic-pack:thing"],
    });
    roots.push(root);
    const { defaulted, invalid } = await runGate(root, ["src"]);
    expect(invalid).toEqual([]);
    expect(defaulted).toEqual(["@cinatra-ai/synthetic-pack:thing"]);
  });

  it("still accepts an entry of a core type, with a finite policy", async () => {
    const root = await makePolicyTree({
      entries: [
        '"@cinatra-ai/objects:kept": { kind: "duration", days: 30 },',
        '"@cinatra-ai/objects:later": { kind: "tombstone-after", days: 7 },',
        '"system.note": { kind: "indefinite" },',
      ],
      registered: ["@cinatra-ai/objects:kept"],
    });
    roots.push(root);
    const { declared, defaulted, invalid } = await runGate(root, ["src"]);
    expect(invalid).toEqual([]);
    expect(declared.has("@cinatra-ai/objects:kept")).toBe(true);
    expect(defaulted).toEqual([]);
  });

  it("accepts a valid entry that is split over several lines", async () => {
    const root = await makePolicyTree({
      entries: ['"a.b": {\n    kind: "duration",\n    days: 30,\n  },'],
    });
    roots.push(root);
    const { invalid, declared } = await runGate(root, ["src"]);
    expect(invalid).toEqual([]);
    expect(declared.has("a.b")).toBe(true);
  });

  it("accepts comments at the end of an entry line and between entries", async () => {
    const root = await makePolicyTree({
      entries: [
        '"a.b": { kind: "duration", days: 30 }, // legal limit',
        '/* a block comment between entries; it has a quote " and a brace }; in it */',
        '"c.d": { kind: "indefinite" }, /* kept for good */',
        '// "x.y": { kind: "forever" },   (commented out: not an entry)',
        '"e.f": {\n    kind: "tombstone-after", // why\n    days: 7, /* days */\n  },',
      ],
    });
    roots.push(root);
    const { invalid, declared } = await runGate(root, ["src"]);
    expect(invalid).toEqual([]);
    expect([...declared].sort()).toEqual(["a.b", "c.d", "e.f"]);
  });

  it("does not read // or /* inside a string as a comment", async () => {
    const root = await makePolicyTree({
      entries: ['"a//b": { kind: "duration", days: 30 }, // real comment', '"c/*d": { kind: "indefinite" },'],
    });
    roots.push(root);
    const { invalid, declared } = await runGate(root, ["src"]);
    expect(invalid).toEqual([]);
    expect(declared.has("a//b")).toBe(true);
    expect(declared.has("c/*d")).toBe(true);
  });

  it.each([
    ["a line comment", '"a.b": { kind: "forever" }, // note'],
    ["a block comment", '"a.b": { kind: "duration" }, /* note */'],
    ["a comment inside the entry", '"a.b": { kind: "duration", // note\n days: 0 },'],
    ["a comment with a // in a string next to it", '"a.b": { kind: "indefinite", days: 3 }, // "//"'],
  ])("still fails a bad entry that has %s", async (_name, entry) => {
    const root = await makePolicyTree({ entries: [entry] });
    roots.push(root);
    const { invalid } = await runGate(root, ["src"]);
    expect(invalid.length).toBeGreaterThan(0);
  });

  it("does not let a comment hide a lost fallback or a bad default", async () => {
    const a = await makePolicyTree({
      fallback: "return RETENTION_POLICIES[objectType]; // ?? DEFAULT_POLICY;",
    });
    roots.push(a);
    expect((await runGate(a, ["src"])).invalid.join("\n")).toContain("falls back");
    const b = await makePolicyTree({ defaultLine: '{ kind: "duration" } /* { kind: "indefinite" } */' });
    roots.push(b);
    expect((await runGate(b, ["src"])).invalid.join("\n")).toContain("DEFAULT_POLICY");
  });

  it("stripComments keeps strings and line breaks and blanks comments", () => {
    const src = 'a("x // y"); // c\n/* m\nn */ b(\'p /* q\'); c(`r // s`)';
    const out = stripComments(src);
    expect(out).toContain('"x // y"');
    expect(out).toContain("'p /* q'");
    expect(out).toContain("`r // s`");
    expect(out).not.toContain("// c");
    expect(out.split("\n").length).toBe(src.split("\n").length);
    expect(out.length).toBe(src.length);
  });

  it("fails when a block comment is never closed", async () => {
    const root = await makePolicyTree({ entries: ['/* never closed', '"a.b": { kind: "indefinite" },'] });
    roots.push(root);
    expect((await runGate(root, ["src"])).invalid.length).toBeGreaterThan(0);
  });

  it("accepts an empty table", async () => {
    const root = await makePolicyTree({ entries: [], registered: ["@cinatra-ai/x:y"] });
    roots.push(root);
    const { invalid } = await runGate(root, ["src"]);
    expect(invalid).toEqual([]);
  });

  it.each([
    ["an unknown kind", '"a.b": { kind: "forever" },'],
    ["a duration with no days", '"a.b": { kind: "duration" },'],
    ["a duration with zero days", '"a.b": { kind: "duration", days: 0 },'],
    ["tombstone-after with no days", '"a.b": { kind: "tombstone-after" },'],
    ["indefinite with days", '"a.b": { kind: "indefinite", days: 3 },'],
    ["an entry that is not an object", '"a.b": "indefinite",'],
    ["an entry with no kind", '"a.b": { days: 3 },'],
    ["an entry written twice", '"a.b": { kind: "indefinite" },\n  "a.b": { kind: "indefinite" },'],
    ["an entry with a nested object", '"a.b": { kind: { x: 1 } },'],
  ])("fails %s", async (_name, entry) => {
    const root = await makePolicyTree({ entries: [entry], registered: [] });
    roots.push(root);
    const { invalid } = await runGate(root, ["src"]);
    expect(invalid.length).toBeGreaterThan(0);
  });

  it("fails when the default policy is malformed", async () => {
    const root = await makePolicyTree({ defaultLine: '{ kind: "duration" }' });
    roots.push(root);
    const { invalid } = await runGate(root, ["src"]);
    expect(invalid.join("\n")).toContain("DEFAULT_POLICY");
  });

  it("fails when getRetentionPolicy stops falling back to the default", async () => {
    const root = await makePolicyTree({ fallback: "return RETENTION_POLICIES[objectType];" });
    roots.push(root);
    const { invalid } = await runGate(root, ["src"]);
    expect(invalid.join("\n")).toContain("falls back");
  });

  it("fails when the table cannot be found", async () => {
    const root = await mkdtemp(join(tmpdir(), "retention-gate-nofile-"));
    roots.push(root);
    await mkdir(join(root, "src", "lib", "object-history"), { recursive: true });
    await writeFile(join(root, "src", "lib", "object-history", "retention-policy.ts"), "export {};\n");
    const { invalid } = await runGate(root, ["src"]);
    expect(invalid.length).toBeGreaterThan(0);
  });

  it("policyProblems accepts the three kinds and refuses a fractional or negative count", () => {
    expect(policyProblems('{ kind: "indefinite" }')).toEqual([]);
    expect(policyProblems('{ kind: "duration", days: 90 }')).toEqual([]);
    expect(policyProblems('{ kind: "tombstone-after", days: 1 }')).toEqual([]);
    expect(policyProblems('{ kind: "duration", days: 1.5 }').length).toBeGreaterThan(0);
    expect(policyProblems('{ kind: "duration", days: -1 }').length).toBeGreaterThan(0);
  });
});

describe("retention-policy-gate — core's own table", () => {
  // Type ids that extensions declare. Their retention is the default, so core's
  // table does not name them (cinatra#4523).
  const EXTENSION_TYPE_IDS = [
    "@cinatra-ai/drupal:node",
    "@cinatra-ai/email:body",
    "@cinatra-ai/email:received-reply",
    "@cinatra-ai/email:recipient",
    "@cinatra-ai/email:sender-identity",
    "@cinatra-ai/email:sent-email",
    "@cinatra-ai/email:thread",
    "@cinatra-ai/linkedin:post-draft",
  ];

  it("names no type id of an extension", async () => {
    const declared = await loadDeclaredTypes();
    for (const t of EXTENSION_TYPE_IDS) {
      expect(declared.has(t), `RETENTION_POLICIES still names "${t}"`).toBe(false);
    }
  });

  it("keeps the entries of core's own types", async () => {
    const declared = await loadDeclaredTypes();
    expect(declared).toContain("@cinatra-ai/objects:cms-content-snapshot");
    expect(declared).toContain("@cinatra-ai/objects:cms-preview-capture");
  });
});

describe("retention-policy-gate — namespaced declarations present", () => {
  const REQUIRED_NAMESPACED = [
    "@cinatra-ai/entity-contacts:contact",
    "@cinatra-ai/entity-accounts:account",
    "@cinatra-ai/agent-builder:agent-template",
    "@cinatra-ai/lists:list",
    "@cinatra-ai/assets:blog-project",
    "@cinatra-ai/assets:blog-idea",
    "@cinatra-ai/assets:blog-post",
    "@cinatra-ai/artifacts:artifact-ref",
    "@cinatra-ai/artifact:object",
  ];

  it("keeps the entries that are still declared", async () => {
    const declared = await loadDeclaredTypes();
    for (const t of REQUIRED_NAMESPACED) {
      expect(declared, `RETENTION_POLICIES is missing "${t}"`).toContain(t);
    }
  });
});

describe("retention-policy-gate — live tree smoke", () => {
  it("runs clean against the live repo (policy file valid)", async () => {
    const { invalid } = await runGate();
    expect(invalid, `problems: ${(invalid ?? []).join("; ")}`).toEqual([]);
  });
});
