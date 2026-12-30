// The rules on the review and publish steps of a flow in the shared check (cinatra#7909):
// which findings they give, and what the recorded file covers. How a flow is read is
// tested in scripts/audit/__tests__/lifecycle-content-gate.test.mjs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";

/** Made-up content for the file at one path, null for no file, so that no test needs an entry in the recorded file. */
const madeUp = vi.hoisted(() => new Map());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, readFileSync: (path, ...rest) => {
    if (madeUp.get(path) === null) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    return madeUp.get(path) ?? fs.readFileSync(path, ...rest);
  } };
});

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TIMEOUT = 60_000;
const NAME = "@example-org/sample-agent";
const FILE = "cinatra/oas.json";

/** Answers with a text where the rules are missing, so a test fails at what it asks. */
const flowStepFindings = rules.flowStepFindings ?? (() => ["the rules are missing"]);

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const ITEM = { kind: "artifacts", label: "Post", input: "post" };
const LIST = { kind: "list", label: "Rows", input: "rows", columns: [{ label: "Name", field: "name" }] };
const TEXT = { label: "Text", input: "text" };
const review = { component_type: "InputMessageNode", metadata: { cinatra: { artifactReview: { targetsInput: "reviewTargets" } } } };
const publish = (...publishRows) => ({ component_type: "ApiNode", metadata: { cinatra: { publishes: true, publishRows } } });
/** A flow of these steps, by name, with an edge for each pair of names. */
const flow = (steps, edges = []) => ({
  component_type: "Flow",
  id: "flow",
  nodes: Object.keys(steps).map((id) => ({ $component_ref: id })),
  control_flow_connections: edges.map(([from, to]) => ({ component_type: "ControlFlowEdge", name: `${from}_to_${to}`, from_node: { $component_ref: from }, to_node: { $component_ref: to } })),
  $referenced_components: Object.fromEntries(Object.entries(steps).map(([id, step]) => [id, { ...step, id, name: id }])),
});

const SOUND = flow({ review, send: publish(TEXT, ITEM) }, [["review", "send"]]);
/** One flow for each rule: what it breaks, and the item of the finding. */
const BROKEN = [
  ["a list row on the publish card", "flow.publish-list-row", flow({ send: publish(ITEM, LIST) }), undefined],
  ["a way back to a review", "flow.step-reached-again", flow({ review, write: { component_type: "ApiNode" } }, [["review", "write"], ["write", "review"]]), "returns[review]"],
  ["two publish steps in one run", "flow.two-steps-of-one-kind", flow({ one: publish(ITEM), two: publish(ITEM) }, [["one", "two"]]), "pairs[one, then two]"],
  ["a publish step that shows a text only", "flow.publish-step-without-item", flow({ send: publish(TEXT) }), "withoutItem[send]"],
];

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
const STEP_RULES = BROKEN.map(([, rule]) => rule);
/** The refused findings about the steps, as `[rule, file, item]`; none of them is only a warning. */
function found(files) {
  const result = checked(files);
  expect(result.infra, result.message).toBe(false);
  expect(result.advisory.filter((f) => STEP_RULES.includes(f.rule))).toEqual([]);
  return result.blocking.filter((f) => STEP_RULES.includes(f.rule)).map((f) => [f.rule, f.file, f.item]);
}
/** Runs `ask` while core's recorded file has the text `content`, or is missing for null. */
function withRecorded(content, ask) {
  madeUp.set(join(REPO_ROOT, "scripts/audit/lifecycle-content-gate.recorded.json"), content);
  try {
    return ask();
  } finally {
    madeUp.clear();
  }
}
const NONE = { flows: [], returns: [], pairs: [], withoutItem: [] };

