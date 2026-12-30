// What a context slot may say (cinatra#7743): core's reader and the package check, over the same
// table of entries as the flow loader
// (docker/wayflow/tests/test_context_subflow_injection.py).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contextSlotProblemsInFlow } from "../../check/src/context-slots.mjs";
import { readAgentContextSlotsFromOas } from "../agent-context-slots-reader";

const table = JSON.parse(
  readFileSync(new URL("../../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
) as {
  accepted: unknown[][];
  refused: unknown[][];
  refusedSlotIds: unknown[];
  acceptedSpellings: string[];
  refusedSpellings: string[];
  acceptedIdLists: string[][];
  refusedIdLists: string[][];
  acceptedBounds: Record<string, unknown>[];
  refusedBounds: Record<string, unknown>[];
  acceptedValues: [string, unknown][];
  requiredFields: string[];
  refusedValues: [string, unknown][];
  flows: Record<string, unknown>[];
  noFlows: Record<string, unknown>[];
};

const read = (acceptedArtifactExtensions: unknown) =>
  readAgentContextSlotsFromOas({
    metadata: {
      cinatra: {
        contextSlots: [
          { slotId: "voice", acceptedArtifactExtensions, selectionMode: "interactive", resolutionMode: "override" },
        ],
      },
    },
  })[0]!.acceptedArtifactExtensions;

const VOICE = "@example/voice-artifact";

describe("the entries of a slot", () => {
  it.each(table.accepted.map((entries) => [JSON.stringify(entries), entries] as const))("accepts %s", (_text, entries) => {
    const given = structuredClone(entries);
    // An object that names only a package is read as that package's name.
    const nameOnly = (entry: unknown) => (Object.keys(entry as object).join() === "artifact" ? (entry as { artifact: string }).artifact : entry);
    expect(read(entries)).toEqual(entries.map(nameOnly));
    expect(entries).toEqual(given);
  });

  it.each(table.refused.map((entries) => [JSON.stringify(entries), entries] as const))("refuses %s", (_text, entries) => {
    expect(() => read(entries)).toThrow(/^context slot "voice": acceptedArtifactExtensions/);
  });

  it.each([
    [7, "must be a package name such as @vendor/name, or an object with artifact, mimeTypes or both"],
    ["voice", "must be a package name such as @vendor/name, or an object with artifact, mimeTypes or both"],
    [{}, "names neither a package (artifact) nor a file form (mimeTypes)"],
    [{ mimeTypes: ["application/pdf"], kind: "file", size: 1 }, "has the unknown key kind, size"],
    [{ artifact: "voice" }, "artifact must be a package name such as @vendor/name"],
    [{ mimeTypes: [] }, "mimeTypes must be a list with at least one file form"],
    [{ mimeTypes: ["application/pdf", "*/*"] }, "mimeTypes[1] must be a file form such as application/pdf, or a family such as image/*"],
  ])("names the slot, the entry and what is wrong with %j", (entry, problem) => {
    expect(() => read([VOICE, entry])).toThrow(new Error(`context slot "voice": acceptedArtifactExtensions[1] ${problem}`));
  });
});

describe("the slots of a flow file, as the package check reads them", () => {
  const file = (slots: unknown, inside: unknown = {}) => ({
    metadata: { cinatra: { contextSlots: slots } }, $referenced_components: { inside },
  });
  const slot = (slotId: unknown) => ({
    slotId, acceptedArtifactExtensions: [VOICE], selectionMode: "interactive", resolutionMode: "override",
  });

  it.each(table.acceptedBounds.map((bounds) => [JSON.stringify(bounds), bounds] as const))("accepts %s", (_text, bounds) => {
    expect(contextSlotProblemsInFlow(file([{ ...slot("voice"), ...bounds }]))).toEqual([]);
  });

  it.each(table.refusedBounds.map((bounds) => [JSON.stringify(bounds), bounds] as const))("refuses %s", (_text, bounds) => {
    expect(contextSlotProblemsInFlow(file([{ ...slot("voice"), ...bounds }]))).toEqual([
      expect.stringMatching(/^context slot "voice": minItems must be (≤ maxItems|0 or 1 when resolutionMode is override)$/),
    ]);
  });

  // The whole sentence of each field: with "override" a second rule starts with "minItems must be" too.
  const wanted: Record<string, string> = {
    selectionMode: "selectionMode must be interactive or autonomous",
    resolutionMode: "resolutionMode must be override or accumulate",
    minItems: "minItems must be a whole number from 0",
    maxItems: "maxItems must be a whole number from 1",
    readableOnly: "readableOnly must be true or false",
  };

  it.each(table.acceptedValues)("accepts the %s %j", (field, value) => {
    expect(contextSlotProblemsInFlow(file([{ ...slot("voice"), [field]: value }]))).toEqual([]);
  });

  it.each(table.requiredFields)("refuses a slot without %s", (field) => {
    const without: Record<string, unknown> = slot("voice");
    delete without[field];
    expect(contextSlotProblemsInFlow(file([without]))).toEqual([expect.stringContaining(`: ${field} must be `)]);
  });

  it.each(table.refusedValues)("refuses the %s %j", (field, value) => {
    expect(contextSlotProblemsInFlow(file([{ ...slot("voice"), [field]: value }]))).toEqual([
      `context slot "voice": ${wanted[field]}`,
    ]);
  });

  // Not in the shared table: the loader takes these counts.
  it.each(["minItems", "maxItems"])("refuses a %s that is an unsafe integer", (field) => {
    expect(contextSlotProblemsInFlow(file([{ ...slot("voice"), resolutionMode: "accumulate", [field]: 2 ** 53 }]))).toEqual([
      `context slot "voice": ${wanted[field]}`,
    ]);
  });

  it.each(table.refusedSlotIds)("refuses the slot id %j, which is no text", (id) => {
    expect(contextSlotProblemsInFlow(file([slot(id)]))).toEqual(["context slot number 1: slotId must be a text"]);
  });

  it.each(table.acceptedSpellings)("takes the slot id %j", (id) => {
    expect(contextSlotProblemsInFlow(file([slot(id)]))).toEqual([]);
  });

  it.each(table.refusedSpellings)("refuses the slot id %j", (id) => {
    expect(contextSlotProblemsInFlow(file([slot(id)]))).toEqual([
      `context slot ${id ? `"${id}"` : "number 1"}: slotId must be letters and digits, start with a letter and have single - or _ only between letters or digits`,
    ]);
  });

  it.each(table.acceptedIdLists.map((ids) => [ids.join(", "), ids] as const))("takes the slots %s", (_text, ids) => {
    expect(contextSlotProblemsInFlow(file(ids.map(slot)))).toEqual([]);
  });

  it.each(table.refusedIdLists.map((ids) => [ids.join(", "), ids] as const))("refuses the slots %s", (_text, ids) => {
    expect(contextSlotProblemsInFlow(file(ids.map(slot)))).toEqual(['context slot "voice": slotId is declared twice']);
    expect(() => readAgentContextSlotsFromOas(file(ids.map(slot)))).toThrow(new Error('context slot "voice": slotId is declared twice'));
  });

  it("takes one id in two flows of a file", () => {
    const inner = { id: "inner", nodes: [], metadata: { cinatra: { contextSlots: [slot("voice")] } } };
    expect(contextSlotProblemsInFlow(file([slot("voice")], inner))).toEqual([]);
  });

  it("names a slot with an empty id by its number", () => {
    expect(contextSlotProblemsInFlow(file([slot("voice"), slot("")]))).toEqual([
      expect.stringMatching(/^context slot number 2: slotId must be /),
    ]);
  });

  it.each(table.flows.map((node) => [JSON.stringify(node), node] as const))("reads the slots of a flow inside the flow: %s", (_text, node) => {
    expect(contextSlotProblemsInFlow(file([], { ...node, metadata: { cinatra: { contextSlots: 7 } } }))).toEqual([
      "contextSlots must be a list",
    ]);
  });

  it.each(table.noFlows.map((node) => [JSON.stringify(node), node] as const))("leaves data alone that is no flow: %s", (_text, node) => {
    expect(contextSlotProblemsInFlow(file([], { ...node, metadata: { cinatra: { contextSlots: 7 } } }))).toEqual([]);
  });
});
