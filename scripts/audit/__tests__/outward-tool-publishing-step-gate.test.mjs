// Tests for the outward tool publishing step check (cinatra#6422). Every case
// reads made-up packs (`@example-org/...`), each committed in its own git
// repository and pinned in a made-up lock, against a made-up core: a boundary
// module whose outward set is written by the test. The flows are read with the
// run's own readers. One test runs the check over the real pinned tree (the
// test of record: this file runs in the root suite, so the recorded list is
// held there).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { envWithoutBase, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

async function gate() {
  try {
    return await import("../outward-tool-publishing-step-gate.mjs");
  } catch (err) {
    expect.fail(`the outward tool publishing step check does not load: ${err?.message ?? err}`);
  }
}

let product;
async function check(root, env = envWithoutBase()) {
  const g = await gate();
  product ??= await g.loadProduct();
  return g.runCheck({ repoRoot: root, env, product });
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

const MODEL_BRIDGE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const LIST = "scripts/audit/outward-tool-publishing-step-gate.recorded.json";
const OUTWARD = "example_post_send";

/** A model step that declares `tools`, with `cinatra` added to its metadata. */
const modelStep = (id, tools, cinatra = {}) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data: { toolbox_ids: ["cinatra-mcp"] }, metadata: { cinatra: { tools, ...cinatra } } });
/** A passthrough step that calls `tool`. */
const passStep = (id, tool, cinatra) => ({ component_type: "ApiNode", id, name: id, url: PASSTHROUGH, http_method: "POST", data: { tool, input: {} }, ...(cinatra ? { metadata: { cinatra } } : {}) });
/** A pack's own input step (a confirm step). */
const inputStep = (id) => ({ component_type: "InputMessageNode", id, name: id, message: "Send now?", outputs: [{ title: "answer", type: "string" }] });

/** A flow start -> steps... -> end. */
function flow(steps, id = "f") {
  const chain = ["start", ...steps.map((s) => s.id), "end"];
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id,
    name: id,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: chain.map((n) => ({ $component_ref: n })),
    control_flow_connections: chain.slice(1).map((to, i) => ({ component_type: "ControlFlowEdge", name: `e${i}`, from_node: { $component_ref: chain[i] }, to_node: { $component_ref: to } })),
    data_flow_connections: [],
    $referenced_components: {
      start: { component_type: "StartNode", id: "start", name: "Start" },
      end: { component_type: "EndNode", id: "end", name: "End" },
      ...Object.fromEntries(steps.map((s) => [s.id, s])),
    },
  };
}

/** A flow whose one top-level FlowNode `child` (with `cinatra` on its metadata) runs a subflow of `steps`. */
function nestedFlow(steps, cinatra) {
  const inner = flow(steps, "inner_flow");
  const outer = flow([{ component_type: "FlowNode", id: "child", name: "child", subflow: { $component_ref: "inner_flow" }, ...(cinatra ? { metadata: { cinatra } } : {}) }]);
  outer.$referenced_components.inner_flow = inner;
  return outer;
}

const agent = (oas) => ({ cinatra: { kind: "agent" }, oas });

/** Core's boundary module with the outward set `names`, written in the form the reader reads. */
const boundaryModule = (names) =>
  `import "server-only";\n\nexport const OUTWARD_EFFECT_TOOL_NAMES: ReadonlySet<string> = new Set([\n${names.map((n) => `  // a comment\n  "${n}",`).join("\n")}\n]);\n`;

/**
 * A fixture root. `packs` maps a folder to `{ cinatra, oas? }`; each pack is committed in its own git repository
 * under extensions/example-org/<dir> and pinned in the dev lock (or the required lock, `required`). `absent` packs
 * are pinned and not checked out. Core: a boundary module whose outward set is `outward` (or the text `boundary`).
 * `list` is the recorded list's `findings`.
 */
function makeRoot({ packs, list = [], absent = [], required = [], outward = [OUTWARD], boundary, root }) {
  const at = root ?? mkdtempSync(join(tmpdir(), "outward-tool-publishing-step-"));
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
  writeFile(join(at, "scripts/audit/lib/outward-effect-tool-names.mjs"), boundary ?? boundaryModule(outward));
  writeFile(join(at, LIST), { note: "fixture", findings: list });
  return at;
}

const text = (r) => r.lines.join("\n");

