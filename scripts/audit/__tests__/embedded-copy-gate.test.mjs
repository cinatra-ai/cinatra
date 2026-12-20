// Tests for the embedded copy check (cinatra#6403). Every case reads made-up
// packs (`@example-org/...`), each committed in its own git repository and
// pinned in a made-up lock. One test runs the check over the real pinned tree
// (the test of record: this file runs in the root suite, so the recorded list
// is held there).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../embedded-copy-gate.mjs");
  } catch (err) {
    expect.fail(`the embedded copy check does not load: ${err?.message ?? err}`);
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

const LIST = "scripts/audit/embedded-copy-gate.recorded.json";
const WRITER = "@example-org/note-writer-agent";
const PREFIX = "note-writer-agent__";

const modelStep = (id, prompt) => ({ component_type: "ApiNode", id, name: id, url: "{{CINATRA_BASE_URL}}/api/llm-bridge", http_method: "POST", data: { prompt } });

/** A flow start -> steps... -> end, its ids optionally prefixed. */
function flow(steps, { id = "f", prefix = "", metadata } = {}) {
  const p = (s) => `${prefix}${s}`;
  const chain = ["start", ...steps.map((s) => s.id), "end"];
  const rename = (s) => ({ ...s, id: p(s.id), name: p(s.name) });
  return {
    component_type: "Flow",
    id,
    name: id,
    ...(metadata ? { metadata } : {}),
    start_node: { $component_ref: p("start") },
    nodes: chain.map((n) => ({ $component_ref: p(n) })),
    control_flow_connections: chain.slice(1).map((to, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: { $component_ref: p(chain[i]) }, to_node: { $component_ref: p(to) } })),
    $referenced_components: {
      [p("start")]: rename({ component_type: "StartNode", id: "start", name: "start" }),
      [p("end")]: rename({ component_type: "EndNode", id: "end", name: "end" }),
      ...Object.fromEntries(steps.map((s) => [p(s.id), rename(s)])),
    },
  };
}

const WRITE = modelStep("write", "Write the note. Never invent a fact.");
const sourceFlow = (steps = [WRITE]) => flow(steps, { id: "note-writer-agent-flow" });

/** The embedding agent's flow: one FlowNode `writer` that runs `copy`. */
function embedding(copy) {
  const outer = flow([{ component_type: "FlowNode", id: "writer", name: "writer", subflow: { $component_ref: copy.id } }]);
  outer.$referenced_components[copy.id] = copy;
  return outer;
}

/** A copy of the writer's steps with its source record (`record` replaces or adds fields; `null` drops it). */
function copyOf(steps = [WRITE], record = {}) {
  const metadata = record === null ? undefined : { cinatra: { type: "flow", packageName: WRITER, packageVersion: "1.2.0", ...record } };
  return flow(steps, { id: "note-writer-agent-subflow", prefix: PREFIX, metadata });
}

const dependsOn = (name, kind = "agent") => ({ packageName: name, kind, edgeType: "runtime", requirement: "required" });
const writerPack = (oas = sourceFlow(), version = "1.2.0") => ({ version, cinatra: { kind: "agent" }, oas });
const outerPack = (oas, deps = [dependsOn(WRITER)]) => ({ version: "0.1.0", cinatra: { kind: "agent", dependencies: deps }, oas });

/**
 * A fixture root. `packs` maps a folder to `{ version, cinatra, oas? }`; each pack is committed in its own git
 * repository under extensions/example-org/<dir> and pinned in the dev lock (or the required lock, `required`).
 * `absent` packs are pinned and not checked out. `list` is the recorded list's `findings`.
 */
function makeRoot({ packs, list = [], absent = [], required = [], root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "embedded-copy-"));
  if (!root) roots.push(at);
  const pins = { dev: [], required: [] };
  for (const [dir, { version, cinatra, oas }] of Object.entries(packs)) {
    const name = `@example-org/${dir}`;
    const base = join(at, "extensions", "example-org", dir);
    writeFile(join(base, "package.json"), { name, version, cinatra });
    if (oas) writeFile(join(base, "cinatra", "oas.json"), oas);
    git(base, "init", "-q");
    git(base, "add", "package.json", ...(oas ? ["cinatra/oas.json"] : []));
    git(base, "commit", "-qm", "pin");
    const sha = git(base, "rev-parse", "HEAD");
    (required.includes(dir) ? pins.required : pins.dev).push({ packageName: name, resolvedSha: sha });
    if (absent.includes(dir)) rmSync(base, { recursive: true, force: true });
  }
  writeFile(join(at, "cinatra-required-extensions.lock.json"), { packages: pins.required });
  writeFile(join(at, "cinatra-dev-extensions.lock.json"), { packages: pins.dev });
  const all = [...pins.required, ...pins.dev];
  writeFile(join(at, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(all.map((p) => [p.packageName, "https://example.invalid/x.git"])) } });
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");
const COPY_AT = "@example-org/blog-agent: cinatra/oas.json note-writer-agent-subflow";
const root = (copy, extra = {}) => makeRoot({ packs: { "note-writer-agent": writerPack(), "blog-agent": outerPack(embedding(copy)) }, ...extra });

