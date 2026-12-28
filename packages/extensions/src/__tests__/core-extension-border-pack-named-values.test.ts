// `pack-named-value-in-core` (cinatra#4866): core writes no name after an installed agent, artifact
// or skill. The cases run the whole check on a made-up tree with made-up packages.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// The last case scans the product's own tree.
vi.setConfig({ testTimeout: 180_000 });

const RULE = "pack-named-value-in-core";
const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const LEDGER = path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-baseline.json");
/** Made-up packages, each with the kind that its manifest declares. */
const PACKS: Record<string, string> = {
  "maple-notes-agent": "agent",
  "harbor-chart-artifact": "artifact",
  "reed-writing-skill": "skill",
  "quill-mail-connector": "connector",
  "maple-notes-hub-connector": "connector",
  "email-body-matcher-skill": "skill",
  "image-artifact": "artifact",
  "cedar-feed-mcp": "connector",
  "birch-desk-connector": "agent",
};
const FILE = "src/lib/x.ts";

type Finding = { rule: string; file: string; line: number; detail: string };
type Gate = {
  KNOWN_RULES: Set<string>;
  scanRepository: (options?: Record<string, unknown>) => { findings: Finding[] };
  unjustifiedBaselineEntries: (doc: { entries: { rule: string; key: string; reason?: string }[] }) => string[];
};
const gate = (await import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-gate.mjs")).href)) as Gate;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Every finding named after a pack in a made-up tree that holds `files`, as `rule file:line name`. A pack of `unread`
 * is locked and has no manifest in the tree. */
function pack(files: Record<string, string>, unread: string[] = []): string[] {
  const root = mkdtempSync(path.join(tmpdir(), "border-pack-values-"));
  roots.push(root);
  const lock = JSON.stringify({ packages: [...Object.keys(PACKS), ...unread].map((name) => ({ packageName: `@example-org/${name}` })) });
  const tree: Record<string, string> = {
    "cinatra-required-extensions.lock.json": lock,
    "cinatra-dev-extensions.lock.json": lock,
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler" } }),
    "ledger.json": JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }),
    "packages/agents/src/kinds.ts":
      'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = { "list-picker": { renderer: "x" } };\n',
    ...Object.fromEntries(
      Object.entries(PACKS).map(([name, kind]) => [
        `extensions/example-org/${name}/package.json`,
        JSON.stringify({ name: `@example-org/${name}`, cinatra: { kind } }),
      ]),
    ),
    ...files,
  };
  for (const [file, text] of Object.entries(tree)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  spawnSync("git", ["init", "-q"], { cwd: root });
  return gate
    .scanRepository({
      repoRoot: root,
      baselinePath: path.join(root, "ledger.json"),
      ports: false,
      declaredTypeIds: new Map(),
      singleFamilyKinds: new Map(),
      coreToolRegistrations: [],
      packNamedValueRule: true,
    })
    .findings.filter((f) => f.rule.startsWith("pack-"))
    .map((f) => `${f.rule} ${f.file}:${f.line} ${f.detail}`);
}
const names = (text: string, file = FILE) =>
  pack({ [file]: text })
    .filter((f) => f.startsWith(`${RULE} `))
    .map((f) => f.slice(`${RULE} ${file}:`.length));

