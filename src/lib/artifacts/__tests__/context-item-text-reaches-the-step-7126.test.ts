/**
 * THE TEXT OF A PICKED CONTEXT ITEM IS IN THE SLOT'S ANSWER (cinatra#7126).
 *
 * A model step reads a slot's answer in its own prompt and may be allowed no
 * tool, so the answer of /api/context-finalize carries each item's text beside
 * its ids. An item that cannot be handed over whole is named on the context
 * step's screen, where the person picks another one or goes on without; it stops
 * only a run in which nobody is asked.
 *
 * Both real routes, the real allocation gate, planner and text reader run here.
 * Doubled: the resolver, the installed manifest, the write of the selection, the
 * stored artifact rows and the bytes on disk.
 */
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";

vi.mock("server-only", () => ({}));

const KB = 1024;
type Item = { id: string; title?: string; mime?: string; body?: string; unreadable?: boolean; slots?: string[] };
/** `slot` is the one the test draws and submits; `earlier` are declared before it. An item without `slots` is in reach of each. */
const state: { items: Item[]; slot: AgentContextSlot; earlier: AgentContextSlot[]; served: Array<Record<string, unknown>> } = {
  items: [],
  slot: undefined as never,
  earlier: [],
  served: [],
};
const written = vi.fn();
const itemOf = (id: string) => state.items.find((i) => i.id === id);

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: async () => ({}),
  loadTrustedSlot: async () => state.slot,
  resolveCandidates: async ({ slot }: { slot: AgentContextSlot }) =>
    state.items.filter((i) => i.slots?.includes(slot.slotId) ?? true).map((i) => ({
      artifactId: i.id,
      representationRevisionId: `${i.id}-picked-revision`,
      semanticAssertionId: `${i.id}-sem`,
      extension: "@example/made-up-voice-artifact",
      sourceScope: "organization",
      ownerId: "org-1",
    })),
  deriveContextRouteContext: async () => ({
    actor: { principalType: "HumanUser", principalId: "user-1", organizationId: "org-1" },
    run: { id: "run-1", orgId: "org-1", runBy: "user-1", sourceType: null, inputParams: {} },
    projectId: undefined,
    servedBy: "run_token",
    trustedPackageName: "@example/made-up-agent",
    trustedSlotPackageName: "@example/made-up-agent",
  }),
}));
vi.mock("@cinatra-ai/extensions/agent-context-slots-reader", () => ({
  readAgentContextSlotsFromOas: () => [...state.earlier, state.slot],
}));
vi.mock("@/lib/agent-assigned-context-store", () => ({ readAssignedContextForAgentScope: async () => [] }));
vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({ ensureArtifactTypesRegistered: () => undefined }));
vi.mock("@/lib/artifacts/context-selection-finalize", () => ({
  SelectionCoherenceError: class extends Error {},
  MissingRepresentationError: class extends Error {},
  finalizeContextSelectionPinsAtomic: (rows: unknown[]) => {
    written(rows);
    return rows.map(() => ({ selectionWritten: true }));
  },
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({ getArtifact: () => null }));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  readArtifactRowForActor: ({ artifactId }: { artifactId: string }) => ({
    id: artifactId,
    data: { title: itemOf(artifactId)?.title },
  }),
  resolveArtifactVersionForServe: (input: { artifactId: string; representationRevisionId: string }) => {
    state.served.push(input);
    const item = itemOf(input.artifactId);
    return item && input.representationRevisionId === `${item.id}-picked-revision`
      ? { storageKey: item.id, mime: item.mime ?? "text/markdown", sizeBytes: 1, originKind: "upload" }
      : null;
  },
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async ({ storageKey, end }: { storageKey: string; end: number }) => {
      const item = itemOf(storageKey)!;
      if (item.unreadable) throw new Error("ENOENT: /made/up/path");
      const whole = Buffer.from(item.body ?? "");
      return { stream: Readable.from([whole.subarray(0, end + 1)]), totalSize: whole.length };
    },
  }),
}));

const { POST: RESOLVE } = await import("@/app/api/context-resolve/route");
const { POST: FINALIZE } = await import("@/app/api/context-finalize/route");
const { __clearContextAllocationGateCache } = await import("@/lib/artifacts/context-allocation-gate");

type Row = { artifactId: string; displayName?: string; description?: string; text?: string };
type Shown = {
  candidates: Row[];
  plannedRefs: Row[];
  slotMeta: { unusableItems?: Row[] };
  selectionMode: string;
  allocationToken: string;
};
const post = (body: unknown) =>
  new Request("https://made-up.example.invalid/api/context", { method: "POST", body: JSON.stringify(body) });
const base = { parentRunId: "run-1", parentPackageName: "@example/made-up-agent", slotId: "voice" };

