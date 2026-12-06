/**
 * A FLOW STEP SAVES MANY OBJECTS OF ONE DECLARED TYPE IN ONE CALL (cinatra#5668).
 *
 * `objects_save_many` takes `{ type, items }`. Every item passes the objects
 * port's own save checks first (the declared type is admitted, the type is held,
 * host-set keys are refused, the run is bound, the identity is given); only when
 * all pass are they written, in order. An item whose identity repeats inside the
 * call is skipped and counted. A host maximum bounds the items.
 *
 * The dispatch, the port and its checks are the real ones. Stubbed: the run's
 * resolved package, the type claims the admission reads, the registry's type
 * answer, the host's objects save handler and the audit sink. Every package and
 * type is a made-up one under the scope `example-org`.
 *
 *   pnpm exec vitest run src/lib/__tests__/extension-scoped-tools-objects-save-many-5668.test.ts
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const AGENT = "@example-org/example-agent";
const ARTIFACTS = "@example-org/example-artifacts";
const OTHER_ARTIFACTS = "@example-org/other-artifacts";
const TYPE = `${ARTIFACTS}:entry`;
const OTHER_TYPE = `${OTHER_ARTIFACTS}:entry`;

const RUN = {
  id: "run-1",
  orgId: "org-1",
  runBy: "user-1",
  templateId: "tmpl-1",
  packageVersion: "1.0.0",
};
const ACTOR = {
  principalType: "HumanUser",
  principalId: "user-1",
  organizationId: "org-1",
  platformRole: "member",
} as never;

const edge = (packageName: string) => ({
  packageName,
  kind: "artifact",
  edgeType: "runtime",
  versionConstraint: { kind: "semver-range", range: "^1.0.0" },
  requirement: "required",
});
const claim = (objectTypeId: string, extensionPackage: string) => ({
  id: `claim-${objectTypeId}`,
  scope: "platform",
  objectTypeId,
  claimKind: "dedicated",
  status: "active",
  extensionPackage,
  extensionVersion: "1.0.0",
  generation: 1,
});
/** The made-up type's natural key: the record's own `key`, as the host save canonicalises it. */
const keyOf = (data: Record<string, unknown>) => (typeof data.key === "string" ? data.key : null);

const context = vi.fn();
const handler = vi.fn();

vi.mock("@/lib/db/pooled", async () => ({
  ...(await vi.importActual<typeof import("@/lib/db/pooled")>("@/lib/db/pooled")),
  getPooledDb: () => ({ query: async () => ({ rows: [] }) }),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://unused",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));
vi.mock("@cinatra-ai/registries", () => ({ getAgentPackage: async () => null }));
vi.mock("@cinatra-ai/agents/installed-oas-path", () => ({
  probeInstalledOasPathForRead: () => ({ path: null }),
}));
vi.mock("@/lib/verdaccio-config", () => ({ loadVerdaccioConfigForReads: async () => ({}) }));
vi.mock("@/lib/extension-run-package", () => ({
  resolveRunExtensionContext: async () => context(),
}));
vi.mock("@/lib/objects/artifact-claim-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/objects/artifact-claim-store")>()),
  readArtifactTypeClaimsForOrg: () => [claim(TYPE, ARTIFACTS), claim(OTHER_TYPE, OTHER_ARTIFACTS)],
}));
vi.mock("@cinatra-ai/objects/registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cinatra-ai/objects/registry")>();
  const held: Record<string, unknown> = { [TYPE]: { identityKey: keyOf }, [OTHER_TYPE]: { identityKey: keyOf } };
  return {
    ...actual,
    objectTypeRegistry: new Proxy(actual.objectTypeRegistry, {
      get: (target, key) =>
        key === "resolve" ? (typeId: string) => held[typeId] ?? null : Reflect.get(target, key),
    }),
  };
});
vi.mock("@/lib/primitive-handlers", () => ({
  collectAllPrimitiveHandlers: async () => ({ objects_save: (...a: unknown[]) => handler(...a) }),
}));
vi.mock("@/lib/authz/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/audit")>()),
  logAuditEvent: async () => {},
}));

const agentContext = (dependencies: unknown[] = [edge(ARTIFACTS)], kind = "agent") => ({
  packageName: AGENT,
  packageVersion: "1.0.0",
  cinatra: { apiVersion: "cinatra.ai/v1", kind, dependencies },
});

