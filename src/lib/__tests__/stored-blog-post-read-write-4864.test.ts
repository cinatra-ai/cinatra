// A blog post that core's blog store kept is one object row of the type
// `@cinatra-ai/assets:blog-post`. The store is gone (cinatra#4864); the generic
// object tools read and write such a row. The real objects handlers and the real
// ownership rule run; only the rows are kept in memory, and the two write gates
// that need a database are stand-ins.
//
// red-first-pin: by a member and written by an organization admin
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; version: number };
const store = new Map<string, Row>();

vi.mock("@/lib/objects-store", async () => {
  // The rule of the read's row filter, on the row as it is stored.
  const { evaluateOwnershipVisibility, vantageFromActor } = await import("@/lib/derived-store-ownership");
  return {
    upsertObjectAndEnqueue: (input: { upsertInput: Record<string, unknown> & { id: string } }) => {
      const before = store.get(input.upsertInput.id);
      const row = { ...before, ...input.upsertInput, version: (before?.version ?? 0) + 1 } as Row;
      store.set(row.id, row);
      return { ...row, changeSetId: "cs-1" };
    },
    getObjectById: (id: string, scope: { orgId: string | null }, actor?: unknown) => {
      const row = store.get(id);
      if (!row || (scope.orgId !== null && row.orgId !== scope.orgId)) return null;
      return !actor || evaluateOwnershipVisibility(vantageFromActor(actor as never), row as never) ? row : null;
    },
    listObjectsByFilter: () => [],
    softDeleteObject: () => {},
  };
});
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => false,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));

import { createObjectsPrimitiveHandlers } from "../../../packages/objects/src/mcp/handlers";
import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";

const person = (orgRole: "member" | "org_admin") =>
  actorContextToObjectsEnvelope({
    principalType: "HumanUser",
    principalId: "user-" + orgRole,
    organizationId: "org-1",
    orgRole,
    authSource: "ui",
    policyVersion: "v1",
  } as never);

const call = (
  name: "objects_get" | "objects_update",
  input: Record<string, unknown>,
  orgRole: "member" | "org_admin" = "member",
) =>
  createObjectsPrimitiveHandlers()[name]({
    primitiveName: name,
    input,
    actor: person(orgRole),
    mode: "agentic",
  } as never) as Promise<{ object?: { type: string; data: Record<string, unknown> } | null }>;

beforeEach(() => {
  store.clear();
  // A row as the store wrote it: its source, and the owner the writer gives a
  // row that states none (the organization).
  store.set("post-1", {
    id: "post-1",
    type: "@cinatra-ai/assets:blog-post",
    data: { id: "post-1", projectId: "project-1", title: "The lighthouse", content: "First draft." },
    orgId: "org-1",
    ownerLevel: "organization",
    ownerId: "org-1",
    visibility: "organization",
    projectId: null,
    source: "blog-store",
    version: 1,
    deletedAt: null,
  });
});

describe("a blog post that core's blog store kept", () => {
  it("is read with objects_get by a member and written by an organization admin with objects_update", async () => {
    expect((await call("objects_get", { objectId: "post-1" })).object?.data.title).toBe("The lighthouse");

    const patch = { objectId: "post-1", data: { title: "The lighthouse, revised" } };
    await expect(call("objects_update", patch)).rejects.toThrow("Access denied");
    await call("objects_update", patch, "org_admin");

    const after = (await call("objects_get", { objectId: "post-1" })).object;
    expect(after?.type).toBe("@cinatra-ai/assets:blog-post");
    expect(after?.data).toMatchObject({ title: "The lighthouse, revised", content: "First draft." });
  });
});
