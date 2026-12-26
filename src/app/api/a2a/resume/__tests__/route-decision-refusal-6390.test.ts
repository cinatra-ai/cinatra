/**
 * POST /api/a2a/resume: an answer that does not answer the paused step's
 * declared decision is the caller's to correct (cinatra#6390). The route
 * answers the decision refusal as it answers a declared choice's refusal: 422
 * with the refusal's text, never the internal-error answer. Made-up task.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/a2a-auth", () => ({ verifyA2AAccessToken: vi.fn() }));
vi.mock("@cinatra-ai/agents", () => ({ approveReviewTaskInternal: vi.fn() }));
vi.mock("@/lib/a2a-cors", () => ({ corsHeaders: () => ({ Vary: "Origin" }) }));
vi.mock("server-only", () => ({}));

import { POST } from "../route";
import { verifyA2AAccessToken } from "@/lib/a2a-auth";
import { approveReviewTaskInternal } from "@cinatra-ai/agents";

function request(): Request {
  process.env.CINATRA_AGUI_EXTERNAL_ENABLED = "true";
  return new Request("http://localhost/api/a2a/resume", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer tok" },
    body: JSON.stringify({ reviewTaskId: "wayflow-task-6390", values: { userResponse: JSON.stringify({ decision: "maybe" }) } }),
  });
}

describe("POST /api/a2a/resume: a refused answer of a declared step (cinatra#6390)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (verifyA2AAccessToken as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      subject: "user-6390",
      actorContext: {
        principalType: "ServiceAccount",
        principalId: "user-6390",
        organizationId: "org-1",
        authSource: "a2a",
        tokenScopes: ["run.approveHitl"],
      },
    });
  });

  afterEach(() => {
    delete process.env.CINATRA_AGUI_EXTERNAL_ENABLED;
  });

  it.each([
    ['Decision answer rejected: "decision" is not one of its declared answers'],
    ['Decision answer rejected: "decision" has no answer'],
    ["Choice answer rejected: the picks are not in the text the step receives."],
  ])("answers %s with 422 and the refusal's text", async (refusal) => {
    (approveReviewTaskInternal as ReturnType<typeof vi.fn>).mockRejectedValue(new Error(refusal));
    const res = await POST(request());
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(refusal);
  });
});
