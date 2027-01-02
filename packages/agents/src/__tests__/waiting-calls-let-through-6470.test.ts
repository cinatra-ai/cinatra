// cinatra#6470: what the run hears about each held call after "Allow", for every answer a release can give.
import { beforeEach, describe, expect, it, vi } from "vitest";

const release = vi.hoisted(() => vi.fn());
const close = vi.hoisted(() => vi.fn());
const stillOurs = vi.hoisted(() => vi.fn());
const door = vi.hoisted(() => vi.fn());
vi.mock("@/lib/connector-instance-pending-call-executor", () => ({ releaseRunToolCall: release }));
vi.mock("@/lib/extension-self-mcp", () => ({ callHeldRunPrimitive: door }));
vi.mock("@/lib/connector-instance-pending-call-store", () => ({
  denyPendingCall: close,
  readPendingCall: async (id: string) => (id === "call-unread" ? Promise.reject(new Error("connection lost")) : { toolName: `tool-of-${id}` }),
}));
vi.mock("../db", () => ({ db: { transaction: (fn: (tx: unknown) => unknown) => fn("tx") } }));
vi.mock("../run-send-fence", () => ({ lockSendFenceInTx: stillOurs }));

// red-first-expect: letHeldCallsThrough is not a function
const through = async (...callIds: string[]) => {
  const { letHeldCallsThrough } = await import("../waiting-calls-of-step");
  return JSON.parse(await letHeldCallsThrough({ runId: "run-1", orgId: "org-1", decidedBy: "person-1", callIds, token: "token-1" })).heldCalls;
};
const UNKNOWN = { outcome: "unknown", note: "It is not known whether this call was carried out. Do not make it again before you have checked." };
const circular: Record<string, unknown> = {};
circular.self = circular;

