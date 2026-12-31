// A tool registration may state which part of its result the host stores as
// records of a type an artifact package brings.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { wrapExtensionToolResult } from "@/lib/extension-edge-bound-serving";

const saved: Array<{ typeHint: string; rawData: unknown; savedBy?: unknown; admittedType?: string }> = [];
/** Every save asked for, refused ones too. */
const asked: unknown[] = [];
const actors: Array<Record<string, unknown>> = [];
/** The install records the host reads. */
let installed: Array<Record<string, unknown>> = [];
/** Runs once, after the next record is stored. */
let afterSave: (() => void) | null = null;
/** The store refuses a record with this key. */
let refusedKey: string | null = null;
/** The code of that refusal. */
let refusedCode: string | undefined;
/** The type of each definition the save was run under. */
const admittedTypes: string[] = [];
vi.mock("@cinatra-ai/objects", () => ({
  withAdmittedDefinition: (admittedType: { definition: { type: string } }, save: () => unknown) => {
    admittedTypes.push(admittedType.definition.type);
    return save();
  },
  createSessionObjectsClient: (actor: Record<string, unknown>) => {
    actors.push(actor);
    return {
      save: async (input: { typeHint: string; rawData: unknown }) => {
        asked.push(input.rawData);
        if ((input.rawData as { key?: string }).key === refusedKey) throw Object.assign(new Error(`save failed for ${refusedKey}`), { code: refusedCode });
        saved.push({ ...input, savedBy: actor.principalId, admittedType: admittedTypes.at(-1) });
        afterSave?.();
        afterSave = null;
        return { objectId: "o-1" };
      },
    };
  },
}));

vi.mock("@/lib/artifacts/ensure-artifact-registry", () => ({
  ensureArtifactTypesRegisteredWithStore: async () => {},
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionInOneReading: async (id: string) => installed.find((r) => r.id === id) ?? null,
  readInstalledExtensionsByPackageName: async (name: string) => installed.filter((r) => r.packageName === name),
}));
/** The membership roles the host reads where the call carries none. */
let membership: string | undefined = "member";
/** The database itself, as the membership read has to be given it. */
const database = vi.hoisted(() => ({ name: "the database itself" }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: database }));
/** What each membership read was given; a queued error is thrown by the next one. */
const membershipReads: unknown[][] = [];
const membershipFailures: Error[] = [];
vi.mock("@/lib/auth-session", () => ({
  resolveActorGrantsForUserInOrg: async (...args: unknown[]) => {
    membershipReads.push(args);
    const failure = membershipFailures.shift();
    if (failure) throw failure;
    const member = args[1] === "org-1" && ["user-1", "user-2"].includes(args[0] as string);
    return { orgRole: member ? membership : undefined, projectGrants: [], teamIds: [] };
  },
  getActorContext: async () => undefined,
}));
/** What the image declares the connector depends on. */
const image = vi.hoisted(() => ({ dependencies: [] as Array<{ packageName: string; kind: string }> }));
vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_RECORDS: [
    {
      packageName: "@example/connector",
      version: "1.0.0",
      get dependencies() {
        return image.dependencies;
      },
    },
  ],
  GENERATED_EXTENSION_SERVER_ENTRIES: {},
  GENERATED_CONNECTOR_CONNECTION_DECLARATIONS: {},
}));
vi.mock("@/lib/objects/artifact-claim-store", () => ({
  readArtifactTypeClaimsForOrg: (org: string) => org !== "org-1" ? [] : [
    { objectTypeId: "@example/record:draft", extensionPackage: "@example/records", organizationId: null, claimKind: "dedicated" },
    {
      objectTypeId: "@example/record:sent",
      extensionPackage: "@example/records",
      organizationId: null,
      claimKind: "dedicated",
    },
  ],
}));
vi.mock("@cinatra-ai/objects/claims", () => ({
  resolveClaimWinner: (claims: Array<{ objectTypeId: string }>, question: { objectTypeId: string }) =>
    claims.find((claim) => claim.objectTypeId === question.objectTypeId) ?? null,
}));

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

import { objectTypeRegistry } from "../../../packages/objects/src/registry";
import { actorContextToObjectsEnvelope } from "../../../packages/objects/src/objects-actor-envelope";
import { staticBundleAnchorSource } from "@cinatra-ai/extensions/static-bundle-anchor";

