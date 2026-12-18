import "server-only";

// ---------------------------------------------------------------------------
// The default reads and the default run of a confirmed plain tool call
// (cinatra#6324), used by the pending-call executor
// (`connector-instance-pending-call-executor.ts`).
//
// Both run under a request frame REBUILT from the persisted row and the
// decider's verified session — never from client input — with the restrictions
// of the surface the call was parked on: a `chat` park resumes as a delegated
// chat request (the same admission perimeter the model's call had), any other
// surface as the person's own session. The run is the in-process
// `callHostPrimitive`, so the MCP boundary and the delegated-chat admission
// decide the confirmed call exactly as they decide every other one.
// ---------------------------------------------------------------------------

import type { McpRequestContext } from "@cinatra-ai/mcp-server/request-context";

import type { ActorContext } from "@/lib/authz/actor-context";
import type { PendingToolCallOwner } from "@/lib/connector-instance-pending-call-store";

export type HeldToolCallFrameInput = {
  surface: string;
  session: { userId: string; orgId: string };
  actor: ActorContext;
};

function buildFrame(input: HeldToolCallFrameInput): McpRequestContext {
  const platformRole: "platform_admin" | "member" =
    input.actor.platformRole === "platform_admin" ? "platform_admin" : "member";
  const base = { userId: input.session.userId, orgId: input.session.orgId, platformRole };
  if (input.surface !== "chat") return base;
  return {
    ...base,
    delegatedActor: {
      delegation: "chat",
      userId: input.session.userId,
      orgId: input.session.orgId,
      platformRole,
    },
    delegatedRestricted: true,
  };
}

async function inFrame<T>(input: HeldToolCallFrameInput, fn: () => Promise<T>): Promise<T> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  return mcpRequestContextStorage.run(buildFrame(input), fn);
}

/** The tool's current planned owner and outward declaration for this caller, or null. */
export async function readPlannedToolIdentity(
  input: HeldToolCallFrameInput & { toolName: string },
): Promise<{ owner: PendingToolCallOwner; declaredOutward: unknown } | null> {
  return inFrame(input, async () => {
    const { readCallerBoundToolPlan } = await import("@/lib/extension-self-mcp");
    const plan = await readCallerBoundToolPlan(input.toolName);
    if (!plan) return null;
    const { kind, packageName, version, name } = plan.dispatchTarget;
    return { owner: { kind, packageName, version, name }, declaredOutward: plan.declaredOutward };
  });
}

/** Run the confirmed call with its parked arguments. */
export async function invokeHeldToolCall(
  input: HeldToolCallFrameInput & { toolName: string; args: Record<string, unknown> },
): Promise<unknown> {
  return inFrame(input, async () => {
    const { callHostPrimitive } = await import("@/lib/extension-self-mcp");
    return callHostPrimitive(input.toolName, input.args, { actor: input.actor });
  });
}
