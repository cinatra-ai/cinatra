// cinatra#7947 — the ticked rows on the server's road to the ONE decision core: the
// decide route, the shared input validator, the decision helper, and the read of the
// reviewed version's rows.
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.BETTER_AUTH_SECRET ??= "test-secret-for-lifecycle-refs";

const p = vi.hoisted(() => ({ commit: vi.fn(), text: vi.fn(), targets: [{ artifactId: "list", representationRevisionId: "rev-2" }] }));
vi.mock("@cinatra-ai/agents/artifact-review-gate-store", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  enforceReviewRunAccess: async () => ({ ok: true }),
  readReviewGate: async () => ({ status: "pending", pinnedTargets: p.targets }),
  readReviewGateState: async () => ({ status: "pending", targets: p.targets }),
  commitReviewDecision: p.commit,
}));
vi.mock("@/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/review-actor", () => ({
  resolveReviewActorContext: async () => ({
    actor: { actorType: "human", userId: "u1", source: "route" },
    orgId: "org-1",
    roleHints: { actorOrganizationId: "org-1" },
  }),
}));
vi.mock("@/app/artifacts/[id]/review-target-prepare", () => ({
  beginArtifactReviewTargets: vi.fn(),
  bindArtifactReviewPorts: () => ({ revisionMember: () => ({ mime: "application/json" }), readArtifact: () => ({ kind: "absent" }) }),
}));
vi.mock("@/lib/artifacts/artifact-representation-text", () => ({ readArtifactRepresentationText: p.text }));

import { encodeLifecycleGateRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { autoReviewTaskId } from "@/lib/lifecycle/lifecycle-orchestration";
import { POST } from "../route";

const REF = encodeLifecycleGateRef({ runId: "run-1", reviewTaskId: "task-1" })!;
// A review that can be regenerated, so only the ticks can be what refuses it.
const AUTO_REF = encodeLifecycleGateRef({ runId: "run-1", reviewTaskId: autoReviewTaskId("event-1") })!;
const LIST = JSON.stringify({ rows: ["a", "b", "c"].map((key) => ({ key, name: `value of ${key}` })) });

async function answerTo(body: Record<string, unknown>) {
  const res = await POST(
    new Request("https://app.example/api/lifecycle-views/decide", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: REF, ...body }),
    }),
  );
  const answer = (await res.json()) as { outcome?: { kind: string; message?: string } };
  return { status: res.status, outcome: answer.outcome };
}
async function decide(body: Record<string, unknown>) {
  const { status, outcome } = await answerTo(body);
  return status === 200 ? outcome?.kind : status;
}
const ticks = (rows: unknown, representationRevisionId = "rev-2") => ({ tickedRows: [{ representationRevisionId, rows }] });

beforeEach(() => {
  vi.clearAllMocks();
  p.commit.mockResolvedValue({ status: "committed" });
  p.text.mockResolvedValue({ text: LIST, truncated: false });
});

describe("the ticked rows of a Continue", () => {
  it("reach the store with the item and the version, checked against that version's own content", async () => {
    // red-first-expect: expected 400 to be
    expect(await decide({ disposition: "continue", ...ticks(["c", "a"]) })).toBe("decided");
    expect(p.commit.mock.calls[0][0].auditRows).toMatchObject([
      { artifactId: "list", representationRevisionId: "rev-2", tickedRows: ["a", "c"] },
    ]);
    expect(p.text).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: "org-1", artifactId: "list", representationRevisionId: "rev-2" }),
    );
  });

  it("are refused, and nothing is stored, for an unknown row, another version and content that was cut", async () => {
    // red-first-expect: expected 400 to be
    expect(await decide({ disposition: "continue", ...ticks(["a", "z"]) })).toBe("blocked");
    expect(await decide({ disposition: "continue", ...ticks(["a"], "rev-1") })).toBe("blocked");
    p.text.mockResolvedValue({ text: LIST, truncated: true });
    expect(await decide({ disposition: "continue", ...ticks(["a"]) })).toBe("error");
    expect(p.commit).not.toHaveBeenCalled();
  });

  it("are refused on a Comment and a Regenerate", async () => {
    for (const disposition of ["comment", "regenerate"]) {
      // red-first-expect: to deeply equal
      expect(await answerTo({ ref: AUTO_REF, disposition, comment: "again", ...ticks(["a"]) })).toEqual({
        status: 200,
        outcome: { kind: "error", message: "Ticked rows require a Continue — the decision they ride on." },
      });
    }
    expect(p.commit).not.toHaveBeenCalled();
  });

  it("are passed on by the review page's own action as well", () => {
    const page = readFileSync(
      path.join(process.cwd(), "src/app/agents/[vendor]/[packageName]/[instanceId]/review/[reviewTaskId]/page.tsx"),
      "utf8",
    );
    // red-first-expect: to match
    expect(page).toMatch(/checked\.data\.tickedRows \? \[\{ tickedRows: checked\.data\.tickedRows \}\]/);
  });

  // True before the change too: before it the field was unknown to the validator.
  // red-first-pin: carry keys only: a value beside them, an empty choice and an over-long key are a 400
  it("carry keys only: a value beside them, an empty choice and an over-long key are a 400", async () => {
    for (const body of [ticks([{ key: "a", name: "x" }]), ticks([]), ticks(["a".repeat(201)]), { tickedRows: [{ rows: ["a"] }] }]) {
      expect(await decide({ disposition: "continue", ...body })).toBe(400);
    }
  });
});