describe("a step that names an outward tool and is not a publishing step fails, naming the agent, the step and the tool", () => {
  it("a model step", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD])])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json send ${OUTWARD}`]);
    expect(text(r)).toContain(`+ @example-org/post-agent: cinatra/oas.json send ${OUTWARD} — model step names an outward tool: it is not a publishing step (it declares no metadata.cinatra.publishes: true)`);
  }, 120_000);

  it("a passthrough step", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([passStep("send", OUTWARD)])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json send ${OUTWARD}`]);
    expect(text(r)).toContain("passthrough step names an outward tool");
  }, 120_000);

  it("a step behind the pack's own confirm step: an input step is not the publish card", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([inputStep("confirm"), modelStep("send", [OUTWARD])])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json send ${OUTWARD}`]);
  }, 120_000);

  it("a step nested under a top-level node that does not publish, and the line names that node", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD])])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json inner_send ${OUTWARD}`]);
    expect(text(r)).toContain('its top-level node "child" declares no metadata.cinatra.publishes: true');
  }, 120_000);

  it("a nested step that declares publishes: true itself is not covered: the publish card stands only in front of a top-level node", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD], { publishes: true })])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json inner_send ${OUTWARD}`]);
  }, 120_000);
});

describe("a model step without a tool list names the outward tools of its written prompt (cinatra#7458)", () => {
  /** A model step with no tool list, written with `data`. */
  const unlisted = (id, data, cinatra) => ({ component_type: "ApiNode", id, name: id, url: MODEL_BRIDGE, http_method: "POST", data, ...(cinatra ? { metadata: { cinatra } } : {}) });
  // The shape of a write step that gets the whole toolbox: its prompt tells the model which tool writes.
  const WRITE_PROMPT = `You edit the post. The update goes through \`${OUTWARD}\`.\nReturn JSON.`;
  const line = (id) => `@example-org/post-agent: cinatra/oas.json ${id} ${OUTWARD}`;

  it("in its system or its user text: a finding while it is no publishing step, and none once it is", async () => {
    const steps = (cinatra) => [
      unlisted("by_system", { system: WRITE_PROMPT, user: "{{ instructions }}" }, cinatra),
      unlisted("by_user", { user: `Call ${OUTWARD}, then stop.` }, cinatra),
    ];
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow(steps())) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()].sort()).toEqual([line("by_system"), line("by_user")]);
    expect(text(r)).toContain(`+ ${line("by_system")} — model step without a tool list names an outward tool in its prompt: it is not a publishing step`);
    const publishing = await check(makeRoot({ packs: { "post-agent": agent(flow(steps({ publishes: true }))) } }));
    expect(publishing.ok, text(publishing)).toBe(true);
    expect(publishing.counts.outwardSteps).toBe(2);
  }, 120_000);

  it("only the exact name counts, only in the prompt, and a step with a tool list is judged by its list", async () => {
    const steps = [
      unlisted("exact", { system: `Use ${OUTWARD}.` }),
      unlisted("beside_a_sign", { system: `Call ${OUTWARD}\u2469.` }),
      unlisted("longer_name", { system: `Never mind ${OUTWARD}_status and my_${OUTWARD} here.` }),
      unlisted("wider_name", { system: `Read ${OUTWARD}\uFF12 and \u00E9${OUTWARD} here.` }),
      unlisted("no_name", { system: "Send the post to the site." }),
      unlisted("name_elsewhere", { system: "Read the post.", toolbox_ids: [OUTWARD] }),
      modelStep("listed", ["example_post_read"]),
    ];
    steps.at(-1).data.system = `Do not call ${OUTWARD}.`;
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow(steps)) } }));
    // A circled number is a numeric sign, no letter and no digit, so the name beside it is the whole name.
    expect([...r.found.keys()].sort()).toEqual([line("beside_a_sign"), line("exact")]);
    expect(r.counts.outwardSteps).toBe(2);
  }, 120_000);
});

describe("a publishing step, or a step under one, passes", () => {
  it("the same step declared publishing passes, as a model step and as a passthrough step", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true }), passStep("post", OUTWARD, { publishes: true })])) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(2);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a step under a publishing top-level node passes", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD])], { publishes: true })) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(1);
  }, 120_000);

  it("a step that names only tools outside core's outward set is not judged", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("plan", ["example_lookup"]), passStep("save", "example_write", { publishes: false, riskClass: "read_only" })])) } }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.toolsNamed).toBe(2);
    expect(r.counts.outwardSteps).toBe(0);
  }, 120_000);
});

