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

/** Made-up content for the file at one path, so that no test needs an entry in the recorded file. */
const madeUp = vi.hoisted(() => new Map());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, readFileSync: (path, ...rest) => madeUp.get(path) ?? fs.readFileSync(path, ...rest) };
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

  it("takes what is recorded from the file in the folder of the rules", () => {
    expect(rules.FLOW_RECORDED_REL).toBe("packages/extensions/check/src/agent-flow-recorded.json");
    const [, rule, doc, item] = BROKEN[2];
    const at = join(REPO_ROOT, rules.FLOW_RECORDED_REL);
    const recorded = (...pairs) => madeUp.set(at, JSON.stringify({ flows: [], returns: [], pairs, withoutItem: [] }));
    try {
      recorded();
      expect(found({ [FILE]: doc })).toEqual([[rule, FILE, item]]);
      recorded({ pack: NAME, file: FILE, first: "one", second: "two" });
      expect(found({ [FILE]: doc })).toEqual([]);
    } finally {
      madeUp.clear();
    }
  }, TIMEOUT);
});

describe("what a recorded entry covers", () => {
  const NONE = { flows: [], returns: [], pairs: [], withoutItem: [] };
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
    const row = { kind: "list", label: "Rows", input: "rows" };
    const under = (rows, change) => left(flow({ send: publish(ITEM, ...Array(rows).fill(row)) }), { flows: [{ ...at, count: 1, ...change }] });
    expect(under(1, {})).toEqual([]);
    for (const [rows, change] of [[2, {}], [1, { count: 0 }], ...other.map((change) => [1, change])]) expect(under(rows, change)).toEqual([["flow.publish-list-row", undefined]]);
  });

  it("an entry whose step is gone is no finding: the package may be ahead of its pin", () => {
    const entries = STEPS.map(([part, entry]) => [part, [{ ...at, ...entry }]]);
    expect(left(SOUND, { ...Object.fromEntries(entries), flows: [{ ...at, count: 1 }] })).toEqual([]);
  });
});
