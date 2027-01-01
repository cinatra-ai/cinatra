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

import { HOLD_FILES, RECORDED_REL, REPO_ROOT, holdReadsOf, recordedGrowth, runCheck } from "../agent-confirmation-switch-gate.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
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

/**
 * Commit each made-up pack in its own git repository under extensions/example-org/<dir>, pinned in the required lock.
 * `devOnly` names packs pinned only for development (the dev lock and `cinatra.devExtensions`) that are not checked out.
 */
function addPacks(at, packs, devOnly = []) {
  const pins = [];
  for (const [dir, { oas = flow(), manifest = {}, name = `@example-org/${dir}` }] of Object.entries(packs)) {
    const base = join(at, "extensions", ...name.slice(1).split("/"));
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent", ...manifest } });
    writeFile(join(base, "cinatra", "oas.json"), oas);
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    pins.push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  const devPins = devOnly.map((dir) => ({ packageName: `@example-org/${dir}`, resolvedSha: "a".repeat(40) }));
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: devPins });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries([...pins, ...devPins].map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
}

function makeRoot({ packs = { "plain-agent": {} }, devOnly = [], ...files } = {}) {
  const at = mkdtempSync(join(tmpdir(), "agent-confirmation-switch-"));
  roots.push(at);
  for (const [rel, value] of Object.entries(treeFiles(files))) writeFile(join(at, rel), value);
  addPacks(at, packs, devOnly);
  return at;
}

const check = ({ requiredOnly, ...opts } = {}) => runCheck({ repoRoot: makeRoot(opts), env: envWithoutBase(), requiredOnly });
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

  it("finds a key read through a variable that holds the block behind `&&`, and a key named `cinatra` off a block", () => {
    // red-first-expect: agent-confirmation-switch-gate
    expect(reads("const block = comp.metadata && comp.metadata.cinatra; const a = block.skipConfirmation;")).toEqual(["cinatra.skipConfirmation"]);
    expect(reads("const inner = comp.metadata.cinatra.cinatra;")).toEqual(["cinatra.cinatra"]);
    expect(reads("const c = comp.metadata.cinatra; const inner = c.cinatra;")).toEqual(["cinatra.cinatra"]);
  });

  it("the left side of `&&` makes no alias: a variable that holds a field's value is not the template or the block", () => {
    // red-first-expect: agent-confirmation-switch-gate
    expect(reads("const n = template && template.name; n.trim();")).toEqual([]);
    expect(reads("const rows = template && template.publishRows; const k = rows.length;")).toEqual(["template.publishRows"]);
    expect(reads("const p = comp.metadata.cinatra && comp.metadata.cinatra.publishes; const k = p.length;")).toEqual(["cinatra.publishes"]);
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
    // red-first-expect: agent-confirmation-switch-gate
    expect(reads("const pending = readAgentTemplateById(id); const t = await pending.catch(() => null); const n = t?.name;")).toEqual([]);
    expect(reads("const pending = readAgentTemplateById(id); pending.then(() => 1).finally(() => 2);")).toEqual([]);
    // Awaited, the variable holds the template: its fields are reads.
    expect(reads("const pending = readAgentTemplateById(id); const t = await pending; const r = t.publishRows;")).toEqual(["template.publishRows"]);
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
    const files = (recorded, hold = { [BOUNDARY]: READS_SKIP }) => treeFiles({ hold, recorded });
    const run = (base, head, headHold) => {
      const f = makeFloorRepo({ base: { ...files(base), "scripts/audit/agent-confirmation-switch-gate.mjs": "// the check\n" }, head: files(head, headHold) });
      roots.push(f.root);
      addPacks(f.root, { "plain-agent": {} });
      return runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    };
    const grown = run(EMPTY, { ...EMPTY, holdReads: [SKIP_READ] });
    expect(grown.ok).toBe(false);
    expect(text(grown)).toContain(`holdReads ${BOUNDARY} :: cinatra.skipConfirmation -> skipConfirmation (new)`);
    const held = run({ ...EMPTY, holdReads: [SKIP_READ] }, { ...EMPTY, holdReads: [SKIP_READ] });
    expect(held.ok, text(held)).toBe(true);
    // The read leaves core's hold and its entry leaves the list: a shrink passes.
    const removed = run({ ...EMPTY, holdReads: [SKIP_READ] }, EMPTY, {});
    expect(removed.ok, text(removed)).toBe(true);
  }, 120_000);
});

