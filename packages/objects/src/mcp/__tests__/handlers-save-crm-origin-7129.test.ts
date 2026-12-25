/**
 * One contact or company has ONE row, whichever road names it (cinatra#7129):
 * the first write, the repair of that write, and a reader that knows only the
 * record's CRM, workspace and number. Two CRMs, or two workspaces of one CRM,
 * that use the same number have two rows.
 *
 * The identity and the row id are the real ones; the store is a stateful fake of
 * the row read and the upsert. Every name here is a fixture.
 *
 * red-first-expect: expected 
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; orgId: string; version: number; deletedAt: string | null };

/** The stored rows, keyed by object id. */
const store = new Map<string, Row>();

vi.mock("@/lib/objects-store", () => ({
  upsertObjectAndEnqueue: vi.fn(
    (input: {
      upsertInput: Record<string, unknown> & { id: string; orgId: string };
      collisionGuard?: { expectedVersion: number | null; expectedProjectId: string | null };
    }) => {
      const id = input.upsertInput.id;
      const existing = store.get(id);
      if (existing) {
        const guard = input.collisionGuard;
        if (guard && (guard.expectedVersion === null || guard.expectedVersion !== existing.version)) {
          const err = new Error("precondition did not hold");
          (err as Error & { code: string }).code = "OBJECTS_WRITE_PRECONDITION_FAILED";
          throw err;
        }
        const next = { ...existing, data: input.upsertInput.data, version: existing.version + 1 };
        store.set(id, next as Row);
        return { ...next, changeSetId: "cs-u" };
      }
      const row = {
        ...input.upsertInput,
        id,
        version: 1,
        deletedAt: null,
        projectId: null,
      } as unknown as Row;
      store.set(id, row);
      return { ...row, changeSetId: "cs-i" };
    },
  ),
  getObjectById: vi.fn(
    (id: string, scope: { orgId: string | null }, _actor?: unknown, options?: { allowDeleted?: boolean }) => {
      const row = store.get(id);
      if (!row) return null;
      if (scope.orgId !== null && row.orgId !== scope.orgId) return null;
      if (row.deletedAt && !options?.allowDeleted) return null;
      return row;
    },
  ),
  listObjectsByFilter: vi.fn(() => []),
  softDeleteObject: vi.fn(),
}));

vi.mock("@cinatra-ai/mcp-server", () => ({
  mcpRequestContextStorage: { getStore: () => undefined, run: async (_s: unknown, fn: () => unknown) => fn() },
}));
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [] }),
}));

const TYPE = "@fixture-scope/fixture-entries:contact";

vi.mock("../../classifier", () => ({
  classifyObject: vi.fn(async (rawData: Record<string, unknown>) => ({
    type: TYPE,
    confidence: 0.9,
    isNewType: false,
    normalizedData: { ...rawData },
    inferredTypeName: null,
    inferredCategory: null,
    canonicalKeys: null,
  })),
}));

vi.mock("../../graphiti-client", async (original) => ({
  ...(await original<typeof import("../../graphiti-client")>()),
  searchNodes: vi.fn(async () => ({ nodes: [] })),
}));

vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({
  assertDraftableWriteAllowed: async () => {},
}));

vi.mock("@/lib/authz/enforce-resource-access", () => ({
  enforceResourceAccess: vi.fn(async () => {}),
  kernelActorForRead: vi.fn(() => ({})),
}));
vi.mock("@/lib/project-writable", () => ({
  assertProjectWritable: async () => {},
  assertProjectWritableSync: () => {},
}));

import { handlers, objectIdForIdentity } from "../handlers";
import { objectTypeRegistry } from "../../registry";

objectTypeRegistry.register(
  { type: TYPE, category: "record", description: "CRM entry fixture" } as never,
  "@fixture-scope/fixture-entries",
);

const ORG = "org-1";
const ACTOR = { actorType: "user", source: "a2a", orgId: ORG, userId: "usr-1", runId: "run-1" };

const save = (rawData: Record<string, unknown>) =>
  handlers["objects_save"]({
    primitiveName: "objects_save",
    input: { rawData, typeHint: TYPE },
    actor: ACTOR,
    mode: "agentic",
  } as never) as Promise<Record<string, unknown>>;

const written = {
  type: "contact",
  external_id: "7",
  external_source: "@example/crm-one",
  external_workspace: "ws-1",
  name: "Ada",
};

beforeEach(() => {
  store.clear();
  delete process.env.A2A_DEV_BYPASS;
});

describe("one CRM record, one row", () => {
  it("the write, its repair and the reader name the same row", async () => {
    await save(written);
    // The repair stores what its job carried, after a save that did not return.
    await save({ ...written });
    // The reader knows the identity fields only.
    const { external_id, external_source, external_workspace } = written;
    const read = objectIdForIdentity(TYPE, { external_id, external_source, external_workspace }, ORG);
    expect([...store.keys()]).toEqual([read]);
  });

  it.each([
    ["another CRM", { external_source: "@example/crm-two" }],
    ["another workspace", { external_workspace: "ws-2" }],
  ])("the same number in %s has its own row", async (_name, patch) => {
    await save(written);
    await save({ ...written, ...patch, name: "Grace" });
    // A late repair of the first write meets its own row, never the newer one.
    await save({ ...written });
    expect([...store.values()].map((row) => (row.data as { name: string }).name)).toEqual(["Ada", "Grace"]);
  });
});