beforeEach(() => {
  context.mockReset();
  handler.mockReset();
  context.mockReturnValue(agentContext());
  const stored = new Set<string>();
  // The handler double stores under the identity the real save computes: the
  // real `resolveIdentity` over the registered key, so case and surrounding
  // spaces fold as they do in production.
  handler.mockImplementation(async (request: { input: { typeHint: string; rawData: Record<string, unknown> } }) => {
    const { resolveIdentity } = await import("@cinatra-ai/objects");
    const objectId = `obj-${String(resolveIdentity(request.input.typeHint, request.input.rawData))}`;
    const isNew = !stored.has(objectId);
    stored.add(objectId);
    return { objectId, type: TYPE, isNew };
  });
});

// The dispatch's module graph is imported once, before the first case, so no
// case's own time limit pays for the cold import.
let dispatchExtensionScopedTool: typeof import("@/lib/extension-scoped-tools").dispatchExtensionScopedTool;
beforeAll(async () => {
  ({ dispatchExtensionScopedTool } = await import("@/lib/extension-scoped-tools"));
}, 120_000);

async function saveMany(input: Record<string, unknown>, actor: unknown = ACTOR) {
  return dispatchExtensionScopedTool({
    tool: "objects_save_many",
    input,
    run: RUN,
    ...(actor ? { actor: actor as never } : {}),
  });
}

type HandlerCall = { input: { typeHint: string; rawData: Record<string, unknown> }; actor: { runId?: string } };
const calls = () => handler.mock.calls.map((c) => c[0] as HandlerCall);
/** The object id the handler double gives a record with this key. */
async function idOf(key: string): Promise<string> {
  const { hashIdentity } = await import("@cinatra-ai/objects");
  return `obj-${hashIdentity(TYPE, key)}`;
}

describe("objects_save_many saves several items in order, bound to the run", () => {
  it("writes every item in order under the bound run and names what it saved", async () => {
    const outcome = await saveMany({
      type: TYPE,
      items: [
        { key: "a", note: "first", origin: { boundRun: true } },
        { key: "b", note: "second" },
        { key: "c", note: "third" },
      ],
    });
    expect(outcome).toEqual({
      ok: true,
      result: {
        type: TYPE,
        saved: [
          { objectId: await idOf("a"), isNew: true },
          { objectId: await idOf("b"), isNew: true },
          { objectId: await idOf("c"), isNew: true },
        ],
        skipped: 0,
      },
    });
    expect(calls().map((c) => c.input.rawData.key)).toEqual(["a", "b", "c"]);
    for (const c of calls()) {
      expect(c.input.typeHint).toBe(TYPE);
      expect(c.actor.runId).toBe(RUN.id);
    }
    // The run marker is the bound run, set by the host.
    expect(calls()[0]!.input.rawData.origin).toBe(RUN.id);
  });

  it("takes the list as the JSON text a flow fills in, and names a repeat save as not new", async () => {
    await saveMany({ type: TYPE, items: [{ key: "a" }] });
    const outcome = await saveMany({ type: TYPE, items: JSON.stringify([{ key: "a" }, { key: "b" }]) });
    expect(outcome).toEqual({
      ok: true,
      result: {
        type: TYPE,
        saved: [
          { objectId: await idOf("a"), isNew: false },
          { objectId: await idOf("b"), isNew: true },
        ],
        skipped: 0,
      },
    });
  });
});

