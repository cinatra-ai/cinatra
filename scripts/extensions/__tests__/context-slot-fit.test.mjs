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
const child = (slots, packageName = WRITER) => ({ component_type: "Flow", metadata: { cinatra: { ...(packageName === null ? {} : { packageName }), contextSlots: slots } } });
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
const slotFindings = (findings) => findings.filter((f) => f.rule.startsWith("manifest.context-slot"));
const said = (oas) => slotFindings(checkExtensionFiles(filesOf(oas)).findings);

// Each way a line does not fit, with what the finding says of it.
const UNFIT = [
  ["a line of a slot the agent does not have", flow({ lines: [line({ parentSlotId: "other" })] }), 'declares no context slot "other"'],
  ["a line of an agent without a slot list", flow({ parent: null }), 'declares no context slot "brief"'],
  ["a line of an agent it does not embed", flow({ lines: [line({ childPackage: "@example-org/made-up-other-agent" })] }), 'embeds no agent "@example-org/made-up-other-agent"'],
  ["a line of a slot the embedded agent does not have", flow({ lines: [line({ childSlotId: "none" })] }), 'declares no context slot "none"'],
  ["two lines for one slot", flow({ lines: [line(), line()] }), "declared twice"],
  ["two embedded agents that fit", flow({ children: { writer: child([slot("source")]), second: child([slot("source")]) } }), "2 different embedded agents"],
  ["a kind the agent's slot does not take", flow({ children: { writer: child([slot("source", { acceptedArtifactExtensions: ["@example-org/made-up-note-artifact"] })]) } }), "the child accepts [@example-org/made-up-note-artifact]"],
  ["a file form in one of the two", flow({ children: { writer: child([slot("source", { acceptedArtifactExtensions: [{ mimeTypes: ["application/pdf"] }] })]) } }), "with a file form in one of them"],
  ["more references than the embedded agent takes", flow({ children: { writer: child([slot("source", { maxItems: 1 })]) } }), "the child admits 0..1"],
  ["another way to resolve", flow({ children: { writer: child([slot("source", { resolutionMode: "accumulate" })]) } }), 'child expects "accumulate"'],
  ["a writable pick into a read-only slot", flow({ children: { writer: child([slot("source", { readableOnly: true })]) } }), "the child's slot is read-only"],
  ["lines that are no list", flow({ lines: {} }), "is malformed: it must be a list"],
  ["a line that is no object", flow({ lines: ["brief"] }), "line number 1: must be an object"],
  ["a line that is a list", flow({ lines: [line(), []] }), "line number 2: must be an object"],
  ["a line with another key", flow({ lines: [line({ note: "x" })] }), "has the unknown key note"],
  ["a line with an empty name", flow({ lines: [line({ childPackage: "" })] }), "childPackage must be a text that is not empty"],
  ["a line without a slot", flow({ lines: [{ parentSlotId: "brief", childPackage: WRITER }] }), "childSlotId must be a text that is not empty"],
  ["a line with a number for a name", flow({ lines: [line({ parentSlotId: 1 })] }), "parentSlotId must be a text that is not empty"],
  ["slots that two packages own", flow({ children: { first: node("@example-org/made-up-a-agent"), second: node("@example-org/made-up-b-agent"), shared: child([slot("source")], null) } }), "ambiguous owner package"],
];

const FIT = [
  ["a line that fits", flow()],
  ["no line at all", flow({ lines: "none", children: { writer: child([slot("source", { readableOnly: true })]) } })],
  ["an empty list of lines", flow({ lines: [] })],
  ["null for the lines", flow({ lines: null })],
  ["a line with a key __proto__, which no reading counts", flow({ lines: [line({ ["__proto__"]: 1 })] })],
  ["a slot with more bounds than asked", flow({ parent: [slot("brief", { minItems: 1, maxItems: 1 })], children: { writer: child([slot("source", { maxItems: 2 })]) } })],
];

describe("the lines of a composite agent", () => {
  it.each(UNFIT)("are reported for %s", (_case, oas, text) => {
    const found = said(oas);
    expect(found.map((f) => [f.rule, f.file, f.severity])).toContainEqual([RULE, OAS, undefined]);
    expect(found.map((f) => f.detail).join("\n")).toContain(text);
    for (const f of found) expect(f.detail).toMatch(/^An installation refuses this agent\. /);
  });

  it("are reported each for itself", () => {
    const found = said(flow({ lines: [line({ parentSlotId: "other" }), line({ childSlotId: "none" })] }));
    expect(found.map((f) => f.detail)).toEqual([expect.stringContaining('declares no context slot "other"'), expect.stringContaining('declares no context slot "none"')]);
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
