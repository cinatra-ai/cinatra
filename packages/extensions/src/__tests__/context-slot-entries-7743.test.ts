// What a context slot may accept (cinatra#7743): core's reader, over the same
// table of entries as the flow loader
// (docker/wayflow/tests/test_context_subflow_injection.py).
// red-first-expect: Cannot find module
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readAgentContextSlotsFromOas } from "../agent-context-slots-reader";
import { contextEntriesCover, contextSlotProblemsInFlow } from "../../check/src/context-slots.mjs";

const table = JSON.parse(
  readFileSync(new URL("../../../../docker/wayflow/tests/fixtures/context_slot_entries.json", import.meta.url), "utf8"),
) as {
  accepted: unknown[][];
  refused: unknown[][];
  refusedSlotIds: unknown[][];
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
const PDF = "application/pdf";

describe("the entries of a slot", () => {
  it.each(table.accepted.map((entries) => [JSON.stringify(entries), entries] as const))("accepts %s", (_text, entries) => {
    const given = structuredClone(entries);
    // An object that names only a package means the same as the package's name.
    expect(read(entries)).toEqual(entries.map((e) => (JSON.stringify(e) === `{"artifact":"${VOICE}"}` ? VOICE : e)));
    expect(entries).toEqual(given);
  });

  it.each(table.refused.map((entries) => [JSON.stringify(entries), entries] as const))("refuses %s", (_text, entries) => {
    expect(() => read(entries)).toThrow(/^context slot "voice": acceptedArtifactExtensions/);
  });

  it.each([
    [{}, "names neither a package (artifact) nor a file form (mimeTypes)"],
    [{ mimeTypes: ["*/*"] }, '"*/*" is no file form: write one like application/pdf, or a family like image/*'],
    [{ mimeTypes: [] }, "mimeTypes must be a list with at least one file form"],
    [{ mimeTypes: [PDF], kind: "file" }, "has the unknown key kind"],
    [{ artifact: 7 }, "artifact must be a package name"],
  ])("says what is wrong with %j", (entry, words) => {
    expect(() => read([VOICE, entry])).toThrow(
      new Error(`context slot "voice": acceptedArtifactExtensions[1] ${words}`),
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

describe("the entries of one slot cover an entry of another", () => {
  const anyPdf = { mimeTypes: [PDF] };
  const voicePdf = { artifact: VOICE, mimeTypes: [PDF] };
  it.each([
    // entries, entry of the other slot, covered
    [[VOICE], VOICE, true],
    [["@example/idea-artifact"], VOICE, false],
    [[VOICE], voicePdf, true],
    [["@example/idea-artifact"], voicePdf, false],
    [[voicePdf], VOICE, false],
    [[anyPdf], VOICE, false],
    // A sensitive item is offered only to a slot that names its package.
    [[anyPdf], voicePdf, false],
    [[anyPdf, voicePdf], voicePdf, true],
    [[{ artifact: "@example/idea-artifact", mimeTypes: [PDF] }], voicePdf, false],
    [[VOICE], anyPdf, false],
    [[voicePdf], anyPdf, false],
    [[anyPdf], anyPdf, true],
    [[anyPdf], { mimeTypes: [PDF, "image/png"] }, false],
    [[anyPdf, { mimeTypes: ["image/*"] }], { mimeTypes: [PDF, "image/png"] }, true],
    [[{ mimeTypes: ["image/*"] }], { mimeTypes: ["image/*"] }, true],
    [[{ mimeTypes: ["image/png"] }], { mimeTypes: ["image/*"] }, false],
    [[{ mimeTypes: ["image/*"] }], { mimeTypes: ["imagery/png"] }, false],
  ])("%j over %j: %s", (entries, other, covered) => {
    expect(contextEntriesCover(entries, other)).toBe(covered);
  });
});
