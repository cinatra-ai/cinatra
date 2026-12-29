/**
 * Closed-registration instance-mode helpers (D8).
 *
 * Covers the is/set round-trip + the CLOSED default + the read-modify-write
 * that preserves sibling instance_identity keys (singleOrg), and the
 * config-read failure -> FAIL CLOSED contract.
 *
 * Registration is closed unless the instance says otherwise: only a stored
 * primitive `false` opens the door. Nothing stored, an unreadable setting, or
 * a value that is not a boolean all resolve CLOSED, so an instance never ends
 * up accepting strangers because a setting could not be read.
 *
 * `@/lib/database` is replaced with an in-memory connector_config store so the
 * helpers are exercised without a real Postgres. The test with a real Postgres
 * is src/lib/__tests__/settings-save-keeps-others.integration.test.ts.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const store = new Map<string, unknown>();
/** What this process read earlier. */
const oldCopy = new Map<string, unknown>();
let throwOnRead = false;

vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: <T,>(connectorId: string, fallback: T): T => {
    if (throwOnRead) throw new Error("db unavailable");
    const from = oldCopy.has(connectorId) ? oldCopy : store;
    return (from.has(connectorId) ? (from.get(connectorId) as T) : fallback);
  },
  writeConnectorConfigToDatabase: (connectorId: string, value: unknown) => {
    store.set(connectorId, value);
  },
}));

vi.mock("@/lib/connector-config-update", () => ({
  updateConnectorConfigInDatabase: (
    connectorId: string,
    change: (stored: Record<string, unknown>) => Record<string, unknown>,
  ) => {
    store.set(connectorId, change((store.get(connectorId) ?? {}) as Record<string, unknown>));
  },
}));

import {
  isRegistrationClosed,
  setRegistrationClosed,
  isSingleOrgMode,
  setSingleOrgMode,
} from "../instance-mode";

beforeEach(() => {
  store.clear();
  oldCopy.clear();
  throwOnRead = false;
});

describe("closed-registration instance-mode", () => {
  it("defaults to true (closed) when nothing is stored", async () => {
    expect(await isRegistrationClosed()).toBe(true);
  });

  it("stays closed when the row exists but carries no registration setting", async () => {
    store.set("instance_identity", { singleOrg: true });
    expect(await isRegistrationClosed()).toBe(true);
  });

  it("round-trips set/is for closed=true then closed=false", async () => {
    await setRegistrationClosed(true);
    expect(await isRegistrationClosed()).toBe(true);
    await setRegistrationClosed(false);
    expect(await isRegistrationClosed()).toBe(false);
  });

  it("only a stored primitive `false` opens registration (anything else stays closed)", async () => {
    store.set("instance_identity", { closedRegistration: "false" });
    expect(await isRegistrationClosed()).toBe(true);
    store.set("instance_identity", { closedRegistration: 0 });
    expect(await isRegistrationClosed()).toBe(true);
    store.set("instance_identity", { closedRegistration: null });
    expect(await isRegistrationClosed()).toBe(true);
    store.set("instance_identity", { closedRegistration: false });
    expect(await isRegistrationClosed()).toBe(false);
  });

  it("setRegistrationClosed preserves a sibling singleOrg key (D8 RMW)", async () => {
    await setSingleOrgMode(true);
    await setRegistrationClosed(true);
    const stored = store.get("instance_identity") as Record<string, unknown>;
    expect(stored.singleOrg).toBe(true);
    expect(stored.closedRegistration).toBe(true);
    // and reading each back still works
    expect(await isSingleOrgMode()).toBe(true);
    expect(await isRegistrationClosed()).toBe(true);
  });

  it("setSingleOrgMode preserves a sibling closedRegistration key (D8 RMW)", async () => {
    await setRegistrationClosed(true);
    await setSingleOrgMode(true);
    const stored = store.get("instance_identity") as Record<string, unknown>;
    expect(stored.closedRegistration).toBe(true);
    expect(stored.singleOrg).toBe(true);
  });

  it("setSingleOrgMode does not re-close an instance that was opened (D8 RMW)", async () => {
    await setRegistrationClosed(false);
    await setSingleOrgMode(true);
    expect(await isRegistrationClosed()).toBe(false);
  });

  it.each([
    { saved: "singleOrg", other: "closedRegistration", save: () => setSingleOrgMode(true) },
    { saved: "closedRegistration", other: "singleOrg", save: () => setRegistrationClosed(true) },
  ])("saving one of these settings keeps the other as it is stored", async ({ saved, other, save }) => {
    oldCopy.set("instance_identity", { [other]: false });
    store.set("instance_identity", { [other]: true });
    await save();
    expect(store.get("instance_identity")).toEqual({ [saved]: true, [other]: true });
  });

  it("config-read failure -> FAIL CLOSED (returns true, never throws)", async () => {
    throwOnRead = true;
    await expect(isRegistrationClosed()).resolves.toBe(true);
  });

  it("a read failure fails closed even when the stored setting says open", async () => {
    await setRegistrationClosed(false);
    expect(await isRegistrationClosed()).toBe(false);
    throwOnRead = true;
    await expect(isRegistrationClosed()).resolves.toBe(true);
  });
});
