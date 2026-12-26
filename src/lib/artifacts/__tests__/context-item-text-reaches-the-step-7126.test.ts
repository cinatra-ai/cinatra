/**
 * THE TEXT OF A PICKED CONTEXT ITEM IS IN THE SLOT'S ANSWER (cinatra#7126).
 *
 * A model step reads a slot's answer in its own prompt and may be allowed no
 * tool, so the answer of /api/context-finalize carries each item's text beside
 * its ids. An item that cannot be handed over whole is named on the context
 * step's screen, where the person picks another one or goes on without; it stops
 * only a run in which nobody is asked. The limit on the texts together holds for
 * the pick, not for an item: each item stays offered, the first offer fits, and
 * a pick that is too long is refused.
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
type Item = { id: string; title?: string; mime?: string; body?: string | Buffer; splitAt?: number; recorded?: number; unreadable?: boolean; slots?: string[] };
/** `slot` is the one the test draws and submits; `earlier` are declared before it. An item without `slots` is in reach of
 *  each. `recorded` is the size the revision records, where the file on disk no longer has it. */
const state: { items: Item[]; slot: AgentContextSlot; earlier: AgentContextSlot[]; served: Array<Record<string, unknown>> } = {
  items: [],
  slot: undefined as never,
  earlier: [],
  served: [],
};
const written = vi.fn();
const opened = vi.fn();
const itemOf = (id: string) => state.items.find((i) => i.id === id);

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: async () => ({}),
  loadTrustedSlot: async () => state.slot,
  // Cut to the slot's maxItems unless asked not to, as the resolver does.
  resolveCandidates: async ({ slot, applyMaxItems }: { slot: AgentContextSlot; applyMaxItems?: boolean }) =>
    state.items
      .filter((i) => i.slots?.includes(slot.slotId) ?? true)
      .slice(0, applyMaxItems === false ? undefined : slot.maxItems)
      .map((i) => ({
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
vi.mock("@/lib/objects/artifact-claim-store", () => ({ readArtifactTypeClaimsForOrg: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-service", () => ({
  getArtifact: ({ artifactId }: { artifactId: string }) =>
    itemOf(artifactId)
      ? { objectType: "voice", latestRepresentationRevisionId: `${artifactId}-picked-revision` }
      : null,
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  readArtifactRowForActor: ({ artifactId }: { artifactId: string }) => ({
    id: artifactId,
    data: { title: itemOf(artifactId)?.title },
  }),
  resolveArtifactVersionForServe: (input: { artifactId: string; representationRevisionId: string }) => {
    state.served.push(input);
    const item = itemOf(input.artifactId);
    return item && input.representationRevisionId === `${item.id}-picked-revision`
      ? {
          storageKey: item.id,
          mime: item.mime ?? "text/markdown",
          sizeBytes: item.recorded ?? Buffer.byteLength(item.body ?? ""),
          originKind: "upload",
        }
      : null;
  },
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async ({ storageKey, end }: { storageKey: string; end: number }) => {
      opened(storageKey);
      const item = itemOf(storageKey)!;
      if (item.unreadable) throw new Error("ENOENT: /made/up/path");
      const whole = Buffer.from(item.body ?? "");
      const range = whole.subarray(0, end + 1);
      const chunks = item.splitAt === undefined ? [range] : [range.subarray(0, item.splitAt), range.subarray(item.splitAt)];
      return { stream: Readable.from(chunks), totalSize: whole.length };
    },
  }),
}));

const { POST: RESOLVE } = await import("@/app/api/context-resolve/route");
const { POST: FINALIZE } = await import("@/app/api/context-finalize/route");
const { __clearContextAllocationGateCache } = await import("@/lib/artifacts/context-allocation-gate");
const { readArtifactRepresentationText } = await import("@/lib/artifacts/artifact-representation-text");
const { extensionArtifactContentRead } = await import("@/lib/artifacts/extension-artifact-reads");

type Row = { textBytes?: number; artifactId: string; displayName?: string; description?: string; text?: string };
type Shown = {
  candidates: Row[];
  plannedRefs: Row[];
  slotMeta: { textRoomBytes?: number; unusableItems?: Row[]; moreItems?: Row[] };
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
const ids = (rows: Row[] | undefined) => (rows ?? []).map((r) => r.artifactId);
/** Items by id, each `kb` kilobytes long. */
const sized = (...sizes: Array<[string, number]>): Item[] => sizes.map(([id, kb]) => ({ id, title: id, body: id.repeat(kb * KB) }));
const reasons = (shown: Shown) => (shown.slotMeta.unusableItems ?? []).map((i) => [i.displayName, i.description]);

const invalidAfterPrefix = Buffer.concat([Buffer.alloc(600, 0x61), Buffer.from([0xc3, 0x28])]);
const acrossCap = "x".repeat(256 * KB - 1) + "€";

beforeEach(() => {
  written.mockClear();
  opened.mockClear();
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
    expect(refs.map((r) => [r.artifactId, r.text]), "each planned item's text is in the answer").toEqual([
      ["a", "Say it plainly."],
      ["b", "Say it loudly."],
    ]);
  });

  // red-first-expect: finalize preserves a character split between chunks
  it("finalize preserves a character split between chunks", async () => {
    const text = "a€b";
    state.items = [{ id: "a", body: text, splitAt: 2 }];
    const { status, body } = await submit(await show());
    expect(status).toBe(200);
    expect(body.contextSlotBindings, "finalize preserves a character split between chunks").toMatchObject([
      { refs: [{ text }] },
    ]);
  });

  // red-first-expect: invalid UTF-8 after a valid prefix is named and never offered
  it("refuses invalid UTF-8 beyond the upload sample", async () => {
    state.items = [{ id: "a", title: "Notes", body: invalidAfterPrefix }];
    const shown = await show();
    expect(reasons(shown), "invalid UTF-8 after a valid prefix is named and never offered").toEqual([
      ["Notes", "Cannot be used here: this is a file, not text."],
    ]);
    expect(shown.candidates).toEqual([]);
    expect(shown.plannedRefs).toEqual([]);
  });

  // red-first-expect: the context step names the Latin-1 CSV and never offers it
  it("the content read returns replacement characters but the context step refuses the Latin-1 CSV", async () => {
    const head = "a,b\n".repeat(150);
    const body = Buffer.concat([Buffer.from(head), Buffer.from([0xe9, 0x2c, 0xf1, 0x0a])]);
    state.items = [{ id: "a", title: "Rows", mime: "text/csv", body }];
    const read = await extensionArtifactContentRead(
      {
        orgId: "org-1",
        runId: "run-1",
        audit: async () => {},
        admission: {
          packageName: base.parentPackageName,
          packageVersion: null,
          admittedPackages: state.slot.acceptedArtifactExtensions,
          admittedTypes: ["voice"],
          declarationDigest: "made-up",
        },
      },
      { artifactId: "a" },
    );
    expect(read).toMatchObject({ truncated: false, text: head + "\uFFFD,\uFFFD\n" });

    const shown = await show();
    expect(reasons(shown), "the context step names the Latin-1 CSV and never offers it").toEqual([
      ["Rows", "Cannot be used here: this is a file, not text."],
    ]);
    expect(shown.candidates).toEqual([]);
    expect(shown.plannedRefs).toEqual([]);
    expect(ids(shown.slotMeta.moreItems)).toEqual([]);
  });

  // red-first-expect: a character across the cap makes the item too long
  it("a character across the cap makes the item too long", async () => {
    state.items = [{ id: "a", title: "Notes", body: acrossCap }];
    expect(reasons(await show()), "a character across the cap makes the item too long").toEqual([
      ["Notes", "Cannot be used here: it is too long."],
    ]);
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

  it("keeps an emoji whole as the 200th character of a title", async () => {
    const title = "a".repeat(199) + "🌿";
    state.items = [{ id: "a", title, body: "x" }];
    expect((await show()).plannedRefs[0]?.displayName).toBe(title);
  });

  it("cuts a longer title at 200 code points", async () => {
    const first200 = "🌿" + "a".repeat(199);
    state.items = [{ id: "a", title: first200 + "more", body: "x" }];
    expect((await show()).plannedRefs[0]?.displayName).toBe(first200);
  });

  it("replaces a NUL and a lone surrogate in a title with spaces", async () => {
    state.items = [{ id: "a", title: "One\0two\uD800three", body: "x" }];
    expect((await show()).plannedRefs[0]?.displayName).toBe("One two three");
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
      { id: "g", title: "Cut", body: "x".repeat(50 * KB), recorded: 100 * KB },
    ];
    const shown = await show();
    expect(reasons(shown), "each item is named with its reason").toEqual([
      ["Brochure", "Cannot be used here: this is a PDF, not text."],
      ["Logo", "Cannot be used here: this is an image, not text."],
      ["Archive", "Cannot be used here: this is a file, not text."],
      ["Handbook", "Cannot be used here: it is too long."],
      ["Lost", "Cannot be used here: it could not be read."],
      ["Cut", "Cannot be used here: its stored file is damaged."],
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
    // The resolver's own list is cut to the one item that cannot be used; a person picks from the slot's.
    expect(ids(shown.candidates)).toEqual(["b"]);
    expect(reasons(shown)).toEqual([["Our voice", "Cannot be used here: this is a PDF, not text."]]);
  });

  // red-first-expect: the first offer is picked from the slot's items after an earlier slot's take
  it("an earlier slot takes an item away: the first offer is measured on what is left", async () => {
    // The earlier slot takes b in place of its PDF, so c to f are left. The resolver lists c twice.
    state.earlier = [{ ...state.slot, slotId: "first", resolutionMode: "override", maxItems: 1 }];
    const long = (id: string): Item => ({ id, title: id, body: id.repeat(250 * KB), slots: id === "b" ? ["first", "voice"] : ["voice"] });
    state.items = [{ id: "a", title: "a", mime: "application/pdf", slots: ["first"] }, ...["b", "c", "c", "d", "e", "f"].map(long)];
    const shown = await show();
    expect(ids(shown.plannedRefs), "the first offer is picked from the slot's items after an earlier slot's take").toEqual([
      "c",
      "d",
      "e",
      "f",
    ]);
    expect(opened.mock.calls).toEqual([["b"], ["c"], ["d"], ["e"], ["f"]]);
    expect(reasons(shown)).toEqual([]);
    expect((await submit(shown)).status).toBe(200);
  });

  // red-first-pin: a person can decline the preselected item of an optional single pick
  it("a person can decline the preselected item of an optional single pick", async () => {
    state.slot = { ...state.slot, resolutionMode: "override", minItems: 0, maxItems: 1 };
    state.items = [{ id: "a", title: "Our voice", body: "Say it plainly." }];
    const shown = await show();
    expect(ids(shown.candidates)).toEqual(["a"]);
    expect(ids(shown.plannedRefs)).toEqual(["a"]);

    const { status, body } = await submit(shown, []);
    expect(status).toBe(200);
    expect(body.contextSlotBindings).toEqual([{ slotId: "voice", refs: [] }]);
    expect(body.wrote).toBe(false);
    expect(written).toHaveBeenCalledTimes(1);
    expect(written).toHaveBeenCalledWith([]);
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

describe("the limit on the texts together holds for the pick, not for an item", () => {
  const TOO_LONG_TOGETHER = {
    error: "context_selection_too_long",
    message:
      'The run stopped at the context step "Voice". The items are too long together: one step takes at most 1 MB of text. Fewer or shorter items fit.',
  };

  // red-first-expect: the card receives the UTF-8 bytes finalize counts
  it("accepts exactly the room and refuses one more byte at the named step", async () => {
    const full = "é".repeat(128 * KB);
    state.items = ["a", "b", "c", "d"].map((id) => ({ id, body: full }));
    state.items.push({ id: "e", body: "x" });
    const shown = await show();
    const sizes = (rows: Row[]) => rows.map((row) => row.textBytes);
    const picked = Array(4).fill(256 * KB);
    expect(sizes(shown.candidates), "the card receives the UTF-8 bytes finalize counts").toEqual([...picked, 1]);
    expect(sizes(shown.plannedRefs)).toEqual(picked);
    expect(shown.slotMeta.moreItems?.[0]?.textBytes).toBe(1);
    expect(shown.slotMeta.textRoomBytes).toBe(1024 * KB);
    expect((await submit(shown)).status).toBe(200);
    expect(await submit(shown, shown.candidates)).toEqual({ status: 422, body: TOO_LONG_TOGETHER });
  });

  // red-first-expect: the first offer stops at the first item that does not fit
  it("leaves even a shorter item after the cutoff unpicked", async () => {
    state.items = sized(["a", 250], ["b", 250], ["c", 250], ["d", 250], ["e", 250], ["f", 24]);
    const shown = await show();
    expect(ids(shown.plannedRefs), "the first offer stops at the first item that does not fit").toEqual(["a", "b", "c", "d"]);
    expect(ids(shown.slotMeta.moreItems)).toEqual(["e", "f"]);
    expect(ids(shown.candidates)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect((await submit(shown)).status).toBe(200);
    expect((await submit(shown, shown.candidates.filter((c) => c.artifactId !== "a"))).status).toBe(200);
  });

  // red-first-expect: a pick that is too long is refused
  it("a person's pick that is too long together is refused with a sentence, and nothing is written", async () => {
    state.items = sized(["a", 250], ["b", 250], ["c", 250], ["d", 250], ["e", 250]);
    const shown = await show();
    const { status, body } = await submit(shown, shown.candidates);
    expect(body, "a pick that is too long is refused").toEqual(TOO_LONG_TOGETHER);
    expect(status).toBe(422);
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-expect: the initial pick is empty when the fitting prefix falls short
  it.each([5, 1_000_000_000])("leaves all five rows unpicked for a minimum of %i", async (minItems) => {
    state.slot = { ...state.slot, minItems };
    state.items = sized(["a", 256], ["b", 256], ["c", 256], ["d", 256], ["e", 256]);
    const shown = await show();
    expect(shown.plannedRefs, "the initial pick is empty when the fitting prefix falls short").toEqual([]);
    expect(ids(shown.candidates)).toEqual(["a", "b", "c", "d", "e"]);
    expect(shown.slotMeta.moreItems).toEqual(shown.candidates);
    const { status, body } = await submit(shown, shown.candidates);
    expect(status).toBe(422);
    if (minItems === 5) expect(body).toEqual(TOO_LONG_TOGETHER);
    else expect(body.error).toBe("below_min_items");
    expect(written).not.toHaveBeenCalled();
  }, 3_000);

  // red-first-expect: all forty unreadable items are named
  it("reads each item once before applying maxItems", async () => {
    state.slot = { ...state.slot, maxItems: 1 };
    const lost = Array.from({ length: 40 }, (_, i) => ({ id: `a-${i}`, title: `Lost ${i}`, unreadable: true }));
    state.items = [...lost, { id: "z", body: "Short" }];
    const shown = await show();
    expect(shown.slotMeta.unusableItems?.map((row) => row.displayName), "all forty unreadable items are named")
      .toEqual(lost.map((item) => item.title));
    expect(ids(shown.candidates)).toEqual(["z"]);
    expect(ids(shown.plannedRefs)).toEqual(["z"]);
    expect(opened.mock.calls).toEqual(state.items.map(({ id }) => [id]));
  });

  // red-first-pin: two short items are both picked
  it("two short items are both picked", async () => {
    const shown = await show();
    expect(ids(shown.plannedRefs)).toEqual(["a", "b"]);
    expect(shown.slotMeta.moreItems).toBeUndefined();
  });

  // red-first-expect: too few items leave the offer empty
  it("offers both short items unpicked when three are required", async () => {
    state.slot = { ...state.slot, minItems: 3 };
    const shown = await show();
    expect(shown.plannedRefs, "too few items leave the offer empty").toEqual([]);
    expect(ids(shown.slotMeta.moreItems)).toEqual(["a", "b"]);
  });
});

describe("a file that is not as long as its revision records", () => {
  // red-first-expect: a damaged file is refused
  it.each([
    ["cut short", 100 * KB, 50 * KB],
    ["longer", 10, 20],
    ["cut short beyond the read cap", 400 * KB, 300 * KB],
  ])("%s: the one reader of a text refuses it", async (_name, recorded, held) => {
    state.items = [{ id: "a", body: "x".repeat(held), recorded }];
    const outcome = await readArtifactRepresentationText({
      orgId: "org-1",
      artifactId: "a",
      representationRevisionId: "a-picked-revision",
      knownLatestRevisionId: "a-picked-revision",
    }).then(
      () => "read",
      (err: { reason?: string }) => err.reason,
    );
    expect(outcome, "a damaged file is refused").toBe("damaged");
  });

  // red-first-pin: an empty file that is recorded as empty is read
  it("an empty file that is recorded as empty is read", async () => {
    state.items = [{ id: "a", body: "" }];
    const read = await readArtifactRepresentationText({
      orgId: "org-1",
      artifactId: "a",
      representationRevisionId: "a-picked-revision",
      knownLatestRevisionId: "a-picked-revision",
    });
    expect([read.text, read.truncated]).toEqual(["", false]);
  });
});

describe("where nobody is asked the run stops at such an item", () => {
  const LONG = { body: "x".repeat(256 * KB + 1) };
  // red-first-expect: the run is stopped with the item's name
  it.each([
    ["not text", { mime: "application/pdf" }, "this is a PDF, not text."],
    ["invalid UTF-8 after a valid prefix", { body: invalidAfterPrefix }, "this is a file, not text."],
    ["character across the cap", { body: acrossCap }, "it is too long."],
    ["too long", LONG, "it is too long."],
    ["unreadable", { unreadable: true }, "it could not be read."],
    ["damaged", { recorded: 100 * KB }, "its stored file is damaged."],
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

  // red-first-expect: the run is stopped at items too long together
  it("too long together: refused, and nothing is written", async () => {
    state.slot = { ...state.slot, selectionMode: "autonomous" };
    state.items = sized(["a", 250], ["b", 250], ["c", 250], ["d", 250], ["e", 250]);
    const { body } = await submit(await show());
    expect(body, "the run is stopped at items too long together").toMatchObject({ error: "context_selection_too_long" });
    expect(written).not.toHaveBeenCalled();
  });
});
