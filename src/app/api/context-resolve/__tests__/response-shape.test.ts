import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import type { AgentContextSlot } from "@cinatra-ai/extensions/agent-context-slots-reader";
import type { ContextCandidate } from "@/lib/artifacts/context-route-support";

vi.mock("server-only", () => ({}));

const deriveContextRouteContext = vi.fn();
const loadTrustedSlot = vi.fn();
const resolveCandidates = vi.fn();

vi.mock("@/lib/artifacts/context-route-io", () => ({
  deriveContextRouteContext: (...args: unknown[]) =>
    deriveContextRouteContext(...args),
  loadTrustedSlot: (...args: unknown[]) => loadTrustedSlot(...args),
  resolveCandidates: (...args: unknown[]) => resolveCandidates(...args),
  // The manifest-wide planner reads the installed OAS through this module.
  // No OAS reads as an empty manifest, which plans to an empty allocation
  // with its own token; a planning failure is a refusal of its own
  // (cinatra#4146), so the planner must be able to run here.
  readInstalledOasForPackage: vi.fn(),
}));

// Importing AFTER vi.mock so the route picks up the mocked module.
const { POST } = await import("../route");
const gateModule = await import("@/lib/artifacts/context-allocation-gate");
const plannerModule = await import("@/lib/artifacts/context-allocation-planner");

function makeSlot(over: Partial<AgentContextSlot> = {}): AgentContextSlot {
  return {
    slotId: "draftContext",
    acceptedArtifactExtensions: ["@example/topic-idea-artifact"],
    selectionMode: "interactive",
    resolutionMode: "override",
    minItems: 1,
    maxItems: 1,
    readableOnly: true,
    ...over,
  };
}

function makeCandidate(id: string): ContextCandidate {
  return {
    artifactId: id,
    representationRevisionId: `${id}-rev`,
    semanticAssertionId: `${id}-sem`,
    extension: "@example/topic-idea-artifact",
    sourceScope: "user",
    ownerId: "user-1",
  };
}

function makeRequest(): Request {
  return new Request("http://localhost/api/context-resolve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      parentRunId: "run-1",
      parentPackageName: "@example/draft-writer-agent",
      slotId: "draftContext",
    }),
  });
}

describe("/api/context-resolve response shape", () => {
  beforeEach(() => {
    deriveContextRouteContext.mockReset();
    loadTrustedSlot.mockReset();
    resolveCandidates.mockReset();
    deriveContextRouteContext.mockResolvedValue({
      actor: { sub: "user-1", organizationId: "org-1" },
      // run + servedBy: consumed by the #1197 success lifecycle trace.
      run: { id: "run-1", orgId: "org-1", runBy: "user-1" },
      servedBy: "context_id",
      projectId: undefined,
      trustedPackageName: "@example/draft-writer-agent",
      trustedSlotPackageName: "@example/draft-writer-agent",
    });
  });

  // The context-selection-agent OAS REQUIRES top-level `selectionMode` and
  // `resolutionMode` on resolve_context's response so the BranchingNode
  // (select_mode) and the finalize_* DFEs can bind them. Without these the
  // /api/context-finalize call downstream fails Zod validation with
  // "selectionMode: Invalid option". If you change the response shape,
  // update the OAS too.
  it("interactive override slot: mirrors slotMeta.selectionMode + slotMeta.resolutionMode at top level", async () => {
    const slot = makeSlot({
      selectionMode: "interactive",
      resolutionMode: "override",
    });
    loadTrustedSlot.mockResolvedValue(slot);
    resolveCandidates.mockReturnValue([makeCandidate("a")]);

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({
      selectionMode: "interactive",
      resolutionMode: "override",
    });
    const slotMeta = body.slotMeta as Record<string, unknown>;
    expect(body.selectionMode).toBe(slotMeta.selectionMode);
    expect(body.resolutionMode).toBe(slotMeta.resolutionMode);
  });

  it("autonomous accumulate slot: mirrors slotMeta.selectionMode + slotMeta.resolutionMode at top level", async () => {
    const slot = makeSlot({
      selectionMode: "autonomous",
      resolutionMode: "accumulate",
      minItems: 0,
      maxItems: undefined,
    });
    loadTrustedSlot.mockResolvedValue(slot);
    resolveCandidates.mockReturnValue([
      makeCandidate("a"),
      makeCandidate("b"),
    ]);

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toMatchObject({
      selectionMode: "autonomous",
      resolutionMode: "accumulate",
    });
    const slotMeta = body.slotMeta as Record<string, unknown>;
    expect(body.selectionMode).toBe(slotMeta.selectionMode);
    expect(body.resolutionMode).toBe(slotMeta.resolutionMode);
  });

  it("response carries the full envelope: candidates + slotMeta + selectedRefs + selectionMode + resolutionMode", async () => {
    loadTrustedSlot.mockResolvedValue(makeSlot());
    resolveCandidates.mockReturnValue([makeCandidate("a")]);

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;

    for (const key of [
      "candidates",
      "slotMeta",
      "selectedRefs",
      "selectionMode",
      "resolutionMode",
    ]) {
      expect(body).toHaveProperty(key);
    }
  });
});

