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
  ).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  for (const row of former) rows.delete(row.connectionId);
  if (!replacement || rows.has(replacement.connectionId)) return false;
  const keeper = former.find((row) => replacement.ownerUserId === null ||
    (row.organizationId === replacement.organizationId &&
      (row.organizationId !== null || row.ownerUserId === replacement.ownerUserId)));
  if (!keeper) return false;
  rows.set(replacement.connectionId, { ...keeper, connectionId: replacement.connectionId });
  return true;
});

vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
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

it("moves an existing identity at boot", async () => {
  await connector.save("old");
  actor.boot = true;
  await connector.save("new");
  expect(rows.get("new")?.id).toBe("row-1");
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

it("preserves the save result and logs only the connector and error class", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await connector.save("private-id");
  reconcile.mockRejectedValueOnce(new TypeError("private-id secret-key"));
  expect(await connector.save("next-id")).toBe("saved");
  expect(log.mock.calls).toEqual([[expect.stringMatching(/sample.*TypeError.*Sharing tab/)]]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-id|next-id|secret-key/);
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

it("moves the oldest row at boot even when it has no organization", async () => {
  connector.definition.multiple = true;
  actor.org = null;
  await connector.save("private");
  actor.org = "workspace";
  await connector.save("shared");
  connector.definition.multiple = false;
  actor.boot = true;
  await connector.save("boot");
  expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "boot" }]);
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

it("follows an intervening replacement while a dialog waits for the service", async () => {
  await connector.save("old");
  const pause = pauseOnce();
  connector.delays.beforeWrite = pause.wait;
  const late = connector.dialog("last");
  await pause.started;
  await connector.dialog("middle");
  pause.resume();
  await late;
  expect([...rows.values()]).toMatchObject([{ id: "row-1", connectionId: "last" }]);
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
