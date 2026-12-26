/**
 * THE TEXT OF A PICKED CONTEXT ITEM IS IN THE SLOT'S ANSWER (cinatra#7126).
 *
 * A model step reads a slot's answer in its own prompt and may be allowed no
 * tool, so the answer of /api/context-finalize carries each item's text beside
 * its ids. Finalize checks the whole selection before writing anything,
 * including when a repair inherits an earlier answer.
 *
 * Both real routes, the real allocation gate, planner and text reader run here.
 * Doubled: the resolver, the installed manifest, the write of the selection, the
 * stored artifact rows and the bytes on disk.
 */
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";

vi.mock("server-only", () => ({}));

const KB = 1024;
type Item = {
  id: string;
  revisionId?: string;
  revisionOrgId?: string;
  mime?: string;
  body?: string | Buffer;
  diskBody?: string | Buffer;
  splitAt?: number;
  recorded?: number;
  unreadable?: boolean;
};
const revisionOf = (item: Item) => item.revisionId ?? `${item.id}-picked-revision`;
const state: { items: Item[]; slot: AgentContextSlot; inherited?: Row[]; served: Array<Record<string, unknown>> } = {
  items: [],
  slot: undefined as never,
  served: [],
};
const written = vi.fn();
const itemOf = (id: string) => state.items.find((i) => i.id === id);