describe("a recorded read keeps its meaning", () => {
  const ROWS_READ = { file: CARD, read: "template.publishRows", key: "publishRows", issue: "cinatra#2" };
  const ROWS_AGENT = { pack: "@example-org/rows-agent", file: "cinatra/oas.json", key: "publishRows", issue: "cinatra#2" };
  const READS_ROWS = "const t = await readAgentTemplateById(id); export const rows = t?.publishRows;\n";

  it("a changed key of a recorded read is a removal plus a new entry against the base", () => {
    // red-first-expect: agent-confirmation-switch-gate
    expect(recordedGrowth({ ...EMPTY, holdReads: [ROWS_READ] }, { ...EMPTY, holdReads: [{ ...ROWS_READ, key: "renamedRows" }] })).toEqual([
      `holdReads ${CARD} :: template.publishRows -> renamedRows (new)`,
    ]);
  });

  it("remapping the read and dropping the agent's entry fails: the agent still declares the field the hold reads", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const files = (recorded) => treeFiles({ hold: { [CARD]: READS_ROWS }, recorded });
    const f = makeFloorRepo({
      base: { ...files({ ...EMPTY, holdReads: [ROWS_READ], agents: [ROWS_AGENT] }), "scripts/audit/agent-confirmation-switch-gate.mjs": "// the check\n" },
      head: files({ ...EMPTY, holdReads: [{ ...ROWS_READ, key: "renamedRows" }] }),
    });
    roots.push(f.root);
    addPacks(f.root, { "rows-agent": { oas: flow({ publishRows: [{ label: "To", input: "to" }] }) } });
    const r = runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain(`holdReads ${CARD} :: template.publishRows -> renamedRows (new)`);
    expect(text(r)).toContain("+ @example-org/rows-agent :: cinatra/oas.json :: publishRows");
  }, 120_000);

  it("a cinatra read must stand for its own key, and a read is recorded once", () => {
    const wrongKey = check({ recorded: { ...EMPTY, holdReads: [{ ...SKIP_READ, key: "other" }] } });
    expect(text(wrongKey)).toContain('reads cinatra.skipConfirmation, so its key is "skipConfirmation"');
    const twice = check({ recorded: { ...EMPTY, holdReads: [{ file: CARD, read: "template.x", key: "x", issue: "cinatra#1" }, { file: CARD, read: "template.x", key: "y", issue: "cinatra#1" }] } });
    expect(text(twice)).toContain(`records ${CARD} :: template.x a second time`);
  }, 120_000);
});

