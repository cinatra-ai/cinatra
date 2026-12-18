// ---------------------------------------------------------------------------
// The single-use release of a held outward tool call (cinatra#6324).
//
// A chat call of a tool whose registration declares an outward effect is held
// in the pending-call record until the person confirms it. On the confirmation
// the resume executor runs the PARKED arguments itself, inside
// `runWithOutwardHoldRelease`. The hold asks `takeOutwardHoldRelease` before it
// parks a call: the answer is the released pending-call id for exactly the
// released tool with exactly the released arguments, the first time only, and
// null for every other call — another tool, changed arguments, a second call,
// or any call outside the executor's scope. A null answer parks the call again,
// so a change of arguments needs a new confirmation.
//
// The release lives in its own async scope, never on the MCP request frame, so
// no caller-built frame can carry one.
// ---------------------------------------------------------------------------

import { AsyncLocalStorage } from "node:async_hooks";

import { computeArgsDigest } from "@/lib/connector-instance-pending-call-store";

type ReleaseState = {
  readonly pendingCallId: string;
  readonly toolName: string;
  readonly argsHash: string;
  used: boolean;
};

const releaseStorage = new AsyncLocalStorage<ReleaseState>();

/** Run `fn` with the release of one confirmed pending call in scope. */
export function runWithOutwardHoldRelease<T>(
  release: { pendingCallId: string; toolName: string; args: Record<string, unknown> },
  fn: () => Promise<T>,
): Promise<T> {
  const state: ReleaseState = {
    pendingCallId: release.pendingCallId,
    toolName: release.toolName,
    argsHash: computeArgsDigest(release.args).hash,
    used: false,
  };
  return releaseStorage.run(state, fn);
}

/**
 * Use up the release in scope for this call. Returns the released pending-call
 * id when the call is exactly the released one and the release is unused;
 * otherwise null.
 */
export function takeOutwardHoldRelease(toolName: string, args: unknown): string | null {
  const state = releaseStorage.getStore();
  if (!state || state.used || state.toolName !== toolName) return null;
  const record =
    args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  if (!record || computeArgsDigest(record).hash !== state.argsHash) return null;
  state.used = true;
  return state.pendingCallId;
}