describe("/api/context-resolve with items chosen at the start (cinatra#7756)", () => {
  // The planner is stubbed here: the case is about what the route shows of a plan.
  beforeEach(() => {
    vi.spyOn(gateModule, "planAllocationForGate").mockResolvedValue({ token: "token-1", allocation: {} as never });
    vi.spyOn(plannerModule, "allocationForSlot").mockReturnValue({
      refs: [makeCandidate("b"), makeCandidate("a")],
    } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  const picked = (ids: string[]) =>
    JSON.stringify({
      draftContext: ids.map((id) => ({
        artifactId: id,
        representationRevisionId: `${id}-rev`,
        semanticAssertionId: `${id}-sem`,
      })),
    });

  async function answer(contextPicks: string | null, selectionMode: "interactive" | "autonomous", slotOwner = "@example/draft-writer-agent") {
    deriveContextRouteContext.mockReset();
    deriveContextRouteContext.mockResolvedValue({
      actor: { sub: "user-1", organizationId: "org-1" },
      run: { id: "run-1", orgId: "org-1", runBy: "user-1", contextPicks },
      servedBy: "context_id",
      projectId: undefined,
      trustedPackageName: "@example/draft-writer-agent",
      trustedSlotPackageName: slotOwner,
      verifiedSlots: null,
    });
    loadTrustedSlot.mockReset();
    loadTrustedSlot.mockResolvedValue(makeSlot({ selectionMode, resolutionMode: "accumulate", maxItems: 3 }));
    resolveCandidates.mockReset();
    resolveCandidates.mockReturnValue([makeCandidate("a"), makeCandidate("b")]);
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    return (await res.json()) as { selectionMode: string; slotMeta: Record<string, unknown> };
  }

  it("answers that the card is shown for a slot with a choice, also one that would choose by itself", async () => {
    expect((await answer(picked(["b"]), "autonomous")).selectionMode).toBe("interactive");
    expect((await answer(picked(["gone"]), "autonomous")).selectionMode).toBe("interactive");
  });

  it("answers the slot's own mode for a slot of the same name of an agent inside the flow", async () => {
    expect((await answer(picked(["b"]), "autonomous", "@example/inner-agent")).selectionMode).toBe("autonomous");
  });

  it("marks a slot with a choice only when it is the started agent's own", async () => {
    expect((await answer(picked(["b"]), "interactive")).slotMeta.chosenAtStart).toBe(true);
    expect((await answer(picked(["b"]), "interactive", "@example/inner-agent")).slotMeta).not.toHaveProperty("chosenAtStart");
    expect((await answer(null, "interactive")).slotMeta).not.toHaveProperty("chosenAtStart");
  });

  it("answers the slot's own mode without a choice, or with an unreadable one", async () => {
    for (const contextPicks of [null, "not json"]) {
      expect((await answer(contextPicks, "autonomous")).selectionMode).toBe("autonomous");
    }
  });
});
