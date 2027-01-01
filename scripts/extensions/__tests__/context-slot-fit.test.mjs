// cinatra#7704: a composite agent says which of its context slots satisfy the slots of the
// agents it embeds. A line that does not fit refuses an installation, and the check says the
// same, by the same functions. Every package here is made up.

import { describe, expect, it } from "vitest";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";

const RULE = "manifest.context-slot-fit";
const OAS = "cinatra/oas.json";
const WRITER = "@example-org/made-up-writer-agent";
const slot = (slotId, more = {}) => ({ slotId, acceptedArtifactExtensions: ["@example-org/made-up-brief-artifact"], selectionMode: "interactive", resolutionMode: "override", ...more });
const line = (more = {}) => ({ parentSlotId: "brief", childPackage: WRITER, childSlotId: "source", ...more });
const child = (slots, packageName = WRITER, lines) => ({ component_type: "Flow", metadata: { cinatra: { ...(packageName === null ? {} : { packageName }), contextSlots: slots, ...(lines === undefined ? {} : { parentSatisfiedContextSlots: lines }) } } });
const node = (packageName) => ({ component_type: "FlowNode", subflow: { $component_ref: "shared" }, metadata: { cinatra: { packageName } } });
function flow({ parent = [slot("brief")], lines = [line()], children = { writer: child([slot("source")]) } } = {}) {
  return {
    component_type: "Flow",
    agentspec_version: "26.1.0",
    metadata: { cinatra: { packageName: "@example-org/made-up-composite-agent", contextSlots: parent, ...(lines === "none" ? {} : { parentSatisfiedContextSlots: lines }) } },
    $referenced_components: children,
  };
}

const filesOf = (oas) =>
  [
    ["package.json", { name: "@example-org/made-up-composite-agent", version: "0.1.0", license: "Apache-2.0", cinatra: { kind: "agent" } }],
    [OAS, oas],
  ].map(([path, value]) => ({ path, bytes: Buffer.from(JSON.stringify(value)) }));
const NOTE = "@example-org/made-up-note-artifact";
const OTHER = "@example-org/made-up-other-agent";
const MIDDLE = "@example-org/made-up-middle-agent";
const PDF = { mimeTypes: ["application/pdf"] };
const accepts = (...entries) => ({ acceptedArtifactExtensions: entries });
const ownedTwice = { first: node("@example-org/made-up-a-agent"), second: node("@example-org/made-up-b-agent"), shared: child([slot("source")], null) };
const middle = (lines) => ({ writer: child([slot("source")]), middle: child([slot("brief")], MIDDLE, lines) });
const slotFindings = (findings) => findings.filter((f) => f.rule.startsWith("manifest.context-slot"));
const said = (oas) => slotFindings(checkExtensionFiles(filesOf(oas)).findings);