describe("an embedded copy equals its source agent's steps at the recorded version", () => {
  it("a copy equal to its source passes; its prefixed step ids are read as the source's", async () => {
    const r = await check(root(copyOf()));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.copiesCompared).toBe(1);
    expect(r.counts.stepsCompared).toBe(3);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a changed copy fails, naming the copy, the step and the place", async () => {
    const r = await check(root(copyOf([modelStep("write", "Write the note.")])));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`${COPY_AT} write /data/prompt`]);
    expect(text(r)).toContain(`+ ${COPY_AT} write /data/prompt — differs from ${WRITER} 1.2.0`);
  }, 120_000);

  it("a step on one side only fails as a whole step", async () => {
    const extra = await check(root(copyOf([WRITE, modelStep("polish", "Polish it.")])));
    expect(extra.ok).toBe(false);
    expect([...extra.found.keys()]).toEqual([`${COPY_AT} polish (whole step)`]);
    const missing = await check(root(copyOf([])));
    expect(missing.ok).toBe(false);
    expect([...missing.found.keys()]).toEqual([`${COPY_AT} write (whole step)`]);
  }, 120_000);
});

describe("declared differences", () => {
  const changed = [modelStep("write", "Write the note for the blog.")];

  it("a declared difference passes; the same difference undeclared fails", async () => {
    const declared = await check(root(copyOf(changed, { embeddedDifferences: [{ step: "write", path: "/data/prompt", reason: "The blog asks for a note in its own voice." }] })));
    expect(declared.ok, text(declared)).toBe(true);
    expect(declared.counts.declared).toBe(1);
    const undeclared = await check(root(copyOf(changed, { embeddedDifferences: [{ step: "write", path: "/data/url", reason: "Another place." }] })));
    expect(undeclared.ok).toBe(false);
    expect([...undeclared.found.keys()]).toEqual([`${COPY_AT} write /data/prompt`]);
    expect(text(undeclared)).toContain(`~ ${COPY_AT} write /data/url`);
  }, 120_000);

  it("a declared path covers its subtree, and the empty path covers the whole step", async () => {
    const subtree = await check(root(copyOf(changed, { embeddedDifferences: [{ step: "write", path: "/data", reason: "The blog asks for a note in its own voice." }] })));
    expect(subtree.ok, text(subtree)).toBe(true);
    const whole = await check(root(copyOf([], { embeddedDifferences: [{ step: "write", path: "", reason: "The blog writes the note itself." }] })));
    expect(whole.ok, text(whole)).toBe(true);
  }, 120_000);

  it("a declared difference without a reason, or without a pointer path, fails", async () => {
    const bare = await check(root(copyOf(changed, { embeddedDifferences: [{ step: "write", path: "/data/prompt", reason: " " }] })));
    expect(bare.ok).toBe(false);
    expect([...bare.found.keys()]).toEqual([`${COPY_AT} (declared differences)`]);
    expect(text(bare)).toContain("gives no reason");
    const noPointer = await check(root(copyOf(changed, { embeddedDifferences: [{ step: "write", path: "data.prompt", reason: "The blog voice." }] })));
    expect(text(noPointer)).toContain("has no JSON Pointer path");
  }, 120_000);

  it("a declaration that covers no difference is named and does not fail", async () => {
    const r = await check(root(copyOf([WRITE], { embeddedDifferences: [{ step: "write", path: "/data/prompt", reason: "Once the blog had its own voice." }] })));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`declared differences that cover no difference (not a failure; remove them):\n  ~ ${COPY_AT} write /data/prompt`);
  }, 120_000);
});

describe("the source record", () => {
  it("a recorded version other than the one core pins fails closed and the copy is not compared", async () => {
    const r = await check(root(copyOf([modelStep("write", "anything")], { packageVersion: "1.1.0" })));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`${COPY_AT} (version)`]);
    expect(text(r)).toContain(`the copy records ${WRITER} 1.1.0; core pins ${WRITER} at 1.2.0`);
    const none = await check(root(copyOf([WRITE], { packageVersion: undefined })));
    expect([...none.found.keys()]).toEqual([`${COPY_AT} (source record)`]);
    expect(text(none)).toContain("it records no packageVersion");
  }, 120_000);

  it("a source that is not a declared agent dependency, or that core does not pin, fails", async () => {
    const undeclared = await check(makeRoot({ packs: { "note-writer-agent": writerPack(), "blog-agent": outerPack(embedding(copyOf()), [dependsOn(WRITER, "connector")]) } }));
    expect(undeclared.ok).toBe(false);
    expect(text(undeclared)).toContain(`${COPY_AT} (source record) — the copy records ${WRITER}: @example-org/blog-agent declares no agent dependency on it`);
    const unpinned = await check(makeRoot({ packs: { "blog-agent": outerPack(embedding(copyOf())) } }));
    expect(unpinned.ok).toBe(false);
    expect(text(unpinned)).toContain("core's locks pin no such pack");
  }, 120_000);

  it("a nested flow without a source record is not read and is named on the run", async () => {
    const r = await check(root(copyOf([modelStep("write", "anything")], null)));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.copies).toBe(0);
    expect([...r.noRecord]).toEqual([`${COPY_AT} (no source record)`]);
    expect(text(r)).toContain(`? ${COPY_AT} (no source record)`);
  }, 120_000);
});