beforeEach(() => {
  vi.resetAllMocks();
  stillOurs.mockResolvedValue(undefined);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("what the run hears about a held call", () => {
  it.each<[string, unknown, object]>([
    ["carried out", { outcome: "executed", result: { id: "rec-1" } }, { outcome: "carried_out", result: { id: "rec-1" } }],
    ["carried out, with no result", { outcome: "executed", result: undefined }, { outcome: "carried_out", result: null }],
    ["carried out, with a circular result", { outcome: "executed", result: circular },
      { outcome: "carried_out", result: null, note: "The call was carried out. Its result could not be read." }],
    ["refused before the tool", { outcome: "failed", failureCode: "tool_changed", refused: true }, { outcome: "not_carried_out", reason: "tool_changed" }],
    ["the tool ended with an error", { outcome: "failed", failureCode: "error", refused: false, error: new Error("no such record") },
      { outcome: "failed", error: "no such record", note: "The tool started and ended with an error. Part of the call may have been carried out." }],
    ["no answer in time", { outcome: "failed", failureCode: "execution_interrupted", refused: false }, UNKNOWN],
    ["decided before: carried out", { outcome: "already_decided", status: "executed", failureCode: null }, UNKNOWN],
    ["decided before: runs now", { outcome: "already_decided", status: "executing", failureCode: null }, UNKNOWN],
    ["decided before: failed", { outcome: "already_decided", status: "failed", failureCode: "error" }, UNKNOWN],
    ["decided before: denied", { outcome: "already_decided", status: "denied", failureCode: null }, { outcome: "not_carried_out", reason: "denied" }],
    ["decided before: cancelled", { outcome: "already_decided", status: "cancelled", failureCode: null }, { outcome: "not_carried_out", reason: "cancelled" }],
    ["decided before: expired", { outcome: "already_decided", status: "expired", failureCode: null }, { outcome: "not_carried_out", reason: "expired" }],
  ])("%s", async (_name, answer, heard) => {
    release.mockResolvedValue(answer);
    expect(await through("call-1")).toEqual([{ call: "call-1", tool: "tool-of-call-1", ...heard }]);
    expect(close).not.toHaveBeenCalled();
  });

  // Each of these calls is closed when it still waits, so no later stop finds it. Past the time limit its end reads as not known all the same.
  it.each<[string, () => void, boolean, object]>([
    ["not released, and it still waits", () => release.mockResolvedValue({ outcome: "not_released", reason: "run_not_running" }), true, { outcome: "not_carried_out", reason: "run_not_running" }],
    ["not released, and it waits no longer", () => release.mockResolvedValue({ outcome: "not_released", reason: "run_not_running" }), false, UNKNOWN],
    ["the release broke, and it still waits", () => release.mockRejectedValue(new Error("connection lost")), true, { outcome: "not_carried_out", reason: "not_started" }],
    ["the time limit passed before it was taken, and it still waits", () => release.mockResolvedValue({ outcome: "no_answer" }), true, UNKNOWN],
    ["the time limit passed before it was taken, and it waits no longer", () => release.mockResolvedValue({ outcome: "no_answer" }), false, UNKNOWN],
    ["the release broke, and it was taken", () => release.mockRejectedValue(new Error("connection lost")), false, UNKNOWN],
  ])("%s", async (_name, arrange, waits, heard) => {
    arrange();
    close.mockResolvedValue(waits ? { id: "call-1" } : null);
    expect(await through("call-1")).toEqual([{ call: "call-1", tool: "tool-of-call-1", ...heard }]);
    expect(close.mock.calls).toEqual([["call-1", { decidedBy: "person-1", as: "cancelled", runId: "run-1" }]]);
  });

  it("asks for each call once, in the order given, and goes on after one whose outcome is not known", async () => {
    release.mockResolvedValueOnce({ outcome: "failed", failureCode: "execution_interrupted", refused: false }).mockResolvedValue({ outcome: "executed", result: 2 });
    expect(await through("call-2", "call-1")).toEqual([
      { call: "call-2", tool: "tool-of-call-2", ...UNKNOWN }, { call: "call-1", tool: "tool-of-call-1", outcome: "carried_out", result: 2 }]);
    expect(release.mock.calls).toEqual(["call-2", "call-1"].map((pendingCallId) =>
      [{ pendingCallId, runId: "run-1", orgId: "org-1", decidedBy: "person-1" }, { callHeldRunPrimitive: door }]));
  });

  it("goes on after one that was not carried out, and after one whose closing broke", async () => {
    release.mockResolvedValueOnce({ outcome: "executed", result: 1 }).mockResolvedValueOnce({ outcome: "not_released", reason: "not_found" })
      .mockResolvedValueOnce({ outcome: "not_released", reason: "not_found" }).mockResolvedValue({ outcome: "executed", result: 4 });
    close.mockResolvedValueOnce({ id: "call-2" }).mockRejectedValueOnce(new Error("connection lost"));
    expect(await through("call-1", "call-2", "call-3", "call-4")).toEqual([
      { call: "call-1", tool: "tool-of-call-1", outcome: "carried_out", result: 1 },
      { call: "call-2", tool: "tool-of-call-2", outcome: "not_carried_out", reason: "not_found" },
      { call: "call-3", tool: "tool-of-call-3", ...UNKNOWN },
      { call: "call-4", tool: "tool-of-call-4", outcome: "carried_out", result: 4 }]);
  });

  it("lets a call through whose name could not be read", async () => {
    release.mockResolvedValue({ outcome: "executed", result: 1 });
    expect(await through("call-unread")).toEqual([{ call: "call-unread", tool: null, outcome: "carried_out", result: 1 }]);
  });

  it("lets nothing more through and answers nothing once the run is not held any more", async () => {
    release.mockResolvedValue({ outcome: "executed", result: 1 });
    stillOurs.mockResolvedValueOnce(undefined).mockRejectedValue(new Error("lost"));
    await expect(through("call-1", "call-2")).rejects.toThrow("lost");
    expect(release).toHaveBeenCalledTimes(1);
    stillOurs.mockReset().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("lost after the last call"));
    await expect(through("call-1")).rejects.toThrow("lost after the last call");
    expect(stillOurs.mock.calls[0]).toEqual(["tx", "run-1", { token: "token-1" }, "what became of the held calls"]);
  });
});
