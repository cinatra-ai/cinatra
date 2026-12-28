// A stored row whose type nobody registers stays readable, and nothing new is
// written under that type. Core registers no type for a post of an outside site
// and none for an email thread (cinatra#4523): the ids below are such types.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: vi.fn(),
  getObjectById: vi.fn(),
  listObjectsByFilter: vi.fn(),
  softDeleteObject: vi.fn(),
}));

// It answers each id with confidence, so only the check for registered types can refuse a save.
vi.mock("../classifier", () => ({ classifyObject: vi.fn() }));

vi.mock("../graphiti-client", () => ({
  addEpisode: vi.fn(),
  deleteEpisode: vi.fn(),
  searchNodes: vi.fn(async () => ({ nodes: [] })),
  getEpisodes: vi.fn(async () => ({ episodes: [] })),
  identityHashToUuid: (h: string) => h,
}));

import { getObjectById, listObjectsByFilter, upsertObjectAndEnqueue } from "@/lib/objects-store";
import { classifyObject } from "../classifier";
import { registerAllObjectTypes } from "../integration/register-types";
import { createObjectsPrimitiveHandlers } from "../mcp/handlers";
import { objectTypeRegistry } from "../registry";

const ACTOR = {
  actorType: "model",
  source: "agent",
  ...({ orgId: "org-1", agentId: "a1", runId: "r1" } as unknown as Record<string, unknown>),
} as never;

const row = (type: string) => ({
  id: "obj-1",
  type,
  parentId: null,
  parentType: null,
  data: { title: "A stored row" },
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

const call = (primitiveName: string, input: Record<string, unknown>) =>
  ({ primitiveName, input, actor: ACTOR, mode: "agentic" }) as never;

beforeEach(() => {
  vi.mocked(upsertObjectAndEnqueue).mockReset();
  vi.mocked(classifyObject).mockReset();
  objectTypeRegistry._clearForTests();
  registerAllObjectTypes();
});

describe.each([
  ["@cinatra-ai/wordpress:post", "content"],
  ["@cinatra-ai/email:thread", "report"],
])("a stored row of %s", (type, formerCategory) => {
  it("has a type that core does not register", () => {
    expect(objectTypeRegistry.resolve(type)).toBeNull();
  });

  it("is still read and listed", async () => {
    vi.mocked(getObjectById).mockReturnValue(row(type) as never);
    vi.mocked(listObjectsByFilter).mockReturnValue([row(type)] as never);
    const handlers = createObjectsPrimitiveHandlers();
    const got = (await handlers.objects_get(call("objects_get", { objectId: "obj-1" }))) as { object: { type: string } };
    expect(got.object.type).toBe(type);
    const all = (await handlers.objects_list(call("objects_list", {}))) as { items: { type: string }[] };
    expect(all.items.map((item) => item.type)).toEqual([type]);
    const byCategory = (await handlers.objects_list(call("objects_list", { category: formerCategory }))) as { items: unknown[] };
    expect(byCategory.items).toEqual([]);
  });

  it("gets no new row beside it", async () => {
    vi.mocked(classifyObject).mockResolvedValue({
      type,
      normalizedData: { title: "new" },
      confidence: 0.99,
      isNewType: false,
      inferredTypeName: null,
      inferredCategory: null,
      canonicalKeys: null,
    } as never);
    const refusal = await Promise.resolve(
      createObjectsPrimitiveHandlers().objects_save(call("objects_save", { rawData: { title: "new" }, typeHint: type })),
    ).catch((error: unknown) => error);
    expect(classifyObject).toHaveBeenCalledOnce();
    expect(refusal).toMatchObject({ code: "OBJECTS_TYPE_NOT_REGISTERED", details: { attemptedType: type } });
    expect(upsertObjectAndEnqueue).not.toHaveBeenCalled();
  });
});
