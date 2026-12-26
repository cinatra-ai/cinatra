import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { actor, pauseOnce, setupConnector } from "./app-connection-fixture";
import { __resetCapabilityRegistry } from "@/lib/extension-capabilities-registry";

type Row = {
  id: string;
  connectorKey: string;
  connectorPackageId: string;
  connectionId: string;
  ownerUserId: string;
  organizationId: string | null;
  createdAt: number;
};
let clock = 0;
const rows = new Map<string, Row>();
const policies = new Map<string, unknown>();
type Reconcile = typeof import("@cinatra-ai/extensions/connection-identity-store").reconcileAppConnectionIdentities;
const reconcile = vi.fn(async (input: Parameters<Reconcile>[0]) => {
  const { formerIds, replacement } = input;
  const former = [...rows.values()].filter((row) =>
    row.connectorKey === input.connectorKey && row.connectorPackageId === input.connectorPackageId &&
    formerIds.includes(row.connectionId) && row.connectionId !== replacement?.connectionId,
  ).sort((a, b) => Number(b.organizationId === null) - Number(a.organizationId === null) ||
    a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const keeper = replacement && !rows.has(replacement.connectionId) && former.find((row) =>
    row.organizationId === null
      ? row.ownerUserId === replacement.ownerUserId
      : row.organizationId === replacement.organizationId);
  if (replacement && !keeper) return false;
  for (const row of former) rows.delete(row.connectionId);
  if (!replacement || !keeper) return false;
  rows.set(replacement.connectionId, { ...keeper, connectionId: replacement.connectionId });
  return true;
});

vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsForScopeFilter: async (org: string | null, user: string) =>
    [...rows.values()].filter((row) => row.ownerUserId === user || (org !== null && row.organizationId === org)),
  readNangoConnectionByNaturalKey: async (_key: string, id: string) => rows.get(id),
  insertNangoConnection: async (input: Omit<Row, "id" | "createdAt">) => {
    const existing = rows.get(input.connectionId);
    if (existing) return { ...existing, created: false };
    const createdAt = ++clock;
    const row = { ...input, id: "row-" + createdAt, createdAt };
    rows.set(input.connectionId, row);
    return { ...row, created: true };
  },
  reconcileAppConnectionIdentities: (input: Parameters<typeof reconcile>[0]) => reconcile(input),
}));
vi.mock("@cinatra-ai/extensions/permissions-store", () => ({
  seedExtensionAccessPolicyIfAbsent: async (_kind: string, id: string, policy: unknown) => {
    if (!policies.has(id)) policies.set(id, policy);
  },
}));

let connector: ReturnType<typeof setupConnector>;
beforeEach(() => {
  clock = 0;
  rows.clear();
  policies.clear();
  reconcile.mockClear();
  connector = setupConnector();
});
afterEach(() => {
  __resetCapabilityRegistry();
  vi.restoreAllMocks();
});

it("keeps the first owner's row and policy across same-id and replacement saves", async () => {
  await connector.save("old");
  policies.set("row-1", "chosen");
  await connector.save("old");
  expect(reconcile).not.toHaveBeenCalled();
  actor.user = "second";
  await connector.save("new");
  expect([...rows.keys()]).toEqual(["new"]);
  expect(rows.get("new")).toMatchObject({ id: "row-1", ownerUserId: "first" });
  expect(policies.get(rows.get("new")!.id)).toBe("chosen");
});

it("starts a fresh identity across organizations", async () => {
  await connector.save("old");
  actor.org = "other";
  await connector.save("new");
  expect([...rows.values()]).toMatchObject([{ id: "row-2", organizationId: "other" }]);
});

it.each(["missing", "throws"] as const)("defers a shared replacement when session is %s", async (session) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await connector.save("old");
  policies.set("row-1", "chosen");
  actor.session = session;
  await connector.save("old");
  expect(await connector.save("new")).toBe("saved");
  expect([...rows.keys()]).toEqual(["old"]);
  await connector.save("personal", "user");
  connector.definition.multiple = true;
  await connector.save("multiple");
  expect([...rows.keys()]).toEqual(["old"]);
  connector.definition.multiple = false;
  actor.session = "ok";
  await connector.save("next");
  expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "next" }]);
  expect(policies.get("row-1")).toBe("chosen");
});

