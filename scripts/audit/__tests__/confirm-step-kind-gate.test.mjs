// Tests for the confirm step kind check (cinatra#6424, step-screen kinds
// stage): core's step-screen kind table keeps no kind that only a gone mid-run
// step of a publishing agent used. Every case reads made-up packs
// (`@example-org/...`), each committed in its own git repository and pinned in
// a made-up lock, against a made-up core kind table. One test runs the check
// over the real pinned tree (the test of record: this file runs in the root
// suite, so the recorded list is held there).
// red-first-expect: confirm-step-kind-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../confirm-step-kind-gate.mjs");
  } catch (err) {
    expect.fail(`the confirm step kind check (scripts/audit/confirm-step-kind-gate.mjs) does not load: ${err?.message ?? err}`);
  }
}

async function check(root, env = envWithoutBase()) {
  const g = await gate();
  return g.runCheck({ repoRoot: root, env });
}

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function writeFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
}
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

const LIST = "scripts/audit/confirm-step-kind-gate.recorded.json";
const TABLE = "packages/agents/src/register-default-renderers.ts";

/** Core's kind table with `kinds` (each `[kind, aliases?]`), in the form core writes it. */
const tableModule = (kinds) =>
  `const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: unknown; bareAliases?: readonly string[] }>> = {\n` +
  kinds.map(([k, aliases]) => `  "${k}": { renderer: SchemaOnlyFloorRenderer, credentialSafe: true${aliases ? `, bareAliases: [${aliases.map((a) => `"${a}"`).join(", ")}]` : ""} },`).join("\n") +
  `\n};\n`;

/** A flow whose nodes are `nodes`; a node `{ publishes: true }` is a publishing step. */
function flow(nodes) {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: "f",
    name: "f",
    nodes: nodes.map((n) => ({ $component_ref: n.id })),
    $referenced_components: Object.fromEntries(nodes.map((n) => [n.id, n])),
  };
}
const sendStep = (publishes = true) => ({ component_type: "ApiNode", id: "send", name: "send", metadata: { cinatra: { publishes } } });
/** An input step drawn by the renderer id `renderer`. */
const askStep = (renderer) => ({ component_type: "InputMessageNode", id: "ask", name: "ask", inputs: [{ title: "answer", type: "object", "x-renderer": renderer }] });

const agent = (nodes, fieldRenderers) => ({ cinatra: { kind: "agent", ...(fieldRenderers ? { fieldRenderers } : {}) }, oas: flow(nodes) });
const bind = (id, kind, midRunHitl) => ({ id, kind, priority: 80, ...(midRunHitl ? { midRunHitl: true } : {}) });

/**
 * A fixture root. `packs` maps a folder to `{ cinatra, oas? }`; each pack is committed in its own git repository
 * under extensions/example-org/<dir> and pinned in the dev lock (or the required lock, `required`). `absent` packs
 * are pinned and not checked out. Core: a kind table of `kinds` (or the text `table`). `list` is the recorded
 * list's `findings`.
 */
function makeRoot({ packs, kinds = [["confirm-post"], ["value-pick"]], table, list = [], absent = [], required = [], root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "confirm-step-kind-"));
  if (!root) roots.push(at);
  const pins = { dev: [], required: [] };
  for (const [dir, { cinatra, oas }] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra });
    if (oas) writeFile(join(base, "cinatra", "oas.json"), oas);
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    const sha = git(base, "rev-parse", "HEAD");
    (required.includes(dir) ? pins.required : pins.dev).push({ packageName: name, resolvedSha: sha });
    if (absent.includes(dir)) rmSync(base, { recursive: true, force: true });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins.required });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: pins.dev });
  const all = [...pins.required, ...pins.dev];
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(all.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, TABLE), table ?? tableModule(kinds));
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");
const POST = "@example-org/post-agent";