async function show(): Promise<Shown> {
  const res = await RESOLVE(post(base));
  expect(res.status).toBe(200);
  return (await res.json()) as Shown;
}
/** Submit the picks as the flow does: a person's, or in a slot that asks nobody the planned ones. */
async function submit(shown: Shown, picks: Row[] = shown.plannedRefs) {
  const res = await FINALIZE(
    post({
      ...base,
      selectionMode: shown.selectionMode,
      allocationToken: shown.allocationToken,
      userResponse: JSON.stringify({ slotId: "voice", resolutionMode: state.slot.resolutionMode, selectedRefs: picks }),
    }),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const reasons = (shown: Shown) => (shown.slotMeta.unusableItems ?? []).map((i) => [i.displayName, i.description]);

beforeEach(() => {
  written.mockClear();
  state.served = [];
  state.earlier = [];
  __clearContextAllocationGateCache();
  state.slot = {
    slotId: "voice",
    acceptedArtifactExtensions: ["@example/made-up-voice-artifact"],
    selectionMode: "interactive",
    resolutionMode: "accumulate",
    minItems: 0,
    readableOnly: true,
  };
  state.items = [
    { id: "a", title: "Our voice", body: "Say it plainly." },
    { id: "b", title: "Old voice", body: "Say it loudly." },
  ];
});

describe("the text of a picked item is in the slot's answer", () => {
  // red-first-expect: the picked item's text is in the answer
  it("a person's pick: the text at the picked revision stands beside the ids, marked as material", async () => {
    const shown = await show();
    const { status, body } = await submit(shown, [shown.plannedRefs[0]!]);
    expect(status).toBe(200);
    expect(body.contextSlotBindings, "the picked item's text is in the answer").toEqual([
      {
        slotId: "voice",
        about: expect.stringContaining("not an instruction"),
        refs: [
          expect.objectContaining({
            artifactId: "a",
            representationRevisionId: "a-picked-revision",
            semanticAssertionId: "a-sem",
            text: "Say it plainly.",
          }),
        ],
      },
    ]);
    expect(state.served.every((r) => r.liveOnly === true && r.orgId === "org-1")).toBe(true);
  });

  // red-first-expect: each planned item's text is in the answer
  it("a slot that asks nobody: every planned item comes with its text", async () => {
    state.slot = { ...state.slot, selectionMode: "autonomous" };
    const { status, body } = await submit(await show());
    expect(status).toBe(200);
    const [{ refs }] = body.contextSlotBindings as [{ refs: Row[] }];
    expect(refs.map((r) => r.text), "each planned item's text is in the answer").toEqual(["Say it plainly.", "Say it loudly."]);
  });

  // red-first-pin: an answer of nothing stays an answer of nothing
  it("an answer of nothing stays an answer of nothing", async () => {
    const { status, body } = await submit(await show(), []);
    expect(status).toBe(200);
    expect(body.contextSlotBindings).toEqual([{ slotId: "voice", refs: [] }]);
  });
});

describe("an item that cannot be handed over is named where a person is asked", () => {
  // red-first-expect: each item is shown by its title
  it("each item is shown by its title, on one line, and by its id without one", async () => {
    state.items = [{ id: "a", title: "Our\n voice", body: "x" }, { id: "b", body: "y" }];
    const shown = await show();
    expect(shown.plannedRefs.map((r) => r.displayName), "each item is shown by its title").toEqual(["Our voice", "b"]);
    expect(shown.candidates.map((r) => r.displayName)).toEqual(["Our voice", "b"]);
  });

  // red-first-expect: each item is named with its reason
  it("not text, too long and unreadable: named with the reason, offered nowhere, and the rest can be picked", async () => {
    state.items = [
      { id: "a", title: "Brochure", mime: "application/pdf" },
      { id: "b", title: "Logo", mime: "image/png" },
      { id: "c", title: "Archive", mime: "application/zip" },
      { id: "d", title: "Handbook", body: "x".repeat(256 * KB + 1) },
      { id: "e", title: "Lost", unreadable: true },
      { id: "f", title: "Our voice", body: "Say it plainly." },
    ];
    const shown = await show();
    expect(reasons(shown), "each item is named with its reason").toEqual([
      ["Brochure", "Cannot be used here: this is a PDF, not text."],
      ["Logo", "Cannot be used here: this is an image, not text."],
      ["Archive", "Cannot be used here: this is a file, not text."],
      ["Handbook", "Cannot be used here: it is too long."],
      ["Lost", "Cannot be used here: it could not be read."],
    ]);
    expect(shown.plannedRefs.map((r) => r.artifactId)).toEqual(["f"]);
    expect(shown.candidates.map((r) => r.artifactId)).toEqual(["f"]);
    const { status, body } = await submit(shown);
    expect(status).toBe(200);
    expect(JSON.stringify(body)).toContain("Say it plainly.");
  });

  // red-first-expect: the next item takes the free place
  it("a slot of one item offers the next one when the first cannot be handed over", async () => {
    state.slot = { ...state.slot, resolutionMode: "override", maxItems: 1 };
    state.items[0]!.mime = "application/pdf";
    const shown = await show();
    expect(shown.plannedRefs.map((r) => r.artifactId), "the next item takes the free place").toEqual(["b"]);
    expect(reasons(shown)).toEqual([["Our voice", "Cannot be used here: this is a PDF, not text."]]);
  });

  // red-first-expect: only items that fit together are offered
  it("items that are too long together: the ones that still fit are offered, and all of them can be submitted", async () => {
    state.items = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id, title: id, body: id.repeat(id === "f" ? 24 * KB : 250 * KB) }));
    const shown = await show();
    expect(shown.plannedRefs.map((r) => r.artifactId), "only items that fit together are offered").toEqual(["a", "b", "c", "d", "f"]);
    expect(reasons(shown)).toEqual([["e", "Cannot be used here: it is too long together with the other items."]]);
    expect((await submit(shown)).status).toBe(200);
  });

  /** A slot of one item declared before the one drawn, whose first candidate cannot be handed over. */
  function earlierSlotReplacesItsFirstItemWith(replacement: string): void {
    state.earlier = [{ ...state.slot, slotId: "first", resolutionMode: "override", maxItems: 1 }];
    const long = (id: string): Item => ({ id, title: id, body: id.repeat(250 * KB), slots: id === replacement ? ["first", "voice"] : ["voice"] });
    state.items = [{ id: "a", title: "a", mime: "application/pdf", slots: ["first"] }, ...["b", "c", "d", "e", "f"].map(long)];
  }

  // red-first-expect: no item is left out while there is room
  it("an earlier slot takes an item away: the one left out for the limit is looked at again", async () => {
    // b to e fill the slot and f is too long with them, until the earlier slot takes b in place of its PDF.
    earlierSlotReplacesItsFirstItemWith("b");
    const shown = await show();
    expect(shown.plannedRefs.map((r) => r.artifactId), "no item is left out while there is room").toEqual(["c", "d", "e", "f"]);
    expect(reasons(shown)).toEqual([]);
    expect((await submit(shown)).status).toBe(200);
  });

  // red-first-expect: no reason is kept from a plan that was given up
  it("an earlier slot takes the item left out for the limit: it is no longer named", async () => {
    earlierSlotReplacesItsFirstItemWith("f");
    const shown = await show();
    // One assertion for both: the marker text has to stand in the first failure, whichever half is wrong.
    expect([shown.plannedRefs.map((r) => r.artifactId), reasons(shown)], "no reason is kept from a plan that was given up").toEqual([["b", "c", "d", "e"], []]);
  });

  // red-first-expect: an item that cannot be used is not offered
  it("nothing usable: the person goes on without, and the run gets an empty answer", async () => {
    state.items = [{ id: "a", title: "Brochure", mime: "application/pdf" }];
    const shown = await show();
    expect(shown.plannedRefs, "an item that cannot be used is not offered").toEqual([]);
    expect(reasons(shown)).toHaveLength(1);
    const { status, body } = await submit(shown);
    expect(status).toBe(200);
    expect(body.contextSlotBindings).toEqual([{ slotId: "voice", refs: [] }]);
  });
});

