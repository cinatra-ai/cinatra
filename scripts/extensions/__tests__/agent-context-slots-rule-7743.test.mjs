// The rule manifest.agent-context-slots-invalid (cinatra#7743): the check of an
// extension package refuses a wrong context slot and names it, also in a flow
// inside the flow; and no extension of the tree has a wrong one.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";

const EXTENSIONS = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "extensions", "cinatra-ai");
const RULE = "manifest.agent-context-slots-invalid";

const slot = (slotId, entries) => ({
  slotId, acceptedArtifactExtensions: entries, selectionMode: "interactive", resolutionMode: "override",
});
const flow = (slots, inside = {}) => ({
  component_type: "Flow", id: "made-up-flow", nodes: [], start_node: { $component_ref: "start" },
  metadata: { cinatra: { contextSlots: slots } }, $referenced_components: inside,
});
const slotFindings = (oas) => {
  const files = {
    "package.json": JSON.stringify({
      name: "@example-org/made-up-agent", version: "0.1.0", license: "MIT", files: ["cinatra"],
      cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent" },
    }),
    "cinatra/oas.json": JSON.stringify(oas),
  };
  const list = Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }));
  return checkExtensionFiles(list).findings.filter((finding) => finding.rule === RULE);
};

describe("the context slots of an agent package", () => {
  it("takes package names and file forms -7743", () => {
    const good = slot("voice", ["@example-org/voice-artifact", { mimeTypes: ["application/pdf", "image/*"] }]);
    expect(slotFindings(flow([good], { inner: flow([good]) }))).toEqual([]);
    // Without this the empty answer above would prove nothing.
    expect(slotFindings(flow([slot("voice", [{}])]))).toHaveLength(1);
  });

  it("refuses a wrong entry and names the slot -7743", () => {
    expect(slotFindings(flow([slot("voice", ["@example-org/voice-artifact"]), slot("ideas", [{}])]))).toEqual([{
      rule: RULE,
      file: "cinatra/oas.json",
      detail: 'context slot "ideas": acceptedArtifactExtensions[0] names neither a package (artifact) nor a file form (mimeTypes)',
    }]);
  });

  it("refuses it in a flow inside the flow -7743", () => {
    const oas = flow([slot("voice", ["@example-org/voice-artifact"])], { inner: flow([slot("deep", [{ mimeTypes: ["*/*"] }])]) });
    expect(slotFindings(oas).map((finding) => finding.detail)).toEqual([
      'context slot "deep": acceptedArtifactExtensions[0] "*/*" is no file form: write one like application/pdf, or a family like image/*',
    ]);
  });

  it("refuses a slot id that is declared twice, also in a flow inside the flow -7743", () => {
    const twice = [slot("voice", ["@example-org/voice-artifact"]), slot("voice", ["@example-org/idea-artifact"])];
    const details = (oas) => slotFindings(oas).map((finding) => finding.detail);
    expect(details(flow(twice))).toEqual(['context slot "voice": is declared twice']);
    expect(details(flow([], { inner: flow(twice) }))).toEqual(['context slot "voice": is declared twice']);
  });

  it("reads the slots of a flow, not a field of the same name in other data -7743", () => {
    const inner = flow("no list");
    const data = { title: "made-up data", metadata: { cinatra: { contextSlots: "no list" } } };
    expect(slotFindings(flow([], { inner })).map((finding) => finding.detail)).toEqual(["contextSlots must be a list"]);
    expect(slotFindings(flow([], { data }))).toEqual([]);
  });

  // red-first-pin: finds nothing wrong in the extensions of the tree -7743
  it("finds nothing wrong in the extensions of the tree -7743", () => {
    const flows = (existsSync(EXTENSIONS) ? readdirSync(EXTENSIONS) : [])
      .map((slug) => join(EXTENSIONS, slug, "cinatra", "oas.json"))
      .filter((path) => existsSync(path))
      .map((path) => readFileSync(path, "utf8"));
    expect(flows.filter((text) => text.includes('"contextSlots"')).length).toBeGreaterThan(0);
    expect(flows.flatMap((text) => slotFindings(JSON.parse(text)))).toEqual([]);
  });
});