import { deriveExtensionToolAccessClass, extensionMcpRegistry, registerExtensionMcpTool } from "@/lib/extension-mcp-registry";
import { createExtensionHostContext } from "@/lib/extension-host-context";
import { beginVersionKeyedRegistration, resolveVersionKeyedMcpTools } from "@/lib/extension-version-keyed-serving";

const RECORDS = { typeId: "@example/record:sent", resultField: "record" };
const RECORD = { key: "k-1", subject: "Hello" };

const UNCLAIMED = "@example/record:note";

const DEPENDENCIES = [{ packageName: "@example/records", kind: "artifact" }];
const row = (over: Record<string, unknown> = {}) => ({
  id: "iext-1",
  packageName: "@example/connector",
  organizationId: null,
  version: "1.0.0",
  status: "active",
  dependencies: DEPENDENCIES,
  source: { type: "verdaccio", version: "1.0.0" },
  ...over,
});
/** The row of code of the host image. */
const anchor = (over: Record<string, unknown> = {}) =>
  row({ id: "iext-image", source: staticBundleAnchorSource("@example/connector", "1.0.0"), ...over });
const LOADED = { resolvedVersion: "1.0.0", installId: "iext-1", declaredDependencies: DEPENDENCIES };

/** The whole of one save: the record, its owner, its type, who saved it and what was admitted. */
const stored = (rawData: unknown, userId = "user-1") => ({
  ownerLevel: "user", ownerId: userId, visibility: "private", typeHint: RECORDS.typeId, rawData, projectId: null,
  savedBy: userId, admittedType: RECORDS.typeId,
});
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
/** A call of a person in their own session. */
const FRAME = { orgId: "org-frame", userId: "frame-user", personOfCall: { userId: "user-1", organizationId: "org-1" } };
/** A call of a chat turn of that person. */
const CHAT = { orgId: "org-frame", userId: "frame-user", delegatedActor: { delegation: "chat", userId: "user-1", orgId: "org-1" } };

/** The package that defines the type in this process. */
function defineType(packageName: string) {
  objectTypeRegistry.removeByPackage("@example/records");
  objectTypeRegistry.removeByPackage("@example/other");
  // Beside the named type: one that is claimed too, and one that no claim names.
  for (const type of ["@example/record:draft", RECORDS.typeId, UNCLAIMED]) {
    objectTypeRegistry.register({ type, identityKey: (data: { key?: string }) => data.key ?? null } as never, packageName);
  }
}

beforeEach(() => {
  defineType("@example/records");
  image.dependencies = DEPENDENCIES;
  afterSave = null;
  membershipReads.length = 0;
  membershipFailures.length = 0;
  saved.length = 0;
  actors.length = 0;
  asked.length = 0;
  admittedTypes.length = 0;
  refusedKey = null;
  refusedCode = undefined;
  installed = [row()];
  membership = "member";
  vi.spyOn(console, "warn").mockImplementation(() => {}).mockClear();
});

