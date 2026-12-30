// A tool registration may state which part of its result the host stores as
// records of a type an artifact package brings.
// red-first-expect: @/lib/tool-result-records
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const saved: Array<{ typeHint: string; rawData: unknown }> = [];
const actors: Array<Record<string, unknown>> = [];
/** When set, the install records the host reads. */
let installed: Array<{ packageName: string; dependencies: unknown[] }> | null = null;
let saveFails = false;
vi.mock("@cinatra-ai/objects", () => ({
  createSessionObjectsClient: (actor: Record<string, unknown>) => {
    actors.push(actor);
    return {
      save: async (input: { typeHint: string; rawData: unknown }) => {
        if (saveFails) throw new Error("save failed");
        saved.push(input);
        return { objectId: "o-1" };
      },
    };
  },
}));

let identity: ((data: unknown) => string | null) | undefined;
vi.mock("@cinatra-ai/objects/registry", () => ({
  objectTypeRegistry: { resolve: () => (identity ? { identityKey: identity } : null) },
}));
vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({
  ensureArtifactTypesRegisteredWithStore: async () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  listInstalledExtensions: async ({ organizationId }: { organizationId: string | null }) =>
    organizationId === null
      ? (installed ?? [{ packageName: "@example/connector", dependencies: [{ packageName: "@example/records", kind: "artifact" }] }])
      : [],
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
vi.mock("@cinatra-ai/objects/claims", () => ({
  resolveClaimWinner: () => (admitted ? { extensionPackage: "@example/records" } : null),
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";

const RECORDS = { typeId: "@example/record:sent", resultField: "record" };
const RECORD = { key: "k-1", subject: "Hello" };

function register(records: unknown, result: unknown) {
  extensionMcpRegistry._clearForTests();
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => result,
    records,
  } as never);
  return extensionMcpRegistry.listAll()[0]!.handler;
}

const inFrame = <T,>(frame: Record<string, unknown>, run: () => T) =>
  mcpRequestContextStorage.run(frame as never, run);
const FRAME = { orgId: "org-1", userId: "user-1" };

beforeEach(() => {
  saved.length = 0;
  actors.length = 0;
  saveFails = false;
  admitted = true;
  installed = null;
  identity = (data) => (data as { key?: string }).key ?? null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("the records a tool's result states", () => {
  it("stores one record, under the caller's own rights, and returns the result unchanged", async () => {
    const result = { ok: true, record: RECORD };
    const handler = register(RECORDS, result);
    await expect(inFrame(FRAME, () => handler({}))).resolves.toBe(result);
    expect(result).toEqual({ ok: true, record: { key: "k-1", subject: "Hello" } });
    expect(saved).toEqual([{ typeHint: RECORDS.typeId, rawData: RECORD, definedBy: ["@example/records"] }]);
    expect(actors[0]).toMatchObject({
      principalType: "HumanUser",
      principalId: "user-1",
      organizationId: "org-1",
      orgRole: "member",
    });
  });

  it("stores every item of a list", async () => {
    const handler = register(RECORDS, { record: [RECORD, { key: "k-2" }] });
    await inFrame(FRAME, () => handler({}));
    expect(saved.map((s) => s.rawData)).toEqual([RECORD, { key: "k-2" }]);
  });

  it.each([
    ["the call has no organization", { userId: "user-1" }, { record: RECORD }],
    ["the record has no identity", FRAME, { record: { subject: "no key" } }],
    ["the result has no such field", FRAME, { other: RECORD }],
  ])("stores nothing when %s", async (_name, frame, result) => {
    await inFrame(frame, () => register(RECORDS, result)({}));
    expect(saved).toEqual([]);
  });

  it("stores under the organization's system principal, as a member, when the call has no user", async () => {
    await inFrame({ orgId: "org-1" }, () => register(RECORDS, { record: RECORD })({}));
    expect(actors[0]).toMatchObject({ principalType: "System", organizationId: "org-1", orgRole: "member" });
    expect(saved).toHaveLength(1);
  });

  it("asks the dependencies of the caller's own install record only", async () => {
    installed = [
      { packageName: "@example/connector", dependencies: [] },
      { packageName: "@example/another", dependencies: [{ packageName: "@example/records", kind: "artifact" }] },
    ];
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD })({}));
    expect(saved).toEqual([]);
  });

  it("stores nothing of a type no declared artifact dependency owns, and says why", async () => {
    admitted = false;
    const handler = register(RECORDS, { record: RECORD });
    await inFrame(FRAME, () => handler({}));
    expect(saved).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("declares no artifact dependency"));
  });

  it("a failed save does not fail the call", async () => {
    saveFails = true;
    const result = { record: RECORD };
    const handler = register(RECORDS, result);
    await expect(inFrame(FRAME, () => handler({}))).resolves.toBe(result);
  });

  it("a storing code that cannot be loaded does not fail the call", async () => {
    const result = { record: RECORD };
    const handler = register(RECORDS, result);
    vi.resetModules();
    vi.doMock("@/lib/tool-result-records", () => {
      throw new Error("cannot load");
    });
    try {
      await expect(inFrame(FRAME, () => handler({}))).resolves.toBe(result);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("could not be stored"), expect.anything());
    } finally {
      vi.doUnmock("@/lib/tool-result-records");
    }
  });

  it("stores nothing when the tool itself fails", async () => {
    extensionMcpRegistry._clearForTests();
    registerExtensionMcpTool("@example/connector", {
      name: "example_send",
      handler: async () => {
        throw new Error("not sent");
      },
      records: RECORDS,
    } as never);
    const handler = extensionMcpRegistry.listAll()[0]!.handler;
    await expect(inFrame(FRAME, () => handler({}))).rejects.toThrow("not sent");
    expect(saved).toEqual([]);
  });

  it.each([null, "x", {}, { typeId: "", resultField: "record" }, { typeId: "@example/record:sent" }])(
    "refuses a registration with an unreadable declaration (%j)",
    (records) => {
      expect(() => register(records, {})).toThrow(/records/);
      expect(extensionMcpRegistry.listAll()).toEqual([]);
    },
  );
});
