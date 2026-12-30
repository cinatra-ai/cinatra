import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { mcpRequestContextStorage } from "@cinatra-ai/mcp-server/request-context";

// The host's primitive door, as the caller passes it in, observed at its two
// seams: the request frame each call runs under and what it calls.
const seams = {
  frames: [] as unknown[],
  plan: null as null | { dispatchTarget: Record<string, string>; declaredOutward: unknown },
  calls: [] as Array<{ name: string; input: unknown; frame: unknown }>,
};
const hostPrimitives = {
  readCallerBoundToolPlan: async () => {
    seams.frames.push(mcpRequestContextStorage.getStore());
    return seams.plan;
  },
  callHostPrimitive: async (name: string, input: unknown) => {
    const frame = mcpRequestContextStorage.getStore();
    seams.frames.push(frame);
    seams.calls.push({ name, input, frame });
    return { sent: true };
  },
} as never;

import { connectorInstancePendingCallSchemaQueries } from "@/lib/connector-instance-pending-call-schema";
import {
  ARGS_MAX_BYTES,
  computeArgsDigest,
  computeOutwardTargetFingerprint,
  markOutwardHoldReleaseStarted,
  computeOutwardToolFingerprint,
  parkPendingToolCall,
  readPendingCall,
  runWithOutwardHoldRelease,
  takeOutwardHoldRelease,
  type ConnectorInstancePendingCallRecord,
  type PendingCallStoreQuery,
} from "@/lib/connector-instance-pending-call-store";
import { buildResultSummary, decidePendingCall, type PendingCallExecutorDeps } from "@/lib/connector-instance-pending-call-executor";

// cinatra#6324 step 2 — the chat's pending-call record holds a plain tool call
// (a tool whose registration declares an outward effect), not only a
// destructive connector call; the executor runs the parked arguments once,
// under a single-use release. Nothing parks such a row yet.

const SESSION = { userId: "u1", orgId: "org1", sessionId: "s1" };
const ACTOR = { principalType: "HumanUser", principalId: "u1" } as never;
const OWNER = { kind: "extension", packageName: "@acme/mail-agent", version: "1.2.0", name: "mail_send" };
const OUTWARD = { subject: null };
const ARGS = { to: "a@example.com", body: "hi" };

describe("the hold record schema", () => {
  it("adds the call kind as a nullable column with no database check (additive, no migration)", () => {
    const ddl = connectorInstancePendingCallSchemaQueries("cinatra").map((q) => q.text);
    const alter = ddl.find((q) => q.includes("ADD COLUMN IF NOT EXISTS call_kind"));
    expect(alter).toBeDefined();
    expect(alter!.replace(/\s+/g, " ").trim()).toBe(
      `ALTER TABLE "cinatra"."connector_instance_pending_call" ADD COLUMN IF NOT EXISTS call_kind text`,
    );
    expect(ddl.join("\n")).not.toMatch(/call_kind[^,)]*(NOT NULL|CHECK|DEFAULT)/);
  });

  it("adds the five run columns as nullable columns with no database check (cinatra#6468)", () => {
    const ddl = connectorInstancePendingCallSchemaQueries("cinatra").map((q) => q.text.replace(/\s+/g, " ").trim());
    expect(ddl).toContain(
      `ALTER TABLE "cinatra"."connector_instance_pending_call" ADD COLUMN IF NOT EXISTS run_id text, ` +
        `ADD COLUMN IF NOT EXISTS run_step_id text, ADD COLUMN IF NOT EXISTS run_step_call_id text, ` +
        `ADD COLUMN IF NOT EXISTS run_attempt_id text, ADD COLUMN IF NOT EXISTS run_generation integer`,
    );
  });
});

