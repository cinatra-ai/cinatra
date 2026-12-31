// red-first-expect: withConnectionForCurrentCall is not a function
// cinatra#7169: what a connector gets when it asks for the current call.
import { beforeEach, expect, it, vi } from "vitest";
import * as gate from "@/lib/connection-use-gate";
import { providersForCaller } from "@/lib/extension-capabilities-registry";
import { withConnectionForCurrentCall } from "@/lib/instance-connection-actor";

const frame = { userId: "owner", orgId: "home", userIsCaller: true };
const storage = { getStore: () => frame };
vi.mock("@cinatra-ai/mcp-server", () => ({ mcpRequestContextStorage: storage }));
vi.mock("@cinatra-ai/mcp-server/request-context", () => ({ mcpRequestContextStorage: storage }));
const actorFrame = vi.hoisted(() => ({ value: undefined as object | undefined }));
vi.mock("@cinatra-ai/llm", () => ({ getActorContext: () => actorFrame.value }));
const grants = vi.hoisted(() => vi.fn());
const identity = vi.hoisted(() => vi.fn());
const declarers = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth-session", () => ({ resolveActorGrantsForUserInOrg: grants }));
vi.mock("@/lib/better-auth-db", () => ({ betterAuthDb: {} }));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({ readNangoConnectionByNaturalKey: identity }));
vi.mock("@/lib/extension-capabilities-registry", async (original) => ({
  ...(await original<object>()),
  readConnectionKeyDeclarers: declarers,
}));
const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authz/audit", () => ({ logDeniedAuditEventStrictWithCooldown: audit }));

const OWN = "@example/mail-connector";
const stored = { id: "record", connectorKey: "key", connectorPackageId: OWN, organizationId: "home", ownerUserId: "owner" };
const question = { connectorKey: "key", connectionId: "connection", source: "test" };
const SECRET = "made-up-value-that-was-read";
const read = vi.fn(async () => SECRET);
const reasons = () => audit.mock.calls.map(([event]) => event.metadata.reason);
/** One decision as the gate is asked for it: the person and organization of the frame. */
const DECIDED = expect.objectContaining({
  identity: stored, source: "test", call: expect.objectContaining({ userId: "owner", organizationId: "home" }),
});
const decisions = () => vi.mocked(gate.enforceConnectionUseForCall).mock.calls.map(([input]) => input);

beforeEach(() => {
  audit.mockReset();
  read.mockClear();
  grants.mockReset().mockResolvedValue({ orgRole: "member", projectGrants: [], teamIds: [] });
  identity.mockReset().mockResolvedValue(stored);
  declarers.mockReset().mockResolvedValue([OWN]);
  vi.spyOn(gate, "enforceConnectionUseForCall").mockClear().mockResolvedValue({ allowed: true, asOwner: true });
});

it("hands out what was read, after a decision on each side of the read", async () => {
  let decidedBeforeRead = 0;
  read.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    decidedBeforeRead = decisions().length;
    return SECRET;
  });
  await expect(withConnectionForCurrentCall(question, read, OWN)).resolves.toBe(SECRET);
  expect([decidedBeforeRead, decisions().length, read.mock.calls.length]).toEqual([1, 2, 1]);
  expect(decisions()).toEqual([DECIDED, DECIDED]);
  expect(identity.mock.calls).toEqual(Array(4).fill(["key", "connection"]));
  expect(declarers.mock.calls).toEqual([["key"], ["key"]]);
  expect(grants.mock.calls.map((call) => call.slice(0, 2))).toEqual([["owner", "home"], ["owner", "home"]]);
  expect(reasons()).toEqual([]);
});

it.each([
  ["another connector", "@example/other-connector", [OWN]],
  ["no named connector", undefined, [OWN]],
  ["a key that two connectors declare", OWN, [OWN, "@example/other-connector"]],
  ["a key that no connector declares", OWN, []],
])("refuses before the read for %s", async (_name, asking, declared) => {
  declarers.mockResolvedValue(declared);
  await expect(withConnectionForCurrentCall(question, read, asking)).rejects.toMatchObject({ connectionUseDenied: true });
  expect(read).not.toHaveBeenCalled();
  expect(reasons()).toEqual(["connector_does_not_own_key"]);
});

it.each([
  ["of the application", "@cinatra-ai/host:external-mcp"],
  ["saved for another connector", "@example/earlier-connector"],
])("refuses before the read a connection %s, whoever declares its key", async (_name, connectorPackageId) => {
  identity.mockResolvedValue({ ...stored, connectorPackageId });
  await expect(withConnectionForCurrentCall(question, read, OWN)).rejects.toMatchObject({ connectionUseDenied: true });
  expect(read).not.toHaveBeenCalled();
  expect(decisions()).toEqual([]);
  expect(reasons()).toEqual(["connection_of_another_package"]);
});

it.each([
  ["the connection went to another person", () => identity.mockResolvedValue({ ...stored, ownerUserId: "successor" }), "connection_changed"],
  ["the connection has another record", () => identity.mockResolvedValue({ ...stored, id: "successor" }), "connection_changed"],
  ["the connection has ended", () => identity.mockResolvedValue(null), "no_recorded_owner"],
  ["the person is no member any more", () => grants.mockResolvedValue({ orgRole: undefined }), "not_a_member"],
])("throws away what was read where %s during the read", async (_name, change, reason) => {
  const spies = (["log", "warn", "error", "info", "debug"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
  const error = await withConnectionForCurrentCall(question, async () => {
    change();
    return SECRET;
  }, OWN).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ connectionUseDenied: true, statusCode: 403 });
  expect((error as Error).message).toBe(
    "This connection is not open to this call. Its owner or an administrator of the organization can give access.",
  );
  expect(reasons()).toEqual([reason]);
  const said = JSON.stringify([error, String((error as Error).stack), audit.mock.calls, spies.flatMap((s) => s.mock.calls)]);
  expect(said).not.toContain(SECRET);
  spies.forEach((spy) => spy.mockRestore());
});

it("passes an error of the read through", async () => {
  const failure = new Error("made-up read failure");
  await expect(withConnectionForCurrentCall(question, async () => Promise.reject(failure), OWN)).rejects.toBe(failure);
  // Passed through only for a call that was decided for.
  expect(decisions()).toEqual([DECIDED]);
  expect(reasons()).toEqual([]);
});

it("names the asking connector itself, whatever the connector passes", async () => {
  const member = vi.fn(async () => "value");
  const [provider] = providersForCaller(
    "@cinatra-ai/host:instance-connection-gate",
    [{ impl: { withConnectionForCurrentCall: member } }],
    OWN,
  );
  const bound = provider!.impl as { withConnectionForCurrentCall: (...args: unknown[]) => Promise<unknown> };
  await expect(bound.withConnectionForCurrentCall(question, read, "@example/other-connector")).resolves.toBe("value");
  expect(member).toHaveBeenCalledWith(question, read, OWN);
});