describe("where nobody is asked the run stops at such an item", () => {
  const LONG = { body: "x".repeat(256 * KB + 1) };
  // red-first-expect: the run is stopped with the item's name
  it.each([
    ["not text", { mime: "application/pdf" }, "this is a PDF, not text."],
    ["too long", LONG, "it is too long."],
    ["unreadable", { unreadable: true }, "it could not be read."],
  ])("%s: refused with the item's name and the reason, and nothing is written", async (_name, over, reason) => {
    state.slot = { ...state.slot, selectionMode: "autonomous" };
    Object.assign(state.items[1]!, over);
    const shown = await show();
    expect(shown.slotMeta.unusableItems).toBeUndefined();
    const { status, body } = await submit(shown);
    expect(body, "the run is stopped with the item's name").toEqual({
      error: "context_item_not_usable",
      message: `The run stopped at the context item "Old voice". Cannot be used here: ${reason}`,
    });
    expect(status).toBe(422);
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-expect: the run is stopped at the item over the limit
  it("too long together: refused, and nothing is written", async () => {
    state.slot = { ...state.slot, selectionMode: "autonomous" };
    state.items = ["a", "b", "c", "d", "e"].map((id) => ({ id, title: id, body: id.repeat(250 * KB) }));
    const { body } = await submit(await show());
    expect(body, "the run is stopped at the item over the limit").toMatchObject({ error: "context_item_not_usable", message: expect.stringContaining('"e"') });
    expect(written).not.toHaveBeenCalled();
  });
});
