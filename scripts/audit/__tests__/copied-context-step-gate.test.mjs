// Tests for the copied context step check (cinatra#5941). Every case reads a
// made-up flow of a made-up pack (`@example-org/...`) with core's own marker
// reading (`readContextMarkers`, src/lib/artifacts/context-attestation.ts); one
// test runs the check over the real pinned tree (the test of record: this file
// runs in the root suite, so the recorded number is held there).
// red-first-expect: copied-context-step-gate

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { COUNT_KEY, GATE_REL, RECORD_REL, REPO_ROOT, loadProduct, runCheck } from "../copied-context-step-gate.mjs";
import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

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

const slotDecl = (slotId) => ({ slotId, acceptedArtifactExtensions: ["@example-org/brief-artifact"], selectionMode: "interactive", resolutionMode: "override" });

/** A root flow start -> middle... -> end that declares `slots`; `refs` holds the middle nodes. */
function flow(id, slots, middle = [], refs = {}) {
  const chain = [`${id}-start`, ...middle, `${id}-end`];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow", ...(slots.length ? { contextSlots: slots.map(slotDecl) } : {}) } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: `${id}-start` },
    nodes: chain.map((n) => ({ $component_ref: n })),
    $referenced_components: {
      [`${id}-start`]: { component_type: "StartNode", id: `${id}-start`, name: "Start", inputs: [] },
      [`${id}-end`]: { component_type: "EndNode", id: `${id}-end`, name: "End", outputs: [] },
      ...refs,
    },
  };
}

/** The hand-copied context sub-flow of one slot, in core's id grammar, owned by a marker FlowNode of `family`. */
function copiedContextStep(slotId, family = "author-placed") {
  const sub = `context-${slotId}-subflow`;
  const api = (kind, path) => ({ component_type: "ApiNode", id: `ctx-${slotId}-${kind}`, name: kind, url: `{{CINATRA_BASE_URL}}${path}`, http_method: "POST" });
  return {
    [`context_${slotId}`]: {
      component_type: "FlowNode",
      id: `context_${slotId}`,
      name: `context ${slotId}`,
      subflow: { $component_ref: sub },
      metadata: { cinatra: { purpose: `${family}-context-resolution-for-${slotId}` } },
    },
    [sub]: {
      ...flow(sub, [], [`ctx-${slotId}-resolve_context`, `ctx-${slotId}-finalize_interactive`], {
        [`ctx-${slotId}-resolve_context`]: api("resolve_context", "/api/context-resolve"),
        [`ctx-${slotId}-finalize_interactive`]: api("finalize_interactive", "/api/context-finalize"),
      }),
      metadata: {},
    },
  };
}

const withCopy = (slotId, family) => flow("f", [slotId], [`context_${slotId}`], copiedContextStep(slotId, family));

/**
 * A fixture root (or the given `root`): each pack committed in its own git
 * repository under extensions/example-org/<dir> and pinned to that commit in
 * the required lock; `record` is the recorded number.
 */
function makeRoot({ packs, record = 0, root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "copied-context-step-"));
  if (!root) roots.push(at);
  const pins = [];
  for (const [dir, oas] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version: "1.0.0", cinatra: { kind: "agent" } });
    writeFile(join(base, "cinatra", "oas.json"), oas);
    writeFile(join(base, "cinatra", "config.json"), { note: "not a flow", metadata: { cinatra: { purpose: "author-placed-context-resolution-for-x" } } });
    git(base, "init", "-q");
    git(base, "add", "-A");
    git(base, "commit", "-qm", "pin");
    pins.push({ packageName: name, resolvedSha: git(base, "rev-parse", "HEAD") });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: [] });
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(pins.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, RECORD_REL), { note: "fixture", [COUNT_KEY]: record });
  return at;
}

let product;
beforeAll(async () => {
  product = await loadProduct();
}, 120_000);

const check = (root, env = envWithoutBase()) => runCheck({ repoRoot: root, env, product });
const text = (r) => r.lines.join("\n");

