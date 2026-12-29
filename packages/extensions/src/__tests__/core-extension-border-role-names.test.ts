// `role-named-after-pack` (cinatra#8164): no role or finding source in core is made of the words of a
// package's name. The cases run the whole gate over a made-up tree with made-up packages.
import { beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type Finding = { rule: string; file: string; line: number; detail: string };
type Entry = { rule: string; key: string; reason: string };
type Gate = {
  KNOWN_RULES: Set<string>;
  PRODUCT_ROOTS: string[];
  keyOf: (f: Finding) => string;
  occurrenceDetail: (counts: Map<string, number>, rule: string, detail: string) => string;
  parseSource: (file: string, text: string) => Source;
  nameCheckerOf: (source: Source) => unknown;
  walkProductFiles: (dir: string, acc: string[], repoRoot: string) => string[];
  loadPackUniverse: (repoRoot: string) => { pinnedPacks: Set<string> };
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
};
type Source = { fileName: string };
type Reader = { scanRoleNames: (source: Source, input: Record<string, unknown>) => Finding[] };

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const load = (...parts: string[]) => import(/* @vite-ignore */ pathToFileURL(path.join(ROOT, "scripts", "ci", ...parts)).href);
const gate = (await load("core-extension-border-gate.mjs")) as Gate;
const RULE = "role-named-after-pack";
/** The same name written as a value; the cases mark its findings with `[value]`. */
const VALUE_RULE = "role-value-named-after-pack";
const FILE = "src/lib/roles.ts";
const PACKS = ["maple-notes-agent", "reed-agent", "harbor-chart-artifact", "quill-mail-connector", "form-birch-agent", "birch-form-agent", "skill-fern-draft-skill", "skill-prefill-generation-skill"];
const NOTES = "agent-maple-notes (@example-org/maple-notes-agent)";

beforeEach(() => {
  for (const rule of [RULE, VALUE_RULE]) expect(gate.KNOWN_RULES.has(rule), `the gate has the rule ${rule}`).toBe(true);
});

/** What the gate reports over a tree that holds `files`, with `entries` recorded. */
function scan(files: Record<string, string>, entries: Entry[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "border-roles-"));
  const lock = JSON.stringify({ packages: PACKS.map((name) => ({ packageName: `@example-org/${name}` })) });
  const tree: Record<string, string> = {
    "cinatra-required-extensions.lock.json": lock,
    "cinatra-dev-extensions.lock.json": lock,
    "packages/agents/src/kind-table.ts": 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };',
    "ledger.json": JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }),
    ...files,
  };
  try {
    for (const [file, text] of Object.entries(tree)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    spawnSync("git", ["init", "-q"], { cwd: root });
    const { findings, violations, stale } = gate.scanRepository({
      repoRoot: root,
      baselinePath: path.join(root, "ledger.json"),
      ports: false,
      coreToolRegistrations: [],
      declaredTypeIds: new Map(),
      singleFamilyKinds: new Map(),
    });
    const ours = (list: Finding[]) => list.filter((f) => [RULE, VALUE_RULE].includes(f.rule)).map((f) => `${f.file}:${f.line} ${f.detail}${f.rule === VALUE_RULE ? " [value]" : ""}`);
    return { findings: ours(findings), violations: ours(violations), stale };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
/** The findings in `text`, without the file. */
const found = (text: string) => scan({ [FILE]: text }).findings.map((f) => f.slice(`${FILE}:`.length));

describe("where a role is read", () => {
  it.each(["KnownAgentRole", "OptionalExtensionRole", "CoreFindingSource", "ReviewFindingSource", "ReviewLaneSource"])("in the type %s", (type) => {
    expect(found(`export type ${type} = "agent-maple-notes";`)).toEqual([`1 ${NOTES}`]);
    expect(found(`type ${type} =\n  | "rule-check"\n  | ("agent-maple-notes" | "other")\n  | \`agent-\${string}\`;`)).toEqual([`3 ${NOTES}`]);
  });

  it.each(["requireAgentRole", "findAgentRole", "agentRoleDirSlug", "requireExtensionRole", "resolveExtensionRole", "resolveExtensionRoleArtifactType"])("in a call of %s", (name) => {
    for (const call of [`${name}("agent-maple-notes")`, `${name}?.("agent-maple-notes")`, `roles.${name}('agent-maple-notes', more)`, `(roles as Roles).${name}!(\`agent-maple-notes\`)`, `${name}(("agent-maple-notes" as Role)!)`, `${name}(<Role>"agent-maple-notes" satisfies Role)`]) {
      expect(found(`const a =\n  ${call};`), call).toEqual([`2 ${NOTES}`]);
    }
  });

  it.each([
    ["an import", 'import { other, findAgentRole as find } from "made-up";'],
    ["a taken apart module", 'const { findAgentRole: find } = await import("made-up");'],
  ])("in a call of one of the functions that %s gives another name", (_, line) => {
    expect(found(`${line}\nfind("agent-maple-notes");\nfind?.(\`agent-reed\` as Role);`)).toEqual([`2 ${NOTES}`, "3 agent-reed (@example-org/reed-agent)"]);
    expect(found(`${line.replaceAll("findAgentRole", "restampLaneSource")}\nfind(findings, "agent-maple-notes");`)).toEqual([`2 ${NOTES} [value]`]);
  });

  describe("a name in its own scope", () => {
    const role = 'async function one() {\n  const { findAgentRole: impl } = await load();\n  impl("agent-maple-notes");\n}\n';
    const other = 'async function two() {\n  const { other: impl } = await load();\n  impl("agent-reed");\n}\n';

    it.each([
      ["before another function with the same name for something else", role + other, 3],
      ["after it", other + role, 7],
      ["inside it", `async function two() {\n  const { other: impl } = await load();\n  impl("agent-reed");\n${role}}\n`, 6],
      ["around it", `const { findAgentRole: impl } = await load();\n${other}impl("agent-maple-notes");`, 6],
      ["around a parameter that hides it", 'import { findAgentRole as impl } from "made-up";\nconst run = (impl: Run) => impl("agent-reed");\nimpl("agent-maple-notes");', 3],
      ["around a constant of a block that hides it", 'import { findAgentRole as impl } from "made-up";\n{\n  const impl = make();\n  impl("agent-reed");\n}\nimpl("agent-maple-notes");', 6],
      ["as a parameter taken apart", `${other}const run = ({ findAgentRole: impl }: Roles) => impl("agent-maple-notes");`, 5],
      ["beside something else under the name of a function", 'function two() {\n  const { other: findAgentRole } = load();\n  findAgentRole("agent-reed");\n}\nfindAgentRole("agent-maple-notes");', 5],
    ])("is read %s", (_, text, line) => {
      expect(found(text)).toEqual([`${line} ${NOTES}`]);
    });
  });

  it("in the second argument of restampLaneSource", () => {
    expect(found('restampLaneSource(findings, "agent-maple-notes");\nlanes.restampLaneSource("agent-reed", more);')).toEqual([`1 ${NOTES} [value]`]);
  });

  it.each(["MADE_UP_ROLES", "MADE_UP_SOURCES", "ROLES", "SOURCES"])("in the list that %s holds", (name) => {
    for (const list of ['["other",\n"agent-maple-notes"] as const', 'new Set(["other",\n"agent-maple-notes"])', 'new Set<Source>(["other",\n("agent-maple-notes" as Source)])', 'Object.freeze(["other",\n`agent-maple-notes`])', 'Object.freeze(new Set(["other",\n"agent-maple-notes"]))', '(["other",\n"agent-maple-notes"] satisfies Role[])']) {
      expect(found(`export const ${name}: Roles = ${list};`), list).toEqual([`2 ${NOTES} [value]`]);
    }
  });

  it("in the list of a property producedTypes", () => {
    expect(found('const a = {\n  producedTypes: ["agent-maple-notes"],\n  "producedTypes": new Set(["agent-reed"]),\n};')).toEqual([`2 ${NOTES} [value]`, "3 agent-reed (@example-org/reed-agent) [value]"]);
  });

  it("in a property source", () => {
    expect(found('add({ source: "agent-maple-notes" });\nadd({ "source": (`agent-reed` as Source) });')).toEqual([`1 ${NOTES} [value]`, "2 agent-reed (@example-org/reed-agent) [value]"]);
  });

  it("each place of a file, and in a workspace package", () => {
    const text = 'type KnownAgentRole = "agent-maple-notes";\nrequireAgentRole("agent-maple-notes");\nfindAgentRole("chart-artifact-harbor");';
    expect(scan({ "packages/made/src/a.tsx": text }).findings).toEqual([
      `packages/made/src/a.tsx:1 ${NOTES}`,
      `packages/made/src/a.tsx:2 ${NOTES} (occurrence 2)`,
      "packages/made/src/a.tsx:3 chart-artifact-harbor (@example-org/harbor-chart-artifact)",
    ]);
  });

  it.each([
    ["another type", 'type MadeUp = "agent-maple-notes";'],
    ["a template type", "type ReviewFindingSource = `agent-maple-notes-${string}`;"],
    ["a member of an object in the type", 'type KnownAgentRole = { name: "agent-maple-notes" };'],
    ["a member of the type that is no string", "type KnownAgentRole = null | undefined | true | 1 | Other;"],
    ["another function", 'madeUp("agent-maple-notes");'],
    ["another function under another name", 'import { madeUp as find } from "made-up";\nfind("agent-maple-notes");'],
    ["a method with that name", 'import { findAgentRole as find } from "made-up";\nlist.find("agent-maple-notes");'],
    ["a method in brackets", 'roles["findAgentRole"]("agent-maple-notes");'],
    ["a second argument", 'requireAgentRole(role, "agent-maple-notes");'],
    ["no argument", "requireAgentRole();"],
    ["a joined string", 'requireAgentRole("agent-" + "maple-notes");'],
    ["a template with a substitution", "requireAgentRole(`agent-maple-notes${more}`);"],
    ["a plain value", 'const source = "agent-maple-notes";'],
    ["a variable with another name", 'const MADE_UP = ["agent-maple-notes"], MY_ROLESET = ["agent-maple-notes"], MY_PAROLES = ["agent-maple-notes"];'],
    ["a member of such a list that is no plain string", 'const MADE_UP_ROLES = [OTHER, ["agent-maple-notes"], `agent-maple-notes${more}`, "agent-" + "maple-notes"];'],
    ["such a variable that holds no list", 'let MADE_UP_ROLES; const A_ROLES = new Map(["agent-maple-notes"]), B_ROLES = make(["agent-maple-notes"]), C_ROLES = new Set();'],
    ["another property", 'const a = { origin: "agent-maple-notes", types: ["agent-maple-notes"] };'],
    ["a source with a fallback", 'const a = { source: given ?? "agent-maple-notes" };'],
    ["a source under a name in brackets", 'const a = { [source]: "agent-maple-notes" };'],
    ["a comment", '// requireAgentRole("agent-maple-notes")'],
  ])("not in %s", (_, line) => {
    // The role below shows that the same file is read.
    expect(found(`${line}\nrequireAgentRole("agent-reed");`)).toEqual([`${line.split("\n").length + 1} agent-reed (@example-org/reed-agent)`]);
  });

  it("not in a test, a generated file or outside the product code", () => {
    const text = 'requireAgentRole("agent-maple-notes");';
    const files = ["src/lib/__tests__/a.ts", "src/lib/a.test.ts", "src/lib/generated/agent-bindings.ts", "scripts/a.mjs"];
    expect(scan({ ...Object.fromEntries(files.map((file) => [file, text])), [FILE]: text }).findings).toEqual([`${FILE}:1 ${NOTES}`]);
  });
});

describe("which name is reported", () => {
  const owners = (role: string) => found(`requireAgentRole("${role}");`).map((f) => f.replace(/^.*\(@example-org\/|\)$/g, ""));
  it.each([
    ["agent-maple-notes", "maple-notes-agent"],
    ["notes-agent-maple", "maple-notes-agent"],
    ["maple-notes-agent", "maple-notes-agent"],
    ["agent-maple-notes-summary", "maple-notes-agent"],
    ["agent-first-maple-and-notes", "maple-notes-agent"],
    ["agent_maple_notes", "maple-notes-agent"],
    ["Agent:Maple.Notes", "maple-notes-agent"],
    ["artifact-harbor-chart", "harbor-chart-artifact"],
    ["connector-mail-quill", "quill-mail-connector"],
    ["agent-reed", "reed-agent"],
    ["skill-fern-draft", "skill-fern-draft-skill"],
  ])("%s is made of the words of %s", (role, owner) => expect(owners(role)).toEqual([owner]));

  it.each([
    ["maple-notes", "maple-notes-agent"],
    ["Notes_Maple", "maple-notes-agent"],
    ["harbor-chart", "harbor-chart-artifact"],
    ["quill-mail", "quill-mail-connector"],
    ["skill-fern-draft", "skill-fern-draft-skill"],
    ["skill-prefill-generation", "skill-prefill-generation-skill"],
  ])("%s is made of the words of %s without its kind", (role, owner) => {
    expect(owners(role)).toEqual([owner]);
    const place = `1 ${role} (@example-org/${owner})`;
    expect(found(`type KnownAgentRole = "${role}";`)).toEqual([place]);
    expect(found(`const MADE_UP_ROLES = ["${role}"];`)).toEqual([`${place} [value]`]);
    expect(found(`const a = { producedTypes: ["${role}"] };`)).toEqual([`${place} [value]`]);
  });

  it("a name without the kind passes where a value says who acted or where something came from", () => {
    for (const line of ['add({ source: "maple-notes" });', 'const MADE_UP_SOURCES = ["maple-notes"];', 'restampLaneSource(findings, "maple-notes");']) expect(found(line), line).toEqual([]);
  });

  it("a name made of the words of two packages names both, in one order", () => {
    expect(found('requireAgentRole("agent-birch-form");')).toEqual(["1 agent-birch-form (@example-org/birch-form-agent, @example-org/form-birch-agent)"]);
  });

  it.each(["new-agent-rule-check", "artifact-dashboard-twin", "rule-check", "agent-reed-summary", "reed", "maple-notes-summary", "new-maple-notes", "maple", "agent-maple", "agent-maples-notes", "agentmaplenotes", "fern-draft", "prefill-generation", ""])(
    "%j passes",
    (role) => expect(owners(role)).toEqual([]),
  );
});

describe("the recorded places", () => {
  const key = `${FILE}::${NOTES}`;
  const recorded = { rule: RULE, key, reason: "cinatra#1 removes it." };

  it("a recorded place is no violation, a second one is, and a removed one is stale", () => {
    const one = 'requireAgentRole("agent-maple-notes");\n';
    expect(scan({ [FILE]: one }, [recorded])).toMatchObject({ violations: [], stale: [] });
    expect(scan({ [FILE]: one + one }, [recorded]).violations).toEqual([`${FILE}:2 ${NOTES} (occurrence 2)`]);
    expect(scan({}, [recorded]).stale).toEqual([`${RULE}::${key}`]);
  });

  it("are exactly the places in the product code, each with the issue that removes it", async () => {
    const { scanRoleNames } = (await load("lib", "role-names.mjs")) as Reader;
    const { pinnedPacks } = gate.loadPackUniverse(ROOT);
    const places = gate.PRODUCT_ROOTS.flatMap((root) => gate.walkProductFiles(path.join(ROOT, root), [], ROOT)).flatMap((abs) => {
      const file = path.relative(ROOT, abs).split(path.sep).join("/");
      return scanRoleNames(gate.parseSource(file, readFileSync(abs, "utf8")), { packs: pinnedPacks, occurrenceDetail: gate.occurrenceDetail, checkerOf: gate.nameCheckerOf });
    });
    const ledger = JSON.parse(readFileSync(path.join(ROOT, "scripts", "ci", "core-extension-border-baseline.json"), "utf8")) as { entries: Entry[] };
    const entries = ledger.entries.filter((e) => [RULE, VALUE_RULE].includes(e.rule));
    expect(places.map(gate.keyOf).sort()).toEqual(entries.map((e) => `${e.rule}::${e.key}`).sort());
    for (const entry of entries) expect(entry.reason, entry.key).toMatch(/cinatra#\d+ /);
  }, 180_000);
});
