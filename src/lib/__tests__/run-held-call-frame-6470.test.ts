// red-first-expect: the frame of a held call can be built
/** cinatra#6470: the frame a released held call of a run gets. The readers of the run, the agent, the person and the
 * write authority are doubles; the proof and the scope are checked by the real code. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ run: null as unknown, template: null as unknown, actor: null as unknown, authority: undefined as unknown,
  resolveActor: vi.fn(), mint: vi.fn(), orgRole: vi.fn() }));
vi.mock("@cinatra-ai/agents", () => ({ readAgentRunById: async () => h.run, readAgentTemplateById: async () => h.template }));
vi.mock("@/lib/agent-run-actor-resolve", () => ({ resolveAgentRunMcpActor: (...a: unknown[]) => h.resolveActor(...a) }));
vi.mock("@/lib/auth-session", () => ({ resolveOrgRoleForUser: (...a: unknown[]) => h.orgRole(...a) }));
vi.mock("@/lib/org-write/run-authority-mint", () => ({ mintRunWriteAuthorityForMcp: (...a: unknown[]) => h.mint(...a) }));

import { deriveOboCeilingChain, resourceWithinCeiling } from "@cinatra-ai/mcp-server/obo-ceiling";

// Loaded inside the tests: where the module is not there, each test fails by its own assertion.
let buildHeldRunCallFrame: typeof import("@/lib/run-held-call-frame").buildHeldRunCallFrame;
const heldRunCallContext = (source: object) => ({ verifiedExecutedSource: { ...source } });

const source = { contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64) };
const visit = { orgId: "org-1", runId: "run-1", generation: 2, attemptId: "attempt-1", stepId: "step-1", stepCallId: "visit-1" };
const ceiling = deriveOboCeilingChain({ ownerLevel: "team", ownerId: "team-1", orgId: "org-1", projectId: null })!;
const run = () => ({ id: "run-1", orgId: "org-1", status: "running", executionAttemptId: "attempt-1", resetGeneration: 2,
  runBy: "user-1", sourceType: "manual", templateId: "t-1", projectId: null, oboCeiling: ceiling,
  connectorInstanceBinding: { connectorKey: "example", instanceId: "site-1" } });
const row = (over: Record<string, unknown> = {}) =>
  ({ id: "cipc_1", orgId: "org-1", userId: "user-1", run: visit, context: heldRunCallContext(source), ...over }) as never;

beforeEach(async () => {
  const loaded = await import("@/lib/run-held-call-frame").catch(() => null);
  expect(loaded?.buildHeldRunCallFrame, "the frame of a held call can be built").toBeTypeOf("function");
  buildHeldRunCallFrame = loaded!.buildHeldRunCallFrame;
  h.run = run();
  h.template = { ownerLevel: "team", ownerId: "team-1" };
  h.resolveActor.mockReset().mockResolvedValue({ delegation: "agent_run", userId: "user-1", orgId: "org-1", runId: "run-1", platformRole: "member" });
  h.mint.mockReset().mockResolvedValue({ orgId: "org-1" });
  h.orgRole.mockReset().mockResolvedValue("org_admin");
});

it("a held call stores the proof of its step for it", async () => {
  expect((await import("@/lib/run-held-call-frame")).heldRunCallContext(source)).toEqual(heldRunCallContext(source));
});

describe("the frame of a released held call", () => {
  it("is the run's: its step and proof from the call, its person, scope and pinned instance as they are now", async () => {
    const frame = await buildHeldRunCallFrame(row());
    expect(frame).toMatchObject({ runId: "run-1", orgId: "org-1", userId: "user-1", platformRole: "member", orgRole: "org_admin",
      verifiedStepId: "step-1", verifiedStepCallId: "visit-1", verifiedExecutedSource: source, oboCeiling: ceiling,
      orgWriteAuthority: { orgId: "org-1" }, delegatedRestricted: false,
      delegatedActor: { delegation: "agent_run", runId: "run-1", platformRole: "member", oboCeiling: ceiling,
        connectorInstancePin: { connectorKey: "example", instanceId: "site-1" } } });
    expect(h.resolveActor).toHaveBeenCalledWith({ runId: "run-1", runBy: "user-1", orgId: "org-1", sourceType: "manual" });
    expect(h.mint).toHaveBeenCalledWith({ runId: "run-1", orgId: "org-1", executionAttemptId: "attempt-1" });
    expect(h.orgRole).toHaveBeenCalledWith("org-1", "user-1");
  });

  it("is there for the agent of a team that a personal run started (cinatra#7659)", async () => {
    const oboCeiling = [{ tier: "user", id: "user-1", within: [{ tier: "team", id: "team-1" }] }, { tier: "organization", id: "org-1" }];
    h.run = { ...run(), oboCeiling };
    const frame = await buildHeldRunCallFrame(row());
    expect(frame).toMatchObject({ runId: "run-1", oboCeiling, delegatedActor: { oboCeiling } });
    // The call is bounded by the stored place: what is the person's, nothing of the team.
    const reaches = (tier: "user" | "team", id: string) => resourceWithinCeiling({ orgId: "org-1", owner: { tier, id } }, frame!.oboCeiling);
    expect([reaches("user", "user-1"), reaches("team", "team-1")]).toEqual([true, false]);
    h.template = { ownerLevel: "team", ownerId: "team-2" };
    expect(await buildHeldRunCallFrame(row())).toBeNull();
  });

  it("names no organization role when it cannot be read", async () => {
    h.orgRole.mockRejectedValue(new Error("no database"));
    const frame = await buildHeldRunCallFrame(row());
    expect(frame).toMatchObject({ runId: "run-1" });
    expect(frame).not.toHaveProperty("orgRole");
  });

  it("names no pinned instance for a run that has none", async () => {
    h.run = { ...run(), connectorInstanceBinding: null };
    expect((await buildHeldRunCallFrame(row()))?.delegatedActor).not.toHaveProperty("connectorInstancePin");
  });

  it.each<[string, Record<string, unknown>]>([
    ["waits", { status: "pending_approval" }],
    ["was stopped", { status: "stopped" }],
    ["runs under another attempt", { executionAttemptId: "attempt-2" }],
    ["was set back by a retry", { resetGeneration: 3 }],
    ["is of another organization", { orgId: "org-2" }],
    ["runs for another person", { runBy: "user-2" }],
    ["has no scope", { oboCeiling: null }],
    ["has a scope that does not hold its agent", { oboCeiling: deriveOboCeilingChain({ ownerLevel: "team", ownerId: "team-2", orgId: "org-1", projectId: null }) }],
  ])("is none when the run %s", async (_name, over) => {
    h.run = { ...run(), ...over };
    expect(await buildHeldRunCallFrame(row())).toBeNull();
  });

  it("is none when the run is gone", async () => {
    h.run = null;
    expect(await buildHeldRunCallFrame(row())).toBeNull();
  });

  it("is none when the person has no standing any more", async () => {
    h.resolveActor.mockResolvedValue(null);
    expect(await buildHeldRunCallFrame(row())).toBeNull();
  });

  it("is none when the run may not write", async () => {
    h.mint.mockResolvedValue(undefined);
    expect(await buildHeldRunCallFrame(row())).toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ["is missing", { context: null }],
    ["is of another attempt", { context: heldRunCallContext({ ...source, executionAttemptId: "attempt-0" }) }],
    ["is of another step", { context: heldRunCallContext({ ...source, stepId: "step-2" }) }],
  ])("is none when the proof of the step %s", async (_name, over) => {
    expect(await buildHeldRunCallFrame(row(over))).toBeNull();
  });

  it("is none when the call itself is of another organization", async () => {
    expect(await buildHeldRunCallFrame(row({ orgId: "org-2" }))).toBeNull();
  });

  it("is none for a call of a chat", async () => {
    expect(await buildHeldRunCallFrame(row({ run: undefined }))).toBeNull();
  });
});