describe("what counts as a copy", () => {
  it("a flow with a hand-copied context sub-flow counts; a flow that only declares its slots does not", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check(makeRoot({ packs: { "copy-agent": withCopy("brief"), "slim-agent": flow("f", ["brief"]) }, record: 1 }));
    expect(r.counts, text(r)).not.toBeNull();
    expect(r.found).toEqual([{ flow: "@example-org/copy-agent: cinatra/oas.json", markers: ["brief (author-placed)"] }]);
    expect(r.counts.flowsRead).toBe(2);
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain("@example-org/copy-agent: cinatra/oas.json: brief (author-placed)");
  }, 120_000);

  it("a stored flow that holds the loader-injected marker counts: the loader adds no second sub-flow for that slot", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check(makeRoot({ packs: { "stored-agent": withCopy("brief", "loader-injected") }, record: 1 }));
    expect(r.found, text(r)).toEqual([{ flow: "@example-org/stored-agent: cinatra/oas.json", markers: ["brief (loader-injected)"] }]);
    expect(r.ok).toBe(true);
  }, 120_000);

  it("a flow counts once, also when it inlines a child's copy below its root (a compiled orchestrator)", async () => {
    // red-first-expect: copied-context-step-gate
    const child = withCopy("idea");
    child.id = "child_flow";
    const oas = flow("f", ["brief"], ["context_brief", "child"], { ...copiedContextStep("brief"), child: { component_type: "FlowNode", id: "child", name: "child", subflow: { $component_ref: "child_flow" } }, child_flow: child });
    const r = await check(makeRoot({ packs: { "pipe-agent": oas }, record: 1 }));
    expect(r.found, text(r)).toEqual([{ flow: "@example-org/pipe-agent: cinatra/oas.json", markers: ["brief (author-placed)", "idea (author-placed)"] }]);
    expect(r.counts.found).toBe(1);
  }, 120_000);
});

describe("the recorded number", () => {
  it("with the record at zero, a pinned flow with a copy is refused and the message says what to do", async () => {
    // red-first-expect: copied-context-step-gate
    const r = await check(makeRoot({ packs: { "copy-agent": withCopy("brief") }, record: 0 }));
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("a pinned flow carries a context step of its own");
    expect(text(r)).toContain("Declare the context slot in metadata.cinatra.contextSlots");
    expect(text(r)).toContain("core's loader adds the context step");
    expect(text(r)).toContain("@example-org/copy-agent: cinatra/oas.json: brief (author-placed)");
  }, 120_000);

  it("more flows with a copy than recorded fail; fewer than recorded fail until the record is lowered", async () => {
    // red-first-expect: copied-context-step-gate
    const packs = { "a-agent": withCopy("brief"), "b-agent": withCopy("topic") };
    const more = await check(makeRoot({ packs, record: 1 }));
    expect(more.ok).toBe(false);
    expect(text(more)).toContain("2 pinned flow(s) carry a context step of their own; the record allows 1");
    const fewer = await check(makeRoot({ packs: { "a-agent": withCopy("brief") }, record: 2 }));
    expect(fewer.ok).toBe(false);
    expect(text(fewer)).toContain(`lower "${COUNT_KEY}" in ${RECORD_REL} to 1`);
  }, 120_000);

  it("the record holds a number, never a package name", async () => {
    // red-first-expect: copied-context-step-gate
    const at = makeRoot({ packs: { "a-agent": withCopy("brief") }, record: 1 });
    writeFile(join(at, RECORD_REL), { note: "fixture", [COUNT_KEY]: ["@example-org/a-agent"] });
    const r = await check(at);
    expect(r.ok).toBe(false);
    expect(text(r)).toContain("is not a readable record");
  }, 120_000);

  it("on a pull request's run, a number that grew against the base fails", async () => {
    // red-first-expect: copied-context-step-gate
    const base = { [RECORD_REL]: { note: "base", [COUNT_KEY]: 0 }, [GATE_REL]: "// base\n" };
    const { root, cleanup } = makeFloorRepo({ base, head: { [RECORD_REL]: { note: "head", [COUNT_KEY]: 1 } } });
    try {
      makeRoot({ packs: { "copy-agent": withCopy("brief") }, record: 1, root });
      const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${COUNT_KEY} (0 -> 1)`);
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe("the real tree", () => {
  it(
    "passes over the pinned extensions with its recorded number (and, on a pull request's run, holds it against the base)",
    async () => {
      // red-first-expect: copied-context-step-gate
      const r = await runCheck({ repoRoot: REPO_ROOT, env: process.env, product });
      console.log(r.lines.join("\n"));
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.flowsRead).toBeGreaterThan(0);
    },
    600_000,
  );
});