describe("a kind core keeps only for a gone mid-run step of a publishing agent fails", () => {
  it("the pack dropped its confirm step for the publish card, and core's kind for it stayed", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent([sendStep()], [bind(`${POST}:confirm`, "confirm-post", true)]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["confirm-post"]);
    expect(text(r)).toContain(`+ confirm-post — kept for the mid-run step ${POST}:confirm of a publishing agent`);
  }, 120_000);

  it("also when another pack declares the binding for the agent's step, and with a second binding of the kind that no flow uses", async () => {
    const r = await check(makeRoot({
      packs: {
        "post-agent": agent([sendStep()]),
        "post-artifacts": { cinatra: { kind: "artifact", fieldRenderers: [bind(`${POST}:confirm`, "confirm-post", true), bind(`${POST}:output`, "confirm-post", false)] } },
      },
    }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["confirm-post"]);
    expect(text(r)).toContain(`(${POST}:confirm, ${POST}:output)`);
  }, 120_000);

  it("whatever the kind is called: the reading is by what the packs declare and use, not by the name", async () => {
    const r = await check(makeRoot({ kinds: [["list-review"]], packs: { "post-agent": agent([sendStep()], [bind(`${POST}:step-two`, "list-review", true)]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["list-review"]);
  }, 120_000);

  it("a publishing step nested in an embedded flow makes the agent a publishing agent", async () => {
    const nested = { component_type: "FlowNode", id: "child", name: "child", subflow: flow([sendStep()]) };
    const r = await check(makeRoot({ packs: { "post-agent": agent([nested], [bind(`${POST}:confirm`, "confirm-post", true)]) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual(["confirm-post"]);
  }, 120_000);
});

describe("a kind that is fine passes", () => {
  it("a mid-run step the publishing agent's flow still has (judged on the flow, not here)", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent([askStep(`${POST}:confirm`), sendStep()], [bind(`${POST}:confirm`, "confirm-post", true)]) } }));
    expect(r.ok, text(r)).toBe(true);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a step another pinned agent's flow names (a parent that embeds the step)", async () => {
    const r = await check(makeRoot({
      packs: {
        "post-agent": agent([sendStep()], [bind(`${POST}:confirm`, "confirm-post", true)]),
        "parent-agent": agent([askStep(`${POST}:confirm`)]),
      },
    }));
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a flow that names the kind's bare alias, or the kind itself", async () => {
    const alias = await check(makeRoot({ kinds: [["confirm-post", ["legacy-confirm"]]], packs: { "post-agent": agent([askStep("legacy-confirm"), sendStep()], [bind(`${POST}:confirm`, "confirm-post", true)]) } }));
    expect(alias.ok, text(alias)).toBe(true);
    const bare = await check(makeRoot({ packs: { "post-agent": agent([askStep("confirm-post"), sendStep()], [bind(`${POST}:confirm`, "confirm-post", true)]) } }));
    expect(bare.ok, text(bare)).toBe(true);
  }, 120_000);

  it("a kind with another binding that a flow still uses", async () => {
    const r = await check(makeRoot({
      packs: {
        "post-agent": agent([sendStep()], [bind(`${POST}:confirm`, "value-pick", true)]),
        "pick-agent": agent([askStep("@example-org/pick-agent:pick")], [bind("@example-org/pick-agent:pick", "value-pick", true)]),
      },
    }));
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);

  it("a start input of a publishing agent (no midRunHitl), and a mid-run step of an agent that does not publish", async () => {
    const start = await check(makeRoot({ packs: { "post-agent": agent([sendStep()], [bind(`${POST}:sender`, "value-pick", false)]) } }));
    expect(start.ok, text(start)).toBe(true);
    const quiet = await check(makeRoot({ packs: { "post-agent": agent([sendStep(false)], [bind(`${POST}:confirm`, "confirm-post", true)]) } }));
    expect(quiet.ok, text(quiet)).toBe(true);
  }, 120_000);

  it("publishes: true that is not on a node of the flow does not make a publishing agent (the flow itself, example data, an unlisted component)", async () => {
    const oas = flow([askStep("@example-org/other:x")]);
    oas.metadata = { cinatra: { publishes: true } };
    oas.$referenced_components.ask.examples = [{ metadata: { cinatra: { publishes: true } } }];
    oas.$referenced_components.unlisted = sendStep();
    const r = await check(makeRoot({ packs: { "post-agent": { cinatra: { kind: "agent", fieldRenderers: [bind(`${POST}:confirm`, "confirm-post", true)] }, oas } } }));
    expect(r.ok, text(r)).toBe(true);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a binding of an agent that is not pinned is not judged", async () => {
    const r = await check(makeRoot({ packs: { "post-artifacts": { cinatra: { kind: "artifact", fieldRenderers: [bind("@example-org/gone-agent:confirm", "confirm-post", true)] } } } }));
    expect(r.ok, text(r)).toBe(true);
  }, 120_000);
});

describe("core's kind table", () => {
  it("is read from the file's syntax tree, with its bare aliases; a table that cannot be read is a scanner error", async () => {
    const g = await gate();
    expect([...g.readKindTable(tableModule([["a", ["a", "b"]], ["c"]])).entries()]).toEqual([["a", ["a", "b"]], ["c", []]]);
    expect([...g.readKindTable("const RENDERER_KIND_TABLE = Object.freeze({ cta: { renderer: X } } as const);").keys()]).toEqual(["cta"]);
    for (const bad of [
      "const OTHER = {};",
      "const RENDERER_KIND_TABLE = { ...BASE };",
      "const RENDERER_KIND_TABLE = { [k]: { renderer: X } };",
      "const RENDERER_KIND_TABLE = { a: entry };",
      "const RENDERER_KIND_TABLE = { a: { renderer: X, bareAliases: ALIASES } };",
      "const RENDERER_KIND_TABLE = { a: { renderer: X, bareAliases: [name] } };",
      "const RENDERER_KIND_TABLE = makeTable();",
    ]) {
      expect(() => g.readKindTable(bad), bad).toThrow();
    }
    const r = await check(makeRoot({ table: "export const nothing = 1;\n", packs: { "post-agent": agent([sendStep()]) } }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`scanner error: ${TABLE} declares no top-level RENDERER_KIND_TABLE`);
  }, 120_000);
});

describe("the recorded list", () => {
  const packs = { "post-agent": agent([sendStep()], [bind(`${POST}:confirm`, "confirm-post", true)]) };

  it("a recorded finding passes and is printed with the recorded findings", async () => {
    const r = await check(makeRoot({ packs, list: [{ item: "confirm-post", issue: "cinatra#1" }] }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("= confirm-post — kept for the mid-run step");
  }, 120_000);

  it("a recorded kind stays while core keeps it, also after the packs dropped its bindings; it fails once it left the table until it is removed", async () => {
    const list = [{ item: "confirm-post", issue: "cinatra#1" }];
    const dropped = await check(makeRoot({ packs: { "post-agent": agent([sendStep()]) }, list }));
    expect(dropped.ok, text(dropped)).toBe(true);
    expect(text(dropped)).toContain("= confirm-post — still in core's table");
    const gone = await check(makeRoot({ kinds: [["value-pick"]], packs: { "post-agent": agent([sendStep()]) }, list }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded kinds that left core's table (remove them from ${LIST}):\n  - confirm-post`);
    const removed = await check(makeRoot({ kinds: [["value-pick"]], packs: { "post-agent": agent([sendStep()]) } }));
    expect(removed.ok, text(removed)).toBe(true);
    const bare = await check(makeRoot({ packs, list: [{ item: "confirm-post" }] }));
    expect(bare.ok).toBe(false);
    expect(text(bare)).toContain("names no issue");
  }, 120_000);

  it("a pack pinned only for development that is not checked out is named as not read, and no kind is judged new; a missing required pack is a scanner error", async () => {
    const optional = await check(makeRoot({ packs: { ...packs, "dev-agent": agent([askStep(`${POST}:confirm`)]) }, absent: ["dev-agent"] }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(optional.notRead).toEqual(["@example-org/dev-agent"]);
    expect(text(optional)).toContain("not read (not checked out, pinned only for development): @example-org/dev-agent; no kind is judged new on this run.");
    expect(text(optional)).toContain("  ? confirm-post");
    const missing = await check(makeRoot({ packs, absent: ["post-agent"], required: ["post-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("on a pull request's run, an entry removed while core's table still has the key fails; removed with the key, it passes", async () => {
    const base = { [LIST]: { note: "base", findings: [{ item: "confirm-post", issue: "cinatra#1" }] }, "scripts/audit/confirm-step-kind-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    for (const [kinds, ok] of [[[["confirm-post"], ["value-pick"]], false], [[["value-pick"]], true]]) {
      const { root, cleanup } = makeFloorRepo({ base, head: { [LIST]: { note: "head", findings: [] } } });
      try {
        makeRoot({ kinds, packs: { "post-agent": agent([sendStep()]) }, root });
        const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
        expect(r.ok, text(r)).toBe(ok);
        if (!ok) expect(text(r)).toContain("confirm-post (removed from the list while core's table still has the key)");
      } finally {
        cleanup();
      }
    }
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const base = { [LIST]: { note: "base", findings: [] }, "scripts/audit/confirm-step-kind-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    const { root, cleanup } = makeFloorRepo({ base, head: { [LIST]: { note: "head", findings: [{ item: "confirm-post", issue: "cinatra#1" }] } } });
    try {
      makeRoot({ packs, list: [{ item: "confirm-post", issue: "cinatra#1" }], root });
      const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("confirm-post (the base does not hold it)");
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe("the real tree", () => {
  it(
    "core's kind table keeps no kind only for a gone mid-run step of a publishing agent, or it is recorded with its issue (and, on a pull request's run, the list is held against the base)",
    async () => {
      const g = await gate();
      const r = g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env });
      const out = r.lines.join("\n");
      console.log(out);
      expect(r.ok, out).toBe(true);
      expect(r.counts.kinds, out).toBeGreaterThan(0);
      if (r.notRead.length === 0) {
        // Every pinned pack is read (the full tree): the pinned packs declare bindings and agent flows.
        expect(r.counts.bindings, out).toBeGreaterThan(0);
        expect(r.counts.agentsRead, out).toBeGreaterThan(0);
      } else {
        // The required-only tree: every pack not read is pinned only for development and is reported as not read.
        const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
        expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
        expect(out).toContain(`not read (not checked out, pinned only for development): ${r.notRead.join(", ")}`);
      }
    },
    600_000,
  );
});
