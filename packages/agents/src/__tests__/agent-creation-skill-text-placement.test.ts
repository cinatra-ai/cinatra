import { describe, it, expect, vi, beforeEach } from "vitest";

// cinatra#6316 — an agent package carries no SKILL.md (#2086 / #2089). A
// proposal's skill text becomes the instructions of the flow's single model
// step; when that place is not unambiguous the text is refused, at propose,
// before anything is saved. The store, audit and database seams are replaced so
// the file runs without a database; the placement itself is the real code.

const storeMock = vi.hoisted(() => ({
  createAgentCreationRequest: vi.fn(),
  readAgentCreationRequestById: vi.fn(),
  listAgentCreationRequests: vi.fn(() => []),
  editRejectedRequest: vi.fn(),
  decideAgentCreationRequestCas: vi.fn(),
  markAgentCreationRequestPublished: vi.fn(),
  markAgentCreationRequestNotificationSent: vi.fn(),
  computeSnapshotHash: vi.fn(() => "fakehash"),
  AgentCreationRequestNotFoundError: class extends Error {},
  StaleProposalError: class extends Error {},
  InvalidStateTransitionError: class extends Error {},
}));
vi.mock("@/lib/agent-creation-requests-store", () => storeMock);
// cinatra#8895 — the limits on submissions have their own test, on Postgres.
vi.mock("@/lib/extension-submission-limits", () => ({
  reserveSubmissionCheck: vi.fn(async (): Promise<Record<string, unknown>> => ({ placeId: "place-1" })),
  endSubmissionPlace: vi.fn(async () => {}),
  SUBMISSION_CHECK_TOO_LONG: { code: "extension_submission_check_too_long", error: "too long" },
}));
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: vi.fn(async () => ({ id: "audit-1" })) }));
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: vi.fn(() => ({})),
  readMetadataValueFromDatabase: vi.fn((_k: string, d: unknown) => d),
}));
vi.mock("@/lib/better-auth-db", () => ({
  countOtherPlatformAdmins: vi.fn(async () => 1),
  readUserIsPlatformAdmin: vi.fn(async () => false),
}));
// The proposal is reviewed by a lazily imported module; it is not what is tested here.
vi.mock("../agent-creation-review", () => ({ handleAgentCreationReview: vi.fn(async () => ({})) }));
vi.mock("../mcp/handlers", () => ({ createAgentBuilderPrimitiveHandlers: vi.fn(() => ({})) }));

import {
  handleAgentCreationRequestPropose,
  placeSkillTextIntoFlow,
  SKILL_TEXT_UNPLACEABLE,
} from "../mcp/agent-creation-request-handlers";

function req(name: string, input: Record<string, unknown>, actor: Record<string, unknown>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { primitiveName: name, input, actor, mode: "deterministic" } as any;
}

const NON_ADMIN = {
  actorType: "human" as const,
  source: "ui",
  userId: "user-author",
  organizationId: "org-1",
};

const SAMPLE_INPUT = {
  packageSlug: "test-agent",
  packageName: "@test/test-agent",
  packageVersion: "0.1.0",
  oas: { agentspec_version: "26.1.0", component_type: "Flow" },
  packageJson: { name: "@test/test-agent", version: "0.1.0" },
  skillMd: null,
};

describe("cinatra#6316 — a proposal's skill text goes into the flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  const agentFlow = (agents: number, systemPrompt?: string) => ({
    agentspec_version: "26.1.0",
    component_type: "Flow",
    $referenced_components: Object.fromEntries(
      Array.from({ length: agents }, (_, i) => [
        `agent${i}`,
        {
          component_type: "Agent",
          name: `agent${i}`,
          ...(systemPrompt !== undefined ? { system_prompt: systemPrompt } : {}),
        },
      ]),
    ),
  });
  const promptOf = (oas: unknown) =>
    ((oas as { $referenced_components: Record<string, { system_prompt?: string }> }).$referenced_components
      .agent0!.system_prompt);

  it("appends the text, without its frontmatter, to the one model step's system_prompt", () => {
    const flow = agentFlow(1, "Write the draft.");
    const out = placeSkillTextIntoFlow(flow, "---\nname: x\ndescription: y\n---\nAlways cite sources.\n");
    expect(out).toMatchObject({ ok: true, placed: true });
    expect(promptOf((out as { oas: unknown }).oas)).toBe("Write the draft.\n\nAlways cite sources.");
    // The stored snapshot is never changed.
    expect(promptOf(flow)).toBe("Write the draft.");
  });

  it("places nothing for no text, blank text or the old placeholder", () => {
    for (const text of [null, undefined, "", "  \n", "# SKILL\n", "---\nname: x\n---\n"]) {
      expect(placeSkillTextIntoFlow(agentFlow(0), text)).toMatchObject({ ok: true, placed: false });
    }
  });

  it("refuses text when the flow has no model step, or several", () => {
    for (const flow of [agentFlow(0), agentFlow(2)]) {
      const out = placeSkillTextIntoFlow(flow, "Always cite sources.");
      expect(out).toMatchObject({ ok: false, code: SKILL_TEXT_UNPLACEABLE });
      expect((out as { error: string }).error).toMatch(/its own skill package/);
    }
  });

  it("propose refuses unplaceable text and saves nothing", async () => {
    const out = (await handleAgentCreationRequestPropose(
      req("agent_creation_request_propose", { ...SAMPLE_INPUT, skillMd: "Always cite sources." }, NON_ADMIN),
    )) as { code?: string };
    expect(out.code).toBe(SKILL_TEXT_UNPLACEABLE);
    expect(storeMock.createAgentCreationRequest).not.toHaveBeenCalled();
  });
});