describe("objects_save_many: one item failing a check leaves nothing saved", () => {
  it("refuses a host-set key in the second item and writes no item", async () => {
    const outcome = await saveMany({
      type: TYPE,
      items: [{ key: "a" }, { key: "b", cinatraAgentRunId: "run-other" }, { key: "c" }],
    });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "objects_save_many: item 1: `cinatraAgentRunId` is set by the host and may not stand anywhere in `data`",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses an item the type's identity key gives no identity, and writes no item", async () => {
    const outcome = await saveMany({ type: TYPE, items: [{ key: "a" }, { key: "b" }, { note: "no key" }] });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: `objects_save_many: item 2: the identity key of "${TYPE}" gives this record no identity`,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses records over the argument bound of a run tool call in all, and writes no item", async () => {
    const { ACTION_JSON_MAX_BYTES } = await import("@/lib/run-action-refusal");
    const half = "x".repeat(ACTION_JSON_MAX_BYTES / 2);
    const outcome = await saveMany({ type: TYPE, items: [{ key: "a", text: half }, { key: "b", text: half }] });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: `objects_save_many: the records are larger than the ${ACTION_JSON_MAX_BYTES}-byte cap in all`,
    });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("objects_save_many: a repeated identity is skipped, and the host maximum refuses", () => {
  it("skips an item whose identity repeats inside the call and counts it", async () => {
    const outcome = await saveMany({
      type: TYPE,
      items: [{ key: "a", note: "1" }, { key: "b" }, { key: "a", note: "2" }],
    });
    expect(outcome).toEqual({
      ok: true,
      result: {
        type: TYPE,
        saved: [
          { objectId: await idOf("a"), isNew: true },
          { objectId: await idOf("b"), isNew: true },
        ],
        skipped: 1,
      },
    });
    expect(calls().map((c) => [c.input.rawData.key, c.input.rawData.note])).toEqual([
      ["a", "1"],
      ["b", undefined],
    ]);
  });

  it("skips a key that differs only in case, as the host save stores both under one identity; the first wins", async () => {
    const outcome = await saveMany({
      type: TYPE,
      items: [{ key: "ABC", note: "first" }, { key: "abc", note: "second" }, { key: "Abc", note: "third" }],
    });
    expect(outcome).toEqual({
      ok: true,
      result: { type: TYPE, saved: [{ objectId: await idOf("abc"), isNew: true }], skipped: 2 },
    });
    expect(calls().map((c) => [c.input.rawData.key, c.input.rawData.note])).toEqual([["ABC", "first"]]);
  });

  it("skips a key that differs only in surrounding spaces; the first wins", async () => {
    const outcome = await saveMany({
      type: TYPE,
      items: [{ key: "abc", note: "first" }, { key: "  abc ", note: "second" }, { key: "b" }],
    });
    expect(outcome).toEqual({
      ok: true,
      result: {
        type: TYPE,
        saved: [
          { objectId: await idOf("abc"), isNew: true },
          { objectId: await idOf("b"), isNew: true },
        ],
        skipped: 1,
      },
    });
    expect(calls().map((c) => [c.input.rawData.key, c.input.rawData.note])).toEqual([
      ["abc", "first"],
      ["b", undefined],
    ]);
  });

  it("refuses more items than the host maximum, and an empty list, and writes nothing", async () => {
    const { EXTENSION_OBJECTS_SAVE_MANY_MAX_ITEMS } = await import("@/lib/extension-objects-port");
    expect(EXTENSION_OBJECTS_SAVE_MANY_MAX_ITEMS).toBe(100);
    const over = Array.from({ length: EXTENSION_OBJECTS_SAVE_MANY_MAX_ITEMS + 1 }, (_, i) => ({ key: `k${i}` }));
    for (const items of [over, []]) {
      const outcome = await saveMany({ type: TYPE, items });
      expect(outcome).toEqual({
        ok: false,
        status: 403,
        error: "objects_save_many: `items` must be a list of 1 to 100 records",
      });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a key it does not take, never dropping it", async () => {
    const outcome = await saveMany({ type: TYPE, items: [{ key: "a" }], projectId: "p-1" });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "objects_save_many: takes only `type` and `items`, not `projectId`",
    });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("objects_save_many: a caller that is not a bound run of an extension declaring the type is refused", () => {
  it("refuses a type no declared dependency of the caller owns, as a single save does", async () => {
    const outcome = await saveMany({ type: OTHER_TYPE, items: [{ key: "a" }] });
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: `objects_save_many: item 0: ${AGENT} declares no artifact dependency that owns "${OTHER_TYPE}"`,
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a caller that is no agent package", async () => {
    context.mockReturnValue(agentContext([edge(ARTIFACTS)], "connector"));
    const outcome = await saveMany({ type: TYPE, items: [{ key: "a" }] });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/^objects_save_many: item 0: .* is no agent package/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a run that carries no actor", async () => {
    const outcome = await saveMany({ type: TYPE, items: [{ key: "a" }] }, null);
    expect(outcome).toEqual({
      ok: false,
      status: 403,
      error: "objects_save_many: item 0: the run carries no actor context to read or save under",
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a run that resolves to no extension package", async () => {
    context.mockReturnValue(null);
    const outcome = await saveMany({ type: TYPE, items: [{ key: "a" }] });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.status).toBe(403);
    expect(outcome.error).toMatch(/^objects_save_many: the run resolves to no extension package/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("is classified as the route's own object create, never at the MCP boundary", async () => {
    const augment = await import("@/lib/authz/inventory-augment");
    expect(augment.PASSTHROUGH_TOOL_CLASSIFICATIONS.objects_save_many).toEqual({
      resourceType: "object",
      action: "create",
      status: "passthrough_route",
    });
    expect(augment.lookupPrimitiveClassification("objects_save_many")).toBeUndefined();
  });
});