describe("parkPendingToolCall", () => {
  function recordingQuery() {
    const calls: Array<{ text: string; values: readonly unknown[] }> = [];
    const query = vi.fn(async (text: string, values?: readonly unknown[]) => {
      calls.push({ text, values: values ?? [] });
      if (text.includes("count(*)")) return [{ n: 0 }];
      if (text.trimStart().startsWith("INSERT")) {
        return [{ id: values?.[0], expires_at: "2026-12-18T12:15:00.000Z" }];
      }
      return [];
    }) as unknown as PendingCallStoreQuery;
    return { calls, query };
  }

  it("parks the call as a tool call with the outward class and the owner's fingerprints", async () => {
    const { calls, query } = recordingQuery();
    const parked = await parkPendingToolCall(
      { toolName: "mail_send", args: ARGS, owner: OWNER, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
      { query, audit: vi.fn() },
    );
    expect(parked).toMatchObject({ outcome: "parked", reused: false });
    const insert = calls.find((c) => c.text.trimStart().startsWith("INSERT"))!;
    expect(insert.text).toContain("call_kind");
    const v = insert.values;
    expect(v[1]).toBe("@acme/mail-agent");
    expect(v[2]).toBe("tool:1.2.0");
    expect(v[3]).toBe("tool:extension");
    expect(v[4]).toBe("mail_send");
    expect(JSON.parse(v[5] as string)).toEqual(ARGS);
    expect(v[6]).toBe(computeArgsDigest(ARGS).hash);
    expect(v[9]).toBe(computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }));
    expect(v[10]).toBe(computeOutwardTargetFingerprint(OWNER));
    expect(v[11]).toBe("outward");
    expect(v[12]).toBe("chat");
    expect(v[20]).toBe("tool");
  });

  it("refuses arguments over the cap before any write", async () => {
    const { calls, query } = recordingQuery();
    const big = { body: "x".repeat(ARGS_MAX_BYTES) };
    const parked = await parkPendingToolCall(
      { toolName: "mail_send", args: big, owner: OWNER, declaredOutward: OUTWARD, surface: "chat", userId: "u1", orgId: "org1" },
      { query, audit: vi.fn() },
    );
    expect(parked.outcome).toBe("args_too_large");
    expect(calls).toHaveLength(0);
  });

  it("binds the fingerprints to the owner's version and to the outward declaration", () => {
    expect(computeOutwardTargetFingerprint({ ...OWNER, version: "1.3.0" })).not.toBe(
      computeOutwardTargetFingerprint(OWNER),
    );
    expect(computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: null })).not.toBe(
      computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
    );
  });

  it("reads the call kind back, and an absent kind as a connector call", async () => {
    const base = { id: "cipc_1", connector_key: "k", instance_id: "i", server_id: "s", tool_name: "t", args: null,
      args_hash: "h", args_bytes: 2, args_preview: "{}", tool_fingerprint: "a", target_fingerprint: "b",
      derived_class: "outward", surface: "chat", user_id: "u1", org_id: "org1", primitive_name: null, intent: null,
      causation: null, context: null, status: "denied", failure_code: null, result_summary: null, decided_by: null,
      decided_at: null, consumed_at: null, executing_deadline: null, executed_at: null,
      expires_at: "2026-12-18T12:15:00.000Z", created_at: "2026-12-18T12:00:00.000Z", updated_at: "2026-12-18T12:00:00.000Z" };
    const reader = (row: Record<string, unknown>) =>
      (async (text: string) => (text.trimStart().startsWith("SELECT") ? [row] : [])) as unknown as PendingCallStoreQuery;
    expect((await readPendingCall("cipc_1", { query: reader({ ...base, call_kind: "tool" }), audit: vi.fn() }))?.callKind)
      .toBe("tool");
    expect((await readPendingCall("cipc_1", { query: reader(base), audit: vi.fn() }))?.callKind)
      .toBe("connector_instance");
  });
});

describe("the single-use release", () => {
  it("lets exactly the released call through, once", async () => {
    await runWithOutwardHoldRelease({ pendingCallId: "cipc_1", toolName: "mail_send", args: ARGS }, async () => {
      expect(takeOutwardHoldRelease("mail_send", { to: "b@example.com", body: "hi" })).toBeNull();
      expect(takeOutwardHoldRelease("other_tool", ARGS)).toBeNull();
      expect(takeOutwardHoldRelease("mail_send", { body: "hi", to: "a@example.com" })).toBe("cipc_1");
      expect(takeOutwardHoldRelease("mail_send", ARGS)).toBeNull();
    });
  });

  it("releases nothing outside its scope", () => {
    expect(takeOutwardHoldRelease("mail_send", ARGS)).toBeNull();
  });
});

