// A tool registration may state which part of its result the host stores as
// records of a type an artifact package brings.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const saved: Array<{ typeHint: string; rawData: unknown }> = [];
/** Every save asked for, refused ones too. */
const asked: unknown[] = [];
const actors: Array<Record<string, unknown>> = [];
/** The install records the host reads. */
let installed: Array<Record<string, unknown>> = [];
/** The store refuses a record with this key. */
let refusedKey: string | null = null;
vi.mock("@cinatra-ai/objects", () => ({
  createSessionObjectsClient: (actor: Record<string, unknown>) => {
    actors.push(actor);
    return {
      save: async (input: { typeHint: string; rawData: unknown }) => {
        asked.push(input.rawData);
        if ((input.rawData as { key?: string }).key === refusedKey) throw new Error("save failed");
        saved.push(input);
        return { objectId: "o-1" };
      },
    };
  },
}));

vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({
  ensureArtifactTypesRegisteredWithStore: async () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionById: async (id: string) => installed.find((r) => r.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => installed.filter((r) => r.packageName === name),
}));
/** The membership roles the host reads where the call carries none. */
let membership: string | undefined = "member";
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [], orgRole: membership }),
  getActorContext: async () => undefined,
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
vi.mock("@cinatra-ai/objects/claims", () => ({
  resolveClaimWinner: () => (admitted ? { extensionPackage: "@example/records" } : null),
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";
import { staticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";

import { extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { beginVersionKeyedRegistration } from "@/lib/extension-version-keyed-serving";

const RECORDS = { typeId: "@example/record:sent", resultField: "record" };
const RECORD = { key: "k-1", subject: "Hello" };

const DEPENDENCIES = [{ packageName: "@example/records", kind: "artifact" }];
const row = (over: Record<string, unknown> = {}) => ({
  id: "iext-1",
  packageName: "@example/connector",
  organizationId: null,
  version: "1.0.0",
  status: "active",
  dependencies: DEPENDENCIES,
  source: { type: "verdaccio" },
  ...over,
});
/** The row of code of the host image. */
const anchor = (over: Record<string, unknown> = {}) =>
  row({ id: "iext-image", source: staticBundleAnchorSource("@example/connector", "1.0.0"), ...over });
const LOADED = { resolvedVersion: "1.0.0", installId: "iext-1" };

/** What the real reading of the actor hands the objects store. */
const envelope = () => actorContextToObjectsEnvelope(actors[0] as never);

function register(records: unknown, result: unknown, options: Record<string, unknown> = LOADED) {
  extensionMcpRegistry._clearForTests();
  registerExtensionMcpTool("@example/connector", {
    name: "example_send",
    handler: async () => result,
    records,
  } as never, options);
  return extensionMcpRegistry.listAll()[0]!.handler;
}

const inFrame = <T,>(frame: Record<string, unknown>, run: () => T) =>
  mcpRequestContextStorage.run(frame as never, run);
const FRAME = { orgId: "org-1", userId: "user-1" };

beforeEach(() => {
  saved.length = 0;
  actors.length = 0;
  asked.length = 0;
  refusedKey = null;
  admitted = true;
  installed = [row()];
  membership = "member";
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

describe("the records a tool's result states", () => {
  it("stores one record, under the caller's own rights, and returns the result unchanged", async () => {
    const result = { ok: true, record: RECORD };
    const handler = register(RECORDS, result);
    await expect(inFrame(FRAME, () => handler({}))).resolves.toBe(result);
    expect(result).toEqual({ ok: true, record: { key: "k-1", subject: "Hello" } });
    expect(saved).toEqual([{ typeHint: RECORDS.typeId, rawData: RECORD, definedBy: ["@example/records"], projectId: null }]);
    // What the objects store is told: the person, so the record is theirs and private.
    expect(envelope()).toMatchObject({ actorType: "human", userId: "user-1", orgId: "org-1", roles: ["member"] });
  });

  it("binds the record to no project unless the run's ceiling names one", async () => {
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD })({}));
    expect(saved.at(-1)).toMatchObject({ projectId: null });
    // A project the frame alone names opens nothing to that project.
    await inFrame({ ...FRAME, projectContext: { projectId: "project-9" } }, () => register(RECORDS, { record: RECORD })({}));
    expect(saved.at(-1)).toMatchObject({ projectId: null });
    const oboCeiling = [{ tier: "project", id: "project-1" }];
    await inFrame({ ...FRAME, oboCeiling }, () => register(RECORDS, { record: RECORD })({}));
    expect(saved.at(-1)).not.toHaveProperty("projectId");
  });

  it("refuses at registration a tool that states records and is marked read-only", () => {
    extensionMcpRegistry._clearForTests();
    const marked = { name: "example_send", handler: async () => ({}), records: RECORDS, annotations: { readOnlyHint: true } };
    expect(() => registerExtensionMcpTool("@example/connector", marked as never, LOADED)).toThrow('tool "example_send"');
    expect(extensionMcpRegistry.listAll()).toEqual([]);
  });

  it("keeps an agent run's ceiling on the save", async () => {
    const oboCeiling = [{ tier: "team", id: "team-1" }];
    await inFrame({ ...FRAME, oboCeiling }, () => register(RECORDS, { record: RECORD })({}));
    expect(envelope()).toMatchObject({ userId: "user-1", oboCeiling });
  });

  it("stores every item of a list", async () => {
    const handler = register(RECORDS, { record: [RECORD, { key: "k-2" }] });
    await inFrame(FRAME, () => handler({}));
    expect(saved.map((s) => s.rawData)).toEqual([RECORD, { key: "k-2" }]);
  });

  it.each([
    ["the call has no organization", { userId: "user-1" }, { record: RECORD }],
    ["the result has no such field", FRAME, { other: RECORD }],
  ])("stores nothing when %s", async (_name, frame, result) => {
    await inFrame(frame, () => register(RECORDS, result)({}));
    expect(saved).toEqual([]);
  });

  it("takes both the person and the organization from an agent-to-agent caller, never the frame's", async () => {
    const frame = { ...FRAME, oboCeiling: [{ tier: "team", id: "team-1" }], a2aActorContext: { userId: "user-2", orgId: "org-2" } };
    await inFrame(frame, () => register(RECORDS, { record: RECORD })({}));
    expect(envelope()).toMatchObject({ actorType: "human", userId: "user-2", orgId: "org-2", roles: ["member"] });
    expect(envelope()).not.toHaveProperty("oboCeiling");
  });

  it.each([
    ["the call names no person", { orgId: "org-1" }, "member", "names no person"],
    ["an agent-to-agent caller has no person", { ...FRAME, a2aActorContext: { orgId: "org-2" } }, "member", "names no person"],
    ["the caller is no member", FRAME, undefined, "no member"],
    ["the frame's person is not the caller", { ...FRAME, userIsCaller: false }, "member", "names no person"],
  ])("stores nothing when %s", async (_name, frame, role, why) => {
    membership = role;
    await inFrame(frame, () => register(RECORDS, { record: RECORD })({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(why));
  });

  it.each([
    ["the loader named an install record", { installId: "iext-1", version: "1.0.0" }],
    ["the code is the image's", { imageCode: true }],
  ])("a tool registered through the host context stores when %s", async (_name, identity) => {
    installed = [row(), anchor()];
    extensionMcpRegistry._clearForTests();
    const ctx = createExtensionHostContext("@example/connector", ["mcp"], undefined, identity);
    ctx.mcp.registerTool({ name: "example_send", handler: async () => ({ record: RECORD }), records: RECORDS } as never);
    await inFrame(FRAME, () => extensionMcpRegistry.listAll()[0]!.handler({}));
    expect(saved).toHaveLength(1);
  });

  it.each([
    ["another version of the package declares the dependency", [row({ dependencies: [] }), row({ id: "iext-2", version: "2.0.0" })], LOADED],
    ["the registering record is archived", [row({ status: "archived" })], LOADED],
    ["the registering record moved to another version", [row({ version: "2.0.0" })], LOADED],
    ["the named record is another package's", [row({ packageName: "@example/another" })], LOADED],
    ["the named record is gone", [anchor()], LOADED],
    ["neither a record is named nor is the code the image's", [anchor()], { resolvedVersion: null }],
    ["the image's code has no anchor of its own", [row()], { imageCode: true }],
    ["the image anchor is archived", [anchor({ status: "archived" })], { imageCode: true }],
    ["the image anchor is of another version", [anchor({ source: staticBundleAnchorSource("@example/connector", "0.9.0") })], { imageCode: true }],
  ])("stores nothing when %s", async (_name, rows, options) => {
    installed = rows;
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, options)({}));
    expect(saved).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(_name.startsWith("another version") ? "declares no artifact dependency" : "no live install record"));
  });

  it("asks the image anchor for code of the host image, not another row", async () => {
    installed = [row({ dependencies: [] }), anchor({ status: "locked" })];
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, { imageCode: true })({}));
    expect(saved).toHaveLength(1);
  });

  it("a refused record does not drop the ones after it", async () => {
    refusedKey = "k-1";
    await inFrame(FRAME, () => register(RECORDS, { record: [RECORD, { key: "k-2" }] })({}));
    expect(saved.map((s) => s.rawData)).toEqual([{ key: "k-2" }]);
  });

  it("a side-by-side version cannot register a tool that states records", () => {
    const sink = beginVersionKeyedRegistration("@example/connector", "0.9.0");
    const tool = { name: "example_send", handler: async () => ({}) };
    expect(() => sink.retainMcpTool({ ...tool, records: RECORDS } as never)).toThrow(/only the default version/);
    expect(() => sink.retainMcpTool(tool as never)).not.toThrow();
    sink.abort();
  });

  it("stores nothing of a type no declared artifact dependency owns, and says why", async () => {
    admitted = false;
    const handler = register(RECORDS, { record: RECORD });
    await inFrame(FRAME, () => handler({}));
    expect(saved).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("declares no artifact dependency"));
  });

  it("a failed save does not fail the call", async () => {
    refusedKey = "k-1";
    const result = { record: RECORD };
    const handler = register(RECORDS, result);
    await expect(inFrame(FRAME, () => handler({}))).resolves.toBe(result);
    expect(asked).toEqual([RECORD]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("save failed"));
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
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("could not be stored"), "@example/connector", expect.any(String),
      );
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
    } as never, LOADED);
    const handler = extensionMcpRegistry.listAll()[0]!.handler;
    await expect(inFrame(FRAME, () => handler({}))).rejects.toThrow("not sent");
    expect(asked).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each([null, "x", {}, { typeId: "", resultField: "record" }, { typeId: "@example/record:sent" }])(
    "refuses a registration with an unreadable declaration (%j)",
    (records) => {
      expect(() => register(records, {})).toThrow(/records/);
      expect(extensionMcpRegistry.listAll()).toEqual([]);
    },
  );
});