// Each way a line does not fit, with what each finding says of it, in order. No finding more.
const UNFIT = [
  ["a line of a slot the agent does not have", flow({ lines: [line({ parentSlotId: "other" })] }), ['declares no context slot "other"']],
  ["a line of an agent without a slot list", flow({ parent: null }), ['declares no context slot "brief"']],
  ["a line of an agent it does not embed", flow({ lines: [line({ childPackage: OTHER })] }), [`embeds no agent "${OTHER}"`]],
  ["a line of a slot the embedded agent does not have", flow({ lines: [line({ childSlotId: "none" })] }), [`${WRITER} declares no context slot "none"`]],
  ["the same line twice", flow({ lines: [line(), line()] }), ["declared twice"]],
  ["two slots of the agent for one slot of an embedded agent", flow({ parent: [slot("brief"), slot("other")], lines: [line(), line({ parentSlotId: "other" })] }), ["declared twice"]],
  ["two embedded agents that fit", flow({ children: { writer: child([slot("source")]), second: child([slot("source")]) } }), ["2 different embedded agents"]],
  ["a kind the agent's slot does not take", flow({ children: { writer: child([slot("source", accepts(NOTE))]) } }), [`the child accepts [${NOTE}]`]],
  ["a file form in the embedded agent's slot alone", flow({ children: { writer: child([slot("source", accepts(PDF))]) } }), ["with a file form in one of them"]],
  ["a file form in the agent's slot alone", flow({ parent: [slot("brief", accepts("@example-org/made-up-brief-artifact", PDF))] }), ["with a file form in one of them"]],
  ["more references than the embedded agent takes", flow({ children: { writer: child([slot("source", { maxItems: 1 })]) } }), ["the child admits 0..1"]],
  ["fewer references than the embedded agent needs", flow({ children: { writer: child([slot("source", { minItems: 1 })]) } }), ["selects 0..unbounded references and the child admits 1..unbounded"]],
  ["another way to resolve", flow({ children: { writer: child([slot("source", { resolutionMode: "accumulate" })]) } }), ['child expects "accumulate"']],
  ["a writable pick into a read-only slot", flow({ children: { writer: child([slot("source", { readableOnly: true })]) } }), ["the child's slot is read-only"]],
  [
    "one line that does not fit in four ways",
    flow({ children: { writer: child([slot("source", { ...accepts(NOTE), maxItems: 1, resolutionMode: "accumulate", readableOnly: true })]) } }),
    [`the child accepts [${NOTE}]`, "the child admits 0..1", 'child expects "accumulate"', "the child's slot is read-only"],
  ],
  ["two lines that do not fit", flow({ lines: [line({ parentSlotId: "other" }), line({ childSlotId: "none" })] }), ['declares no context slot "other"', 'declares no context slot "none"']],
  [
    "every kind of wrong line after one another",
    flow({
      lines: [line(), line(), line({ parentSlotId: "other", childSlotId: "x" }), line({ childPackage: OTHER }), line({ childSlotId: "none" }), line({ childSlotId: "twin" }), line({ childSlotId: "last" })],
      children: { writer: child([slot("source"), slot("twin")]), second: child([slot("twin")]) },
    }),
    ["declared twice", 'declares no context slot "other"', `embeds no agent "${OTHER}"`, 'declares no context slot "none"', "2 different embedded agents", 'declares no context slot "last"'],
  ],
  ["two lines that each do not fit the slot they name", flow({ lines: [line(), line({ childSlotId: "tone" })], children: { writer: child([slot("source", { readableOnly: true }), slot("tone", { maxItems: 1 })]) } }), ["the child's slot is read-only", "the child admits 0..1"]],
  ["a wrong line of the agent and one of an embedded flow", flow({ lines: [line({ childSlotId: "none" })], children: middle([line({ parentSlotId: "other" })]) }), ['declares no context slot "none"', 'declares no context slot "other"']],
  ["lines that are no list", flow({ lines: {} }), ["is malformed: it must be a list"]],
  ["a line that is no object", flow({ lines: ["brief"] }), ["line number 1: must be an object"]],
  ["a line that is a list", flow({ lines: [line(), []] }), ["line number 2: must be an object"]],
  ["a line with another key", flow({ lines: [line({ note: "x" })] }), ["has the unknown key note"]],
  ["a line with an empty name", flow({ lines: [line({ childPackage: "" })] }), ["childPackage must be a text that is not empty"]],
  ["a line without a slot", flow({ lines: [{ parentSlotId: "brief", childPackage: WRITER }] }), ["childSlotId must be a text that is not empty"]],
  ["a line with a number for a name", flow({ lines: [line({ parentSlotId: 1 })] }), ["parentSlotId must be a text that is not empty"]],
  ["slots that two packages own", flow({ children: ownedTwice }), ["ambiguous owner package", `embeds no agent "${WRITER}"`]],
  ["a line of an embedded flow", flow({ children: middle([line({ parentSlotId: "other" })]) }), ['declares no context slot "other"']],
  ["a line of an embedded flow alone", flow({ lines: "none", children: middle([line({ parentSlotId: "other" })]) }), ['declares no context slot "other"']],
  ["wrong lines of an embedded flow", flow({ children: middle({}) }), [`${MIDDLE}: parentSatisfiedContextSlots is malformed`]],
];

