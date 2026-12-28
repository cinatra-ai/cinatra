// The rule manifest.agent-context-slots-invalid (cinatra#7743): the check of an
// extension package refuses a wrong context slot and names it, also in a flow
// inside the flow; and no pinned extension has a wrong one.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { packCheckout, packFiles, pinnedPacks, readPinnedJson } from "../../audit/lib/assert-extensions-cloned.mjs";
import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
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

/** The packages the CI run with the required extensions alone still has. */
const readRequired = () =>
  new Set(JSON.parse(readFileSync(join(ROOT, "cinatra-required-extensions.lock.json"), "utf8")).packages.map((p) => p.packageName));

describe("the context slots of an agent package", () => {
  it("takes package names -7743", () => {
    const good = slot("voice", ["@example-org/voice-artifact", "@example-org/idea-artifact"]);
    expect(slotFindings(flow([good], { inner: flow([good]) }))).toEqual([]);
    // Without this the empty answer above would prove nothing.
    expect(slotFindings(flow([slot("voice", [{}])]))).toHaveLength(1);
  });

  it("refuses a wrong entry and names the slot -7743", () => {
    expect(slotFindings(flow([slot("voice", ["@example-org/voice-artifact"]), slot("ideas", [{}])]))).toEqual([{
      rule: RULE,
      file: "cinatra/oas.json",
      detail: 'context slot "ideas": acceptedArtifactExtensions[0] must be a package name',
    }]);
  });

  it("refuses it in a flow inside the flow -7743", () => {
    const oas = flow([slot("voice", ["@example-org/voice-artifact"])], { inner: flow([slot("deep", [""])]) });
    expect(slotFindings(oas).map((finding) => finding.detail)).toEqual([
      'context slot "deep": acceptedArtifactExtensions[0] must be a package name',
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

  // Every package of both extension locks, read at its locked commit. A package
  // that is missing or cannot be read fails the test. Only the CI run with the
  // required extensions alone may leave out the others.
  // red-first-pin: finds nothing wrong in any pinned extension -7743
  it("finds nothing wrong in any pinned extension -7743", () => {
    const requiredOnly = requiredOnlyTree();
    const required = readRequired();
    const flows = [];
    for (const { name, sha } of pinnedPacks(ROOT)) {
      if (requiredOnly && !required.has(name) && !existsSync(join(ROOT, "extensions", name.slice(1)))) continue;
      const { dir, rel } = packCheckout(ROOT, name, sha);
      const file = packFiles(dir, sha, rel).find((entry) => entry.rel === "cinatra/oas.json");
      if (file) flows.push({ name, oas: readPinnedJson(dir, sha, file, `${rel}/cinatra/oas.json`) });
    }
    // No required extension has a context slot today; the full tree has some.
    if (!requiredOnly) expect(flows.filter(({ oas }) => oas.metadata?.cinatra?.contextSlots?.length > 0).length).toBeGreaterThan(0);
    expect(flows.flatMap(({ name, oas }) => slotFindings(oas).map(({ detail }) => `${name}: ${detail}`))).toEqual([]);
  });
});
