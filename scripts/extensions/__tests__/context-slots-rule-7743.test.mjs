// The rule manifest.context-slots-invalid (cinatra#7743): the check of an
// extension package refuses a wrong context slot in cinatra/oas.json and names
// it. The rule follows the file, whatever the kind of the package, as the flow
// loader and the install gate do. What a slot may say, value by value, is
// tested in packages/extensions/src/__tests__/context-slot-entries-7743.test.ts.
import { describe, expect, it } from "vitest";
import { KNOWN_KINDS } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const RULE = "manifest.context-slots-invalid";
const VOICE = "@example-org/voice-artifact";

const slot = (slotId, entries = [VOICE]) => ({
  slotId, acceptedArtifactExtensions: entries, selectionMode: "interactive", resolutionMode: "override",
});
const flow = (slots, inside = {}) => ({
  component_type: "Flow", id: "made-up-flow", nodes: [], start_node: { $component_ref: "start" },
  metadata: { cinatra: { contextSlots: slots } }, $referenced_components: inside,
});
/** Every finding of a made-up package with these files beside its manifest. */
const findings = (files, kind = "agent") => {
  const manifest = {
    name: `@example-org/made-up-${kind}`, version: "0.1.0", license: "MIT",
    cinatra: { apiVersion: "cinatra.ai/v1", kind },
  };
  const list = Object.entries({ "package.json": JSON.stringify(manifest), ...files });
  return checkExtensionFiles(list.map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings;
};
/** The slot problems of a made-up package with this flow. */
const problems = (oas, kind) =>
  findings({ "cinatra/oas.json": JSON.stringify(oas) }, kind).filter((finding) => finding.rule === RULE).map((finding) => finding.detail);

describe("the context slots of an extension package", () => {
  // Catches a rule that also refuses good slots; the second line shows that the rule ran.
  it("takes good slots -7743", () => {
    const good = [slot("voice", [VOICE, "@example-org/idea-artifact"]), slot("ideas")];
    expect(problems(flow(good, { inner: flow([slot("voice")]) }))).toEqual([]);
    expect(problems(flow([slot("voice"), slot("ideas", ["idea-artifact"])]))).toHaveLength(1);
  });

  // Catches a rule that judges the first slot alone, or does not say which one is wrong.
  it("names the slot, the entry and the file -7743", () => {
    const oas = flow([slot("voice"), slot("ideas", [VOICE, {}])]);
    expect(findings({ "cinatra/oas.json": JSON.stringify(oas) }).filter((finding) => finding.rule === RULE)).toEqual([
      { rule: RULE, file: "cinatra/oas.json", detail: 'context slot "ideas": acceptedArtifactExtensions[1] must be a package name' },
    ]);
  });

  // Catches a rule that asks for one kind: the loader starts the flow of any package.
  it.each(KNOWN_KINDS)("judges the flow of a package of the kind %s -7743", (kind) => {
    expect(problems(flow([slot("ideas", ["   "])]), kind)).toEqual([
      'context slot "ideas": acceptedArtifactExtensions[0] must be a package name',
    ]);
    expect(problems(flow([slot("ideas")]), kind)).toEqual([]);
  });

  // Catches a rule that reads the flow file itself and not the flows inside it, or stops at the first wrong flow.
  it("judges a flow inside the flow -7743", () => {
    expect(problems(flow([slot("voice", ["voice"])], { inner: flow([slot("deep", [""])]) }))).toEqual([
      'context slot "voice": acceptedArtifactExtensions[0] must be a package name',
      'context slot "deep": acceptedArtifactExtensions[0] must be a package name',
    ]);
  });

  // Catches a rule that judges each slot alone, or repeats in the outer flow alone.
  it("refuses a slot id that one flow declares twice -7743", () => {
    const twice = [slot("voice"), slot("voice", ["@example-org/idea-artifact"])];
    expect(problems(flow(twice))).toEqual(['context slot "voice": is declared twice']);
    expect(problems(flow([], { inner: flow(twice) }))).toEqual(['context slot "voice": is declared twice']);
  });

  // Catches a rule that takes any field named contextSlots for slots.
  it("leaves a field of the same name in other data alone -7743", () => {
    const metadata = { cinatra: { contextSlots: "no list" } };
    expect(problems(flow([], { data: { title: "made-up data", metadata } }))).toEqual([]);
    expect(problems(flow([], { inner: { ...flow([]), metadata } }))).toEqual(["contextSlots must be a list"]);
  });

  // Catches a rule that fails, or that takes a package for good, when the flow file is no JSON.
  it.each(KNOWN_KINDS)("leaves a flow file that is no JSON to the rules that refuse it, kind %s -7743", (kind) => {
    const rules = findings({ "cinatra/oas.json": "{" }, kind).map((finding) => finding.rule);
    expect(rules).not.toContain(RULE);
    expect(rules).toContain("roles.extension-tool-step");
    expect(findings({}, kind).map((finding) => finding.rule)).not.toContain("roles.extension-tool-step");
  });
});
