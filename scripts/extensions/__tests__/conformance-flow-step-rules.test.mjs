// The rules on the review and publish steps of a flow in the shared check (cinatra#7909):
// which findings they give, and what the recorded file covers. How a flow is read is
// tested in scripts/audit/__tests__/lifecycle-content-gate.test.mjs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runCheck } from "../../audit/lifecycle-content-gate.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";

/** Made-up content for the file at one path, or the error of reading it, so that no test needs an entry in the recorded file. */
const madeUp = vi.hoisted(() => new Map());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, readFileSync: (path, ...rest) => {
    if (madeUp.get(path) instanceof Error) throw madeUp.get(path);
    return madeUp.get(path) ?? fs.readFileSync(path, ...rest);
  } };
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TIMEOUT = 60_000;
const NAME = "@example-org/sample-agent";
const FILE = "cinatra/oas.json";
const RECORDED = "scripts/audit/lifecycle-content-gate.recorded.json";

/** Answers with a text where the rules are missing, so a test fails at what it asks. */
const flowStepFindings = rules.flowStepFindings ?? (() => ["the rules are missing"]);
const readRecorded = rules.readRecorded ?? (() => ({ problems: ["the reader is missing"] }));

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const ITEM = { kind: "artifacts", label: "Post", input: "post" };
const LIST = { kind: "list", label: "Rows", input: "rows", columns: [{ label: "Name", field: "name" }] };
const TEXT = { label: "Text", input: "text" };
const review = { component_type: "InputMessageNode", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } };
/** A publish step with these rows, whose call names the item of each item row. */
const publish = (...publishRows) => ({ component_type: "ApiNode", data: { user: itemsOf({ metadata: { cinatra: { publishRows } } }).map((input) => `{{ ${input} }}`).join(" ") }, metadata: { cinatra: { publishes: true, publishRows } } });
/** The inputs of the item rows of a step. */
const itemsOf = (step) => (step.metadata?.cinatra?.publishRows ?? []).filter((r) => r.kind === "artifacts").map((r) => r.input);
/** A flow of these steps, by name, with an edge for each pair of names and a data edge into each item row. */
const flow = (steps, edges = []) => ({
  component_type: "Flow",
  id: "flow",
  nodes: Object.keys(steps).map((id) => ({ $component_ref: id })),
  control_flow_connections: edges.map(([from, to]) => ({ component_type: "ControlFlowEdge", name: `${from}_to_${to}`, from_node: { $component_ref: from }, to_node: { $component_ref: to } })),
  data_flow_connections: Object.entries(steps).flatMap(([id, step]) => itemsOf(step).map((input) => ({ component_type: "DataFlowEdge", name: `items_to_${id}_${input}`, source_node: { $component_ref: "gather" }, source_output: "items", destination_node: { $component_ref: id }, destination_input: input }))),
  $referenced_components: Object.fromEntries(Object.entries(steps).map(([id, step]) => [id, { ...step, id, name: id }])),
});

/** What every entry of the list holds, and what one under returns, pairs or withoutItem holds besides. */
const at = { pack: NAME, file: FILE, issue: "cinatra#1" };
const reason = "A made-up reason.";

const SOUND = flow({ review, send: publish(TEXT, ITEM) }, [["review", "send"]]);
/** One flow for each rule: what it breaks, the item of the finding, and the entry that records it, by its part of the list. */
const BROKEN = [
  ["a list row on the publish card", "flow.publish-list-row", flow({ send: publish(ITEM, LIST) }), undefined, "flows", { ...at, count: 1 }],
  ["a way back to a review", "flow.step-reached-again", flow({ review, write: { component_type: "ApiNode" } }, [["review", "write"], ["write", "review"]]), "returns[review]", "returns", { ...at, step: "review", reason }],
  ["two publish steps in one run", "flow.two-steps-of-one-kind", flow({ one: publish(ITEM), two: publish(ITEM) }, [["one", "two"]]), "pairs[one, then two]", "pairs", { ...at, first: "one", second: "two", reason }],
  ["a publish step that shows a text only", "flow.publish-step-without-item", flow({ send: publish(TEXT) }), "withoutItem[send]", "withoutItem", { ...at, step: "send", reason }],
  ["a publish step that does not send the item on its card", "flow.publish-item-not-sent", flow({ send: { ...publish(ITEM), data: { user: "Go." } } }), "notSent[send, post]", "notSent", { ...at, step: "send", input: "post", reason }],
];
/** A flow whose publish card has an item row that nothing fills. */
const UNFILLED = { ...flow({ send: publish(ITEM) }), data_flow_connections: [] };

