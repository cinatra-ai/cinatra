// cinatra#7326. Exercise the rule through the gate, so the table also checks which files and names it receives.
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
  FLOOR_FILE: string;
  scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[]; stale: string[] };
  checkFloorAgainstBase: (input: { repoRoot: string; env: Record<string, string> }) => { ok: boolean; growth: string[] };
};
type FloorFixture = {
  makeFloorRepo: (input: { base: Record<string, unknown>; head: Record<string, unknown> }) => { root: string; cleanup: () => void };
  PULL_REQUEST_RUN: Record<string, string>;
};

const ROOT = path.join(__dirname, "..", "..", "..", "..");
const load = (...parts: string[]) => import(pathToFileURL(path.join(ROOT, "scripts", ...parts)).href);
const gate = (await load("ci", "core-extension-border-gate.mjs")) as unknown as Gate;
const floor = (await load("audit", "__tests__", "floor-base-fixture.mjs")) as unknown as FloorFixture;
const RULE = "vendor-name-in-type-union";
const SETS = "pack-short-name-set-in-core";
const FILE = "src/lib/modes.ts";

beforeEach(() => {
  expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
});

/** A tree that pins two connectors, `quill` and `sable`, and knows the declared provider name `quillLogin`. */
function scan(text: string, file = FILE, entries: Entry[] = []) {
  const root = mkdtempSync(path.join(tmpdir(), "border-type-union-"));
  const put = (at: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, at)), { recursive: true });
    writeFileSync(path.join(root, at), content);
  };
  const vendor = (name: string) => [name, { packages: [`@example-org/${name}-connector`], host: "fixture" }] as const;
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const lock = JSON.stringify({ packages: ["quill", "sable"].map((name) => ({ packageName: `@example-org/${name}-connector` })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    for (const name of ["quill", "sable"]) {
      put(`extensions/example-org/${name}-connector/package.json`, JSON.stringify({ name: `@example-org/${name}-connector`, cinatra: { kind: "connector" } }));
    }
    put("packages/agents/src/kind-table.ts", 'const RENDERER_KIND_TABLE = { "note-input": { renderer: C } };');
    put("src/app/api/local/status/route.ts", "export function GET() {}");
    put(file, text);
    put("ledger.json", JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const result = gate.scanRepository({
      repoRoot: root, baselinePath: path.join(root, "ledger.json"), ports: false, coreToolRegistrations: [],
      declaredTypeIds: new Map(), singleFamilyKinds: new Map(),
      vendorShortNames: new Map([vendor("quill"), vendor("sable")]),
      providerShortNames: new Map([vendor("quillLogin")]),
    });
    const of = (rule: string) => result.findings.filter((f) => f.rule === rule);
    return { findings: of(RULE), sets: of(SETS), violations: result.violations.filter((f) => f.rule === RULE), stale: result.stale };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const details = (text: string, file = FILE) => scan(text, file).findings.map((f) => f.detail);
const member = (value: string, name = "quill") => `type union member ${value} carries ${name}`;

describe("vendor names in the members of a type union", () => {
  // One entry per row of the border document's table. `false` is a row without a finding.
  const ROWS: Record<string, [texts: string[], refused: boolean]> = {
    '`type Mode = "inline" | "quill_shell"`': [
      ['type Mode = "inline" | "quill_shell"', 'export type Mode =\n  | "inline"\n  /** a note */\n  | "quill_shell"', 'type Mode = "quill_shell" | null', 'type Mode = string & {} | "quill_shell"'],
      true,
    ],
    "A union in any other place where a type stands: a member, a parameter, a type argument, a cast, a type inside a function": [
      [
        'interface Skill { mode: "inline" | "quill_shell" }', 'class Skill { mode?: "inline" | "quill_shell" }', 'function run(mode: "inline" | "quill_shell") {}',
        'const run = (): "inline" | "quill_shell" => "inline"', 'const m = new Map<"inline" | "quill_shell", string>()', 'const mode = value as "inline" | "quill_shell"',
        'function run() { type Mode = "inline" | "quill_shell" }', 'type Rest = Exclude<Mode, "inline" | "quill_shell">', 'type Table = { [K in "inline" | "quill_shell"]: string }',
        'type Pair = ["inline" | "quill_shell", string]', 'declare const mode: "inline" | "quill_shell"',
      ],
      true,
    ],
    "A template without a substitution as a member": [["type Mode = `quill_shell` | `inline`"], true],
    "A member in parentheses or in a nested union": [['type Mode = ("quill_shell") | "inline"', 'type Mode = "inline" | ("local" | ("quill_shell"))'], true],
    "The name as whole word parts, in any writing": [['type Mode = "local" | "quill_shell"', 'type Mode = "local" | "useQuill"', 'type Mode = "local" | "local-quill-v2"', 'type Mode = "local" | "api.quill.example"', 'type Mode = "local" | "@quill/shell"', 'type Mode = "local" | "quill"'], true],
    "A longer word that only holds the letters": [['type Mode = "local" | "quilled_shell"', 'type Mode = "local" | "tranquill"'], false],
    "A member with whitespace or a web link": [['type Mode = "local" | "the quill shell"', 'type Mode = "local" | "https://api.quill.example"'], false],
    "A single string type outside a union": [['type Mode = "quill_shell"', 'interface Skill { mode: "quill_shell" }', 'type Mode = ("quill_shell")'], false],
    "A template with a substitution": [["type Mode = `quill_${string}` | `inline`"], false],
    "A member that is a name": [['type Mode = Quill | "inline"', 'type Mode = Quill["shell"] | "inline"'], false],
    "A member that is an intersection": [['type Mode = ("quill_shell" & {}) | "inline"'], false],
    "An enum member": [['enum Mode { A = "quill_shell", B = "inline" }'], false],
    "A value in code": [['const mode = on ? "quill_shell" : "inline"', 'const mode = a || "quill_shell"'], false],
    "A comment, also a JSDoc type": [['/** @type {"inline" | "quill_shell"} */\nconst mode = "inline"', '// type Mode = "inline" | "quill_shell"'], false],
  };

  it("has one entry here for each row of the border document's table", () => {
    const doc = readFileSync(path.join(ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split(`### \`${RULE}\``)[1].split("\n### ")[0];
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.replace(/\\\|/g, "¦").split(" | "));
    expect(rows.map(([form, read]) => [form.slice(2).replace(/¦/g, "|"), read.replace(" |", "")]))
      .toEqual(Object.entries(ROWS).map(([form, [, refused]]) => [form, refused ? "yes" : "no"]));
  });

  it.each(Object.entries(ROWS))("%s", (_form, [texts, refused]) => {
    for (const text of texts) {
      expect(details(text).length, text).toBe(refused ? 1 : 0);
      expect(details(text.replace(/quill/gi, "local")), text).toEqual([]);
    }
  });

  it("finds the kind of member that stood in the SDK: a transport named after its vendor", () => {
    const file = "packages/sdk-sample/src/contract.ts";
    const text = 'export type SkillDeliveryMode =\n  | "hosted_shell"\n  | "personal_inline"\n  | "quill_shell"\n  | "sable_container";';
    expect(scan(text, file).findings.map((f) => [f.file, f.line, f.detail])).toEqual([
      [file, 4, member("quill_shell")], [file, 5, member("sable_container", "sable")],
    ]);
  });

  it("leaves the plain names of a closed set to the set rule, and reads the other members", () => {
    const plain = scan('type Provider = "quill" | "sable"');
    expect(plain.findings).toEqual([]);
    expect(plain.sets).toHaveLength(1);
    const mixed = scan('type Provider = "quill" | ("sable" | "quill_shell") | "none"');
    expect(mixed.findings.map((f) => f.detail)).toEqual([member("quill_shell")]);
    expect(mixed.sets).toHaveLength(1);
    // One plain name makes no closed set, so this rule reads it.
    const single = scan('type Provider = "quill" | "none"');
    expect(single.findings.map((f) => f.detail)).toEqual([member("quill")]);
    expect(single.sets).toEqual([]);
  });

  it("records a value once per file, and the longest of several names", () => {
    expect(details('type A = "quill_a" | "x"; type B = "quill_a" | "quill_b" | "y"; type C = "quill-login-mode" | "z"')).toEqual([
      member("quill_a"), member("quill_b"), member("quill-login-mode", "quillLogin"),
    ]);
  });

  it.each<[string, number]>([
    ["src/app/page.tsx", 1], ["packages/sample/src/types.mts", 1], ["packages/sdk-sample/src/types.ts", 1],
    ["src/lib/modes.test.ts", 0], ["src/lib/__tests__/modes.ts", 0], ["src/lib/modes.d.ts", 0], ["src/lib/generated/modes.ts", 0],
    ["packages/sample/scripts/modes.ts", 0],
  ])("reads the file %s: %i", (file, count) => {
    expect(details('export type Mode = "inline" | "quill_shell"', file)).toHaveLength(count);
  });

  it("accepts a recorded member, reports a new one beside it, and a removed one as stale", () => {
    const entry = { rule: RULE, key: `${FILE}::${member("quill_shell")}`, reason: "recorded in the fixture" };
    const kept = scan('type Mode = "quill_shell" | "quill_new"', FILE, [entry]);
    expect(kept.violations.map((f) => f.detail)).toEqual([member("quill_new")]);
    expect(kept.stale).toEqual([]);
    expect(scan('type Mode = "inline" | "local"', FILE, [entry]).stale).toEqual([`${RULE}::${entry.key}`]);
  });

  it("keeps a recorded shorter name when a longer one matches too", () => {
    const entry = { rule: RULE, key: `${FILE}::${member("quill-login-mode")}`, reason: "recorded in the fixture" };
    const result = scan('type Mode = "quill-login-mode" | "inline"', FILE, [entry]);
    expect(result.violations).toEqual([]);
    expect(result.stale).toEqual([]);
  });

  it("is seeded once: a new entry is refused as soon as the base lists the rule", () => {
    const row = { rule: RULE, key: `${FILE}::${member("quill_shell")}`, reason: "recorded in the fixture" };
    const growth = (baseRules: string[]) => {
      const f = floor.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: [] } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: [row] } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floor.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };
    expect(growth([...gate.KNOWN_RULES].filter((rule) => rule !== RULE)).ok).toBe(true);
    expect(growth([...gate.KNOWN_RULES]).growth).toEqual([`new entry: ${RULE}::${row.key}`]);
  });

  // The recorded places that stay in core. Every other one names the issue that removes it.
  const STAYS = new Set([
    "packages/agents/src/schema.ts::type union member github carries github",
    "packages/chat/src/syntax-highlight.ts::type union member github-dark carries github",
    "packages/chat/src/syntax-highlight.ts::type union member github-light carries github",
    "packages/skills/src/skill-package-source.ts::type union member github carries github",
    "packages/skills/src/skill-source.ts::type union member github carries github",
    "src/lib/marketplace-detail-view.ts::type union member linkedin carries linkedin",
  ]);

  it("names the issue that removes each recorded place, except the six that stay", () => {
    const doc = JSON.parse(readFileSync(path.join(ROOT, gate.FLOOR_FILE), "utf8")) as { entries: Entry[] };
    const entries = doc.entries.filter((entry) => entry.rule === RULE);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.reason, entry.key).toMatch(STAYS.has(entry.key) ? /It stays in core: / : /cinatra#\d+ removes it\.$/);
    }
  });
});