const FIT = [
  ["a line that fits", flow()],
  ["no line at all", flow({ lines: "none", children: { writer: child([slot("source", { readableOnly: true })]) } })],
  ["an empty list of lines", flow({ lines: [] })],
  ["null for the lines", flow({ lines: null })],
  ["a line with a key __proto__, which the installation's gate does not count", flow({ lines: [line({ ["__proto__"]: 1 })] })],
  ["a slot with more bounds than asked", flow({ parent: [slot("brief", { minItems: 1, maxItems: 1 })], children: { writer: child([slot("source", { maxItems: 2 })]) } })],
  ["the same bounds on both sides", flow({ parent: [slot("brief", { minItems: 1, maxItems: 1 })], children: { writer: child([slot("source", { minItems: 1, maxItems: 1 })]) } })],
  ["one slot of the agent for two slots of an embedded agent", flow({ lines: [line(), line({ childSlotId: "second" })], children: { writer: child([slot("source"), slot("second")]) } })],
  ["one slot name in two embedded agents", flow({ lines: [line(), line({ childPackage: OTHER })], children: { writer: child([slot("source")]), other: child([slot("source")], OTHER) } })],
  ["one agent embedded twice, with the slot in one of them", flow({ children: { writer: child([slot("source")]), second: child([slot("second")]) } })],
  ["the same file forms in another order", flow({ parent: [slot("brief", accepts({ mimeTypes: ["application/pdf", "image/png"] }))], children: { writer: child([slot("source", accepts({ mimeTypes: ["image/png", "application/pdf"] }))]) } })],
  ["a slot of the agent that takes more kinds", flow({ parent: [slot("brief", accepts("@example-org/made-up-brief-artifact", NOTE))] })],
  ["a read-only pick into a writable slot", flow({ parent: [slot("brief", { readableOnly: true })] })],
  ["a read-only pick into a read-only slot", flow({ parent: [slot("brief", { readableOnly: true })], children: { writer: child([slot("source", { readableOnly: true })]) } })],
  ["an embedded flow without a name that one named step holds", flow({ children: { holder: node(WRITER), shared: child([slot("source")], null) } })],
  ["slots that two packages own, with no line", flow({ lines: "none", children: ownedTwice })],
  ["a line of an embedded flow that fits", flow({ children: middle([line()]) })],
];

describe("the lines of a composite agent", () => {
  it.each(UNFIT)("are reported for %s", (_case, oas, texts) => {
    const found = said(oas);
    expect(found.map((f) => [f.rule, f.file, f.severity])).toEqual(texts.map(() => [RULE, OAS, undefined]));
    expect(found.map((f) => f.detail)).toEqual(texts.map((text) => expect.stringContaining(text)));
    for (const f of found) expect(f.detail).toMatch(/^An installation refuses this agent\. /);
  });

  it.each(FIT)("pass for %s", (_case, oas) => {
    expect(said(oas)).toEqual([]);
  });

  it.each([
    ["the agent's own", flow({ parent: [{ slotId: "brief" }] })],
    ["an embedded agent's", flow({ children: { writer: child([{ slotId: "source" }]) } })],
  ])("are not judged against a slot list that is wrong, which has its own finding: %s", (_case, oas) => {
    expect(said(oas).map((f) => f.rule)).toEqual(["manifest.context-slots-invalid"]);
  });

  it("refuse a submission, with a way to correct them and a day", async () => {
    const found = slotFindings(await findingsOf({ files: filesOf(UNFIT[0][1]) }));
    expect(found.map((f) => [f.rule, f.severity])).toEqual([[RULE, undefined]]);
    expect(FIXES[RULE]).toContain("parentSatisfiedContextSlots");
    expect(RULE_DAYS["2027-01-01"]).toContain(RULE);
  });
});