/** The result of the shared check of a made-up package. */
function checked(files) {
  const root = mkdtempSync(join(tmpdir(), "conformance-flow-steps-"));
  temps.push(root);
  const manifest = { name: NAME, version: "0.0.1", license: "Apache-2.0", files: ["cinatra"], cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [] } };
  for (const [rel, content] of Object.entries({ "package.json": manifest, "README.md": "# Sample\n", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content));
  }
  return runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
}
const STEP_RULES = [...BROKEN.map(([, rule]) => rule), "flow.publish-item-not-filled"];
/** The refused findings about the steps, as `[rule, file, item]`; none of them is only a warning. */
function found(files) {
  const result = checked(files);
  expect(result.infra, result.message).toBe(false);
  expect(result.advisory.filter((f) => STEP_RULES.includes(f.rule))).toEqual([]);
  return result.blocking.filter((f) => STEP_RULES.includes(f.rule)).map((f) => [f.rule, f.file, f.item]);
}
/** Runs `ask` while core's recorded file has the text `content`, or gives this error. */
function withRecorded(content, ask) {
  madeUp.set(join(REPO_ROOT, RECORDED), content);
  try {
    return ask();
  } finally {
    madeUp.clear();
  }
}
const failure = (code) => Object.assign(new Error("a made-up failure"), { code });
const NONE = { code: [], flows: [], returns: [], pairs: [], withoutItem: [], notSent: [] };
/** The text of the list with these entries. */
const list = (entries) => JSON.stringify({ ...NONE, ...entries });
/** What the parser says of a text that is no JSON. */
function parserSays(text) {
  try {
    JSON.parse(text);
  } catch (err) {
    return `the file is no JSON: ${err.message}`;
  }
}

describe("the check in an agent's own repository", () => {
  it.each(BROKEN)("refuses %s", (_name, rule, doc, item) => {
    expect(found({ [FILE]: doc })).toEqual([[rule, FILE, item]]);
  }, TIMEOUT);

  it("reads every flow file of the package", () => {
    const [[, first, one, item], [, second, two, step]] = [BROKEN[1], BROKEN[3]];
    expect(found({ "cinatra/a.json": one, [FILE]: SOUND, "cinatra/z.json": two })).toEqual([[first, "cinatra/a.json", item], [second, "cinatra/z.json", step]]);
  }, TIMEOUT);

  it.each([["publish", publish(ITEM)], ["review", review]])("refuses a %s step in the flow of a context provider", (_kind, step) => {
    const asking = (held) => {
      const extended = { ...flow({ write: { component_type: "OutputMessageNode" } }), component_type: "ExtendedFlow", context_providers: [{ component_type: "PluginFlowContextProvider", id: "day", flow: flow({ step: held }) }] };
      return { [FILE]: flow({ hold: { component_type: "FlowNode", subflow: extended } }) };
    };
    expect(found(asking(step))).toEqual([["flow.step-reached-again", FILE, "returns[hold/[context_providers][0][flow]/step]"]]);
    expect(found(asking({ component_type: "ApiNode" }))).toEqual([]);
  }, TIMEOUT);

  it("refuses a name with two definitions, also where the recorded file is missing, because it cannot be recorded", () => {
    const brings = (shared) => ({ component_type: "OutputMessageNode", $referenced_components: { shared } });
    const doc = (other) => flow({ one: brings(flow({ review })), two: brings(other), hold: { component_type: "FlowNode", subflow: { $component_ref: "shared" } } });
    for (const ask of [(run) => run(), (run) => withRecorded(failure("ENOENT"), run)]) {
      const named = (other) => ask(() => checked({ [FILE]: doc(other) })).blocking.filter((f) => f.rule === "flow.name-defined-twice").map((f) => [f.file, f.item, f.detail]);
      expect(named({ ...flow({ review }), id: "other" })).toEqual([[FILE, "name[shared]", expect.stringContaining("shared is defined twice; give each its own name")]]);
      expect(named(flow({ review }))).toEqual([]);
    }
  }, TIMEOUT);

  it("refuses an item row that nothing fills, also where the recorded file is missing, because it cannot be recorded", () => {
    for (const ask of [(run) => run(), (run) => withRecorded(failure("ENOENT"), run)]) {
      expect(ask(() => found({ [FILE]: UNFILLED }))).toEqual([["flow.publish-item-not-filled", FILE, "notFilled[send, post]"]]);
    }
  }, TIMEOUT);

  // red-first-pin: accepts one review, then one publish step that shows the item
  it("accepts one review, then one publish step that shows the item", () => {
    expect(found({ [FILE]: SOUND })).toEqual([]);
  }, TIMEOUT);

  it("passes over a file that is no flow, or no JSON, and reads the next one", () => {
    const [, rule, doc, item] = BROKEN[2];
    const others = { "cinatra/a.json": "{", "cinatra/b.json": "null", "cinatra/c.json": { ...doc, component_type: "Data" } };
    expect(found({ ...others, [FILE]: doc })).toEqual([[rule, FILE, item]]);
  }, TIMEOUT);

  it.each(BROKEN)("accepts %s that core's recorded file holds", (_name, rule, doc, item, part, entry) => {
    const files = { [FILE]: doc };
    expect(withRecorded(list({}), () => found(files))).toEqual([[rule, FILE, item]]);
    expect(withRecorded(list({ [part]: [entry] }), () => found(files))).toEqual([]);
  }, TIMEOUT);

  it.each(BROKEN)("warns of %s where the recorded file is missing, and says that core refuses it", (_name, rule, doc, item) => {
    const result = withRecorded(failure("ENOENT"), () => checked({ [FILE]: doc }));
    expect(result.blocking.filter((f) => STEP_RULES.includes(f.rule))).toEqual([]);
    expect(result.advisory.filter((f) => STEP_RULES.includes(f.rule)).map((f) => [f.rule, f.file, f.item, f.detail])).toEqual([[rule, FILE, item, expect.stringMatching(/Core refuses it when it pins this commit, unless it is recorded\.$/)]]);
  }, TIMEOUT);

  it("is an error, not a pass and not a warning, where the recorded file is there and cannot be read", () => {
    expect(withRecorded(failure("EACCES"), () => checked({ [FILE]: SOUND }))).toEqual({ infra: true, message: `${RECORDED} cannot be read (EACCES); the check fails closed` });
  }, TIMEOUT);
});

