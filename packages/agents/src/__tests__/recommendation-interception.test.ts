/**
 * cinatra#2041 (epic #2037 S3) — run-start recommendation orchestration. The
 * REAL pure policy lattice (`evaluatePolicy`) is exercised; only the DB-bound
 * org-rule resolve + choice store + the scorer entry are mocked.
 *
 * AC-3: headless never parks; policy auto-apply/skip proven end-to-end (org
 * silent ⇒ no write/fallback; org required ⇒ auto-apply). Confirm path writes
 * the confirmed set + returns the accepted/rejected efficacy split (AC-6).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const recommendSkillsForAgentTask = vi.fn();
const resolveOrgPolicyRule = vi.fn();
const readRunSkillChoice = vi.fn();
const writeRunRejectedRecommendations = vi.fn();
const writeRunSelectedSkillRevisions = vi.fn();
const replaceSelection = vi.fn();
const readOffer = vi.fn(async () => []);

vi.mock("@cinatra-ai/skills/recommendation-server", () => ({
  recommendSkillsForAgentTask: (...a: unknown[]) => recommendSkillsForAgentTask(...a),
}));
vi.mock("../lifecycle-policy-store", () => ({
  resolveOrgPolicyRule: (...a: unknown[]) => resolveOrgPolicyRule(...a),
  POLICY_ARTIFACT_TYPE_WILDCARD: "*",
}));
vi.mock("@/lib/run-selected-skill-revisions", () => ({
  replaceRunSelectedSkillRevisionsBeforeStart: (...args: unknown[]) => replaceSelection(...args),
  writeRunSelectedSkillRevisions: (...a: unknown[]) => writeRunSelectedSkillRevisions(...a),
  readRunSkillChoice: (runId: string) => readRunSkillChoice(runId),
  writeRunRejectedRecommendations: (...a: unknown[]) => writeRunRejectedRecommendations(...a),
  // cinatra#2906 — with NO recorded offer the confirm keeps its pre-#2906 path,
  // which is what this suite has always exercised.
  readRunRecommendationOfferedSet: () => readOffer(),
}));

import {
  autoApplyHeadlessRecommendation,
  confirmRunSkillSelection,
  OFFERED_SET_STALE_REASON,
  RUN_ALREADY_STARTED_REASON,
  parseLifecycleConfig,
} from "../recommendation-interception";

function ranked(over: Record<string, unknown> = {}) {
  return {
    skillId: "s1",
    skillRevisionId: "s1@rev1",
    name: "Skill One",
    score: 0.9,
    rank: 1,
    recommended: true,
    scoredFeatures: [],
    ...over,
  };
}

beforeEach(() => {
  recommendSkillsForAgentTask.mockReset();
  resolveOrgPolicyRule.mockReset();
  readRunSkillChoice.mockReset().mockReturnValue({ kind: "unanswered" });
  writeRunRejectedRecommendations.mockReset();
  writeRunSelectedSkillRevisions.mockReset();
  readOffer.mockClear();
  replaceSelection.mockReset().mockReturnValue(true);
});

describe("parseLifecycleConfig", () => {
  it("parses valid JSON, returns null for absent/malformed", () => {
    expect(parseLifecycleConfig('{"producedTypes":["x"]}')).toEqual({ producedTypes: ["x"] });
    expect(parseLifecycleConfig(null)).toBeNull();
    expect(parseLifecycleConfig("not json{")).toBeNull();
  });
});

describe("autoApplyHeadlessRecommendation (AC-3)", () => {
  const input = { runId: "run1", orgId: "org1", agentId: "@test/notes", intent: {} };

  it.each([
    ["selected", { kind: "selected", selections: [{ skillId: "leaf" }] }],
    ["none", { kind: "none" }],
  ])("A required recommendation adds nothing to a person's answer -7455 (%s)", async (_, choice) => {
    resolveOrgPolicyRule.mockResolvedValue({ bound: "required" });
    readRunSkillChoice.mockReturnValue(choice);
    recommendSkillsForAgentTask.mockResolvedValue([ranked()]);
    expect(await autoApplyHeadlessRecommendation(input)).toMatchObject({
      mode: "skipped", written: 0,
    });
    expect(readRunSkillChoice).toHaveBeenCalledWith(input.runId);
    expect(resolveOrgPolicyRule).not.toHaveBeenCalled();
    expect(recommendSkillsForAgentTask).not.toHaveBeenCalled();
    expect(writeRunSelectedSkillRevisions).not.toHaveBeenCalled();
  });

  it("applies nothing when the choice read fails", async () => {
    resolveOrgPolicyRule.mockResolvedValue({ bound: "required" });
    readRunSkillChoice.mockImplementationOnce(() => { throw new Error("choice unavailable"); });
    await expect(autoApplyHeadlessRecommendation(input)).rejects.toThrow("choice unavailable");
    expect(resolveOrgPolicyRule).not.toHaveBeenCalled();
    expect(recommendSkillsForAgentTask).not.toHaveBeenCalled();
    expect(writeRunSelectedSkillRevisions).not.toHaveBeenCalled();
  });

  it("org SILENT → headless recommendation default SKIP → no write (fallback preserved)", async () => {
    resolveOrgPolicyRule.mockResolvedValue({ bound: "silent" });
    const out = await autoApplyHeadlessRecommendation({
      runId: "run1",
      orgId: "org1",
      agentId: "@x/a",
      intent: { promptText: "do a thing" },
    });
    expect(out.mode).toBe("skipped");
    expect(recommendSkillsForAgentTask).not.toHaveBeenCalled();
    expect(writeRunSelectedSkillRevisions).not.toHaveBeenCalled();
  });

  it("no orgId → cannot resolve a required bound → skip (no write)", async () => {
    const out = await autoApplyHeadlessRecommendation({
      runId: "run1",
      orgId: null,
      agentId: "@x/a",
      intent: {},
    });
    expect(out.mode).toBe("skipped");
    expect(resolveOrgPolicyRule).not.toHaveBeenCalled();
    expect(writeRunSelectedSkillRevisions).not.toHaveBeenCalled();
  });

  it("org REQUIRED → headless auto-applies the top recommended set (never parks)", async () => {
    resolveOrgPolicyRule.mockResolvedValue({ bound: "required" });
    recommendSkillsForAgentTask.mockResolvedValue([
      ranked({ skillId: "a", skillRevisionId: "a@1", recommended: true }),
      ranked({ skillId: "b", skillRevisionId: "b@1", recommended: false }),
    ]);
    const out = await autoApplyHeadlessRecommendation({
      runId: "run1",
      orgId: "org1",
      agentId: "@x/a",
      intent: { promptText: "write a blog" },
    });
    expect(out.mode).toBe("auto_applied");
    if (out.mode === "auto_applied") {
      expect(out.written).toBe(1);
      expect(out.selection.map((s) => s.skillId)).toEqual(["a"]);
    }
    expect(writeRunSelectedSkillRevisions).toHaveBeenCalledWith({
      runId: "run1",
      selections: [
        { skillId: "a", skillRevisionId: "a@1", selectionSource: "recommended_auto_applied" },
      ],
    });
  });
});

describe("confirmRunSkillSelection (AC-6)", () => {
  it("refuses before writing when none of the confirmed skills can be selected", async () => {
    recommendSkillsForAgentTask.mockResolvedValue([ranked()]);
    const confirmedSkillIds = ["leaf", "twig"];
    expect(await confirmRunSkillSelection({
      runId: "run1", agentId: "@test/notes", intent: {}, confirmedSkillIds,
    })).toEqual({
      ok: false,
      refusal: { reason: OFFERED_SET_STALE_REASON, staleSkillIds: confirmedSkillIds },
    });
    expect(replaceSelection).not.toHaveBeenCalled();
    expect(writeRunRejectedRecommendations).not.toHaveBeenCalled();
  });

  it("writes the confirmed set and returns the accepted/rejected efficacy split", async () => {
    recommendSkillsForAgentTask.mockResolvedValue([
      ranked({ skillId: "a", skillRevisionId: "a@1", recommended: true }),
      ranked({ skillId: "b", skillRevisionId: "b@1", recommended: true }),
    ]);
    const out = await confirmRunSkillSelection({
      runId: "run1",
      agentId: "@x/a",
      intent: { promptText: "write a blog" },
      confirmedSkillIds: ["a"],
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.written).toBe(1);
    expect(out.selection).toEqual([
      { skillId: "a", skillRevisionId: "a@1", selectionSource: "recommended_confirmed" },
    ]);
    expect(out.efficacy).toEqual({ accepted: ["a"], rejected: ["b"] });
    expect(replaceSelection).toHaveBeenCalledWith({ runId: "run1", selections: out.selection });
    expect(writeRunSelectedSkillRevisions).not.toHaveBeenCalled();
  });

  it("rejects an empty selection before reading or writing", async () => {
    await expect(confirmRunSkillSelection({
      runId: "run1", holdId: "hold1", agentId: "@test/notes", intent: {}, confirmedSkillIds: [],
    })).rejects.toThrow("Use skip for an empty selection.");
    expect(readOffer).not.toHaveBeenCalled();
    expect(recommendSkillsForAgentTask).not.toHaveBeenCalled();
    expect(replaceSelection).not.toHaveBeenCalled();
    expect(writeRunRejectedRecommendations).not.toHaveBeenCalled();
  });

  it("refuses a confirmation without an offer when a kept skill does not resolve", async () => {
    // The second kept skill is not scored: it is gone, or its assignment was not read.
    recommendSkillsForAgentTask.mockResolvedValue([ranked({ skillId: "a" })]);
    expect(
      await confirmRunSkillSelection({
        runId: "run1", agentId: "@test/notes", intent: { promptText: "" }, confirmedSkillIds: ["a", "b"],
      }),
    ).toEqual({ ok: false, refusal: { reason: OFFERED_SET_STALE_REASON, staleSkillIds: ["b"] } });
    expect(replaceSelection).not.toHaveBeenCalled();
    expect(writeRunRejectedRecommendations).not.toHaveBeenCalled();
  });

  it("refuses a late confirm without recording rejections", async () => {
    recommendSkillsForAgentTask.mockResolvedValue([ranked()]);
    replaceSelection.mockReturnValue(false);
    expect(await confirmRunSkillSelection({
      runId: "run1", agentId: "@test/notes", intent: { promptText: "" }, confirmedSkillIds: ["s1"],
    })).toEqual({ ok: false, refusal: { reason: RUN_ALREADY_STARTED_REASON, staleSkillIds: [] } });
    expect(writeRunRejectedRecommendations).not.toHaveBeenCalled();
  });

  it("stores the later revision when a step without a recorded offer is confirmed again", async () => {
    const confirm = () =>
      confirmRunSkillSelection({
        runId: "run1",
        agentId: "@x/a",
        intent: { promptText: "write a blog" },
        confirmedSkillIds: ["a"],
      });
    recommendSkillsForAgentTask.mockResolvedValue([ranked({ skillId: "a", skillRevisionId: "a@1" })]);
    await confirm();
    recommendSkillsForAgentTask.mockResolvedValue([ranked({ skillId: "a", skillRevisionId: "a@2" })]);
    await confirm();
    expect(replaceSelection).toHaveBeenLastCalledWith({
      runId: "run1",
      selections: [
        { skillId: "a", skillRevisionId: "a@2", selectionSource: "recommended_confirmed" },
      ],
    });
  });

  it("refuses a confirmation without an offer once the run has started", async () => {
    recommendSkillsForAgentTask.mockResolvedValue([ranked({ skillId: "a", skillRevisionId: "a@1" })]);
    replaceSelection.mockReturnValue(false);
    const out = await confirmRunSkillSelection({
      runId: "run1",
      agentId: "@x/a",
      intent: { promptText: "write a blog" },
      confirmedSkillIds: ["a"],
    });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.refusal.reason).toBe("run_already_started");
  });
});
