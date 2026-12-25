// cinatra#7136: the bound of a type's published LIST OF RECORDS, on the write.
//
// A type declares a field as a list of records (`x-cinatra-published`, a map of
// record keys to `text` or `address`). A read returns such a list whole or not
// at all, so the write refuses what a read would cut: a list over the bound, a
// record a read would return only in part, and a write over a stored list of
// that kind. Every type, field and key below is made up.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: vi.fn(),
  getObjectById: vi.fn(),
  listObjectsByFilter: vi.fn(),
  softDeleteObject: vi.fn(),
}));
vi.mock("@/lib/objects-dual-write", () => ({ shadowUpsertObject: vi.fn() }));
vi.mock("../classifier", () => ({ classifyObject: vi.fn() }));
vi.mock("../graphiti-client", () => ({
  addEpisode: vi.fn(),
  deleteEpisode: vi.fn(),
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  getEpisodes: vi.fn(async () => ({ episodes: [] })),
  identityHashToUuid: (h: string) => `uuid-${h}`,
}));

import { createObjectsPrimitiveHandlers } from "../mcp/handlers";
import { getObjectById, upsertObjectAndEnqueue } from "@/lib/objects-store";
import { objectTypeRegistry } from "../registry";

const NOTICE = "@fixture-scope/notice-artifact:notice";

objectTypeRegistry.register(
  {
    type: NOTICE,
    category: "report",
    description: "Notice",
    publishedFields: [
      {
        field: "postings",
        kind: "records",
        keys: [
          { key: "board", kind: "text" },
          { key: "link", kind: "address" },
        ],
      },
    ],
  } as never,
  "@fixture-scope/notice-artifact",
);

const mockUpsert = upsertObjectAndEnqueue as unknown as ReturnType<typeof vi.fn>;
const mockGet = getObjectById as unknown as ReturnType<typeof vi.fn>;

const ACTOR = {
  actorType: "model",
  source: "agent",
  ...({ orgId: "org-1", agentId: "a1", runId: "r1" } as unknown as Record<string, unknown>),
} as never;

const posting = (n: number) => ({ board: `board-${n}`, link: `https://boards.example.com/${n}` });
const postings = (count: number) => Array.from({ length: count }, (_, i) => posting(i));

function stored(data: Record<string, unknown>) {
  mockGet.mockReturnValue({
    id: "obj-1",
    type: NOTICE,
    parentId: null,
    parentType: null,
    data,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    createdBy: null,
    orgId: "org-1",
    source: "agent",
    runId: "r1",
    agentId: "a1",
    packageVersion: null,
    agentSpecVersion: null,
    version: 1,
    deletedAt: null,
  });
}

const update = (data: Record<string, unknown>) =>
  createObjectsPrimitiveHandlers().objects_update({
    primitiveName: "objects_update",
    input: { objectId: "obj-1", data },
    actor: ACTOR,
    mode: "agentic",
  });

beforeEach(() => {
  mockUpsert.mockReset();
  mockGet.mockReset();
  mockUpsert.mockReturnValue({ changeSetId: "cs-1" });
});

describe("cinatra#7136: a published list of records on objects_update", () => {
  it("writes a list up to the bound", async () => {
    stored({ postings: postings(49) });
    await update({ postings: postings(50) });
    expect(mockUpsert).toHaveBeenCalledTimes(1);
  });

  it("refuses the entry that no longer fits, with a sentence that says the list is full", async () => {
    stored({ postings: postings(50) });
    await expect(update({ postings: postings(51) })).rejects.toMatchObject({
      code: "OBJECTS_PUBLISHED_RECORDS_REFUSED",
      message:
        "The list 'postings' on this item is full: it holds at most 50 entries, so the new entry was not written. Nothing was written.",
    });
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it.each([
    ["a value that is no list", "board-1"],
    ["an entry with a key the type does not declare", [{ ...posting(1), token: "x" }]],
    ["an address a read leaves out", [{ board: "b", link: "https://user:pw@boards.example.com/1" }]],
    ["an entry that states nothing", [{ board: "" }]],
  ])("refuses %s", async (_label, value) => {
    stored({});
    await expect(update({ postings: value })).rejects.toMatchObject({
      code: "OBJECTS_PUBLISHED_RECORDS_REFUSED",
    });
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("never writes over a stored list a read cannot return whole", async () => {
    stored({ postings: postings(51) });
    await expect(update({ postings: [posting(99)] })).rejects.toMatchObject({
      message: expect.stringContaining("is not written over"),
    });
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it("does not judge the list when the patch does not name it", async () => {
    stored({ postings: postings(51) });
    await update({ note: "hello" });
    expect(mockUpsert).toHaveBeenCalledTimes(1);
  });
});
