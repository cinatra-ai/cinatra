// What a context slot may say (cinatra#7743): core's reader and the package check, over the same
// table of entries as the flow loader
// (docker/wayflow/tests/test_context_subflow_injection.py).
// red-first-expect: Cannot find module
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readAgentContextSlotsFromOas } from "../agent-context-slots-reader";
import { contextSlotProblemsInFlow } from "../../check/src/context-slots.mjs";

const table = JSON.parse(
  readFileSync(new URL("../../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
) as {
  accepted: unknown[][];
  refused: unknown[][];
  acceptedSlotIds: string[];
  refusedSlotIds: unknown[][];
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
    expect(read(entries)).toEqual(entries);
    expect(entries).toEqual(given);
  });

  it.each(table.refused.map((entries) => [JSON.stringify(entries), entries] as const))("refuses %s", (_text, entries) => {
    expect(() => read(entries)).toThrow(/^context slot "voice": acceptedArtifactExtensions/);
  });

  it("names the slot and the entry that is wrong", () => {
    expect(() => read([VOICE, {}])).toThrow(
      new Error('context slot "voice": acceptedArtifactExtensions[1] must be a package name'),
    );
  });
});

describe("the slots of a flow file, as the package check reads them", () => {
  const file = (slots: unknown, inside: unknown = {}) => ({
    metadata: { cinatra: { contextSlots: slots } }, $referenced_components: { inside },
  });
  const slot = (slotId: unknown) => ({
    slotId, acceptedArtifactExtensions: [VOICE], selectionMode: "interactive", resolutionMode: "override",
  });

  it.each(table.acceptedSlotIds)("accepts the slot id %j", (id) => {
    expect(contextSlotProblemsInFlow(file([slot(id)]))).toEqual([]);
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
  it.each(["minItems", "maxItems"])("refuses a %s that JavaScript cannot hold exactly", (field) => {
    expect(contextSlotProblemsInFlow(file([{ ...slot("voice"), resolutionMode: "accumulate", [field]: 2 ** 53 }]))).toEqual([
      `context slot "voice": ${wanted[field]}`,
    ]);
  });

  it.each(table.refusedSlotIds.map((ids) => [JSON.stringify(ids), ids] as const))("refuses the slot ids %s", (_text, ids) => {
    expect(contextSlotProblemsInFlow(file(ids.map(slot)))).toEqual([expect.stringMatching(/slotId|is declared twice/)]);
  });

  it.each(table.flows.map((node) => [JSON.stringify(node), node] as const))("reads the slots of a flow inside the flow: %s", (_text, node) => {
    expect(contextSlotProblemsInFlow(file([], { ...node, metadata: { cinatra: { contextSlots: 7 } } }))).toEqual([
      "contextSlots must be a list",
    ]);
  });

  it.each(table.noFlows.map((node) => [JSON.stringify(node), node] as const))("leaves data alone that is no flow: %s", (_text, node) => {
    expect(contextSlotProblemsInFlow(file([], { ...node, metadata: { cinatra: { contextSlots: 7 } } }))).toEqual([]);
  });

  it("takes one id in two flows", () => {
    const inner = { id: "inner", nodes: [], metadata: { cinatra: { contextSlots: [slot("voice")] } } };
    expect(contextSlotProblemsInFlow(file([slot("voice")], inner))).toEqual([]);
  });
});