describe("the check in an agent's own repository", () => {
  it.each(BROKEN)("refuses %s", (_name, rule, doc, item) => {
    expect(found({ [FILE]: doc })).toEqual([[rule, FILE, item]]);
  }, TIMEOUT);

  it("reads every flow file of the package", () => {
    const [[, first, one, item], [, second, two, step]] = [BROKEN[1], BROKEN[3]];
    expect(found({ "cinatra/a.json": one, [FILE]: SOUND, "cinatra/z.json": two })).toEqual([[first, "cinatra/a.json", item], [second, "cinatra/z.json", step]]);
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

  it("takes what is recorded from core's recorded file", () => {
    const [, rule, doc, item] = BROKEN[2];
    const entry = { pack: NAME, file: FILE, first: "one", second: "two" };
    const files = { [FILE]: doc };
    expect(withRecorded(JSON.stringify(NONE), () => found(files))).toEqual([[rule, FILE, item]]);
    expect(withRecorded(JSON.stringify({ ...NONE, pairs: [entry] }), () => found(files))).toEqual([]);
  }, TIMEOUT);

  it.each(BROKEN)("warns of %s where the recorded file is missing, and says that core refuses it", (_name, rule, doc, item) => {
    const result = withRecorded(null, () => checked({ [FILE]: doc }));
    expect(result.blocking.filter((f) => STEP_RULES.includes(f.rule))).toEqual([]);
    expect(result.advisory.filter((f) => STEP_RULES.includes(f.rule)).map((f) => [f.rule, f.file, f.item, f.detail])).toEqual([[rule, FILE, item, expect.stringMatching(/Core refuses it when it pins this commit, unless it is recorded\.$/)]]);
  }, TIMEOUT);

  it.each([
    ["is no JSON", "{", "cannot be read"],
    ["is empty", "", "cannot be read"],
    ["is no object", "null", "holds no list flows, returns, pairs, withoutItem"],
    ["holds an entry that is no object", JSON.stringify({ ...NONE, returns: [null] }), "holds an entry that is no object"],
    ["holds a number of list rows that is none", JSON.stringify({ ...NONE, flows: [{ pack: NAME, file: FILE }] }), "without a whole number"],
    ["lacks a part", JSON.stringify({ ...NONE, pairs: undefined }), "holds no list pairs;"],
  ])("is an error, not a pass and not a warning, where the recorded file %s", (_name, content, message) => {
    expect(withRecorded(content, () => checked({ [FILE]: SOUND }))).toEqual({ infra: true, message: expect.stringContaining(message) });
  }, TIMEOUT);
});

describe("what a recorded entry covers", () => {
  const at = { pack: NAME, file: FILE };
  const other = [{ pack: "@example-org/other-agent" }, { file: "cinatra/other.json" }];
  const left = (doc, recorded) => flowStepFindings({ name: NAME }, [FILE], () => JSON.stringify(doc), { ...NONE, ...recorded }).map((f) => [f.rule, f.item]);
  /** For each part about steps: an entry, and a flow with more than one such step. */
  const STEPS = [
    ["returns", { step: "review" }, BROKEN[1][1], flow({ review, send: publish(ITEM) }, [["review", "send"], ["send", "review"]]), ["returns[review]", "returns[send]"]],
    ["pairs", { first: "one", second: "two" }, BROKEN[2][1], flow({ one: review, two: review, zero: review }, [["one", "two"], ["two", "zero"]]), ["pairs[one, then two]", "pairs[one, then zero]", "pairs[two, then zero]"]],
    ["withoutItem", { step: "send" }, BROKEN[3][1], flow({ send: publish(TEXT), again: publish(TEXT) }), ["withoutItem[send]", "withoutItem[again]"]],
  ];

  it.each(STEPS)("an entry under %s covers its step in its package and file, and no other", (part, entry, rule, doc, items) => {
    const all = items.map((item) => [rule, item]);
    const under = (change) => left(doc, { [part]: [{ ...at, ...entry, ...change }] });
    expect(left(doc, {})).toEqual(all);
    expect(under({})).toEqual(all.slice(1));
    for (const change of [...other, ...Object.keys(entry).map((key) => ({ [key]: "gone" }))]) expect(under(change)).toEqual(all);
  });

  it("an entry under flows covers its number of list rows in its package and file, and no more", () => {
    const under = (rows, change) => left(flow({ send: publish(ITEM, ...Array(rows).fill(LIST)) }), { flows: [{ ...at, count: 1, ...change }] });
    expect(under(1, {})).toEqual([]);
    expect(under(2, { count: 2 })).toEqual([]);
    for (const [rows, change] of [[2, {}], [1, { count: 0 }], ...other.map((change) => [1, change])]) expect(under(rows, change)).toEqual([["flow.publish-list-row", undefined]]);
  });

  it("an entry covers its step for its own rule only", () => {
    const doc = flow({ review, send: publish(TEXT) }, [["review", "send"], ["send", "review"]]);
    const [again, bare] = [["flow.step-reached-again", "returns[send]"], ["flow.publish-step-without-item", "withoutItem[send]"]];
    const back = ["flow.step-reached-again", "returns[review]"];
    expect(left(doc, {})).toEqual([back, again, bare]);
    expect(left(doc, { withoutItem: [{ ...at, step: "send" }] })).toEqual([back, again]);
    expect(left(doc, { returns: [{ ...at, step: "send" }] })).toEqual([back, bare]);
  });

  it.each(["agent", "skill", "connector", "artifact", undefined])("reads the flow of a package of kind %s", (kind) => {
    const [, rule, doc, item] = BROKEN[1];
    expect(flowStepFindings({ name: NAME, cinatra: { kind } }, [FILE], () => JSON.stringify(doc), NONE).map((f) => [f.rule, f.item])).toEqual([[rule, item]]);
  });

  it("an entry whose step is gone is no finding: the package may be ahead of its pin", () => {
    const entries = STEPS.map(([part, entry]) => [part, [{ ...at, ...entry }]]);
    expect(left(SOUND, { ...Object.fromEntries(entries), flows: [{ ...at, count: 1 }] })).toEqual([]);
  });
});