describe("the records a tool's result states", () => {
  it("stores one record, under the caller's own rights, and returns the result unchanged", async () => {
    const result = { ok: true, record: RECORD };
    const handler = register(RECORDS, result);
    await expect(inFrame(FRAME, () => handler({}))).resolves.toEqual(result);
    expect(result).toEqual({ ok: true, record: { key: "k-1", subject: "Hello" } });
    expect(saved).toEqual([stored(RECORD)]);
    // What the objects store is told: the person, so the record is theirs and private.
    expect(envelope()).toMatchObject({ actorType: "human", userId: "user-1", orgId: "org-1", roles: ["member"] });
  });

  it("binds the record to no project", async () => {
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD })({}));
    expect(saved).toEqual([stored(RECORD)]);
    // A project the frame names opens nothing to that project.
    await inFrame({ ...FRAME, projectContext: { projectId: "project-9" } }, () => register(RECORDS, { record: RECORD })({}));
    expect(saved).toEqual([stored(RECORD), stored(RECORD)]);
  });

  it("runs a tool that states records and is marked read-only, stores nothing and warns once", async () => {
    extensionMcpRegistry._clearForTests();
    const result = { record: RECORD };
    const marked = { name: "example_send", handler: async () => result, records: RECORDS, annotations: { readOnlyHint: true } };
    registerExtensionMcpTool("@example/connector", marked as never, LOADED);
    const [kept] = extensionMcpRegistry.listAll();
    expect(await inFrame(FRAME, () => kept!.handler({}))).toBe(result);
    expect(await inFrame(FRAME, () => kept!.handler({}))).toBe(result);
    expect(saved).toEqual([]);
    expect(deriveExtensionToolAccessClass(kept)).toBe("read");
    const warnings = vi.mocked(console.warn).mock.calls;
    expect(warnings).toEqual([[expect.stringContaining("@example/connector: tool \"example_send\"")]]);
    expect(String(warnings[0]![0])).not.toContain(RECORD.subject);
  });

  it("stores the record of a chat turn as its person's", async () => {
    await inFrame(CHAT, () => register(RECORDS, { record: RECORD })({}));
    expect(envelope()).toMatchObject({ actorType: "human", userId: "user-1", orgId: "org-1" });
    expect(saved).toEqual([stored(RECORD)]);
  });

  it("stores the record of whoever calls as that person's own", async () => {
    const frame = { orgId: "org-frame", userId: "frame-user", personOfCall: { userId: "user-2", organizationId: "org-1" } };
    await inFrame(frame, () => register(RECORDS, { record: RECORD })({}));
    expect(saved).toEqual([stored(RECORD, "user-2")]);
  });

  it("stores every item of a list", async () => {
    const handler = register(RECORDS, { record: [RECORD, { key: "k-2" }] });
    await inFrame(FRAME, () => handler({}));
    expect(saved).toEqual([stored(RECORD), stored({ key: "k-2" })]);
  });

  it("stores nothing when the result has no such field, and says nothing", async () => {
    await inFrame(FRAME, () => register(RECORDS, { other: RECORD })({}));
    expect(asked).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });

  const RUN = "a call of an agent run";
  const NOBODY = "names no person";
  it.each([
    ["the frame states no person of the call", { orgId: "org-1", userId: "user-1" }, NOBODY],
    ["a service account calls", { orgId: "org-1", userId: "user-1", userIsCaller: false }, NOBODY],
    ["the person of the call has no organization", { ...FRAME, personOfCall: { userId: "user-1", organizationId: null } }, NOBODY],
    ["an agent-to-agent caller is named", { ...FRAME, a2aActorContext: { userId: "user-2", orgId: "org-2" } }, NOBODY],
    ["a public widget calls", { orgId: "org-1", delegatedActor: { delegation: "public_site_widget", userId: "user-1", orgId: "org-1" } }, NOBODY],
    ["the frame names a run", { ...FRAME, runId: "run-1" }, RUN],
    ["the frame executes a run", { ...FRAME, runAttempt: { runId: "run-1", resetGeneration: 0 } }, RUN],
    ["the frame carries a run's ceiling", { ...FRAME, oboCeiling: [{ tier: "team", id: "team-1" }] }, RUN],
    ["a chat turn executes a run", { ...CHAT, runAttempt: { runId: "run-1", resetGeneration: 0 } }, RUN],
    ["a chat turn names a run", { ...CHAT, runId: "run-1" }, RUN],
    ["the token is a run's", { ...CHAT, delegatedActor: { delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1" } }, RUN],
  ])("stores nothing when %s", async (_name, frame, why) => {
    await inFrame(frame, () => register(RECORDS, { record: RECORD })({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(why));
  });

  it("asks the membership at the save: one that ended during the call stores nothing", async () => {
    extensionMcpRegistry._clearForTests();
    registerExtensionMcpTool("@example/connector", {
      name: "example_send",
      handler: async () => {
        membership = undefined;
        return { record: RECORD };
      },
      records: RECORDS,
    } as never, LOADED);
    // The request still carries the role it began with.
    await inFrame({ ...FRAME, orgRole: "org_admin" }, () => extensionMcpRegistry.listAll()[0]!.handler({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no member"));
  });

  it("saves with the role of the membership, not the one the request carries", async () => {
    await inFrame({ ...FRAME, orgRole: "org_admin", platformRole: "member" }, () => register(RECORDS, { record: RECORD })({}));
    expect(envelope()).toMatchObject({ roles: ["member"] });
    expect(saved).toEqual([stored(RECORD)]);
  });

  it("says once how many entries of a list are no record, and stores the others", async () => {
    await inFrame(FRAME, () => register(RECORDS, { record: [RECORD, "x", null] })({}));
    expect(saved).toEqual([stored(RECORD)]);
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining("2 of its entries are no record")]]);
  });

  it("refuses the write when the image no longer declares the artifact dependency", async () => {
    // The record still holds what it was first written with.
    installed = [anchor()];
    image.dependencies = [];
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, { imageCode: true })({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("declares no artifact dependency"));
  });

  it("stores when the image declares a dependency that the record does not hold yet", async () => {
    installed = [anchor({ dependencies: [] })];
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, { imageCode: true })({}));
    expect(saved).toEqual([stored(RECORD)]);
  });

  it.each([
    ["the loader named an install record", { installId: "iext-1", version: "1.0.0", declaredDependencies: DEPENDENCIES }],
    ["the code is the image's", { imageCode: true }],
  ])("a tool registered through the host context stores when %s", async (_name, identity) => {
    installed = [row(), anchor()];
    extensionMcpRegistry._clearForTests();
    const ctx = createExtensionHostContext("@example/connector", ["mcp"], undefined, identity);
    ctx.mcp.registerTool({ name: "example_send", handler: async () => ({ record: RECORD }), records: RECORDS } as never);
    await inFrame(FRAME, () => extensionMcpRegistry.listAll()[0]!.handler({}));
    expect(saved).toEqual([stored(RECORD)]);
  });

  it.each([
    ["another version of the package declares the dependency", [row({ dependencies: [] }), row({ id: "iext-2", version: "2.0.0", source: { type: "verdaccio", version: "2.0.0" } })], LOADED],
    ["the registering record is archived", [row({ status: "archived" })], LOADED],
    ["the registering record moved to another version", [row({ source: { type: "verdaccio", version: "2.0.0" } })], LOADED],
    ["an install without a version was replaced by one with a version", [row()], { resolvedVersion: null, installId: "iext-1" }],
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
    expect(saved).toEqual([stored(RECORD)]);
  });

  it.each([
    ["the membership is withdrawn", () => { membership = undefined; }, "no member"],
    ["the installation is archived", () => { installed = [row({ status: "archived" })]; }, "no live install record"],
  ])("stores nothing more when %s between two records", async (_name, change, said) => {
    afterSave = change;
    const answer = await inFrame(FRAME, () => register(RECORDS, { record: [RECORD, { key: "k-2" }] })({}));
    expect(saved).toEqual([stored(RECORD)]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(said));
    // The call itself stays a success.
    expect(answer).toEqual({ record: [RECORD, { key: "k-2" }] });
  });

  it("reads the membership on the database itself, once for every record", async () => {
    await inFrame(FRAME, () => register(RECORDS, { record: [RECORD, { key: "k-2" }] })({}));
    expect(membershipReads).toEqual([
      ["user-1", "org-1", database],
      ["user-1", "org-1", database],
    ]);
  });

  it("a lookup that fails for one record does not drop the ones after it", async () => {
    membershipFailures.push(Object.assign(new Error("the database is busy"), { code: "53300" }));
    await inFrame(FRAME, () => register(RECORDS, { record: [RECORD, { key: "k-2" }] })({}));
    expect(saved).toEqual([stored({ key: "k-2" })]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("stored: code 53300"));
  });

  it.each([
    ["stores for the version the source names, though the column is behind", "2.0.0", 1],
    ["stores nothing for the earlier version that the column still names", "1.0.0", 0],
  ])("after an update in place, %s", async (_name, registered, count) => {
    installed = [row({ version: "1.0.0", source: { type: "verdaccio", version: "2.0.0" } })];
    const options = { resolvedVersion: registered, installId: "iext-1", declaredDependencies: DEPENDENCIES };
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, options)({}));
    expect(saved).toEqual(count ? [stored(RECORD)] : []);
  });

  it.each(["local", "git"])("stores for an install from a %s source, which names no version", async (type) => {
    // The column holds its floor; the loader hands the registration no version.
    installed = [row({ version: "0.0.0", source: { type } })];
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, { resolvedVersion: null, installId: "iext-1", declaredDependencies: DEPENDENCIES })({}));
    expect(saved).toEqual([stored(RECORD)]);
  });

  it("a refused record does not drop the ones after it", async () => {
    refusedKey = "k-1";
    await inFrame(FRAME, () => register(RECORDS, { record: [RECORD, { key: "k-2" }] })({}));
    expect(saved).toEqual([stored({ key: "k-2" })]);
  });

  it("a side-by-side version keeps a tool that states records and stores nothing", async () => {
    const sink = beginVersionKeyedRegistration("@example/connector", "0.9.0");
    const result = { record: RECORD };
    sink.retainMcpTool({ name: "example_send", handler: async () => result, records: RECORDS } as never);
    sink.commit();
    const retained = resolveVersionKeyedMcpTools("@example/connector", "0.9.0");
    const handler = retained.kind === "serve" ? retained.value[0]!.handler : null;
    expect(await inFrame(FRAME, () => handler!({}))).toBe(result);
    expect(saved).toEqual([]);
  });

  it("stores nothing of a type no declared artifact dependency owns, and says why", async () => {
    const handler = register({ ...RECORDS, typeId: UNCLAIMED }, { record: RECORD });
    await inFrame(FRAME, () => handler({}));
    expect(saved).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("declares no artifact dependency"));
  });

  it.each([
    ["of another organisation", "org-2", 0],
    ["of the caller's organisation", "org-1", 1],
  ])("an install %s stores %s record(s)", async (_name, organizationId, count) => {
    installed = [row({ organizationId })];
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD })({}));
    expect(saved).toEqual(count ? [stored(RECORD)] : []);
    expect(vi.mocked(console.warn).mock.calls).toEqual(count ? [] : [[expect.stringContaining("no live install record")]]);
  });

  it("stores nothing of a type that another package defines here", async () => {
    defineType("@example/other");
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD })({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("owns and defines"));
  });

  it("stores nothing where one dependency holds the claim and another defines the type", async () => {
    // Both sides declare both packages: only the split between claim and definition refuses.
    const both = [...DEPENDENCIES, { packageName: "@example/other", kind: "artifact" }];
    installed = [row({ dependencies: both })];
    image.dependencies = both;
    defineType("@example/other");
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, { ...LOADED, declaredDependencies: both })({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("owns and defines"));
  });

  it.each(["external_id", "externalId"])("stores no record whose only identity is its %s", async (field) => {
    await inFrame(FRAME, () => register(RECORDS, { record: { [field]: "e-1" } })({}));
    expect(asked).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no identity"));
  });

  it.each([
    ["declares no dependency, while the record holds a newer version's", []],
    ["was loaded without a reading of its manifest", undefined],
    ["names the package under another kind", [{ packageName: "@example/records", kind: "skill" }]],
  ])("stores nothing when the registering code %s", async (_name, declaredDependencies) => {
    // The middle of an undone update: the old source is back, the new version's edges are not gone yet.
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD }, { ...LOADED, declaredDependencies })({}));
    expect(saved).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("declares no artifact dependency"));
  });

  it("stores no record whose identity a plain copy of it drops", async () => {
    const record = Object.defineProperty({ ...RECORD }, Object.keys(RECORD)[0]!, { enumerable: false });
    await inFrame(FRAME, () => register(RECORDS, { record })({}));
    expect(saved).toEqual([]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no identity"));
  });

  it("stores no record without an identity, and the others", async () => {
    await inFrame(FRAME, () => register(RECORDS, { record: [{ subject: "none" }, RECORD] })({}));
    expect(saved).toEqual([stored(RECORD)]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no identity"));
  });

  it("stores the record of an answer that the transport takes as a success despite its mark", async () => {
    const answer = { isError: true, content: [{ type: "text", text: "" }], record: RECORD };
    await inFrame(FRAME, () => register(RECORDS, answer)({}));
    expect(saved).toEqual([stored(RECORD)]);
  });

  it.each([
    ["23505", "23505"],
    [undefined, "UNKNOWN"],
    ["k-1 is taken", "UNKNOWN"],
  ])("logs a code only for a failed save (error code %s)", async (code, logged) => {
    refusedKey = "k-1";
    refusedCode = code;
    await inFrame(FRAME, () => register(RECORDS, { record: RECORD })({}));
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      [`[tool-records] @example/connector: no record of "${RECORDS.typeId}" stored: code ${logged}`],
    ]);
  });

  it("a failed save does not fail the call", async () => {
    refusedKey = "k-1";
    const result = { record: RECORD };
    const handler = register(RECORDS, result);
    await expect(inFrame(FRAME, () => handler({}))).resolves.toEqual(result);
    expect(asked).toEqual([RECORD]);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("stored: code "));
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

  it("stores nothing when the tool answers with an error that holds the field", async () => {
    const answer = { isError: true, content: [{ type: "text", text: "not sent" }], record: RECORD };
    // What goes on is the error as the transport sends it.
    const given = await inFrame(FRAME, () => register(RECORDS, answer)({}));
    expect(wrapExtensionToolResult(given)).toEqual(wrapExtensionToolResult(answer));
    expect(asked).toEqual([]);
    // Nothing else stopped it: no missing person, no refusal.
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("keeps a tool that states records above a read, whatever its object says later", () => {
    extensionMcpRegistry._clearForTests();
    const annotations: { readOnlyHint?: boolean } = {};
    const tool = { name: "example_send", handler: async () => ({}), records: RECORDS, annotations };
    registerExtensionMcpTool("@example/connector", tool as never, LOADED);
    annotations.readOnlyHint = true;
    tool.annotations = { readOnlyHint: true };
    const [kept] = extensionMcpRegistry.listAll();
    expect(deriveExtensionToolAccessClass(kept)).toBe("execute");
    expect(Object.isFrozen(kept!.annotations)).toBe(true);
  });

  it.each([null, "x", {}, { typeId: "", resultField: "record" }, { typeId: "@example/record:sent" }])(
    "runs a tool with an unreadable declaration, stores nothing and warns once (%j)",
    async (records) => {
      const result = { record: RECORD };
      const handler = register(records, result);
      expect(await inFrame(FRAME, () => handler({}))).toBe(result);
      expect(saved).toEqual([]);
      expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining("tool \"example_send\"")]]);
    },
  );
});

