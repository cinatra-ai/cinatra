// A written `cinatra.llmRequirements` is judged by its form and compared with the flow (cinatra#7022).
// Every package is made up. Each case that expects no finding also spoils the
// same package, so it fails when the rule does not run.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { builtInRules, checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RULE = "manifest.agent-llm-requirements-malformed";
const MISSING = "manifest.agent-llm-requirements-missing";
const DIFFERS = "manifest.agent-llm-requirements-differs";
const FLOW = { "cinatra/oas.json": '{ "component_type": "Flow" }' };
const ASSISTANT = { "cinatra/config.json": JSON.stringify({ assistant: { surfaces: ["chat"] } }) };
const BAD_FLOW = { "cinatra/oas.json": "{ no json" };

const textsOf = (entry, tree, kind = "agent") => ({
  "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.0.1", files: ["cinatra"], cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [], ...entry } }),
  ...tree,
});
const findings = (entry, tree = FLOW, kind = "agent") =>
  checkExtensionFiles(Object.entries(textsOf(entry, tree, kind)).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings.filter((f) => f.rule === RULE);
const written = (llmRequirements, tree) => findings({ llmRequirements }, tree);

/** What the check says of the needs, over a package whose flow has these model steps: rule, file, severity, and the text. */
const needsOf = (entry, blocks, root) => {
  const steps = Object.fromEntries(blocks.map((cinatra_llm, i) => [`ask${i}`, { component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data: { cinatra_llm } }]));
  const flow = { component_type: "Flow", ...(root && { metadata: { cinatra: { llm: root } } }), $referenced_components: steps };
  return textsOf(entry === undefined ? {} : { llmRequirements: entry }, { "cinatra/oas.json": JSON.stringify(flow) });
};
const AS_TEXT = "flow.model-step-data-as-text";
const NEED_RULES = [MISSING, DIFFERS, RULE, AS_TEXT];
const needFindings = (texts, options) => checkExtensionFiles(Object.entries(texts).map(([path, text]) => ({ path, bytes: Buffer.from(text) })), options).findings.filter((f) => NEED_RULES.includes(f.rule));
const A = { preferredProvider: "example-a" };
const B = { preferredProvider: "example-b", capabilityRequired: "media_input" };

describe("a written cinatra.llmRequirements beside the flow (cinatra#7022)", () => {
  it.each([
    ["no entry for the need of a step", undefined, [A], undefined, MISSING, `"llmRequirements": [${JSON.stringify(A)}]`],
    ["no entry for the need of the flow", undefined, [], { ...B, preferredModel: "m" }, MISSING, `"llmRequirements": [${JSON.stringify(B)}]`],
    ["another provider", [A], [{ preferredProvider: "example-c" }], undefined, DIFFERS, '"llmRequirements": [{"preferredProvider":"example-c"}]'],
    ["one need too few", [A], [A, B], undefined, DIFFERS, `"llmRequirements": ${JSON.stringify([A, B])}`],
    ["one need too many", [A, B], [A], undefined, DIFFERS, `"llmRequirements": [${JSON.stringify(A)}]`],
    ["only half of a need", [{ preferredProvider: "example-b" }], [B], undefined, DIFFERS, `"llmRequirements": [${JSON.stringify(B)}]`],
    ["an entry although the flow states no need", [A], [{ preferredModel: "m" }], undefined, DIFFERS, "Take cinatra.llmRequirements out"],
  ])("reports %s and says what to write", (_, entry, blocks, root, rule, text) => {
    const found = needFindings(needsOf(entry, blocks, root));
    expect(found.map((f) => [f.rule, f.file, f.severity])).toEqual([[rule, "package.json", rule === MISSING ? "advisory" : undefined]]);
    expect(found[0].detail).toContain(text);
  });

  it.each([
    ["the same needs", [A, B], [A, B]],
    ["the same needs in another order, and one twice", [{ capabilityRequired: "media_input", preferredProvider: "example-b" }, A, A], [A, B, B]],
    ["no need and no entry", undefined, [{ preferredModel: "m" }]],
    ["no model step and no entry", undefined, []],
  ])("says nothing on %s", (_, entry, blocks) => {
    expect(needFindings(needsOf(entry, blocks))).toEqual([]);
    expect(needFindings(needsOf([{ preferredProvider: "example-z" }], blocks)).map((f) => f.rule)).toEqual([DIFFERS]);
  });

  it("says only that the form is bad when it is", () => {
    expect(needFindings(needsOf([{}], [A])).map((f) => f.rule)).toEqual([RULE]);
  });

  it.each([["with an entry", [B]], ["without one", undefined]])("compares nothing when a need cannot be read, %s", (_, entry) => {
    expect(needFindings(needsOf(entry, [A, { preferredProvider: "{{ provider }}" }]))).toEqual([]);
    expect(needFindings(needsOf(entry, [A]))).toHaveLength(1);
  });

  it("compares by the values the caller gives", () => {
    const { llmCapabilities, ...others } = builtInRules();
    const rules = { ...others, llmCapabilities: llmCapabilities.filter((name) => name !== "media_input") };
    // The entry is badly formed by these values, beside a flow without a need and beside the same need.
    for (const blocks of [[], [B]]) expect(needFindings(needsOf([B], blocks), { rules }).map((f) => f.rule)).toEqual([RULE]);
    // No advice to write what these values refuse; another need is still compared.
    expect(needFindings(needsOf(undefined, [B]), { rules })).toEqual([]);
    expect(needFindings(needsOf(undefined, [A]), { rules }).map((f) => f.rule)).toEqual([MISSING]);
    expect(needFindings(needsOf([B], [])).map((f) => f.rule)).toEqual([DIFFERS]);
  });

  it("compares nothing without a flow it can read, and in a package of another kind", () => {
    for (const tree of [ASSISTANT, BAD_FLOW, {}]) expect(needFindings(textsOf({ llmRequirements: [A] }, tree))).toEqual([]);
    expect(needFindings(textsOf({ llmRequirements: [A] }, FLOW, "skill"))).toEqual([]);
    expect(needFindings(textsOf({ llmRequirements: [A] }, FLOW))).toHaveLength(1);
  });

  it("gives one short advice on very many needs", () => {
    const found = needFindings(needsOf(undefined, Array.from({ length: 2_000 }, (_, i) => ({ preferredProvider: `example-${i}` }))));
    expect(found).toHaveLength(1);
    expect(found[0].detail).toContain("2000");
    expect(found[0].detail.length).toBeLessThan(700);
  });
});

/** The package whose flow has these components. */
const flowOf = (components) => textsOf({}, { "cinatra/oas.json": JSON.stringify({ component_type: "Flow", $referenced_components: components }) });
const model = (data) => ({ component_type: "ApiNode", url: "{{CINATRA_BASE_URL}}/api/llm-bridge", data });
const REFS = "$.$referenced_components";

describe("the data of a model step that is written as template text (cinatra#7022)", () => {
  it.each([
    ["a value", '{"note": "{{ topic }}"}'],
    ["a condition", '{"note": "a"{% if more %}, "more": 1{% endif %}}'],
    ["a comment", '{"note": "a"} {# later #}'],
    ["the whole data", "{{ payload }}"],
  ])("says to write an object when a template is %s in the text", (_, data) => {
    const found = needFindings(flowOf({ ask: model(data) }));
    expect(found.map((f) => [f.rule, f.file, f.item, f.severity])).toEqual([[AS_TEXT, "cinatra/oas.json", `${REFS}.ask.data`, undefined]]);
    expect(found[0].detail).toContain("Write the data as an object");
  });

  it("names each such step, in a subflow and a parallel subflow too", () => {
    const inner = { component_type: "Flow", $referenced_components: { inside: model("{{ b }}") } };
    const found = needFindings(flowOf({ ask: model("{{ a }}"), good: model({ note: "{{ a }}" }), sub: { component_type: "FlowNode", subflow: inner }, side: { component_type: "ParallelFlowNode", subflows: [inner] } }));
    expect(found.map((f) => f.item)).toEqual([`${REFS}.ask.data`, `${REFS}.sub.subflow.$referenced_components.inside.data`, `${REFS}.side.subflows[0].$referenced_components.inside.data`]);
  });

  it.each([
    ["an object with a template in a value", model({ note: "{{ topic }}" })],
    ["a list with a template in an item", model(["{{ topic }}"])],
    ["a text without a sign of a template", model('{"note": "a"}')],
    ["no data", model(undefined)],
    ["template text in a step that calls no model", { ...model("{{ payload }}"), url: "{{CINATRA_BASE_URL}}/api/example" }],
  ])("says nothing on %s", (_, step) => {
    expect(needFindings(flowOf({ ask: step }))).toEqual([]);
    expect(needFindings(flowOf({ ask: step, other: model("{{ payload }}") })).map((f) => f.item)).toEqual([`${REFS}.other.data`]);
  });
});

describe("the form of a written cinatra.llmRequirements (cinatra#7022)", () => {
  it.each([
    ["a provider", [{ preferredProvider: "example-provider" }]],
    ["a capability", [{ capabilityRequired: "media_input" }]],
    ["both", [{ preferredProvider: "example", capabilityRequired: "function_tools" }]],
    ["a provider of 64 characters", [{ preferredProvider: "a".repeat(64) }]],
    ["two items", [{ capabilityRequired: "native_mcp" }, { preferredProvider: "example2" }]],
  ])("takes %s, and not the same entry with one more empty item", (_, entry) => {
    expect(written(entry)).toEqual([]);
    expect(written([...entry, {}])[0]?.detail).toContain(`has an item ${entry.length} without a key`);
  });

  it.each([
    ["null", null, "is not a list"],
    ["an object", { preferredProvider: "example" }, "is not a list"],
    ["an empty list", [], "is an empty list"],
    ["an item that is a text", ["example"], "has an item 0 that is not an object"],
    ["an item that is a list", [["example"]], "has an item 0 that is not an object"],
    ["another key", [{ preferredProvider: "example", preferredModel: "m" }], 'has an item 0 with the unknown key "preferredModel"'],
    ["a key every object inherits", [{ constructor: "example" }], 'has an item 0 with the unknown key "constructor"'],
    ["an unknown capability", [{ capabilityRequired: "other" }], "has an item 0 whose capabilityRequired"],
    ["a list of capabilities", [{ capabilityRequired: ["media_input"] }], "has an item 0 whose capabilityRequired"],
    ["a provider that is a number", [{ preferredProvider: 7 }], "has an item 0 whose preferredProvider"],
    ["an empty provider", [{ preferredProvider: "" }], "has an item 0 whose preferredProvider"],
    ["a provider of 65 characters", [{ preferredProvider: "a".repeat(65) }], "has an item 0 whose preferredProvider"],
    ["a provider in capitals", [{ preferredProvider: "Example" }], "has an item 0 whose preferredProvider"],
    ["a template value", [{ preferredProvider: "{{ provider }}" }], "has an item 0 whose preferredProvider"],
    ["a template condition", [{ preferredProvider: "{% if a %}one{% else %}two{% endif %}" }], "has an item 0 whose preferredProvider"],
    ["a template comment", [{ preferredProvider: "one{# note #}" }], "has an item 0 whose preferredProvider"],
    ["a bad second item", [{ preferredProvider: "example" }, { preferredProvider: "one two" }], "has an item 1 whose preferredProvider"],
  ])("reports %s and says what form to write", (_, entry, why) => {
    const found = written(entry);
    expect(found.map((f) => [f.file, f.severity])).toEqual([["package.json", undefined]]);
    expect(found[0].detail).toContain(`cinatra.llmRequirements ${why}`);
    expect(found[0].detail).toContain("Write a list with at least one item");
    expect(found[0].detail).toContain("capabilityRequired (media_input, function_tools, native_mcp)");
  });

  it.each([
    ["a flow", FLOW],
    ["an assistant config and no flow", ASSISTANT],
    ["a flow that does not parse", BAD_FLOW],
    ["neither", {}],
  ])("judges the entry of an agent package with %s", (_, tree) => {
    expect(written([], tree)).toHaveLength(1);
    expect(written([{ preferredProvider: "example" }], tree)).toEqual([]);
  });

  it.each([
    ["null", null, "(got null)"],
    ["a list", ["x"], "(got a list)"],
    ["an object", { a: 1 }, "(got an object)"],
    ["a number", 7, "(got a number)"],
    ["a boolean", true, "(got a boolean)"],
    ["a text of 40 characters", "X".repeat(40), `(got "${"X".repeat(40)}")`],
    ["a longer text", "X".repeat(41), `(got "${"X".repeat(40)}" and 1 more characters)`],
  ])("shows of %s its type, or the start of the text, for both keys", (_, value, shown) => {
    for (const key of ["preferredProvider", "capabilityRequired"]) expect(written([{ [key]: value }])[0].detail).toContain(shown);
  });

  const DEEP = `${"[".repeat(20_000)}${"]".repeat(20_000)}`;
  const DEEP_OBJECT = `${'{"a":'.repeat(20_000)}1${"}".repeat(20_000)}`;
  const LONG = JSON.stringify("X".repeat(1_000_000));
  it.each([
    ["a deeply nested list as the entry", DEEP, "an item 0 that is not an object"],
    ["a deeply nested object as the entry", DEEP_OBJECT, "is not a list"],
    ["a deeply nested list as an item", `[${DEEP}]`, "an item 0 that is not an object"],
    ["a deeply nested object as an item", `[${DEEP_OBJECT}]`, 'the unknown key "a"'],
    ["a deeply nested list as the provider", `[{"preferredProvider":${DEEP}}]`, "(got a list)"],
    ["a deeply nested object as the provider", `[{"preferredProvider":${DEEP_OBJECT}}]`, "(got an object)"],
    ["a deeply nested list as the capability", `[{"capabilityRequired":${DEEP}}]`, "(got a list)"],
    ["a deeply nested list under an unknown key", `[{"other":${DEEP}}]`, 'the unknown key "other"'],
    ["a huge text as the entry", LONG, "is not a list"],
    ["a huge text as an item", `[${LONG}]`, "an item 0 that is not an object"],
    ["a huge text as the provider", `[{"preferredProvider":${LONG}}]`, "and 999960 more characters"],
    ["a huge text as the capability", `[{"capabilityRequired":${LONG}}]`, "and 999960 more characters"],
    ["a huge text as a key", `[{${LONG}:1}]`, "and 999960 more characters"],
    ["a bad item after 100000 good ones", `[${'{"preferredProvider":"example"},'.repeat(100_000)}{}]`, "an item 100000 without a key"],
  ])("gives one short finding on %s", (_, json, why) => {
    const texts = textsOf({ llmRequirements: "ENTRY" }, ASSISTANT);
    const files = Object.entries(texts).map(([path, text]) => ({ path, bytes: Buffer.from(text.replace('"ENTRY"', () => json)) }));
    const found = checkExtensionFiles(files).findings.filter((f) => f.rule === RULE);
    expect(found.map((f) => f.severity)).toEqual([undefined]);
    expect(found[0].detail).toContain(why);
    expect(found[0].detail.length).toBeLessThan(500);
  });

  it("judges agent packages only", () => {
    expect(findings({ llmRequirements: [] }, {}, "skill")).toEqual([]);
    expect(findings({ llmRequirements: [] }, {}, "agent")).toHaveLength(1);
  });

  it.each([
    ["the form", RULE, textsOf({ llmRequirements: [] }, ASSISTANT)],
    ["a missing entry", MISSING, needsOf(undefined, [A])],
    ["another entry than the flow", DIFFERS, needsOf([B], [A])],
    ["step data as template text", AS_TEXT, flowOf({ ask: model("{{ payload }}") })],
  ])("%s is reported by the folder gate of the extension repositories too: an error, except a missing entry", (_, rule, texts) => {
    const root = mkdtempSync(join(tmpdir(), "written-requirements-"));
    try {
      for (const [rel, text] of Object.entries(texts)) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
      expect(result.infra, result.message).toBe(false);
      const [warned, refused] = [result.advisory, result.blocking].map((list) => list.filter((f) => NEED_RULES.includes(f.rule)).map((f) => f.rule));
      expect([warned, refused]).toEqual(rule === MISSING ? [[rule], []] : [[], [rule]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