describe("decidePendingCall on a parked tool call", () => {
  function toolRow(overrides: Partial<ConnectorInstancePendingCallRecord> = {}): ConnectorInstancePendingCallRecord {
    return {
      id: "cipc_t1", callKind: "tool", connectorKey: OWNER.packageName, instanceId: `tool:${OWNER.version}`,
      serverId: `tool:${OWNER.kind}`, toolName: "mail_send", args: { ...ARGS }, argsHash: computeArgsDigest(ARGS).hash,
      argsBytes: 10, argsPreview: "{…}", toolFingerprint: computeOutwardToolFingerprint({ name: "mail_send", declaredOutward: OUTWARD }),
      targetFingerprint: computeOutwardTargetFingerprint(OWNER), derivedClass: "outward", surface: "chat",
      userId: SESSION.userId, orgId: SESSION.orgId, primitiveName: "mail_send", intent: null, causation: null,
      context: null, status: "pending", failureCode: null, resultSummary: null, decidedBy: null, decidedAt: null,
      consumedAt: null, executingDeadline: null, executedAt: null, expiresAt: "2026-12-18T12:15:00.000Z",
      createdAt: "2026-12-18T12:00:00.000Z", updatedAt: "2026-12-18T12:00:00.000Z", ...overrides,
    };
  }

  function makeDeps(overrides: Partial<PendingCallExecutorDeps> = {}) {
    const taken: Array<string | null> = [];
    const invokeTool = vi.fn<NonNullable<PendingCallExecutorDeps["invokeTool"]>>(async (input) => {
      taken.push(takeOutwardHoldRelease(input.toolName, input.args));
      taken.push(takeOutwardHoldRelease(input.toolName, input.args));
      return { sent: true };
    });
    const deps: PendingCallExecutorDeps = {
      verifyToken: vi.fn(() => ({ pendingCallId: "cipc_t1", userId: "u1", orgId: "org1", sessionId: "s1", act: "confirm", jti: "j" })) as never,
      readPendingCall: vi.fn(async () => toolRow()),
      consumePendingCall: vi.fn(async () => toolRow({ status: "executing", decidedBy: "u1" })),
      denyPendingCall: vi.fn(async (_id, input) => toolRow({ status: input.as, args: null })),
      recordOutcome: vi.fn(async (_id, input) => ({
        record: toolRow({ status: input.status, failureCode: input.failureCode ?? null, args: null }),
        lateUpgrade: false,
      })),
      readToolIdentity: vi.fn(async () => ({ owner: OWNER, declaredOutward: OUTWARD })),
      invokeTool,
      invoke: vi.fn(async () => { throw new Error("the connector road must not run"); }),
      listTools: vi.fn(async () => { throw new Error("the connector catalog must not be read"); }),
      audit: vi.fn(async () => {}),
      ...overrides,
    };
    return { deps, invokeTool, taken };
  }

  const decide = (action: "confirm" | "deny" | "cancel", deps: PendingCallExecutorDeps) =>
    decidePendingCall({ pendingCallId: "cipc_t1", action, token: "t", session: SESSION, actor: ACTOR }, deps);

  it("runs the parked arguments once, under a release that is used up by the first call", async () => {
    const { deps, invokeTool, taken } = makeDeps();
    const result = await decide("confirm", deps);
    expect(result).toMatchObject({ outcome: "decided", status: "executed", alreadyDecided: false });
    expect(invokeTool).toHaveBeenCalledTimes(1);
    expect(invokeTool.mock.calls[0]![0]).toMatchObject({ toolName: "mail_send", args: ARGS, surface: "chat" });
    expect(taken).toEqual(["cipc_t1", null]);
    expect(deps.invoke).not.toHaveBeenCalled();
    expect(deps.recordOutcome).toHaveBeenCalledWith("cipc_t1", expect.objectContaining({ status: "executed" }), undefined);
  });

  it("does not run a call whose owner moved since the park", async () => {
    const { deps, invokeTool } = makeDeps({
      readToolIdentity: vi.fn(async () => ({ owner: { ...OWNER, version: "2.0.0" }, declaredOutward: OUTWARD })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "target_changed" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("does not run a call whose tool no longer declares the same outward effect", async () => {
    const { deps, invokeTool } = makeDeps({
      readToolIdentity: vi.fn(async () => ({ owner: OWNER, declaredOutward: null })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_changed" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("does not run a call whose tool is gone", async () => {
    const { deps, invokeTool } = makeDeps({ readToolIdentity: vi.fn(async () => null) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_not_found" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("records a failure when the tool throws", async () => {
    const { deps } = makeDeps({ invokeTool: vi.fn(async () => { throw new Error("smtp down"); }) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "error" });
  });

  const startedThen = (end: () => unknown) =>
    vi.fn(async () => {
      markOutwardHoldReleaseStarted("mail_send");
      return end();
    });

  it("records the outcome as unknown when the tool throws after it was started", async () => {
    const { deps } = makeDeps({ invokeTool: startedThen(() => { throw new Error("smtp down"); }) });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
  });

  it("does not call a started call failed when its end cannot be written", async () => {
    const recordOutcome = vi.fn(async () => { throw new Error("db down"); });
    const { deps } = makeDeps({ invokeTool: startedThen(() => ({ sent: true })), recordOutcome });
    expect(await decide("confirm", deps)).not.toMatchObject({ status: "failed" });
    expect(recordOutcome).toHaveBeenCalledTimes(2);
  });

  it("reads the row back when a started tool throws and its end cannot be written", async () => {
    const readPendingCall = vi.fn(async () => toolRow({ status: "executing" })).mockResolvedValueOnce(toolRow());
    const { deps } = makeDeps({
      invokeTool: startedThen(() => { throw new Error("smtp down"); }),
      recordOutcome: vi.fn(async () => { throw new Error("db down"); }),
      readPendingCall,
    });
    expect(await decide("confirm", deps)).toMatchObject({ outcome: "decided", status: "executing" });
    expect(readPendingCall).toHaveBeenCalledTimes(2);
  });

  it("records a refusal before the start once more when its first record fails", async () => {
    const { deps, invokeTool } = makeDeps({ readToolIdentity: vi.fn(async () => null) });
    vi.mocked(deps.recordOutcome!).mockRejectedValueOnce(new Error("db down")).mockRejectedValueOnce(new Error("db down"));
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "error" });
    expect(deps.recordOutcome).toHaveBeenCalledTimes(3);
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("writes the end of a tool call once more when its first write fails, so the result is kept", async () => {
    const { deps } = makeDeps();
    vi.mocked(deps.recordOutcome!).mockRejectedValueOnce(new Error("db down"));
    expect(await decide("confirm", deps)).toMatchObject({ outcome: "decided", status: "executed" });
    expect(deps.recordOutcome).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.recordOutcome!).mock.calls[1]![1]).toMatchObject({ resultSummary: buildResultSummary({ sent: true }) });
  });

  it("records the outcome as unknown when a started tool throws after the time limit", async () => {
    let fail: (error: unknown) => void = () => {};
    const { deps } = makeDeps({
      executeTimeoutMs: 5,
      invokeTool: startedThen(() => new Promise((_resolve, reject) => { fail = reject; })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ failureCode: "execution_interrupted" });
    fail(new Error("smtp down"));
    await vi.waitFor(() => expect(deps.recordOutcome).toHaveBeenCalledTimes(2));
    expect(vi.mocked(deps.recordOutcome!).mock.calls[1]![1]).toMatchObject({ status: "failed", failureCode: "outcome_unknown" });
  });

  it("never runs a denied or cancelled call", async () => {
    for (const action of ["deny", "cancel"] as const) {
      const { deps, invokeTool } = makeDeps();
      expect(await decide(action, deps)).toMatchObject({ outcome: "decided", status: action === "deny" ? "denied" : "cancelled" });
      expect(invokeTool).not.toHaveBeenCalled();
    }
  });

  it("refuses a call parked on any surface other than chat or session, without running it", async () => {
    for (const surface of ["agent_run", "public_site_widget", "unknown"]) {
      const { deps, invokeTool } = makeDeps({
        consumePendingCall: vi.fn(async () => toolRow({ status: "executing", surface })),
      });
      expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "surface_not_resumable" });
      expect(invokeTool).not.toHaveBeenCalled();
      expect(deps.readToolIdentity).not.toHaveBeenCalled();
    }
  });

  it("refuses an executing row without its arguments", async () => {
    const { deps, invokeTool } = makeDeps({
      consumePendingCall: vi.fn(async () => toolRow({ status: "executing", args: null })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "args_missing" });
    expect(invokeTool).not.toHaveBeenCalled();
  });

  it("stores the result that comes after the time limit also when the time-out could not be written", async () => {
    let finish: (value: unknown) => void = () => {};
    const recordOutcome = vi.fn<NonNullable<PendingCallExecutorDeps["recordOutcome"]>>(async (_id, input) => ({
      record: toolRow({ status: input.status, args: null }),
      lateUpgrade: false,
    })).mockRejectedValueOnce(new Error("db down")).mockRejectedValueOnce(new Error("db down"));
    const { deps } = makeDeps({
      executeTimeoutMs: 5,
      invokeTool: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
      recordOutcome,
      readPendingCall: vi.fn(async () => toolRow({ status: "executing" })).mockResolvedValueOnce(toolRow()),
    });
    expect(await decide("confirm", deps)).toMatchObject({ outcome: "decided", status: "executing" });
    finish({ sent: true });
    await vi.waitFor(() => expect(recordOutcome).toHaveBeenCalledTimes(3));
    expect(recordOutcome.mock.calls[2]![1]).toMatchObject({ status: "executed", resultSummary: buildResultSummary({ sent: true }) });
  });

  it("records an indeterminate outcome at the deadline and the real one when the run ends", async () => {
    let finish: (value: unknown) => void = () => {};
    const { deps } = makeDeps({
      executeTimeoutMs: 5,
      invokeTool: vi.fn(() => new Promise((resolve) => { finish = resolve; })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "execution_interrupted" });
    finish({ sent: true });
    await vi.waitFor(() =>
      expect(deps.recordOutcome).toHaveBeenCalledWith("cipc_t1", expect.objectContaining({ status: "executed" }), undefined),
    );
  });

  it("by default reads and runs a chat park under a delegated chat frame", async () => {
    seams.frames.length = 0;
    seams.calls.length = 0;
    seams.plan = { dispatchTarget: { ...OWNER }, declaredOutward: OUTWARD };
    const { deps } = makeDeps({ hostPrimitives });
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "executed" });
    const chatFrame = {
      userId: "u1", orgId: "org1", platformRole: "member",
      delegatedActor: { delegation: "chat", userId: "u1", orgId: "org1", platformRole: "member" },
      delegatedRestricted: true,
    };
    expect(seams.frames).toEqual([chatFrame, chatFrame]);
    expect(seams.calls).toEqual([{ name: "mail_send", input: ARGS, frame: chatFrame }]);
  });

  it("by default runs a session park under the person's own frame", async () => {
    seams.frames.length = 0;
    seams.calls.length = 0;
    seams.plan = { dispatchTarget: { ...OWNER }, declaredOutward: OUTWARD };
    const { deps } = makeDeps({
      hostPrimitives,
      consumePendingCall: vi.fn(async () => toolRow({ status: "executing", surface: "session" })),
    });
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "executed" });
    const ownFrame = { userId: "u1", orgId: "org1", platformRole: "member" };
    expect(seams.frames).toEqual([ownFrame, ownFrame]);
    expect(seams.calls).toEqual([{ name: "mail_send", input: ARGS, frame: ownFrame }]);
  });

  it("by default finds no tool when the host plans none under that name", async () => {
    seams.plan = null;
    seams.calls.length = 0;
    const { deps } = makeDeps({ hostPrimitives });
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_not_found" });
    expect(seams.calls).toHaveLength(0);
  });

  it("refuses without running when the caller passes no door to the host's primitives", async () => {
    seams.calls.length = 0;
    const { deps } = makeDeps();
    delete deps.readToolIdentity;
    delete deps.invokeTool;
    expect(await decide("confirm", deps)).toMatchObject({ status: "failed", failureCode: "tool_executor_unavailable" });
    expect(seams.calls).toHaveLength(0);
  });

  it("loads no screen code: the executor imports neither the MCP server's package entry nor the self-invoker", () => {
    const source = readFileSync(path.join(__dirname, "..", "connector-instance-pending-call-executor.ts"), "utf8");
    const specifiers = [...source.matchAll(/(?:import|from)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
    expect(specifiers).not.toContain("@cinatra-ai/mcp-server");
    expect(specifiers).toContain("@cinatra-ai/mcp-server/request-context");
    // The self-invoker is only named by a type import (runs nothing).
    expect(source).toMatch(/import type \{[^}]*callHostPrimitive[^}]*\} from "@\/lib\/extension-self-mcp"/);
    expect(source).not.toMatch(/import\(\s*["']@\/lib\/extension-self-mcp["']\s*\)/);
  });

  it("does not run a call that was already decided", async () => {
    const { deps, invokeTool } = makeDeps({
      consumePendingCall: vi.fn(async () => null),
      readPendingCall: vi.fn(async () => toolRow({ status: "executed", args: null })),
    });
    expect(await decide("confirm", deps)).toMatchObject({ outcome: "decided", alreadyDecided: true });
    expect(invokeTool).not.toHaveBeenCalled();
  });
});