describe("the recorded list", () => {
  const ITEM = `${COPY_AT} write /data/prompt`;
  const entry = (item) => ({ item, issue: "cinatra#1", followUp: "Take the copy from the source again." });
  const changed = () => copyOf([modelStep("write", "Write the note.")]);

  it("a recorded finding passes and is printed with the recorded findings", async () => {
    const r = await check(root(changed(), { list: [entry(ITEM)] }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`= ${ITEM} — differs`);
  }, 120_000);

  it("a recorded item that is gone fails until it is removed; an entry without an issue or a follow-up fails", async () => {
    const gone = await check(root(copyOf(), { list: [entry(ITEM)] }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
    const bare = await check(root(changed(), { list: [{ item: ITEM, followUp: "x" }] }));
    expect(text(bare)).toContain("names no issue");
    const noFollowUp = await check(root(changed(), { list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(noFollowUp.ok).toBe(false);
    expect(text(noFollowUp)).toContain("names no follow-up");
  }, 120_000);

  it("a recorded flow without a source record stays until the record is added", async () => {
    const NO_RECORD = `${COPY_AT} (no source record)`;
    const held = await check(root(copyOf([WRITE], null), { list: [entry(NO_RECORD)] }));
    expect(held.ok, text(held)).toBe(true);
    expect(text(held)).toContain(`? ${NO_RECORD} (recorded)`);
    const added = await check(root(copyOf(), { list: [entry(NO_RECORD)] }));
    expect(added.ok).toBe(false);
    expect(text(added)).toContain(`  - ${NO_RECORD}`);
  }, 120_000);

  it("a source pinned only for development that is not checked out: the copy is not compared and its items are not judged; a missing required pack is a scanner error", async () => {
    const optional = await check(makeRoot({ packs: { "note-writer-agent": writerPack(), "blog-agent": outerPack(embedding(changed())) }, absent: ["note-writer-agent"], list: [entry(ITEM)] }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(text(optional)).toContain(`? ${COPY_AT} (its source ${WRITER} is not checked out)`);
    const missing = await check(makeRoot({ packs: { "note-writer-agent": writerPack(), "blog-agent": outerPack(embedding(copyOf())) }, absent: ["note-writer-agent"], required: ["note-writer-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const base = { [LIST]: { note: "base", findings: [] }, "scripts/audit/embedded-copy-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    const { root: at, cleanup } = makeFloorRepo({ base, head: { [LIST]: { note: "head", findings: [entry(ITEM)] } } });
    try {
      makeRoot({ packs: { "note-writer-agent": writerPack(), "blog-agent": outerPack(embedding(changed())) }, list: [entry(ITEM)], root: at });
      const r = await check(at, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${ITEM} (the base does not hold it)`);
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe("the comparison", () => {
  it("names the first place two values differ on each branch", async () => {
    const g = await gate();
    expect(g.differences({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2] })).toEqual([]);
    expect(g.differences({ a: 1, b: [1, 2], c: { d: "x" } }, { a: 2, b: [1, 2, 3], c: { d: "y" }, "e/f": 0 })).toEqual(["/a", "/b", "/c/d", "/e~1f"]);
    expect(g.differences({ a: { b: 1 } }, { a: "text" })).toEqual(["/a"]);
    expect(g.withoutPrefix({ "p__x": ["p__y", "a p__z"] }, "p__")).toEqual({ x: ["y", "a p__z"] });
    expect(g.stepPrefix("@example-org/note-writer-agent")).toBe("note-writer-agent__");
  });
});

describe("the real tree", () => {
  it(
    "every embedded copy with a source record in a pinned agent equals its source at the recorded version, or is recorded with its issue (and, on a pull request's run, the list is held against the base)",
    async () => {
      const g = await gate();
      const r = await g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env });
      const out = r.lines.join("\n");
      console.log(out);
      expect(r.ok, out).toBe(true);
      expect(r.counts.agentsRead, out).toBeGreaterThan(0);
      expect(r.counts.found, out).toBe(r.counts.recorded);
      if (r.notRead.length > 0) {
        // The required-only tree (the packs outside cinatra.extensions are pruned): every pack not read is pinned
        // only for development and is reported as not read.
        const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
        expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
        expect(out).toContain(`not read (not checked out, pinned only for development): ${r.notRead.join(", ")}`);
      }
    },
    600_000,
  );
});