describe("a registration given as an object with accessors", () => {
  it("registers a tool with a marking that cannot be read, as not marked", () => {
    extensionMcpRegistry._clearForTests();
    const annotations = { get readOnlyHint(): boolean { throw new Error("unreadable"); } };
    registerExtensionMcpTool("@example/connector", { name: "example_send", handler: async () => ({}), annotations } as never, LOADED);
    expect(deriveExtensionToolAccessClass(extensionMcpRegistry.listAll()[0])).toBe("execute");
  });

  const reads: string[] = [];
  const read = <T,>(field: string, value: T) => {
    reads.push(field);
    return value;
  };
  const SCHEMA = { type: "object" };
  const OUTWARD = { kind: "none" };
  /** Every field the host reads sits on the prototype, so a copy of the instance holds none of them. */
  class Registration {
    constructor(private readonly marks: Record<string, unknown> = {}) {}
    private readonly answer = { record: RECORD };
    get name() { return read("name", "example_send"); }
    get description() { return read("description", "Sends."); }
    get records() { return read("records", RECORDS); }
    get annotations() { return read("annotations", this.marks); }
    get handler() { return read("handler", this.send); }
    get inputSchema() { return read("inputSchema", SCHEMA); }
    get delegatedChat() { return read("delegatedChat", "dispatch"); }
    get outward() { return read("outward", OUTWARD); }
    get passthroughStep() { return read("passthroughStep", "publishing"); }
    get access() { return read("access", "admin"); }
    private send() { return Promise.resolve(this.answer); }
  }
  const take = (given: object) => {
    reads.length = 0;
    extensionMcpRegistry._clearForTests();
    registerExtensionMcpTool("@example/connector", given as never, LOADED);
    return extensionMcpRegistry.listAll()[0]!;
  };

  it("stores its records, and keeps what it declares and the handler bound to it", async () => {
    const kept = take(new Registration());
    expect(await inFrame(FRAME, () => kept.handler({}))).toEqual({ record: RECORD });
    expect(saved).toEqual([stored(RECORD)]);
    expect(kept).toMatchObject({ name: "example_send", description: "Sends.", records: RECORDS });
    expect(kept).toMatchObject({ delegatedChat: "dispatch", passthroughStep: "publishing", access: "admin" });
    expect(kept.inputSchema).toBe(SCHEMA);
    expect(kept.outward).toBe(OUTWARD);
    // The stricter class the registration declares is the one the host goes by.
    expect(deriveExtensionToolAccessClass(kept)).toBe("admin");
  });

  it("reads each declared field once", () => {
    take(new Registration());
    expect([...reads].sort()).toEqual([
      "access", "annotations", "delegatedChat", "description", "handler",
      "inputSchema", "name", "outward", "passthroughStep", "records",
    ]);
  });

  it("keeps an inherited read-only mark, and stores nothing for it", async () => {
    const marks = Object.create({ readOnlyHint: true }) as Record<string, unknown>;
    const kept = take(new Registration(marks));
    expect(kept.annotations).toEqual({ readOnlyHint: true });
    await inFrame(FRAME, () => kept.handler({}));
    expect(saved).toEqual([]);
  });
});

