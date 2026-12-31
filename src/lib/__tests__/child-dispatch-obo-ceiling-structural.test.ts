/**
 * STRUCTURAL OBO-ceiling guard for child agent-run dispatch (epic W5 / #1035).
 *
 * The deleted release-workflow `agent_task` executor was the ONE dispatch path
 * that spawned a child agent run WITHOUT threading the parent run's persisted
 * OBO scope-ceiling chain (the un-ceilinged path, deferred in #1271 because the
 * engine was being deleted). This test proves nothing like it survives the
 * engine deletion — and, critically, that a NEW un-ceilinged dispatch path
 * cannot be added silently.
 *
 * It is REGISTRY-DRIVEN + ANCHORED IN THE CODE, not a hard-coded allow-list of the
 * three known sites:
 *
 *   1. It STATICALLY scans the whole product tree (src/ + packages/{*}/src,
 *      excluding tests/dist/node_modules) for EVERY `createAgentRun(` call site
 *      — createAgentRun is the single dispatch primitive; a partial-unique
 *      idempotency insert is its only inserter (asserted below), so every child
 *      run is minted here.
 *   2. Each call-site FILE must appear in DISPATCH_SITES with an explicit
 *      classification. A newly-added call site in an unlisted file FAILS the
 *      completeness assertion — forcing the author to classify it.
 *   3. Every site classified "child-dispatch" (spawns a child run under an
 *      active parent agent run) MUST name that run in its call (`startedByRunId`,
 *      `parentRunId`: the store reads its persisted chain) or pass
 *      `parentOboCeiling` when it knows no id. The store folds the chain onto the
 *      freshly-derived child anchor via the shared compose primitive and throws
 *      OboCeilingCompositionError on a provably-disjoint chain (fail-closed). A
 *      "child-dispatch" site with none of the three FAILS.
 *      Read from the syntax tree of the call: one of the three as a property or
 *      shorthand, with a value that is not a literal null or undefined. Not read:
 *      an input built outside the call (write the field in the call), which branch
 *      of a condition applies, what the value is when the program runs, and the
 *      `inputParams` of the new run, which say nothing about the run above.
 *   4. `db.insert(agentRuns)` may live ONLY in the store (the primitive), so no
 *      code can bypass createAgentRun to mint an un-ceilinged child run.
 *
 * A pure static test — no DB, no runtime. The behavioural proof that the ceiling
 * is SERVER-READ (never client input) + composed satisfy-all lives in
 * agent-run-obo-ceiling-composition.test.ts.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const ROOT = process.cwd();

// Roots scanned for createAgentRun call sites (product code only).
const SCAN_ROOTS = ["src", "packages"];

/**
 * The COMPLETE classification of every product-code createAgentRun call site,
 * keyed by repo-relative file path.
 *
 *  - "child-dispatch": spawns a child run UNDER an active parent agent run; the
 *    parent's persisted ceiling chain MUST be threaded (`parentOboCeiling`) so
 *    the child anchor is bounded by (composed with) the parent's authority.
 *  - "top-level": a user / session / registry / external-peer ENTRY run with no
 *    parent run to compose from — its OBO anchor is derived fresh at mint, not
 *    composed. These MUST NOT invent a parentOboCeiling.
 *
 * A file must be listed here to have a createAgentRun call at all (completeness
 * check below). `why` documents the classification for the next reader.
 */