describe("a recorded file that is not well formed", () => {
  const [flows, returns, pairs, withoutItem] = BROKEN.map(([, , , , , entry]) => entry);
  const without = (entry, key) => ({ ...entry, [key]: undefined });
  const place = `${NAME} :: ${FILE}`;
  it.each([
    ["is no JSON", "{", parserSays("{")],
    ["is empty", "", parserSays("")],
    ["is no object", "null", "the list is not an object"],
    ["lacks a part about the flows", list({ pairs: undefined }), "pairs is not an array"],
    ["lacks the part about core's code", list({ code: undefined }), "code is not an array"],
    ["holds an entry that is no object", list({ returns: [null] }), "returns[0] needs pack and file and step (strings)"],
    ["holds list rows without the file", list({ flows: [without(flows, "file")] }), "flows[0] needs pack and file (strings)"],
    ["holds a pair without its second step", list({ pairs: [without(pairs, "second")] }), "pairs[0] needs pack and file and first and second (strings)"],
    ["holds a pair without a reason", list({ pairs: [without(pairs, "reason")] }), "pairs[0] needs a reason"],
    ["lacks the part about the item rows", list({ notSent: undefined }), "notSent is not an array"],
    ["holds an item row without its input", list({ notSent: [{ ...at, step: "send", reason }] }), "notSent[0] needs pack and file and step and input (strings)"],
    ["holds a step without an issue", list({ withoutItem: [without(withoutItem, "issue")] }), "withoutItem[0] names no issue (cinatra#<n>)"],
    ...[undefined, 0, -1, 1.5, "1"].map((count) => [`holds list rows with the count ${JSON.stringify(count)}`, list({ flows: [{ ...flows, count }] }), "flows[0] needs a count of 1 or more"]),
    ...[false, "true", null].map((ahead) => [`holds a step with the mark ${JSON.stringify(ahead)}`, list({ returns: [{ ...returns, ahead }] }), "returns[0] has an \"ahead\" that is not true"]),
    ["holds list rows ahead", list({ flows: [{ ...flows, ahead: true }] }), "flows[0] cannot be ahead"],
    ["holds a pair ahead and a second time", list({ pairs: [pairs, { ...pairs, ahead: true }] }), `pairs[1] records ${place} :: one, then two a second time`],
    ["holds list rows a second time", list({ flows: [flows, flows] }), `flows[1] records ${place} a second time`],
    ["holds a way back a second time", list({ returns: [returns, returns] }), `returns[1] records ${place} :: review a second time`],
  ])("is an error of the shared check and of core's own when it %s", (_name, content, problem) => {
    expect(withRecorded(content, () => checked({ [FILE]: SOUND }))).toEqual({ infra: true, message: `${RECORDED} is not well formed (${problem}); the check fails closed` });
    expect(withRecorded(content, () => runCheck({ repoRoot: REPO_ROOT }))).toEqual({ ok: false, lines: [`[lifecycle-content] FAIL — ${RECORDED} is not well formed:`, `  ! ${problem}`], counts: null });
  }, TIMEOUT);
});