describe("the one admission after the check landed (cinatra#7458)", () => {
  // Written out here, not read from the check: the test states which single entry may be new.
  const WP = { pack: "@cinatra-ai/wordpress-agent", file: "cinatra/oas.json", key: "publishes", issue: "cinatra#6472" };
  const OTHER = { ...WP, pack: "@example-org/pub-agent" };
  const PUB_READ = { file: ACTIONS, read: "template.publishingSteps", key: "publishes", issue: "cinatra#2" };
  const HOLD = { [ACTIONS]: "const t = await readAgentTemplateById(id); export const n = t?.publishingSteps?.length;\n" };
  const WP_PACK = (oas) => ({ "wordpress-agent": { name: WP.pack, oas } });

  /** A pull request whose base holds the read and no agent, and whose head lists `agents` over the pinned `packs`. */
  function againstBase(agents, packs) {
    const files = (list) => treeFiles({ hold: HOLD, recorded: { ...EMPTY, holdReads: [PUB_READ], agents: list } });
    const f = makeFloorRepo({ base: { ...files([]), "scripts/audit/agent-confirmation-switch-gate.mjs": "// the check\n" }, head: files(agents) });
    roots.push(f.root);
    addPacks(f.root, packs);
    return runCheck({ repoRoot: f.root, env: { ...envWithoutBase(), ...PULL_REQUEST_RUN } });
  }

  it("the admitted entry passes against a base that does not hold it, and only with its record", () => {
    const listed = againstBase([WP], WP_PACK(flow({ publishes: true })));
    expect(listed.ok, text(listed)).toBe(true);
    const unlisted = againstBase([], WP_PACK(flow({ publishes: true })));
    expect(unlisted.ok).toBe(false);
    expect(text(unlisted)).toContain(`+ ${WP.pack} :: cinatra/oas.json :: publishes`);
    // The declaration goes: the record has to go.
    const stale = againstBase([WP], WP_PACK(flow()));
    expect(stale.ok).toBe(false);
    expect(text(stale)).toContain(`- ${WP.pack} :: cinatra/oas.json :: publishes`);
  }, 120_000);

  it("every other new entry still fails against the base, a second agent with the same key too", () => {
    const grown = (entry) => recordedGrowth(EMPTY, { ...EMPTY, agents: [entry] });
    const named = (e) => [`agents ${e.pack} :: ${e.file} :: ${e.key} (new)`];
    expect(grown(WP)).toEqual([]);
    for (const other of [OTHER, { ...WP, file: "cinatra/other.json" }, { ...WP, key: "publishRows" }]) expect(grown(other)).toEqual(named(other));
    expect(grown({ ...WP, issue: "cinatra#1" })).toEqual(named(WP));
    const second = againstBase([OTHER, WP], { ...WP_PACK(flow({ publishes: true })), "pub-agent": { oas: flow({ publishes: true }) } });
    expect(second.ok).toBe(false);
    expect(text(second)).toContain(`agents ${OTHER.pack} :: cinatra/oas.json :: publishes (new)`);
    expect(text(second)).not.toContain(`agents ${WP.pack} :: cinatra/oas.json :: publishes (new)`);
  }, 120_000);
});

describe("every pinned pack is read", () => {
  it("a pack pinned only for development that is not checked out fails, by name", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const r = check({ devOnly: ["absent-agent"] });
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("a pinned pack is not checked out");
    expect(text(r)).toContain("! @example-org/absent-agent");
  }, 120_000);

  it("in the tree pruned to the required extensions it is named as not read", () => {
    const r = check({ devOnly: ["absent-agent"], requiredOnly: true });
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("not read (the tree holds only the required extensions; pinned only for development): @example-org/absent-agent.");
  }, 120_000);

  it("in that tree a recorded entry of a pack that is not in the tree is neither gone nor present; in the full tree the pack fails", () => {
    // red-first-expect: agent-confirmation-switch-gate
    const recorded = { ...EMPTY, holdReads: [SKIP_READ], agents: [{ pack: "@example-org/absent-agent", file: "cinatra/oas.json", key: "skipConfirmation", issue: "cinatra#1" }] };
    const pruned = check({ hold: { [BOUNDARY]: READS_SKIP }, recorded, devOnly: ["absent-agent"], requiredOnly: true });
    expect(pruned.ok, text(pruned)).toBe(true);
    expect(text(pruned)).not.toContain("no longer declares the key");
    const full = check({ hold: { [BOUNDARY]: READS_SKIP }, recorded, devOnly: ["absent-agent"] });
    expect(full.ok).toBe(false);
    expect(text(full)).toContain("! @example-org/absent-agent");
    expect(text(full)).toContain("- @example-org/absent-agent :: cinatra/oas.json :: skipConfirmation");
  }, 120_000);
});

describe("the real tree", () => {
  it("the check passes over core's hold and every pinned agent (the test of record)", () => {
    // In the tree pruned to the required extensions, the packs pinned only for development are removed on purpose.
    const requiredOnly = requiredOnlyTree();
    const r = runCheck({ repoRoot: REPO_ROOT, env: process.env, requiredOnly });
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.packsRead).toBeGreaterThan(0);
    if (!requiredOnly) expect(r.counts.packsRead, text(r)).toBe(r.counts.pinned);
  }, 300_000);
});
