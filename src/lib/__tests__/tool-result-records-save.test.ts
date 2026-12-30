// The records of a tool's result, saved by the real objects handler under the real
// access check; only the rows are kept in memory.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Row = Record<string, unknown> & { id: string; version: number };
const store = new Map<string, Row>();
/** The install records the host reads. */
let installed: Array<Record<string, unknown>> = [];

vi.mock("@/lib/objects-store", async () => {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  return {
    // As the store does it, the project of a row comes from the frame.
    upsertObjectAndEnqueue: async ({ upsertInput }: { upsertInput: Record<string, unknown> & { id: string } }) => {
      const before = store.get(upsertInput.id);
      const row = {
        ...upsertInput,
        projectId: before?.projectId ?? mcpRequestContextStorage.getStore()?.projectContext?.projectId ?? null,
        version: (before?.version ?? 0) + 1,
        deletedAt: null,
      } as Row;
      store.set(upsertInput.id, row);
      return { ...row, changeSetId: "cs-1" };
    },
    getObjectById: (id: string) => store.get(id) ?? null,
    listObjectsByFilter: () => [],
    softDeleteObject: () => {},
  };
});
vi.mock("../../../packages/objects/src/classifier", () => ({
  classifyObject: async (rawData: Record<string, unknown>) => ({
    type: "@example/record:sent", confidence: 0.9, isNewType: false, normalizedData: { ...rawData },
    inferredTypeName: null, inferredCategory: null, canonicalKeys: null,
  }),
}));
vi.mock("../../../packages/objects/src/graphiti-client", () => ({
  searchNodes: async () => ({ nodes: [] }),
  identityHashToUuid: (hash: string, group: string) => "obj-" + group + "-" + hash,
}));
vi.mock("@/lib/objects/claim-activation-gate", () => ({
  assertActivatedTypePayloadValid: () => {},
  typeHasActiveDedicatedClaim: async () => true,
}));
vi.mock("@/lib/objects/draftable-lock-gate", () => ({ assertDraftableWriteAllowed: async () => {} }));
/** The person's roles, as the pages read them. */
let grants: Record<string, unknown> = {};
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => grants,
  getActorContext: async () => undefined,
}));
vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({
  ensureArtifactTypesRegisteredWithStore: async () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => installed.find((r) => r.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => installed.filter((r) => r.packageName === name),
}));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [{ packageName: "@example/connector", version: "1.0.0" }],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@/lib/objects/artifact-claim-store", () => ({
  readArtifactTypeClaimsForOrg: () => [
    {
      objectTypeId: "@example/record:sent",
      extensionPackage: "@example/records",
      organizationId: null,
      claimKind: "dedicated",
    },
  ],
}));
let admitted = true;
vi.mock("@cinatra-ai/objects/claims", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveClaimWinner: () => (admitted ? { extensionPackage: "@example/records" } : null),
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { objectTypeRegistry } from "../../../packages/objects/src/registry";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

const TYPE = "@example/record:sent";
let note = "first";

async function call(userId: string, person: Record<string, unknown>, oboCeiling: unknown[]) {
  grants = { projectGrants: [], teamIds: [], orgRole: "member", ...person };
  extensionMcpRegistry._clearForTests();
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => ({ record: { key: "k-1", note } }),
    records: { typeId: TYPE, resultField: "record" },
  } as never, { resolvedVersion: "1.0.0", installId: "iext-1" });
  const handler = extensionMcpRegistry.listAll()[0]!.handler;
  await mcpRequestContextStorage.run({ orgId: "org-1", userId, oboCeiling } as never, () => handler({}));
}
const rows = () => [...store.values()].map((row) => [row.ownerLevel, row.ownerId, row.visibility, row.projectId, (row.data as { note: string }).note]);
const project = (id: string) => [{ tier: "project", id }, { tier: "organization", id: "org-1" }];
const TEAM = [{ tier: "team", id: "team-1" }, { tier: "organization", id: "org-1" }];
const inTeam = (role: string) => ({ teamIds: ["team-1"], teamRoles: { "team-1": role } });

beforeEach(() => {
  store.clear();
  note = "first";
  installed = [{
    id: "iext-1", packageName: "@example/connector", organizationId: null, version: "1.0.0", status: "active",
    dependencies: [{ packageName: "@example/records", kind: "artifact" }], source: { type: "verdaccio" },
  }];
  objectTypeRegistry.removeByPackage("@example/records");
  objectTypeRegistry.register(
    { type: TYPE, identityKey: (data: { key?: string }) => data.key ?? null, schema: { safeParse: (data: unknown) => ({ success: true, data }) } } as never,
    "@example/records",
  );
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

describe("the records of a tool's result, saved", () => {
  it("stores the record of a run in a project in that project", async () => {
    await call("user-1", {}, project("project-1"));
    expect(console.warn).not.toHaveBeenCalled();
    expect(rows()).toEqual([["organization", "org-1", "private", "project-1", "first"]]);
  });

  it("gives the same key of another project a record of its own", async () => {
    await call("user-1", {}, project("project-1"));
    note = "second";
    await call("user-1", {}, project("project-2"));
    expect(console.warn).not.toHaveBeenCalled();
    expect(rows().map((row) => [row[3], row[4]])).toEqual([["project-1", "first"], ["project-2", "second"]]);
  });

  it("lets an administrator of the team refresh the team's record", async () => {
    await call("user-1", inTeam("member"), TEAM);
    note = "refreshed";
    await call("user-2", inTeam("team_admin"), TEAM);
    expect(console.warn).not.toHaveBeenCalled();
    expect(rows()).toEqual([["team", "team-1", "team", null, "refreshed"]]);
  });

  it("lets no plain member of the team refresh it", async () => {
    await call("user-1", inTeam("member"), TEAM);
    note = "refreshed";
    await call("user-2", inTeam("member"), TEAM);
    expect(console.warn).toHaveBeenCalled();
    expect(rows()).toEqual([["team", "team-1", "team", null, "first"]]);
  });
});