it("leaves personal and multiple connections alone", async () => {
  await connector.save("personal", "user");
  await connector.save("a");
  connector.definition.multiple = true;
  await connector.save("b");
  await connector.remove("b");
  expect(reconcile).not.toHaveBeenCalled();
  connector.definition.multiple = false;
  await connector.clear();
  expect([...rows.keys()]).toEqual(["personal", "b"]);
});

it("retires only removed pointers and keeps member references stable", async () => {
  const { surface, save, remove, clear } = connector;
  expect(surface.clearNangoConnectionRecords).toBe(surface.clearNangoConnectionRecords);
  expect(surface.removeNangoConnectionRecord).toBe(surface.removeNangoConnectionRecord);
  await save("a");
  expect(await remove("missing")).toBe("removed");
  expect(rows.has("a")).toBe(true);
  await remove("a");
  expect(rows.size).toBe(0);
  await save("b");
  expect(await clear()).toBe("cleared");
  expect(rows.size).toBe(0);
});

it.each(["save", "dialog"] as const)("%s keeps the result and logs only the key and error class", async (road) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await connector.save("private-id");
  reconcile.mockRejectedValueOnce(new TypeError("private-id secret-key"));
  if (road === "save") expect(await connector.save("next-id")).toBe("saved");
  else expect((await connector.dialog("next-id")).status).toBe(201);
  expect(log.mock.calls).toEqual([[expect.stringMatching(/sample.*TypeError.*Sharing tab/)]]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-id|next-id|secret-key/);
  await connector.save("retry");
  expect(rows.get("retry")?.id).toBe("row-1");
});

it("serializes snapshots across overlapping saves", async () => {
  await connector.save("first");
  await Promise.all([connector.save("second"), connector.save("third")]);
  expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "third" }]);
});

it("keeps a private row only for its owner without an organization", async () => {
  actor.org = null;
  await connector.save("private");
  await connector.save("mine");
  expect(rows.get("mine")?.id).toBe("row-1");
  actor.user = "second";
  await connector.save("theirs");
  expect([...rows.values()]).toMatchObject([{ id: "row-2", ownerUserId: "second" }]);
});

it("keeps chosen sharing on dialog replacement and rejects a foreign destination", async () => {
  await connector.save("old");
  policies.set("row-1", "chosen");
  actor.user = "second";
  expect((await connector.dialog("new")).status).toBe(201);
  expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "new" }]);
  expect(policies.get(rows.get("new")!.id)).toBe("chosen");
  expect((await connector.dialog("new")).status).toBe(409);
});

it("does not revive a delayed dialog save after disconnect and a new save", async () => {
  await connector.save("old");
  const pause = pauseOnce();
  connector.delays.afterWrite = pause.wait;
  const late = connector.dialog("stale");
  await pause.started;
  await connector.clear();
  expect(rows.size).toBe(0);
  await connector.save("current");
  pause.resume();
  await late;
  expect([...rows.values()]).toMatchObject([{ id: "row-2", connectionId: "current" }]);
});

it.each(["same", "another"])("a dialog that never ends for %s id does not keep an earlier save from its record", async (wanted) => {
  await connector.save("old");
  policies.set("row-1", "chosen");
  const first = pauseOnce();
  connector.delays.afterWrite = first.wait;
  const saving = connector.dialog("new");
  await first.started;
  const hanging = pauseOnce();
  connector.delays.beforeWrite = hanging.wait;
  vi.useFakeTimers();
  try {
    const open = connector.dialog(wanted === "same" ? "new" : "another");
    await hanging.started;
    first.resume();
    expect((await saving).status).toBe(201);
    if (wanted === "same") {
      expect([...rows.keys()]).toEqual(["old"]);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "new" }]);
    hanging.resume();
    expect((await open).status).toBe(201);
    expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: wanted === "same" ? "new" : "another" }]);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves sharing when a remove misses during a dialog save", async () => {
  await connector.save("old");
  const pause = pauseOnce();
  connector.delays.afterWrite = pause.wait;
  const pending = connector.dialog("new");
  await pause.started;
  await connector.remove("missing");
  pause.resume();
  await pending;
  expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "new" }]);
});

it("calls the connector once and returns its result if the seam cannot load", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.doMock("@/lib/connection-identity-seam", () => { throw new Error("unavailable"); });
  try {
    expect(await connector.save("once", "user")).toBe("saved");
    expect(connector.surface.listSavedNangoConnections()).toHaveLength(1);
    expect(rows.size).toBe(0);
  } finally {
    vi.doUnmock("@/lib/connection-identity-seam");
  }
});