describe("what a recorded entry covers", () => {
  const other = [{ pack: "@example-org/other-agent" }, { file: "cinatra/other.json" }];
  /** The findings with these entries, which the reader of the list has to take. */
  const left = (doc, entries) => {
    const { recorded, problems } = readRecorded(list(entries));
    expect(problems).toEqual([]);
    return flowStepFindings({ name: NAME }, [FILE], () => JSON.stringify(doc), recorded).map((f) => [f.rule, f.item]);
  };
  /** For each part about steps: an entry, and a flow with more than one such step. */
  const STEPS = [
    ["returns", { step: "review" }, BROKEN[1][1], flow({ review, send: publish(ITEM) }, [["review", "send"], ["send", "review"]]), ["returns[review]", "returns[send]"]],
    ["pairs", { first: "one", second: "two" }, BROKEN[2][1], flow({ one: review, two: review, zero: review }, [["one", "two"], ["two", "zero"]]), ["pairs[one, then two]", "pairs[one, then zero]", "pairs[two, then zero]"]],
    ["withoutItem", { step: "send" }, BROKEN[3][1], flow({ send: publish(TEXT), again: publish(TEXT) }), ["withoutItem[send]", "withoutItem[again]"]],
    ["notSent", { step: "send", input: "post" }, BROKEN[4][1], flow({ send: { ...publish(ITEM, { ...ITEM, input: "page" }), data: {} }, again: { ...publish(ITEM), data: {} } }), ["notSent[send, post]", "notSent[send, page]", "notSent[again, post]"]],
  ];

  it.each(STEPS)("an entry under %s covers its step in its package and file, and no other", (part, entry, rule, doc, items) => {
    const all = items.map((item) => [rule, item]);
    const under = (change) => left(doc, { [part]: [{ ...at, reason, ...entry, ...change }] });
    expect(left(doc, {})).toEqual(all);
    expect(under({})).toEqual(all.slice(1));
    for (const change of [...other, ...Object.keys(entry).map((key) => ({ [key]: "gone" }))]) expect(under(change)).toEqual(all);
  });

  it.each(STEPS)("an entry under %s that is recorded ahead covers its step too", (part, entry, rule, doc, items) => {
    expect(left(doc, { [part]: [{ ...at, reason, ...entry, ahead: true }] })).toEqual(items.slice(1).map((item) => [rule, item]));
  });

  it("an entry under flows covers its number of list rows in its package and file, and no more", () => {
    const under = (rows, change) => left(flow({ send: publish(ITEM, ...Array(rows).fill(LIST)) }), { flows: [{ ...at, count: 1, ...change }] });
    expect(under(1, {})).toEqual([]);
    expect(under(2, { count: 2 })).toEqual([]);
    for (const [rows, change] of [[2, {}], ...other.map((change) => [1, change])]) expect(under(rows, change)).toEqual([["flow.publish-list-row", undefined]]);
  });

  it("an entry covers its step for its own rule only", () => {
    const doc = flow({ review, send: publish(TEXT) }, [["review", "send"], ["send", "review"]]);
    const [again, bare] = [["flow.step-reached-again", "returns[send]"], ["flow.publish-step-without-item", "withoutItem[send]"]];
    const back = ["flow.step-reached-again", "returns[review]"];
    expect(left(doc, {})).toEqual([back, again, bare]);
    expect(left(doc, { withoutItem: [{ ...at, step: "send", reason }] })).toEqual([back, again]);
    expect(left(doc, { returns: [{ ...at, step: "send", reason }] })).toEqual([back, bare]);
  });

  it.each(["agent", "skill", "connector", "artifact", undefined])("reads the flow of a package of kind %s", (kind) => {
    const [, rule, doc, item] = BROKEN[1];
    expect(flowStepFindings({ name: NAME, cinatra: { kind } }, [FILE], () => JSON.stringify(doc), NONE).map((f) => [f.rule, f.item])).toEqual([[rule, item]]);
  });

  it("an entry whose step is gone is no finding: the package may be ahead of its pin", () => {
    const entries = STEPS.map(([part, entry]) => [part, [{ ...at, reason, ...entry }]]);
    expect(left(SOUND, { ...Object.fromEntries(entries), flows: [{ ...at, count: 1 }] })).toEqual([]);
  });
});