const DISPATCH_SITES: Record<string, { role: "child-dispatch" | "top-level"; why: string }> = {
  "packages/agents/src/lifecycle-repair-dispatch-store.ts": {
    role: "child-dispatch",
    why:
      "cinatra#2047 D-1: the lifecycle repair DELIVERY mints a repair run under the " +
      "PRODUCING run — names that run, whose persisted oboCeiling the store reads.",
  },
  "src/lib/a2a-server.ts": {
    role: "child-dispatch",
    why:
      "A2A inbound execution under an OBO actor frame — cinatra#1940 P3 moved the literal " +
      "createAgentRun call from packages/a2a/src/agent-executor.ts (which cannot resolve an " +
      "authority itself) into this host-side injected createRunWithAuthority contract; " +
      "actorCtx.oboCeiling is still threaded, just one frame up (set on `input` before this " +
      "callback runs, re-affirmed explicitly in the call args here for the scanner).",
  },
  "packages/agents/src/mcp/agent-tools-registry.ts": {
    role: "child-dispatch",
    why: "agent-as-tool: an agent run invokes another agent — threads ctx.oboCeiling from the ALS trust anchor.",
  },
  "packages/agents/src/a2a-actions.ts": {
    role: "top-level",
    why: "external A2A entry from a peer — no parent run on this branch (documented at the call site).",
  },
  "packages/agents/src/actions.ts": {
    role: "top-level",
    why: "runFromRegistry server action — user-initiated, not chat/parent-bound.",
  },
  "packages/agents/src/mcp/handlers.ts": {
    role: "child-dispatch",
    why:
      "the agent_run MCP tool — a chat/API entry with no starter is top-level; a start from a verified " +
      "starter run names that run, whose persisted oboCeiling the store reads (cinatra#6285).",
  },
  // cinatra#2928 — the coordinator's launch entry and the surfaces that reach it.
  // `packages/agents/src/trigger-service.ts` was classified here until
  // cinatra#2972: its only launch was Run now's recurring copy, and plan (A)
  // §7.2 as amended 2026-08-25 withdrew that control and its whole action path.
  // The module launches nothing now, so the row is removed rather than left
  // classifying a call site the scanner can no longer find.
  "packages/agents/src/lifecycle-coordinator.ts": {
    role: "top-level",
    why:
      "the coordinator's launch entry — the ONE creator. It composes whatever ceiling its caller threaded; it never invents one, which is what makes every classification below still the caller's own.",
  },
  "packages/agents/src/run-actions.ts": {
    role: "top-level",
    why: "the run page's three run-starts — a person pressing Run, with no parent run to compose from.",
  },
  "packages/agents/src/trigger-schedule-proposal-service.ts": {
    role: "top-level",
    why: "Confirm on a schedule stated in a conversation — a person's own run, no parent.",
  },
  "packages/agents/src/trigger-release-job.ts": {
    role: "top-level",
    why: "a recurring schedule's tick — a fresh copy of a top-level run, not a child of it.",
  },
};

/** Recursively collect product .ts/.tsx files under a root (no tests/dist/node_modules). */
function collectFiles(dir: string, out: string[] = []): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === "__tests__") continue;
      collectFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|spec)\.(ts|tsx)$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

type Site = { file: string; says: string[] };

const CREATORS = new Set(["createAgentRunForLaunchFrame", "createAgentRun", "launchAgentRun"]);
const RUN_ABOVE = new Set(["startedByRunId", "parentRunId", "parentOboCeiling"]);

/** The fields of the call that say the run above or its place; a literal null or undefined says none. */
function fieldsOfRunAbove(node: ts.Node): string[] {
  if (ts.isShorthandPropertyAssignment(node)) return RUN_ABOVE.has(node.name.text) ? [node.name.text] : [];
  if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
    const value = node.initializer;
    if (RUN_ABOVE.has(node.name.text)) {
      const none = value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === "undefined");
      return none ? [] : [node.name.text];
    }
    // What the new run is given to work with says nothing about the run above it.
    if (node.name.text === "inputParams") return [];
  }
  const found: string[] = [];
  ts.forEachChild(node, (child) => void found.push(...fieldsOfRunAbove(child)));
  return found;
}

/** The run-creation calls of one file, read from its syntax tree: a comment, a definition or an import is none. */
function callSitesIn(file: string, src: string): Site[] {
  const sites: Site[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      if (CREATORS.has(name)) sites.push({ file, says: node.arguments.flatMap(fieldsOfRunAbove) });
    }
    ts.forEachChild(node, visit);
  };
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  visit(ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, kind));
  return sites;
}

/**
 * Every RUN-CREATION call site (not the definition/import) in the product tree.
 *
 * THREE NAMES: the coordinator's `launchAgentRun`, the store's `createAgentRun`
 * and the launch-frame wrapper `createAgentRunForLaunchFrame` the agent_run
 * tool calls (cinatra#6285). Two names since cinatra#2928. Every producer now creates through the
 * coordinator's `launchAgentRun`, which is the one caller of `createAgentRun`
 * left — so scanning only the old name would find the coordinator and NOTHING
 * ELSE, and this guard would go quietly vacuous over exactly the dispatch paths
 * it exists to classify. The invariant is unchanged: a call that spawns a run
 * UNDER a parent run threads the parent's persisted ceiling, whichever entry it
 * goes through.
 */
function findCreateAgentRunCallSites(): Site[] {
  return SCAN_ROOTS.flatMap((r) => collectFiles(join(ROOT, r))).flatMap((abs) => {
    const src = readFileSync(abs, "utf8");
    // Parsing the whole tree is slow; a file that names no creator has no call.
    return [...CREATORS].some((name) => src.includes(name)) ? callSitesIn(abs.slice(ROOT.length + 1), src) : [];
  });
}