describe("a step that files a drafted agent's proposal after a person's answer needs no publish card (cinatra#6472)", () => {
  const FILING = "agent_creation_request_propose";
  const SEND = { filesAfterAnswer: { decision: "send" } };
  const found = async (steps) => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(Array.isArray(steps) ? flow(steps) : steps) }, outward: [OUTWARD, FILING] }));
    expect(r.counts.outwardSteps, text(r)).toBe(1);
    expect(r.ok).toBe(r.found.size === 0);
    return [...r.found.keys()];
  };
  const line = (id, tool = FILING) => `@example-org/post-agent: cinatra/oas.json ${id} ${tool}`;

  it("a passthrough step with a valid declaration passes, also in a nested flow", async () => {
    expect(await found([passStep("file", FILING, SEND)])).toEqual([]);
    expect(await found(nestedFlow([passStep("file", FILING, SEND)]))).toEqual([]);
  }, 120_000);

  it.each([
    ["no declaration", undefined],
    ["two fields", { decision: "send", other: "yes" }],
    ["no field", {}],
    ["an empty value", { decision: "" }],
    ["a value that is no text", { decision: true }],
    ["a text in place of the field", "send"],
  ])("the same step fails with %s", async (_what, filesAfterAnswer) => {
    expect(await found([passStep("file", FILING, filesAfterAnswer === undefined ? {} : { filesAfterAnswer })])).toEqual([line("file")]);
  }, 120_000);

  it("the same declaration fails on another outward tool and on a model step", async () => {
    expect(await found([passStep("send", OUTWARD, SEND)])).toEqual([line("send", OUTWARD)]);
    expect(await found([modelStep("file", [FILING], SEND)])).toEqual([line("file")]);
  }, 120_000);

  it("a valid declaration does not cover publishes: false, riskClass read_only or optional", async () => {
    for (const cinatra of [{ publishes: false }, { riskClass: "read_only" }, { optional: true }]) {
      expect(await found([passStep("file", FILING, { ...SEND, ...cinatra })])).toEqual([line("file")]);
    }
  }, 120_000);
});

describe("the pack's own word cannot take an outward step off the road", () => {
  it("publishes: false on the step fails, also under a publishing top-level node", async () => {
    const top = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: false })])) } }));
    expect(top.ok).toBe(false);
    expect(text(top)).toContain("it declares metadata.cinatra.publishes: false");
    const nested = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD], { publishes: false })], { publishes: true })) } }));
    expect(nested.ok).toBe(false);
    expect([...nested.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json inner_send ${OUTWARD}`]);
    expect(text(nested)).toContain("model step names an outward tool: it declares metadata.cinatra.publishes: false");
  }, 120_000);

  it("riskClass read_only on the step fails, also when the step publishes", async () => {
    const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true, riskClass: "read_only" })])) } }));
    expect(r.ok).toBe(false);
    expect([...r.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json send ${OUTWARD}`]);
    expect(text(r)).toContain('it declares metadata.cinatra.riskClass "read_only"');
    const pass = await check(makeRoot({ packs: { "post-agent": agent(flow([passStep("send", OUTWARD, { publishes: true, riskClass: "read_only" })])) } }));
    expect(pass.ok).toBe(false);
  }, 120_000);
});

