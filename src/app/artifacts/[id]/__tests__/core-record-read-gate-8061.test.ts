/**
 * THE RECORD KIND A TYPE DECLARES DECIDES ITS ROW (cinatra#8061).
 *
 * A made-up artifact type declares a made-up record kind, and that kind's own
 * access check is the one the read gate and the review card ask. The gate, the
 * review roads, the card's loader and its binder are the real ones; the
 * declaration table and the list of record kinds are extended, and the stores
 * are replaced as in `review-reading-data-road-3092.test.ts`. What the artifact
 * page draws is held by `core-record-artifact-page-8061.test.tsx`.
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

vi.mock("@cinatra-ai/agents/artifact-review-gate-store", () => ({
  readGatePinnedTargets: vi.fn(),
  readReviewGate: vi.fn(),
  readReviewGateState: vi.fn(),
  commitReviewDecision: vi.fn(),
  enforceReviewRunAccess: vi.fn(),
}));
vi.mock("@cinatra-ai/agents/lifecycle-repair-store", () => ({ readRepairBySuccessorGateId: vi.fn() }));
vi.mock("@/lib/authz/build-actor-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz/build-actor-context")>()),
  buildActorContextFromPrimitive: vi.fn(() => ({})),
}));
vi.mock("@/lib/artifacts/artifact-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-service")>()),
  readArtifactForDetail: vi.fn(),
  readArtifactForSettledReview: vi.fn(),
}));
vi.mock("@/lib/artifacts/artifact-read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-read")>()),
  resolveArtifactVersionForServe: vi.fn(),
  resolveNonFileArtifactRevision: vi.fn(() => null),
}));
vi.mock("@/lib/artifacts/system-artifact-renderer-registrar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/system-artifact-renderer-registrar")>()),
  ensureActivatedRepresentationProviders: vi.fn(async () => undefined),
}));
vi.mock("../renderer-resolution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../renderer-resolution")>()),
  resolveArtifactDispatchInputs: vi.fn(() => ({})),
}));
vi.mock("../renderer-dispatch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../renderer-dispatch")>()),
  pickArtifactRenderer: vi.fn(() => ({ kind: "fallback" })),
}));

import {
  enforceReviewRunAccess,
  readGatePinnedTargets,
  readReviewGate,
  readReviewGateState,
} from "@cinatra-ai/agents/artifact-review-gate-store";
import { resolveArtifactVersionForServe } from "@/lib/artifacts/artifact-read";
import { absentArtifactContent, type ArtifactRendererProps } from "@/lib/artifacts/artifact-renderer-props";
import { readArtifactForDetail, readArtifactForSettledReview } from "@/lib/artifacts/artifact-service";
import { readArtifactTypeGate } from "../artifact-type-read-gate";
import { loadReviewGateSurface } from "../review-gate-ports";
import { cookieIslandReviewSurfaceRoads, firstPartyReviewSurfaceRoads } from "../review-surface-roads";

const LEDGER = { artifactId: "ledger-1", objectType: "@acme/ledger-artifact:ledger" };
const UNLISTED = { artifactId: "row-1", objectType: "@acme/unlisted-artifact:row" };
const POINTER = { canonicalHref: "/ledgers/ledger-1" };

beforeEach(() => {
  h.readAccess.mockReset();
});

describe("the read gate asks the record kind the row's type declares", () => {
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
  it("an access check that cannot be read rejects with its own error", async () => {
    h.readAccess.mockRejectedValue(new Error("store down"));
    await expect(readArtifactTypeGate(LEDGER)).rejects.toThrow("store down");
  });

  // red-first-expect: promise resolved
  it("a declared kind that is not on core's list rejects with the gate's own error", async () => {
    await expect(readArtifactTypeGate(UNLISTED)).rejects.toMatchObject({
      name: "ArtifactTypeReadGateError",
    });
  });
});

/** The address the row itself carries: never the record's, so it must not stand in. */
const SOURCE = "https://source.example/ledgers/1";
const TARGETS = [{ artifactId: "ledger-1", representationRevisionId: "rev-1" }];