vi.mock("@/lib/artifacts/context-route-io", () => ({
  readInstalledOasForPackage: async () => ({}),
  loadTrustedSlot: async () => state.slot,
  // Cut to the slot's maxItems unless asked not to, as the resolver does.
  resolveCandidates: async ({ slot, applyMaxItems }: { slot: AgentContextSlot; applyMaxItems?: boolean }) =>
    state.items
      .slice(0, applyMaxItems === false ? undefined : slot.maxItems)
      .map((i) => ({
        artifactId: i.id,
        representationRevisionId: revisionOf(i),
        semanticAssertionId: `${i.id}-sem`,
        extension: "@example/made-up-voice-artifact",
        sourceScope: "organization",
        ownerId: "org-1",
      })),
  deriveContextRouteContext: async () => ({
    actor: { principalType: "HumanUser", principalId: "user-1", organizationId: "org-1" },
    run: {
      id: "run-1",
      orgId: "org-1",
      runBy: "user-1",
      ...(state.inherited && {
        sourceType: "lifecycle_repair",
        parentRunId: "producing-run",
        inputParams: { lifecycleRepairRequest: { kind: "lifecycle_repair_request" } },
      }),
    },
    projectId: undefined,
    servedBy: "run_token",
    trustedPackageName: "@example/made-up-agent",
    trustedSlotPackageName: "@example/made-up-agent",
  }),
}));
vi.mock("@cinatra-ai/extensions/agent-context-slots-reader", () => ({
  readAgentContextSlotsFromOas: () => [state.slot],
}));
vi.mock("@/lib/artifacts/run-context-selections-store", () => ({
  readLatestRunContextAnswer: () => ({
    parentPackageName: base.parentPackageName,
    refs: state.inherited,
    selectedBy: "user",
  }),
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
  getArtifact: ({ artifactId }: { artifactId: string }) => {
    const item = itemOf(artifactId);
    return item ? { objectType: "voice", latestRepresentationRevisionId: revisionOf(item) } : null;
  },
}));
vi.mock("@/lib/artifacts/artifact-read", () => ({
  resolveArtifactVersionForServe: (input: { orgId: string; artifactId: string; representationRevisionId: string }) => {
    state.served.push(input);
    const item = itemOf(input.artifactId);
    return item && input.orgId === (item.revisionOrgId ?? "org-1") && input.representationRevisionId === revisionOf(item)
      ? {
          storageKey: item.id,
          mime: item.mime ?? "text/markdown",
          sizeBytes: item.recorded ?? Buffer.byteLength(item.body ?? ""),
          sha256: createHash("sha256").update(item.body ?? "").digest("hex"),
          originKind: "upload",
        }
      : null;
  },
}));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openRangeByStorageKey: async ({ storageKey, end }: { storageKey: string; end: number }) => {
      const item = itemOf(storageKey)!;
      if (item.unreadable) throw new Error("ENOENT: /made/up/path");
      const whole = Buffer.from(item.diskBody ?? item.body ?? "");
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

type Row = { artifactId: string; text?: string };
type Shown = {
  candidates: Row[];
  plannedRefs: Row[];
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
const invalidAfterPrefix = Buffer.concat([Buffer.alloc(600, 0x61), Buffer.from([0xc3, 0x28])]);
const acrossCap = "x".repeat(256 * KB - 1) + "€";

beforeEach(() => {
  written.mockClear();
  state.served = [];
  delete state.inherited;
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
    { id: "a", body: "Say it plainly." },
    { id: "b", body: "Say it loudly." },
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

  // red-first-expect: finalize refuses the Latin-1 CSV
  it("the content read returns replacement characters but finalize refuses the Latin-1 CSV", async () => {
    const head = "a,b\n".repeat(150);
    const body = Buffer.concat([Buffer.from(head), Buffer.from([0xe9, 0x2c, 0xf1, 0x0a])]);
    state.items = [{ id: "a", mime: "text/csv", body }];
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

    const result = await submit(await show());
    expect(result.body, "finalize refuses the Latin-1 CSV").toEqual({
      error: "context_item_not_usable",
      message: 'The run stopped at the context item "a" of the context step "Voice". Cannot be used here: this is a file, not text.',
    });
    expect(result.status).toBe(422);
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-pin: an answer of nothing stays an answer of nothing
  it("an answer of nothing stays an answer of nothing", async () => {
    const { status, body } = await submit(await show(), []);
    expect(status).toBe(200);
    expect(body.contextSlotBindings).toEqual([{ slotId: "voice", refs: [] }]);
  });

  // red-first-pin: an empty optional single pick reads no text and adds no about or refs
  it("an empty optional single pick reads no text and adds no about or refs", async () => {
    state.slot = { ...state.slot, resolutionMode: "override", maxItems: 1 };
    const shown = await show();
    expect(shown.plannedRefs).toHaveLength(1);
    const { status, body } = await submit(shown, []);
    expect(status).toBe(200);
    expect(body.contextSlotBindings).toEqual([{ slotId: "voice", refs: [] }]);
    expect(state.served).toEqual([]);
  });

  // red-first-pin: finalize refuses a newer revision after the step was drawn
  it("finalize refuses a newer revision after the step was drawn", async () => {
    const shown = await show();
    state.items[0] = { id: "a", revisionId: "a-newer-revision", body: "Newer text." };
    expect(await submit(shown)).toMatchObject({ status: 409, body: { error: "allocation_drift" } });
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-pin: finalize refuses an item deleted after the step was drawn
  it("finalize refuses an item deleted after the step was drawn", async () => {
    const shown = await show();
    state.items.shift();
    expect(await submit(shown)).toMatchObject({ status: 409, body: { error: "allocation_drift" } });
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-expect: finalize refuses another organization's stored revision
  it("the reader asks only in the run's organization for a revision stored in another", async () => {
    state.items = [{ id: "a", body: "Other organization's text.", revisionOrgId: "org-2" }];
    const result = await submit(await show());
    expect(result, "finalize refuses another organization's stored revision").toMatchObject({
      status: 422,
      body: { error: "context_item_not_usable" },
    });
    expect(state.served).toEqual([
      { orgId: "org-1", artifactId: "a", representationRevisionId: "a-picked-revision", liveOnly: true },
    ]);
    expect(written).not.toHaveBeenCalled();
  });
});

describe("a file of the recorded length with other bytes", () => {
  beforeEach(() => {
    state.items = [{ id: "a", body: "first", diskBody: "other" }];
  });

  // red-first-expect: the reader refuses changed bytes at the recorded length
  it("the reader refuses changed bytes even when replacement characters are allowed", async () => {
    const outcome = await readArtifactRepresentationText({
      orgId: "org-1",
      artifactId: "a",
      maxBytes: 5,
      allowReplacementCharacters: true,
    }).then(
      () => "read",
      (err: { reason?: string }) => err.reason,
    );
    expect(outcome, "the reader refuses changed bytes at the recorded length").toBe("damaged");
  });

  // red-first-expect: finalize refuses changed bytes at the recorded length
  it("finalize refuses changed bytes at the recorded length and writes nothing", async () => {
    const result = await submit(await show());
    expect(result, "finalize refuses changed bytes at the recorded length").toEqual({
      status: 422,
      body: {
        error: "context_item_not_usable",
        message: 'The run stopped at the context item "a" of the context step "Voice". Cannot be used here: its stored file is damaged.',
      },
    });
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-pin: a cut read does not compare the prefix with the whole file's digest
  it("a cut read does not compare the prefix with the whole file's digest", async () => {
    const read = await readArtifactRepresentationText({ orgId: "org-1", artifactId: "a", maxBytes: 3 });
    expect(read).toMatchObject({ text: "oth", truncated: true, bytesRead: 3, totalBytes: 5 });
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

describe.each(["interactive", "autonomous"] as const)("%s selection", (selectionMode) => {
  beforeEach(() => {
    state.slot = { ...state.slot, selectionMode };
  });

  const LONG = { body: "x".repeat(256 * KB + 1) };
  // red-first-expect: finalize refuses the item by id
  it.each([
    ["not text", { mime: "application/pdf" }, "this is a PDF, not text."],
    ["invalid UTF-8 after a valid prefix", { body: invalidAfterPrefix }, "this is a file, not text."],
    ["character across the cap", { body: acrossCap }, "it is too long."],
    ["too long", LONG, "it is too long."],
    ["unreadable", { unreadable: true }, "it could not be read."],
    ["damaged", { recorded: 100 * KB }, "its stored file is damaged."],
  ])("%s: refused with the item's id and the reason, and nothing is written", async (_name, over, reason) => {
    Object.assign(state.items[1]!, over);
    const shown = await show();
    const picks = selectionMode === "interactive" ? shown.candidates : shown.plannedRefs;
    const { status, body } = await submit(shown, picks);
    expect(body, "finalize refuses the item by id").toEqual({
      error: "context_item_not_usable",
      message: `The run stopped at the context item "b" of the context step "Voice". Cannot be used here: ${reason}`,
    });
    expect(status).toBe(422);
    expect(written).not.toHaveBeenCalled();
  });

  // red-first-expect: finalize refuses one byte over the slot limit
  it("accepts 1 MB of UTF-8 text and refuses one more byte before writing", async () => {
    const full = "é".repeat(128 * KB);
    state.items = ["a", "b", "c", "d"].map((id) => ({ id, body: full }));
    expect((await submit(await show())).status).toBe(200);
    written.mockClear();
    __clearContextAllocationGateCache();
    state.items.push({ id: "e", body: "x" });
    const { status, body } = await submit(await show());
    expect(body, "finalize refuses one byte over the slot limit").toEqual({
      error: "context_selection_too_long",
      message:
        'The run stopped at the context step "Voice". The items are too long together: one step takes at most 1 MB of text. Fewer or shorter items fit.',
    });
    expect(status).toBe(422);
    expect(written).not.toHaveBeenCalled();
  });
});

// red-first-expect: Regenerate stops at the damaged item by id
it("Regenerate inherits a damaged item and stops with the same sentence as a first run", async () => {
  state.items[1]!.recorded = 100 * KB;
  const shown = await show();
  const pick = [shown.plannedRefs[1]!];
  const first = await submit(shown, pick);

  state.inherited = pick;
  const repair = await show();
  expect(repair.selectionMode).toBe("autonomous");
  expect(ids(repair.plannedRefs)).toEqual(["b"]);
  const result = await submit(repair);
  expect(result, "Regenerate stops at the damaged item by id").toEqual({
    status: 422,
    body: {
      error: "context_item_not_usable",
      message: 'The run stopped at the context item "b" of the context step "Voice". Cannot be used here: its stored file is damaged.',
    },
  });
  expect(result).toEqual(first);
  expect(written).not.toHaveBeenCalled();
});
