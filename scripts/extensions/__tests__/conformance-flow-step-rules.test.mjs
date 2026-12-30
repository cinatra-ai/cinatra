// The rules on the review and publish steps of a flow in the shared check (cinatra#7909):
// which findings they give, and what the recorded file covers. How a flow is read is
// tested in scripts/audit/__tests__/lifecycle-content-gate.test.mjs.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";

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
  ["a list row on the publish card", "flow.publish-list-row", flow({ send: publish(ITEM, { kind: "list", label: "Rows", input: "rows" }) }), undefined],
  ["a way back to a review", "flow.step-reached-again", flow({ review, write: { component_type: "ApiNode" } }, [["review", "write"], ["write", "review"]]), "returns[review]"],
  ["two publish steps in one run", "flow.two-steps-of-one-kind", flow({ one: publish(ITEM), two: publish(ITEM) }, [["one", "two"]]), "pairs[one, then two]"],
  ["a publish step that shows a text only", "flow.publish-step-without-item", flow({ send: publish(TEXT) }), "withoutItem[send]"],
];

/** The findings of the shared check about the steps of a made-up package, as `[rule, file, item]`. */
function found(files, name = NAME) {
  const root = mkdtempSync(join(tmpdir(), "conformance-flow-steps-"));
  temps.push(root);
  const manifest = { name, version: "0.0.1", license: "Apache-2.0", files: ["cinatra"], cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [] } };
  for (const [rel, content] of Object.entries({ "package.json": manifest, "README.md": "# Sample\n", ...files })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content));
  }
  const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking.filter((f) => STEP_RULES.includes(f.rule)).map((f) => [f.rule, f.file, f.item]);
}
const STEP_RULES = BROKEN.map(([, rule]) => rule);

describe("the check in an agent's own repository", () => {
  it.each(BROKEN)("refuses %s", (_name, rule, doc, item) => {
    expect(found({ [FILE]: doc })).toEqual([[rule, FILE, item]]);
  }, TIMEOUT);

  it("reads every flow file of the package", () => {
    const [, rule, doc, item] = BROKEN[2];
    expect(found({ [FILE]: SOUND, "cinatra/other.json": doc })).toEqual([[rule, "cinatra/other.json", item]]);
  }, TIMEOUT);

  // red-first-pin: accepts one review, then one publish step that shows the item
  it("accepts one review, then one publish step that shows the item", () => {
    expect(found({ [FILE]: SOUND })).toEqual([]);
  }, TIMEOUT);

  // red-first-pin: leaves a file that is no flow, or no JSON, to the other rules
  it("leaves a file that is no flow, or no JSON, to the other rules", () => {
    expect(found({ [FILE]: SOUND, "cinatra/data.json": { ...BROKEN[2][2], component_type: "Data" }, "cinatra/broken.json": "{" })).toEqual([]);
  }, TIMEOUT);

  it("takes what is recorded from the file in the folder of the rules, and only for the recorded steps", () => {
    expect(rules.FLOW_RECORDED_REL).toBeTypeOf("string");
    const { pack, file, first, second } = JSON.parse(readFileSync(join(REPO_ROOT, rules.FLOW_RECORDED_REL), "utf8")).pairs[0];
    const both = { [first]: review, [second]: review };
    expect(found({ [file]: flow(both, [[first, second]]) }, pack)).toEqual([]);
    expect(found({ [file]: flow(both, [[second, first]]) }, pack)).toEqual([["flow.two-steps-of-one-kind", file, `pairs[${second}, then ${first}]`]]);
    expect(found({ [file]: flow(both, [[first, second]]) })).toEqual([["flow.two-steps-of-one-kind", file, `pairs[${first}, then ${second}]`]]);
  }, TIMEOUT);
});

describe("what a recorded entry covers", () => {
  const NONE = { flows: [], returns: [], pairs: [], withoutItem: [] };
  const at = { pack: NAME, file: FILE };
  const ENTRIES = [
    ["flows", { count: 1 }],
    ["returns", { step: "review" }],
    ["pairs", { first: "one", second: "two" }],
    ["withoutItem", { step: "send" }],
  ].map(([part, entry], i) => [part, entry, BROKEN[i][2]]);
  const left = (doc, recorded) => flowStepFindings({ name: NAME }, [FILE], () => JSON.stringify(doc), { ...NONE, ...recorded });

  it.each(ENTRIES)("an entry under %s covers its step in its package and file, and no other", (part, entry, doc) => {
    expect(left(doc, {})).toHaveLength(1);
    expect(left(doc, { [part]: [{ ...at, ...entry }] })).toEqual([]);
    for (const other of [{ pack: "@example-org/other-agent" }, { file: "cinatra/other.json" }]) expect(left(doc, { [part]: [{ ...at, ...entry, ...other }] })).toHaveLength(1);
    const [key] = Object.keys(entry);
    expect(left(doc, { [part]: [{ ...at, ...entry, [key]: key === "count" ? 0 : "another" }] })).toHaveLength(1);
  });

  it("an entry whose step is gone is no finding: the package may be ahead of its pin", () => {
    expect(left(SOUND, Object.fromEntries(ENTRIES.map(([part, entry]) => [part, [{ ...at, ...entry }]])))).toEqual([]);
  });

  it("a second step beside a recorded one is still a finding", () => {
    const doc = flow({ send: publish(TEXT), again: publish(TEXT) });
    expect(left(doc, { withoutItem: [{ ...at, step: "send" }] }).map((f) => f.item)).toEqual(["withoutItem[again]"]);
  });
});