describe("core/extension border: names written after a pack", () => {
  it.each([
    ["snake_case", 'const job = "maple_notes_sync";', "maple_notes_sync"],
    ["kebab-case", "const job = 'maple-notes-sync';", "maple-notes-sync"],
    ["a template without a substitution", "const job = `harbor-chart-refresh`;", "harbor-chart-refresh"],
    ["a skill's words", 'enqueue("reed_writing_check", input);', "reed_writing_check"],
    ["the whole package name with more words", 'const code = "maple_notes_agent_missing";', "maple_notes_agent_missing"],
    ["a member of a set", 'const USER_JOBS = new Set(["maple-notes-sync"]);', "maple-notes-sync"],
    ["a property value", 'register({ name: "maple_notes_sync", fields: {} });', "maple_notes_sync"],
    ["a comparison", 'if (tool === "maple_notes_sync") run();', "maple_notes_sync"],
    ["a quoted type member", 'type Job = "maple-notes-sync" | "other";', "maple-notes-sync"],
    ["a quoted member of a type", 'type Row = { "maple-notes-sync": string };', "maple-notes-sync"],
    ["an object key", "const roles = { maple_notes_sync: 1 };", "maple_notes_sync"],
    ["a quoted object key", 'const roles = { "maple-notes-sync": 1 };', "maple-notes-sync"],
    ["the first piece of a template", "const id = `maple-notes-sync-${run}`;", "maple-notes-sync-${}"],
    ["an agent whose own name ends like a connector", 'const job = "birch_desk_connector_sync";', "birch_desk_connector_sync"],
    ["a template right after the words", "const id = `maple-notes-${run}`;", "maple-notes-${}"],
  ])("reads %s", (_form, line, name) => {
    // red-first-expect: expected [] to deeply equal
    expect(names(`// core\n${line}\n`)).toEqual([`2 ${name}`]);
  });

  it("reads a component's file and a workspace package, and reports a name once per file", () => {
    // red-first-expect: expected [] to deeply equal
    expect(names('export const A = () => <Tile tool="maple_notes_sync" />;\n', "src/components/a.tsx")).toEqual(["1 maple_notes_sync"]);
    expect(names('go("maple_notes_sync");\nstop("maple_notes_sync");\n', "packages/acme/src/a.ts")).toEqual(["1 maple_notes_sync"]);
  });

  it.each([
    ["exactly the words", 'const a = "maple-notes";'],
    ["the first words of a longer name, as a field", "const mail = { email_body_html: 1 };"],
    ["the first words of a longer name, as a text", 'const a = "email-body-preview";'],
    ["a name of one word with its kind", 'const id = "image-artifact-preview";'],
    ["another sign after the words", 'const a = "maple-notes:sync";'],
    ["upper case", "const jobs = { MAPLE_NOTES_SYNC: 1 };"],
    ["an unquoted member of a type", "type Row = { maple_notes_sync: string };"],
    ["the words later in the name", 'const a = "run_maple_notes_sync";'],
    ["one word of the package", 'const a = "maple_sync";'],
    ["a longer last word", 'const a = "maple_notesbook_sync";'],
    ["joined words", 'const a = "maplenotes_sync";'],
    ["camel case", 'const a = "mapleNotesSync";'],
    ["a sentence", 'const a = "maple-notes-sync did not start";'],
    ["text between tags", "const a = <p>maple-notes-sync</p>;"],
    ["a comment", "// maple_notes_sync"],
    ["an identifier", "const maple_notes_sync = 1;"],
    ["a connector's words", 'const a = "quill-mail-sync";'],
    ["a connector's longer name over an agent's words", 'const a = "maple_notes_hub_sync";'],
    ["a connector that is not named as one", 'const a = "cedar_feed_sync";'],
    ["the whole name of such a connector with more words", 'const a = "cedar-feed-mcp-sync";'],
    ["an agent's words without an ending that is not its kind", 'const a = "birch_desk_sync";'],
    ["a later piece of a template", "const a = `${run}maple-notes-sync-${run}`;"],
  ])("passes %s", (_form, line) => {
    expect(names(`${line}\n`, "src/lib/x.tsx")).toEqual([]);
    // The same file is read: a name beside it is reported.
    // red-first-expect: expected [] to deeply equal
    expect(names(`${line}\nconst b = "harbor_chart_sync";\n`, "src/lib/x.tsx")).toEqual(["2 harbor_chart_sync"]);
  });

  it("leaves the whole package name to the leaf rule and a tool table's key to its rule", () => {
    expect(pack({ [FILE]: 'const a = "maple-notes-agent";\n' })).toEqual([
      `pack-slug-in-core ${FILE}:1 maple-notes-agent (@example-org/maple-notes-agent)`,
    ]);
    const registry = [
      'const TOOL_META = { maple_notes_sync: { description: "A tool." } };',
      "export function registerAcme(server) {",
      "  for (const [name, handler] of Object.entries(handlers)) {",
      "    server.registerTool(name, TOOL_META[name], handler);",
      "  }",
      "}",
      'export const other = "maple_notes_other";',
      "",
    ].join("\n");
    // red-first-expect: to deeply equal
    expect(pack({ [FILE]: registry })).toEqual([
      `pack-named-core-tool-table ${FILE}:1 maple_notes_sync`,
      `${RULE} ${FILE}:7 maple_notes_other`,
    ]);
  });

  it("leaves a step kind to its rule", () => {
    const file = "packages/agents/src/kinds.ts";
    const table = 'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = { "maple-notes-picker": { renderer: "x" } };\n';
    const found = pack({ [file]: `${table}export const other = "maple-notes-other";\n` }).map((f) => f.split(" (")[0]);
    // red-first-expect: to deeply equal
    expect(found.sort()).toEqual([`${RULE} ${file}:2 maple-notes-other`, `pack-step-kind-in-core ${file}:1 maple-notes-picker`]);
  });

  it("refuses a locked package whose manifest cannot be read", () => {
    let refusal = "";
    try {
      pack({ [FILE]: "export {};\n" }, ["fern-list-agent"]);
    } catch (error) {
      refusal = String(error);
    }
    // red-first-expect: The refusal names the package
    expect(refusal, "The refusal names the package").toContain("@example-org/fern-list-agent");
  });

  it("finds on the product's own tree exactly the recorded places, each with its issue or the reason it stays", () => {
    const doc = JSON.parse(readFileSync(LEDGER, "utf8")) as { rules: string[]; entries: { rule: string; key: string; reason: string }[] };
    const entries = doc.entries.filter((entry) => entry.rule === RULE);
    expect(doc.rules).toContain(RULE);
    const found = gate.scanRepository().findings.filter((f) => f.rule === RULE);
    // red-first-expect: The scan finds the recorded places
    expect(found.map((f) => `${f.file}::${f.detail}`).sort(), "The scan finds the recorded places").toEqual(entries.map((entry) => entry.key).sort());
    // Whether a reason is given is the gate's own question.
    expect(gate.unjustifiedBaselineEntries({ entries })).toEqual([]);
    const reasons = { none: "It stays: ", short: "It stays: Core owns prefill." };
    expect(gate.unjustifiedBaselineEntries({ entries: Object.entries(reasons).map(([key, reason]) => ({ rule: RULE, key, reason })) })).toEqual([`${RULE}::none`]);
  });
});
