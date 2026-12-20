import { beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6324: a confirmed held chat call of a tool that declares an outward
// effect runs through the host's in-process primitive door. The executor loads
// no part of the MCP server itself; the one caller that decides a card (this
// surface, behind both the cookie action and the widget route) passes the door
// in. A deny or a cancel runs nothing and gets no door.

const seen = vi.hoisted(() => ({ calls: [] as Array<{ input: unknown; deps: unknown }> }));

vi.mock("@/lib/connector-instance-pending-call-executor", () => ({
  decidePendingCall: async (input: unknown, deps: unknown) => {
    seen.calls.push({ input, deps });
    return { outcome: "refused" };
  },
}));
vi.mock("@/lib/extension-self-mcp", () => ({
  callHostPrimitive: async () => "called",
  readCallerBoundToolPlan: async () => null,
}));

import { decidePendingToolCallFor } from "../pending-tool-call-surface";
import * as selfMcp from "@/lib/extension-self-mcp";

describe("decidePendingToolCallFor passes the host's primitive door to the executor", () => {
  let principal: { userId: string; orgId: string; sessionId: string };

  beforeEach(() => {
    seen.calls.length = 0;
    principal = { userId: "u1", orgId: "org1", sessionId: "s1" };
  });

  it("passes callHostPrimitive and readCallerBoundToolPlan with a confirmation", async () => {
    await decidePendingToolCallFor({
      pendingCallId: "cipc_1",
      action: "confirm",
      token: "t",
      principal,
      actor: { principalType: "HumanUser", principalId: "u1" } as never,
    });
    expect(seen.calls).toHaveLength(1);
    expect(seen.calls[0]!.deps).toEqual({
      hostPrimitives: {
        callHostPrimitive: selfMcp.callHostPrimitive,
        readCallerBoundToolPlan: selfMcp.readCallerBoundToolPlan,
      },
    });
  });

  it.each(["deny", "cancel"] as const)("passes no door with a %s", async (action) => {
    await decidePendingToolCallFor({
      pendingCallId: "cipc_1",
      action,
      token: "t",
      principal,
      actor: { principalType: "HumanUser", principalId: "u1" } as never,
    });
    expect(seen.calls).toHaveLength(1);
    expect(seen.calls[0]!.deps).toEqual({});
  });
});
