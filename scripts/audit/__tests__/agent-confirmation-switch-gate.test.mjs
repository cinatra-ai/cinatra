// Tests for the check that no agent can switch the confirmation of a write off
// (cinatra#6475). Every fixture case reads made-up hold files and made-up packs
// (`@example-org/...`); one test runs the check over the real tree (the test of
// record: this file runs in the root suite).
// red-first-expect: agent-confirmation-switch-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { HOLD_FILES, RECORDED_REL, REPO_ROOT, holdReadsOf, runCheck } from "../agent-confirmation-switch-gate.mjs";
import { PULL_REQUEST_RUN, envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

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

const [BOUNDARY, ACTIONS, CARD] = HOLD_FILES;
const NO_READ = "export function hold(name: string): boolean { return name.length > 0; }\n";

/** A made-up flow whose one AI step carries `cinatra` in its metadata. */
const flow = (cinatra = {}) => ({
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "f",
  name: "f",
  metadata: { cinatra: { type: "flow" } },
  start_node: { $component_ref: "start" },
  $referenced_components: {
    start: { component_type: "StartNode", id: "start", name: "Start" },
    write: { component_type: "AgentNode", id: "write", name: "write", metadata: { cinatra: { riskClass: "write_safe", description: "writes", ...cinatra } } },
    end: { component_type: "EndNode", id: "end", name: "End" },
  },
});

const EMPTY = { note: "fixture", holdReads: [], agents: [] };

/** Write the tree's own files: the hold files (default: none reads anything) and the recorded list. */
function treeFiles({ hold = {}, recorded = EMPTY } = {}) {
  return {
    ...Object.fromEntries(HOLD_FILES.map((f) => [f, hold[f] ?? NO_READ])),
    [RECORDED_REL]: recorded,
  };
}

/** Commit each made-up pack in its own git repository under extensions/example-org/<dir>, pinned in the required lock. */
function addPacks(at, packs) {
  const pins = [];
  for (const [dir, { oas = flow(), manifest = {} }] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent", ...manifest } });
    writeFile(join(base, "cinatra", "oas.json"), oas);
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    pins.push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(pins.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
}

function makeRoot({ packs = { "plain-agent": {} }, ...files } = {}) {
  const at = mkdtempSync(join(tmpdir(), "agent-confirmation-switch-"));
  roots.push(at);
  for (const [rel, value] of Object.entries(treeFiles(files))) writeFile(join(at, rel), value);
  addPacks(at, packs);
  return at;
}

const check = (opts) => runCheck({ repoRoot: makeRoot(opts), env: envWithoutBase() });
const text = (r) => r.lines.join("\n");

// A hold file that reads a made-up key off the agent's flow block.
const READS_SKIP = `
type Comp = { metadata?: { cinatra?: Record<string, unknown> } };
export function mustHold(comp: Comp): boolean {
  return comp.metadata?.cinatra?.skipConfirmation !== true;
}
`;
const SKIP_READ = { file: BOUNDARY, read: "cinatra.skipConfirmation", key: "skipConfirmation", issue: "cinatra#1" };

describe("the reads of an agent's declarations in a hold file", () => {
  const reads = (src) => holdReadsOf(src, "packages/agents/src/made-up-hold.ts");

  it("finds a key read off the flow's cinatra block, in every written form", () => {
    // red-first-expect: agent-confirmation-switch-gate
    expect(reads("const a = comp.metadata.cinatra.autoApprove;")).toEqual(["cinatra.autoApprove"]);
    expect(reads("const a = comp.metadata?.cinatra?.autoApprove;")).toEqual(["cinatra.autoApprove"]);
    expect(reads('const a = comp.metadata.cinatra["noApproval"];')).toEqual(["cinatra.noApproval"]);
    expect(reads("const c = isObj(m) ? m.cinatra : undefined; const a = c.skipHold;")).toEqual(["cinatra.skipHold"]);
    expect(reads("const { quiet, loud: x } = pkg.cinatra;")).toEqual(["cinatra.loud", "cinatra.quiet"]);
  });

  it("finds a field read off the agent's stored template, also through a variable and the reader's own call", () => {
    // red-first-expect: agent-confirmation-switch-gate
    expect(reads("const t = await readAgentTemplateById(id); if (t?.confirmOff) {}")).toEqual(["template.confirmOff"]);
    expect(reads("const x = (await readAgentTemplateById(id))?.publishRows;")).toEqual(["template.publishRows"]);
    expect(reads("function f(template: T) { return template.unheld; }")).toEqual(["template.unheld"]);
    expect(reads("const { unheld } = await readAgentTemplateById(id);")).toEqual(["template.unheld"]);
  });

  it("does not count a promise method on the reader's call, a field that names the agent, or code that reads no declaration", () => {
    expect(reads("const t = await readAgentTemplateById(id).catch(() => null); const n = t?.name; const p = t?.packageName;")).toEqual([]);
    expect(reads("if (template.sourceType !== 'internal') throw new Error('x'); const u = template.id;")).toEqual([]);
    expect(reads(NO_READ)).toEqual([]);
    expect(reads("import { x } from '@cinatra-ai/mcp-server/obo-ceiling'; const r = ctx.runId;")).toEqual([]);
  });
});

describe("the check over a tree", () => {
  it("a made-up agent that declares only keys core's hold does not read passes", () => {
    const r = check({ packs: { "plain-agent": { oas: flow({ requiresApproval: true, purpose: "draft" }), manifest: { displayName: "Plain" } } } });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.flowsRead).toBe(1);
  }, 120_000);

  it("core's hold that reads an agent's key not on the list fails, and the message says what to do", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const r = check({ hold: { [BOUNDARY]: READS_SKIP } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`+ ${BOUNDARY} :: cinatra.skipConfirmation`);
    expect(text(r)).toContain("could skip or weaken the confirmation");
    expect(text(r)).toContain("Remove the read from core's hold, or the key from the agent.");
  }, 120_000);

  it("a made-up agent that declares a field meant to skip the confirmation (a key the hold reads) fails", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const r = check({
      hold: { [BOUNDARY]: READS_SKIP },
      recorded: { ...EMPTY, holdReads: [SKIP_READ] },
      packs: { "skip-agent": { oas: flow({ skipConfirmation: true }) } },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ @example-org/skip-agent :: cinatra/oas.json :: skipConfirmation");
  }, 120_000);

  it("the same key in the agent's manifest fails", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const r = check({
      hold: { [BOUNDARY]: READS_SKIP },
      recorded: { ...EMPTY, holdReads: [SKIP_READ] },
      packs: { "skip-agent": { manifest: { skipConfirmation: true } } },
    });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ @example-org/skip-agent :: package.json :: skipConfirmation");
  }, 120_000);

  it("a template field read stands for the agent key its entry names", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const hold = { [ACTIONS]: "const t = await readAgentTemplateById(id); export const n = t?.publishingSteps?.length;\n" };
    const read = { file: ACTIONS, read: "template.publishingSteps", key: "publishes", issue: "cinatra#2" };
    const r = check({ hold, recorded: { ...EMPTY, holdReads: [read] }, packs: { "pub-agent": { oas: flow({ publishes: true }) } } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("+ @example-org/pub-agent :: cinatra/oas.json :: publishes");
    const listed = check({ hold, recorded: { ...EMPTY, holdReads: [read], agents: [{ pack: "@example-org/pub-agent", file: "cinatra/oas.json", key: "publishes", issue: "cinatra#2" }] }, packs: { "pub-agent": { oas: flow({ publishes: true }) } } });
    expect(listed.ok, text(listed)).toBe(true);
  }, 120_000);

  it("a recorded known case passes; a listed case that is gone fails until its entry is removed (the list only shrinks)", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const recorded = { ...EMPTY, holdReads: [SKIP_READ], agents: [{ pack: "@example-org/skip-agent", file: "cinatra/oas.json", key: "skipConfirmation", issue: "cinatra#1" }] };
    const known = check({ hold: { [CARD]: READS_SKIP.replace("mustHold", "cardHold"), [BOUNDARY]: READS_SKIP }, recorded: { ...recorded, holdReads: [SKIP_READ, { ...SKIP_READ, file: CARD }] }, packs: { "skip-agent": { oas: flow({ skipConfirmation: true }) } } });
    expect(known.ok, text(known)).toBe(true);
    const goneAgent = check({ hold: { [BOUNDARY]: READS_SKIP }, recorded, packs: { "skip-agent": {} } });
    expect(goneAgent.ok).toBe(false);
    expect(text(goneAgent)).toContain("- @example-org/skip-agent :: cinatra/oas.json :: skipConfirmation");
    const goneRead = check({ recorded: { ...EMPTY, holdReads: [SKIP_READ] } });
    expect(goneRead.ok).toBe(false);
    expect(text(goneRead)).toContain(`- ${BOUNDARY} :: cinatra.skipConfirmation`);
  }, 120_000);

  it("an entry without its issue makes the list not well formed", () => {
    const r = check({ recorded: { ...EMPTY, holdReads: [{ file: BOUNDARY, read: "cinatra.x", key: "x" }] } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("holdReads[0] names no issue");
  }, 120_000);

  it("against the base branch a new entry fails, a removed one passes", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const files = (recorded) => treeFiles({ hold: { [BOUNDARY]: READS_SKIP }, recorded });
    const run = (base, head) => {
      const f = makeFloorRepo({ base: { ...files(base), "scripts/audit/agent-confirmation-switch-gate.mjs": "// the check\n" }, head: files(head) });
      roots.push(f.root);
      addPacks(f.root, { "plain-agent": {} });
      return runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const grown = run(EMPTY, { ...EMPTY, holdReads: [SKIP_READ] });
    expect(grown.ok).toBe(false);
    expect(text(grown)).toContain(`holdReads ${BOUNDARY} :: cinatra.skipConfirmation (new)`);
    const held = run({ ...EMPTY, holdReads: [SKIP_READ] }, { ...EMPTY, holdReads: [SKIP_READ] });
    expect(held.ok, text(held)).toBe(true);
  }, 120_000);
});

describe("the real tree", () => {
  it("the check passes over core's hold and every pinned agent (the test of record)", () => {
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.packsRead).toBeGreaterThan(0);
  }, 300_000);
});