/** The card of a review a person approved, over the one made-up row, as the
 *  surface with these roads loads and binds it. */
async function loadCard(roads: object): Promise<(ArtifactRendererProps | null)[]> {
  vi.mocked(enforceReviewRunAccess).mockResolvedValue({ ok: true, orgId: "org-1" } as never);
  vi.mocked(readReviewGateState).mockResolvedValue({ status: "resolved", fingerprint: "f".repeat(64) } as never);
  vi.mocked(readGatePinnedTargets).mockResolvedValue({ status: "resolved", targets: TARGETS } as never);
  vi.mocked(readReviewGate).mockResolvedValue({ id: "gate-1", disposition: "approve", pinnedTargets: TARGETS } as never);
  const identity = { kind: "no-primary" };
  const read = (() => ({
    kind: "ok",
    artifact: {
      ...LEDGER,
      title: "Ledger",
      mime: "text/markdown",
      size: 10,
      createdAt: "2026-09-29T00:00:00.000Z",
      updatedAt: "2026-09-29T00:00:00.000Z",
      ownerLevel: "organization",
      visibility: "organization",
      sourceUrl: SOURCE,
      effectiveIdentity: identity,
      presentationIdentity: identity,
    },
  })) as never;
  vi.mocked(readArtifactForDetail).mockImplementation(read);
  vi.mocked(readArtifactForSettledReview).mockImplementation(read);
  vi.mocked(resolveArtifactVersionForServe).mockReturnValue({
    storageKey: "k/rev-1",
    mime: "text/markdown",
    sizeBytes: 10,
    originKind: "upload",
  } as never);
  const surface = await loadReviewGateSurface({
    runId: "run-1",
    reviewTaskId: "review-1",
    actorCtx: { actor: { actorType: "human", userId: "u" } as never, orgId: "org-1" },
    roads: {
      ...roads,
      buildContent: async (input: { representationRevisionId: string | null }) =>
        absentArtifactContent(input.representationRevisionId, "absent"),
    } as never,
  });
  expect(surface.kind).toBe("settled");
  const { targets } = surface as unknown as { targets: { prepared: Promise<{ props: ArtifactRendererProps | null }> }[] };
  return (await Promise.all(targets.map((target) => target.prepared))).map((target) => target.props);
}

describe.each([
  ["a first-party surface", firstPartyReviewSurfaceRoads],
  ["the island's cookie branch", cookieIslandReviewSurfaceRoads],
])("the review card on %s asks the same record kind", (_label, roads) => {
  // red-first-expect: to be '/ledgers/ledger-1'
  it("hands its display the live address of a record the reader may open", async () => {
    h.readAccess.mockResolvedValue({ access: "ok", pointer: POINTER });
    const card = await loadCard(roads());
    expect(card).toHaveLength(1);
    expect(card[0]?.artifact.sourceUrl).toBe("/ledgers/ledger-1");
    expect(card[0]?.review).toEqual({ reading: "continued", openLive: "/ledgers/ledger-1" });
  });

  // red-first-expect: to be null
  it.each([
    ["refuses the reader", () => h.readAccess.mockResolvedValue({ access: "denied" })],
    ["is not found", () => h.readAccess.mockResolvedValue({ access: "not-found" })],
    ["cannot be read", () => h.readAccess.mockRejectedValue(new Error("store down"))],
  ])("keeps the card and hands it no address where the record %s", async (_answer, arrange) => {
    arrange();
    const card = await loadCard(roads());
    expect(card).toHaveLength(1);
    expect(card[0]?.artifact.id).toBe("ledger-1");
    expect(card[0]?.artifact.sourceUrl).toBeNull();
    expect(card[0]?.review).toEqual({ reading: "continued", openLive: null });
  });
});
