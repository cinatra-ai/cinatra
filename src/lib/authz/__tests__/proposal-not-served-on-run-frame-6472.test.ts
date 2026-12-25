/**
 * cinatra#6472: filing an agent proposal is no write to an outside system, so the outward-effect set does not name it.
 * It still files under a person's name, so no agent run's frame is served it as a tool: a model, a module or a package
 * job of a run is refused, whatever its owner's role. A run files one only through its flow's own step on the
 * deterministic passthrough, which does not pass this boundary. A person's own call keeps its decision.
 *
 *   pnpm exec vitest run --config vitest.config.ts src/lib/authz/__tests__/proposal-not-served-on-run-frame-6472.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AsyncLocalStorage } from "node:async_hooks";

vi.mock("server-only", () => ({}));

import * as auditModule from "@/lib/authz/audit";
import { enforceMcpBoundary, needsRecordedDecision, OUTWARD_EFFECT_TOOL_NAMES } from "@/lib/authz/mcp-boundary";

const TOOL = "agent_creation_request_propose";
const member = { orgId: "org-1", userId: "user-1" };
const admin = { ...member, platformRole: "platform_admin" as const };
const OWNER = { kind: "host", packageName: "@cinatra-ai/host", version: "0.0.0" };
const JOB_FRAME = Symbol.for("@cinatra-ai/host:package-job-worker-frame");

let audit: ReturnType<typeof vi.spyOn>;
beforeEach(() => { audit = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined); });
afterEach(() => { audit.mockRestore(); });

describe("cinatra#6472: filing an agent proposal", () => {
  // red-first-expect: expected true to be false
  it("asks for no publish decision", () => {
    expect(OUTWARD_EFFECT_TOOL_NAMES.has(TOOL)).toBe(false);
    expect(needsRecordedDecision(TOOL, { ...member, runId: "run-1" })).toBe(false);
  });

  // red-first-expect: to deeply equal { allowed: false
  it.each([
    ["a member's run", member, {}],
    ["an administrator's run", admin, {}],
    ["a run whose call names the tool's owner", member, { outwardOwner: OWNER }],
    ["an administrator's run whose call names the tool's owner", admin, { outwardOwner: OWNER }],
    ["a flow step that names it as a declared step", admin, { declaredPassthroughStep: true }],
  ])("is refused as a tool call of %s", async (_label, who, over) => {
    const answer = await enforceMcpBoundary({ primitiveName: TOOL, ctx: { ...who, runId: "run-1" }, delegatedRestricted: false, ...over });
    expect(answer).toEqual({ allowed: false, reason: "tool_not_served_on_run_frame", shouldBlock: true });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ operation: TOOL, decision: "denied", runId: "run-1" }));
  });

  // An edit of a rejected proposal files it again as the run's owner, and publishes its package.
  // red-first-expect: to deeply equal { allowed: false
  it.each([["a member's run", member], ["an administrator's run", admin]])("the edit of one is refused as a tool call of %s, and kept for a person", async (_label, who) => {
    const edit = { primitiveName: "agent_creation_request_edit", delegatedRestricted: false };
    expect(await enforceMcpBoundary({ ...edit, ctx: { ...who, runId: "run-1" } }))
      .toEqual({ allowed: false, reason: "tool_not_served_on_run_frame", shouldBlock: true });
    expect((await enforceMcpBoundary({ ...edit, ctx: who })).allowed).toBe(true);
  });

  // red-first-expect: to match object { allowed: false
  it("is refused to a package job that a run queued, with or without a decision", async () => {
    const host = globalThis as unknown as Record<symbol, unknown>;
    const before = host[JOB_FRAME];
    const frame = new AsyncLocalStorage<unknown>();
    host[JOB_FRAME] = frame;
    try {
      for (const publishDecisionId of [null, "decision-1"]) {
        const answer = await frame.run({ agentRun: { runId: "run-1", orgId: "org-1", publishDecisionId } }, () =>
          enforceMcpBoundary({ primitiveName: TOOL, ctx: admin, delegatedRestricted: false }));
        expect(answer).toMatchObject({ allowed: false, shouldBlock: true,
          reason: "outward_effect_requires_recorded_decision:job_tool_never_admitted" });
      }
    } finally {
      host[JOB_FRAME] = before;
    }
  });

  // red-first-pin: keeps today's decision for a person's own call
  it("keeps today's decision for a person's own call, in the chat and outside it", async () => {
    for (const delegatedRestricted of [false, true]) {
      const answer = await enforceMcpBoundary({ primitiveName: TOOL, ctx: member, delegatedRestricted });
      expect(answer.allowed, String(delegatedRestricted)).toBe(true);
    }
    expect((await enforceMcpBoundary({ primitiveName: TOOL, ctx: {}, delegatedRestricted: false })).allowed).toBe(false);
  });
});
