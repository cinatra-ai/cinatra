/**
 * THE RECORD KIND A TYPE DECLARES DECIDES ITS ROW (cinatra#8061).
 *
 * A made-up artifact type declares a made-up record kind, and that kind's own
 * access check is the one the artifact page and the review card ask. Only the
 * generated declaration table and the list of record kinds are extended; the
 * gate and the review roads are the real ones.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ readAccess: vi.fn() }));

vi.mock("@/lib/generated/agent-bindings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/generated/agent-bindings")>();
  return {
    ...actual,
    GENERATED_CORE_RECORD_TYPES: {
      ...actual.GENERATED_CORE_RECORD_TYPES,
      ledger: "@acme/ledger-artifact:ledger",
      unlisted: "@acme/unlisted-artifact:row",
    },
  };
});
vi.mock("@/lib/artifacts/core-record-kinds", async (importOriginal) => {
  const actual = await importOriginal<{ CORE_RECORD_KIND_ENTRIES: Record<string, unknown> }>();
  return {
    ...actual,
    CORE_RECORD_KIND_ENTRIES: {
      ...actual.CORE_RECORD_KIND_ENTRIES,
      ledger: { readAccess: h.readAccess },
    },
  };
});

import { readArtifactTypeGate } from "../artifact-type-read-gate";
import { cookieIslandReviewSurfaceRoads, firstPartyReviewSurfaceRoads } from "../review-surface-roads";

const LEDGER = { artifactId: "ledger-1", objectType: "@acme/ledger-artifact:ledger" };
const UNLISTED = { artifactId: "row-1", objectType: "@acme/unlisted-artifact:row" };
const POINTER = { canonicalHref: "/ledgers/ledger-1" };

/** The reader of a live address that a surface hands the review card. */
function cardReader(roads: object) {
  const reader = Object.values(roads).find(
    (road) => typeof road === "function" && /LiveAddress$/.test((road as { name: string }).name),
  );
  return reader as (artifact: typeof LEDGER) => Promise<{ liveAddress: string | null } | null>;
}

beforeEach(() => {
  h.readAccess.mockReset();
});

describe("the artifact page asks the record kind the row's type declares", () => {
  // red-first-expect: to match object { access: 'denied' }
  it("a reader the record refuses is denied", async () => {
    h.readAccess.mockResolvedValue({ access: "denied" });
    expect(await readArtifactTypeGate(LEDGER)).toMatchObject({ access: "denied" });
    expect(h.readAccess).toHaveBeenCalledWith("ledger-1");
  });

  // red-first-expect: to match object { access: 'not-found' }
  it("a record that is not found is not found", async () => {
    h.readAccess.mockResolvedValue({ access: "not-found" });
    expect(await readArtifactTypeGate(LEDGER)).toMatchObject({ access: "not-found" });
  });

  // red-first-expect: to match object { access: 'ok'
  it("an admitted record brings its own live address", async () => {
    h.readAccess.mockResolvedValue({ access: "ok", pointer: POINTER });
    expect(await readArtifactTypeGate(LEDGER)).toMatchObject({
      access: "ok",
      liveAddress: "/ledgers/ledger-1",
    });
  });

  // red-first-expect: promise resolved
  it("an access check that cannot be read draws no artifact", async () => {
    h.readAccess.mockRejectedValue(new Error("store down"));
    await expect(readArtifactTypeGate(LEDGER)).rejects.toThrow("store down");
  });

  // red-first-expect: promise resolved
  it("a declared kind that is not on core's list draws no artifact", async () => {
    await expect(readArtifactTypeGate(UNLISTED)).rejects.toMatchObject({
      name: "ArtifactTypeReadGateError",
    });
  });
});

describe.each([
  ["a first-party surface", () => cardReader(firstPartyReviewSurfaceRoads())],
  ["the island's cookie branch", () => cardReader(cookieIslandReviewSurfaceRoads())],
])("the review card on %s asks the same record kind", (_label, reader) => {
  // red-first-expect: to deeply equal { liveAddress: '/ledgers/ledger-1' }
  it("draws the live address of a record the reader may open", async () => {
    h.readAccess.mockResolvedValue({ access: "ok", pointer: POINTER });
    expect(await reader()(LEDGER)).toEqual({ liveAddress: "/ledgers/ledger-1" });
  });

  // red-first-expect: to deeply equal { liveAddress: null }
  it.each([
    ["refuses the reader", () => h.readAccess.mockResolvedValue({ access: "denied" })],
    ["is not found", () => h.readAccess.mockResolvedValue({ access: "not-found" })],
    ["cannot be read", () => h.readAccess.mockRejectedValue(new Error("store down"))],
  ])("keeps the card and draws no link where the record %s", async (_answer, arrange) => {
    arrange();
    expect(await reader()(LEDGER)).toEqual({ liveAddress: null });
  });
});
