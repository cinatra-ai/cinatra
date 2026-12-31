/**
 * skill-autosave config write/read round-trip (cinatra#808).
 *
 * The admin "Autosave" form desynced after save — the checkbox visually reset to
 * unchecked even though the value persisted — because the server action returned
 * nothing, so the client form had no authoritative saved value to re-seed from
 * after the server-action route refresh. The fix makes `writeSkillAutosaveConfig`
 * RETURN the persisted merged config, which the action returns and the form uses
 * to re-sync its controlled state. These tests lock that return contract: the
 * value returned by a write equals what a subsequent read yields, and a partial
 * write merges over (never drops) the untouched fields.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/database", () => {
  let stored: Record<string, unknown> | undefined;
  /** What this process read earlier, while a test sets it. */
  let oldCopy: Record<string, unknown> | undefined;
  return {
    readConnectorConfigFromDatabase: vi.fn(<T>(_key: string, fallback: T): T =>
      ((oldCopy ?? stored) as T) ?? fallback,
    ),
    __stored: () => stored,
    __setOldCopy: (value: Record<string, unknown>) => {
      oldCopy = value;
    },
    writeConnectorConfigToDatabase: vi.fn((_key: string, value: Record<string, unknown>) => {
      stored = value;
    }),
    __reset: () => {
      stored = undefined;
      oldCopy = undefined;
    },
  };
});

// A settings change goes to what the stand-in above stores.
vi.mock("@/lib/connector-config-update", async () => {
  const stand = (await import("@/lib/database")) as unknown as {
    __stored: () => Record<string, unknown> | undefined;
    writeConnectorConfigToDatabase: (id: string, value: unknown) => void;
  };
  return {
    updateConnectorConfigInDatabase: (id: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) =>
      stand.writeConnectorConfigToDatabase(id, change(stand.__stored() ?? {})),
  };
});

import { readSkillAutosaveConfig, writeSkillAutosaveConfig } from "@/lib/skill-autosave";
import * as db from "@/lib/database";

beforeEach(() => {
  (db as unknown as { __reset: () => void }).__reset();
  vi.clearAllMocks();
});

describe("writeSkillAutosaveConfig return contract (cinatra#808)", () => {
  it("returns the persisted merged config (merged over defaults)", () => {
    const returned = writeSkillAutosaveConfig({ enabled: true });
    expect(returned).toEqual({
      enabled: true,
      userCanConfigure: false,
      userCanSeeIndicator: true,
    });
  });

  it("returns exactly what a subsequent read yields (authoritative round-trip)", () => {
    const returned = writeSkillAutosaveConfig({ enabled: true, userCanSeeIndicator: true });
    expect(returned).toEqual(readSkillAutosaveConfig());
  });

  it("merges a partial write over existing values (does not drop untouched fields)", () => {
    writeSkillAutosaveConfig({ enabled: true });
    const returned = writeSkillAutosaveConfig({ userCanSeeIndicator: false });
    // enabled stays true; userCanConfigure forced false because indicator hidden
    // is enforced at the action layer, but the lib merge itself preserves it as-is.
    expect(returned).toEqual({
      enabled: true,
      userCanConfigure: false,
      userCanSeeIndicator: false,
    });
  });

  it("persists the merged value (write then read reflects the change without a reload)", () => {
    writeSkillAutosaveConfig({ enabled: true });
    expect(readSkillAutosaveConfig().enabled).toBe(true);
  });

  it("keeps the settings beside the saved one as they are stored", () => {
    const stand = db as unknown as { __stored: () => unknown; __setOldCopy: (value: Record<string, unknown>) => void };
    db.writeConnectorConfigToDatabase("skill_autosave", { enabled: false, userCanConfigure: true, userCanSeeIndicator: true });
    stand.__setOldCopy({ enabled: false, userCanConfigure: false, userCanSeeIndicator: true });
    const returned = writeSkillAutosaveConfig({ enabled: true });
    expect(stand.__stored()).toEqual({ enabled: true, userCanConfigure: true, userCanSeeIndicator: true });
    expect(returned).toEqual(stand.__stored());
  });
});