describe("a step declared optional cannot name an outward tool (cinatra#6415): the compile refuses it, and so does the publish road", () => {
  const OPTIONAL = { tolerates: ["could_not_run"], defaults: {} };
  const ITEM = `@example-org/post-agent: cinatra/oas.json send ${OUTWARD}`;

  it("the step itself declares optional: a finding even when it publishes, a model step and a passthrough step", async () => {
    const model = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true, optional: OPTIONAL })])) } }));
    expect(model.ok).toBe(false);
    expect([...model.found.keys()]).toEqual([ITEM]);
    expect(text(model)).toContain(`+ ${ITEM} — model step names an outward tool: it declares metadata.cinatra.optional (a step that acts outward cannot be optional)`);
    const pass = await check(makeRoot({ packs: { "post-agent": agent(flow([passStep("send", OUTWARD, { publishes: true, optional: OPTIONAL })])) } }));
    expect(pass.ok).toBe(false);
    expect(text(pass)).toContain("passthrough step names an outward tool: it declares metadata.cinatra.optional");
  }, 120_000);

  it("a node that holds the step declares optional, though the step sits under a publishing node: a finding naming that node", async () => {
    const top = await check(makeRoot({ packs: { "post-agent": agent(nestedFlow([modelStep("inner_send", [OUTWARD])], { publishes: true, optional: OPTIONAL })) } }));
    expect(top.ok).toBe(false);
    expect([...top.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json inner_send ${OUTWARD}`]);
    expect(text(top)).toContain('its node "child" declares metadata.cinatra.optional (a step that acts outward cannot sit in an optional step)');
    // A nested node between the publishing top-level node and the step.
    const middle = nestedFlow([modelStep("inner_send", [OUTWARD])], { optional: OPTIONAL });
    const outer = flow([{ component_type: "FlowNode", id: "top", name: "top", subflow: { $component_ref: "middle_flow" }, metadata: { cinatra: { publishes: true } } }]);
    outer.$referenced_components.middle_flow = middle;
    const nested = await check(makeRoot({ packs: { "post-agent": agent(outer) } }));
    expect(nested.ok).toBe(false);
    expect([...nested.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json inner_send ${OUTWARD}`]);
    expect(text(nested)).toContain('its node "child" declares metadata.cinatra.optional');
    // The compile and the loader read a subflow written as a bare id.
    middle.$referenced_components.child.subflow = "inner_flow";
    const bare = await check(makeRoot({ packs: { "post-agent": agent(outer) } }));
    expect(bare.ok).toBe(false);
    expect([...bare.found.keys()]).toEqual([`@example-org/post-agent: cinatra/oas.json inner_send ${OUTWARD}`]);
    expect(text(bare)).toContain('its node "child" declares metadata.cinatra.optional');
  }, 120_000);

  it("only the key is read: a declaration of any value is a finding", async () => {
    for (const optional of [true, {}, "yes"]) {
      const r = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true, optional })])) } }));
      expect(r.ok, JSON.stringify(optional)).toBe(false);
    }
  }, 120_000);

  it("a step that declares optional and names no outward tool is not judged here; a publishing step beside an optional one passes", async () => {
    const r = await check(makeRoot({
      packs: { "post-agent": agent(flow([modelStep("read", ["example_lookup"], { riskClass: "read_only", optional: OPTIONAL }), modelStep("send", [OUTWARD], { publishes: true })])) },
    }));
    expect(r.ok, text(r)).toBe(true);
    expect(r.counts.outwardSteps).toBe(1);
    expect([...r.found.keys()]).toEqual([]);
  }, 120_000);

  it("a recorded finding of such a step is read as any other (the list may only shrink)", async () => {
    const r = await check(makeRoot({
      packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true, optional: OPTIONAL })])) },
      list: [{ item: ITEM, issue: "cinatra#1" }],
    }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`= ${ITEM} — model step names an outward tool: it declares metadata.cinatra.optional`);
  }, 120_000);
});

describe("core's outward set", () => {
  it("is read from the boundary module's syntax tree; an entry that is no text value is a scanner error", async () => {
    const g = await gate();
    expect([...g.readOutwardSetFromText(boundaryModule(["a_send", "b_publish"]))]).toEqual(["a_send", "b_publish"]);
    expect([...g.readOutwardSetFromText('const X = "x";\nexport const OUTWARD_EFFECT_TOOL_NAMES = new Set<string>(["a_send"] as const);\n')]).toEqual(["a_send"]);
    const spread = await check(makeRoot({ packs: { "post-agent": agent(flow([])) }, boundary: 'const MORE = ["b"];\nexport const OUTWARD_EFFECT_TOOL_NAMES = new Set(["a", ...MORE]);\n' }));
    expect(spread.ok).toBe(false);
    expect(text(spread)).toContain("scanner error: an entry of OUTWARD_EFFECT_TOOL_NAMES in scripts/audit/lib/outward-effect-tool-names.mjs is not a text value the reader can read");
    const empty = await check(makeRoot({ packs: { "post-agent": agent(flow([])) }, outward: [] }));
    expect(text(empty)).toContain("names no tool; refusing to pass vacuously");
    const none = await check(makeRoot({ packs: { "post-agent": agent(flow([])) }, boundary: "export const OTHER = new Set([]);\n" }));
    expect(text(none)).toContain("declares OUTWARD_EFFECT_TOOL_NAMES 0 times");
  }, 120_000);
});