describe("child-dispatch OBO-ceiling structural guard (#1035)", () => {
  const sites = findCreateAgentRunCallSites();

  it("scanned a non-empty set of run-creation call sites (scanner sanity)", () => {
    // Guards against the walker false-greening on an empty tree.
    expect(sites.length).toBeGreaterThanOrEqual(3);
    // A child-dispatch road is reached (an agent run invoking another agent).
    expect(sites.some((s) => s.file === "packages/agents/src/mcp/agent-tools-registry.ts")).toBe(true);
    // …and so is the one creator every producer now goes through, which is what
    // stops this scanner from measuring a name nothing calls any more.
    expect(
      sites.some((s) => s.file === "packages/agents/src/lifecycle-coordinator.ts"),
    ).toBe(true);
    // …and the agent_run tool's launch through the launch-frame wrapper, so its
    // parentOboCeiling is inspected like every other child dispatch.
    expect(
      sites.filter((s) => s.file === "packages/agents/src/mcp/handlers.ts").length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("every createAgentRun call site is CLASSIFIED (a new dispatch path fails closed)", () => {
    const unclassified = [...new Set(sites.map((s) => s.file))].filter((f) => !(f in DISPATCH_SITES));
    expect(
      unclassified,
      `NEW createAgentRun call site(s) not in DISPATCH_SITES — classify each as "child-dispatch" ` +
        `(and thread parentOboCeiling) or "top-level":\n  ${unclassified.join("\n  ")}`,
    ).toEqual([]);
  });

  it("every CHILD-DISPATCH call site threads the parent OBO ceiling (no un-ceilinged child path survives)", () => {
    const offenders: string[] = [];
    for (const s of sites) {
      const entry = DISPATCH_SITES[s.file];
      if (!entry || entry.role !== "child-dispatch") continue;
      if (s.says.length === 0) offenders.push(s.file);
    }
    expect(
      offenders,
      `child-dispatch createAgentRun call(s) that name no run above and pass no parentOboCeiling (the un-ceilinged path #1035 forbids):\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });

  it.each([
    ["launchAgentRun({ create: { kind: 'full', input: { id, startedByRunId: above } } })", ["startedByRunId"]],
    ["createAgentRun({ id, parentRunId }, authority)", ["parentRunId"]],
    ["store.createAgentRun({ id, parentRunId: segment ?? producer.runId }, authority)", ["parentRunId"]],
    ["createAgentRun({ id, parentOboCeiling: ctx?.oboCeiling ?? null }, authority)", ["parentOboCeiling"]],
    ["createAgentRunForLaunchFrame({ id, ...(above ? { startedByRunId: above } : { startedByRunId: null }) })", ["startedByRunId"]],
    ["createAgentRun({ id }, authority)", []],
    ["createAgentRun({ id, parentRunId: undefined }, authority)", []],
    ["createAgentRun({ id, inputParams: { parentRunId: above } }, authority)", []],
    ["createAgentRun({ id, startedByRunId: null, parentRunId: null, parentOboCeiling: undefined }, authority)", []],
    ["createAgentRun({ id /* parentOboCeiling: chain */, note: 'parentRunId: above' }, authority)", []],
  ])("reads what a call says about the run above: %s", (call, says) => {
    expect(callSitesIn("fixture.ts", `await ${call};`)).toEqual([{ file: "fixture.ts", says }]);
  });

  it("a repair names the run above by its id and hands over no place beside it (#7659)", () => {
    const repair = "packages/agents/src/lifecycle-repair-dispatch-store.ts";
    expect(sites.filter((s) => s.file === repair)).toEqual([{ file: repair, says: ["parentRunId"] }]);
  });

  it("a definition, an import and a comment are no call", () => {
    const src = "import { createAgentRun } from './store';\n// createAgentRun({})\nasync function launchAgentRun(input: object) {}";
    expect(callSitesIn("fixture.ts", src)).toEqual([]);
  });

  it("createAgentRun is the ONLY inserter of agent_runs rows (no bypass of the ceiling primitive)", () => {
    const files = SCAN_ROOTS.flatMap((r) => collectFiles(join(ROOT, r)));
    const INSERT = /\.insert\s*\(\s*agentRuns\b/;
    const inserters = files
      .filter((abs) => INSERT.test(readFileSync(abs, "utf8")))
      .map((abs) => abs.slice(ROOT.length + 1));
    // The store is the sole primitive; every insert (createAgentRun +
    // createAgentRunPendingInput) lives there and derives/threads the ceiling.
    expect(inserters).toEqual(["packages/agents/src/store.ts"]);
  });

  it("the deleted un-ceilinged workflow executor is gone (no workflow-*executor dispatch file survives)", () => {
    const files = SCAN_ROOTS.flatMap((r) => collectFiles(join(ROOT, r)));
    const survivors = files
      .map((abs) => abs.slice(ROOT.length + 1))
      .filter((rel) => /workflow.*executor\.tsx?$/.test(rel));
    expect(survivors).toEqual([]);
  });
});