describe("the one reading of a tool's result", () => {
  const numbered = () => {
    let reads = 0;
    return { next: () => ({ key: `k-${++reads}`, subject: "Hello" }), reads: () => reads };
  };
  const call = async (result: unknown) => {
    const handler = register(RECORDS, result);
    return inFrame(FRAME, () => handler({}));
  };

  it("stores what it answers when a getter gives another record each time", async () => {
    const source = numbered();
    const answer = await call({ get record() { return source.next(); } });
    expect(saved).toEqual([stored({ key: "k-1", subject: "Hello" })]);
    expect(wrapExtensionToolResult(answer).structuredContent).toEqual({ record: { key: "k-1", subject: "Hello" } });
    expect(source.reads()).toBe(1);
  });

  it("stores and answers where a getter throws from the second read on", async () => {
    let reads = 0;
    const answer = await call({
      get record() {
        if (++reads > 1) throw new Error("read twice");
        return RECORD;
      },
    });
    expect(saved).toEqual([stored(RECORD)]);
    expect(wrapExtensionToolResult(answer).structuredContent).toEqual({ record: RECORD });
  });

  it("stores what it answers for a proxy that gives another record each time", async () => {
    const source = numbered();
    const answer = await call(new Proxy({ record: RECORD }, {
      get: (target, field) => (field === "record" ? source.next() : Reflect.get(target, field)),
    }));
    expect(saved).toEqual([stored({ key: "k-1", subject: "Hello" })]);
    expect(wrapExtensionToolResult(answer).structuredContent).toEqual({ record: { key: "k-1", subject: "Hello" } });
  });

  it("stores what a toJSON gave, and asks it once", async () => {
    const source = numbered();
    const answer = await call({ toJSON: () => ({ record: source.next() }) });
    expect(saved).toEqual([stored({ key: "k-1", subject: "Hello" })]);
    expect(wrapExtensionToolResult(answer).structuredContent).toEqual({ record: { key: "k-1", subject: "Hello" } });
    expect(source.reads()).toBe(1);
  });

  it("keeps an error answer an error where a prototype holds its mark", async () => {
    class Refusal {
      readonly record = RECORD;
      get isError() { return true; }
      get content() { return [{ type: "text", text: "not sent" }]; }
    }
    const answer = await call(new Refusal());
    expect(wrapExtensionToolResult(answer)).toEqual({ isError: true, content: [{ type: "text", text: "not sent" }] });
    expect(saved).toEqual([]);
  });

  it("keeps the mark of an answer without words where the host's callers read it", async () => {
    class Refusal {
      get isError() { return true; }
      get content() { return []; }
    }
    const answer = await call(new Refusal());
    expect(wrapExtensionToolResult(answer).structuredContent).toMatchObject({ isError: true });
  });

  it("sends on a result it cannot read as it is, and stores nothing of it", async () => {
    const result: Record<string, unknown> = { record: RECORD };
    result.self = result;
    expect(await call(result)).toBe(result);
    expect(saved).toEqual([]);
    expect(vi.mocked(console.warn).mock.calls).toEqual([[expect.stringContaining("cannot be read as plain data")]]);
  });
});
