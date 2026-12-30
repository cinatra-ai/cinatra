// red-first-expect: the confirmed call stays the person's own
import { describe, expect, it, vi } from "vitest";

import { mcpRequestContextStorage, type McpRequestContext } from "@cinatra-ai/mcp-server/request-context";
import {
  computeArgsDigest,
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  parkPendingToolCall,
  type ConnectorInstancePendingCallRecord,
  type PendingCallStoreQuery,
} from "@/lib/connector-instance-pending-call-store";
import { decidePendingCall, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";

// cinatra#7169: a confirmed call is the person's own call only where the park
// shows that this person asked for it.

const OWNER = { kind: "extension", packageName: "@example/mail-agent", version: "1.0.0", name: "mail_send" };
const OUTWARD = { subject: null };
const ARGS = { to: "a@example.com" };
const own: McpRequestContext = {
  userId: "u1", orgId: "org1", userIsCaller: true,
  delegatedActor: { delegation: "chat", userId: "u1", orgId: "org1", platformRole: "member" },
};

/** Park under a frame; the context that was written, and every statement. */
async function park(frame: McpRequestContext | undefined, waiting = false, context?: Record<string, unknown>) {
  const texts: string[] = [];
  let written: unknown = null;
  const query = vi.fn(async (text: string, values?: readonly unknown[]) => {
    texts.push(text);
    if (text.includes("count(*)")) return [{ n: 0 }];
    if (waiting && text.includes("SELECT id, expires_at")) return [{ id: "cipc_w", expires_at: "2026-12-18T12:15:00.000Z" }];
    if (text.trimStart().startsWith("INSERT")) {
      written = values?.[18] ? JSON.parse(values[18] as string) : null;
      return [{ id: values?.[0], expires_at: "2026-12-18T12:15:00.000Z" }];
    }
    return [];
  }) as unknown as PendingCallStoreQuery;
  const run = () =>
    parkPendingToolCall(
      { toolName: "mail_send", args: ARGS, owner: OWNER, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1", ...(context ? { context } : {}) },
      { query, audit: vi.fn() },
    );
  await (frame ? mcpRequestContextStorage.run(frame, run) : run());
  return { written, unmarked: texts.some((t) => t.includes("context - 'askedByPerson'")) };
}

const NOT_THE_PERSON: Array<[string, McpRequestContext | undefined]> = [
  ["a call of a run", { ...own, runId: "run1" }],
  ["a call between agents", { ...own, a2aActorContext: {} as never }],
  ["a call in the person's name that another caller makes", { ...own, userIsCaller: false }],
  ["a call of another person", { ...own, userId: "u2" }],
  ["a call in no frame", undefined],
];

describe("who asked for a parked call", () => {
  it("marks the person's own call", async () => {
    expect((await park(own)).written).toEqual({ askedByPerson: true });
  });

  it.each(NOT_THE_PERSON)("does not mark %s, whatever the park is given", async (_name, frame) => {
    expect((await park(frame, false, { askedByPerson: true })).written).toBeNull();
  });

  it("takes the mark from a waiting call that somebody else asks for too", async () => {
    expect((await park({ ...own, runId: "run1" }, true)).unmarked).toBe(true);
    expect((await park(own, true)).unmarked).toBe(false);
  });
});

describe("the run of a confirmed call", () => {
  function row(context: Record<string, unknown> | null): ConnectorInstancePendingCallRecord {
    return {
      id: "cipc_t1", callKind: "tool", connectorKey: OWNER.packageName, instanceId: `tool:${OWNER.version}`,
      serverId: `tool:${OWNER.kind}`, toolName: "mail_send", args: { ...ARGS }, argsHash: computeArgsDigest(ARGS).hash,
      argsBytes: 10, argsPreview: "{}", toolFingerprint: computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
      targetFingerprint: computeOutwardTargetFingerprint(OWNER), derivedClass: "outward", surface: "chat",
      userId: "u1", orgId: "org1", primitiveName: "mail_send", intent: null, causation: null,
      context, status: "pending", failureCode: null, resultSummary: null, decidedBy: null, decidedAt: null,
      consumedAt: null, executingDeadline: null, executedAt: null, expiresAt: "2026-12-18T12:15:00.000Z",
      createdAt: "2026-12-18T12:00:00.000Z", updatedAt: "2026-12-18T12:00:00.000Z",
    };
  }

  async function confirm(context: Record<string, unknown> | null, decider = "u1") {
    const seen: Array<{ step: string; own: boolean | undefined }> = [];
    const note = (step: string) => seen.push({ step, own: mcpRequestContextStorage.getStore()?.userIsCaller });
    const deps: PendingCallExecutorDeps = {
      hostPrimitives: {
        readCallerBoundToolPlan: async () => {
          note("read");
          return { dispatchTarget: { ...OWNER }, declaredOutward: OUTWARD };
        },
        callHostPrimitive: async () => {
          note("run");
          return { sent: true };
        },
      } as never,
      verifyToken: vi.fn(() => ({ pendingCallId: "cipc_t1", userId: decider, orgId: "org1", sessionId: "s", act: "confirm", jti: "j" })) as never,
      readPendingCall: vi.fn(async () => row(context)),
      consumePendingCall: vi.fn(async () => ({ ...row(context), status: "executing" as const })),
      recordOutcome: vi.fn(async () => ({ record: { ...row(context), status: "executed" as const }, lateUpgrade: false })),
      audit: vi.fn(async () => {}),
    };
    const result = await decidePendingCall(
      { pendingCallId: "cipc_t1", action: "confirm", token: "t", session: { userId: decider, orgId: "org1", sessionId: "s" }, actor: { principalType: "HumanUser", principalId: decider } as never },
      deps,
    );
    return { result, seen, audited: JSON.stringify(vi.mocked(deps.audit!).mock.calls) };
  }

  it("marks exactly the confirmed run, and nothing before or after it", async () => {
    const { seen } = await confirm({ askedByPerson: true });
    expect(seen.map((s) => s.step)).toEqual(["read", "run"]);
    expect(seen[0]!.own).toBeUndefined();
    expect(seen[1]!.own, "the confirmed call stays the person's own").toBe(true);
    expect(mcpRequestContextStorage.getStore()).toBeUndefined();
  });

  it("does not mark a call that the person did not ask for", async () => {
    const { seen } = await confirm(null);
    expect(seen.map((s) => s.own)).toEqual([undefined, undefined]);
  });

  it("runs nothing for another person who confirms", async () => {
    const { result, seen, audited } = await confirm({ askedByPerson: true }, "u2");
    expect(result).toEqual({ outcome: "refused" });
    expect(audited).toContain('"reason":"ownership"');
    expect(seen).toEqual([]);
  });
});