describe("the recorded list", () => {
  const packs = { "post-agent": agent(flow([modelStep("send", [OUTWARD])])) };
  const ITEM = `@example-org/post-agent: cinatra/oas.json send ${OUTWARD}`;

  it("a recorded finding passes and is printed with the recorded findings", async () => {
    const r = await check(makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(r.ok, text(r)).toBe(true);
    expect(text(r)).toContain(`= ${ITEM} — model step`);
  }, 120_000);

  it("a recorded item that is gone fails until it is removed; an entry without an issue fails", async () => {
    const gone = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true })])) }, list: [{ item: ITEM, issue: "cinatra#1" }] }));
    expect(gone.ok).toBe(false);
    expect(text(gone)).toContain(`recorded items that are gone (remove them from ${LIST}):\n  - ${ITEM}`);
    const removed = await check(makeRoot({ packs: { "post-agent": agent(flow([modelStep("send", [OUTWARD], { publishes: true })])) } }));
    expect(removed.ok, text(removed)).toBe(true);
    const bare = await check(makeRoot({ packs, list: [{ item: ITEM }] }));
    expect(bare.ok).toBe(false);
    expect(text(bare)).toContain("names no issue");
  }, 120_000);

  it("a pack pinned only for development that is not checked out is named as not read; a missing required pack is a scanner error", async () => {
    const optional = await check(makeRoot({ packs: { "post-agent": agent(flow([])), "dev-agent": agent(flow([modelStep("s", [OUTWARD])])) }, list: [{ item: `@example-org/dev-agent: cinatra/oas.json s ${OUTWARD}`, issue: "cinatra#1" }], absent: ["dev-agent"] }));
    expect(optional.ok, text(optional)).toBe(true);
    expect(optional.notRead).toEqual(["@example-org/dev-agent"]);
    expect(text(optional)).toContain("not read (not checked out, pinned only for development): @example-org/dev-agent");
    const missing = await check(makeRoot({ packs, absent: ["post-agent"], required: ["post-agent"] }));
    expect(missing.ok).toBe(false);
    expect(text(missing)).toContain("is pinned by cinatra-required-extensions.lock.json and is not checked out");
  }, 120_000);

  it("on a pull request's run, a list that grew against the base fails", async () => {
    const base = { [LIST]: { note: "base", findings: [] }, "scripts/audit/outward-tool-publishing-step-gate.mjs": "// base\n", ".gitignore": "extensions/\n" };
    const { root, cleanup } = makeFloorRepo({ base, head: { [LIST]: { note: "head", findings: [{ item: ITEM, issue: "cinatra#1" }] } } });
    try {
      makeRoot({ packs, list: [{ item: ITEM, issue: "cinatra#1" }], root });
      const r = await check(root, { ...envWithoutBase(), ...PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain(`${ITEM} (the base does not hold it)`);
    } finally {
      cleanup();
    }
  }, 120_000);
});

describe("the real tree", () => {
  it("the reader reads exactly the names of the checks' shared list", async () => {
    const g = await gate();
    const list = await import("../lib/outward-effect-tool-names.mjs");
    expect([...g.readOutwardSet(g.REPO_ROOT)].sort()).toEqual([...list.OUTWARD_EFFECT_TOOL_NAMES].sort());
  }, 120_000);

  it(
    "every step of a pinned agent that names an outward tool is a publishing step or under one, or recorded with its issue (and, on a pull request's run, the list is held against the base)",
    async () => {
      const g = await gate();
      product ??= await g.loadProduct();
      const r = await g.runCheck({ repoRoot: g.REPO_ROOT, env: process.env, product });
      const out = r.lines.join("\n");
      console.log(out);
      expect(r.ok, out).toBe(true);
      expect(r.counts.agentsRead, out).toBeGreaterThan(0);
      expect(r.counts.found, out).toBe(r.counts.recorded);
      if (r.notRead.length === 0) {
        // Every pinned pack is read (the full tree): the pinned agents name tools, so a reader that finds none fails.
        expect(r.counts.toolsNamed, out).toBeGreaterThan(0);
      } else {
        // The required-only tree (the packs outside cinatra.extensions are pruned): only required packs are read,
        // every pack not read is pinned only for development and is reported as not read.
        const required = new Set(JSON.parse(readFileSync(join(g.REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));
        expect(r.notRead.filter((n) => required.has(n)), out).toEqual([]);
        expect(out).toContain(`not read (not checked out, pinned only for development): ${r.notRead.join(", ")}`);
      }
    },
    600_000,
  );
});
