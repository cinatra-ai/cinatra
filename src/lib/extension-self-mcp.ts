import "server-only";

// Host self-primitive invoker for `ctx.mcp.callPrimitive`.
//
// A connector reaches another host primitive by NAME through
// `ctx.mcp.callPrimitive(primitiveName, input)` instead of importing the host
// package that owns it. This module backs that port: it MEMOISES the host's
// universal `name → handler` map (built once via
// `buildHostSelfPrimitiveHandlers()` in `@/lib/mcp-server` — the same
// registration pass the live MCP transport runs) and invokes the named handler
// under the caller's resolved request-context.
//
// AUTHORIZATION PARITY (critical): the live MCP transport wraps every tool with
// the deny-by-default `enforceMcpBoundary()` gate (see `policedRegisterTool` in
// packages/mcp-server). The captured handlers are the RAW callbacks WITHOUT that
// wrapper, so this invoker applies the SAME boundary before dispatch and FAILS
// CLOSED on a deny or a boundary error — a connector with the `mcp` port can
// never reach a privileged primitive it would be denied over the wire.
//
// DELEGATED-CHAT PARITY (cinatra#2817): a delegated-restricted self-invocation
// now runs the SAME pure evaluator, over the SAME planned primitive identity and
// the SAME immutable admission snapshot, that the transport's registration choke
// point and call-time guard run. The one thing this path must do for itself is
// re-pin the identity to the CALLER: the captured map is a union built once per
// generation, while the version a given caller is served depends on that
// caller's own resolved edges. Deciding against the union's identity instead of
// the caller's would let a same-name admission for another version authorize a
// call that dispatches somewhere else.
//
// Context handling: when the call originates inside a live MCP request, the
// existing `mcpRequestContextStorage` frame is PRESERVED verbatim (so
// delegated-chat / A2A / run / project restrictions carry through — never
// widened). Off the transport (worker/cookie), a minimal frame is derived from
// the trusted actor so the boundary + handler resolve the right tenant.
//
// Result envelope: the captured handler returns a `CallToolResult`
// ({ content, structuredContent }). `callHostPrimitive` returns the
// `structuredContent` when present, else the JSON-parsed first text content.
// Note: handlers that read auth from `mcpRequestContextStorage` (the host
// convention) work through this path; a handler that inspects the MCP-SDK
// `extra` argument beyond `signal` is not supported in-process (it should read
// the request-context store instead).

import type { ActorContext } from "@/lib/authz/actor-context";
import type { PlannedPassthroughStep, PlannedPrimitive } from "@cinatra-ai/mcp-server/capability-plan";
import type { DelegatedChatAdmissionSnapshot } from "@cinatra-ai/mcp-server/delegated-chat-admission";
import { getActivationGeneration } from "@/lib/extension-activation-generation";

type CapturedMcpToolHandler = (...args: unknown[]) => unknown | Promise<unknown>;

/**
 * The captured entry the host's primitive map now holds: the handler PLUS the
 * PLANNED PRIMITIVE its registration produced (cinatra#2771 → cinatra#2817).
 * Locally mirrored (this module is deliberately import-light and loads
 * `@/lib/mcp-server` lazily); the host's `CapturedHostPrimitive` is the
 * authoritative shape and is structurally identical.
 */
type CapturedHostPrimitive = {
  handler: CapturedMcpToolHandler;
  planned: PlannedPrimitive;
  inputSchema?: unknown;
  /** The registration gave no input schema, and `inputSchema` is the host's (cinatra#6324). */
  takesNoArguments?: true;
  markings?: unknown;
};

// GENERATION-KEYED CACHE (#310). The host's `name → handler` map is memoised,
// keyed by the extension CONTROL-PLANE generation — the one thing it actually
// depends on. A lifecycle transition (activate / hot-update / rollback /
// teardown) bumps the generation; this cache compares and REBUILDS iff they
// differ, so a newly-activated extension's primitives appear (and a torn-down
// one's disappear) on the next call.
//
// WHY ADMISSION IS NOT A SECOND AXIS (cinatra#2817 slice 3). This map is the
// UNRESTRICTED union — it holds every primitive, and it caches no authorization
// decision. Since the perimeter swap, whether a delegated-restricted caller may
// reach one of them is decided PER CALL by the shared evaluator against that
// request's own immutable snapshot. So a revocation takes effect on the very
// next call whether or not this map was rebuilt, which is strictly stronger
// than invalidating a cache and would be the guarantee even if the map never
// changed. Keying on the snapshot as well would rebuild the whole map on every
// review and force an admission-store read onto unrestricted callers, who have
// no use for one.
//
// A Promise so concurrent first-callers share one build; the
// `{ generation, promise }` pairing lets a concurrent caller that started a
// build for an OLD generation be superseded. A build that FAILS is not kept: the
// callers that waited for it get its error, and the next caller builds again.
let cached: { generation: number; promise: Promise<Map<string, CapturedHostPrimitive>> } | null =
  null;

async function getHandlers(): Promise<Map<string, CapturedHostPrimitive>> {
  return (await getHandlersAt()).handlers;
}

/** The map together with the activation generation it was built at
 * (cinatra#6324: a confirmed held call runs only on the registration its
 * release is bound to, so the caller names the generation it read). */
async function getHandlersAt(): Promise<{ handlers: Map<string, CapturedHostPrimitive>; generation: number }> {
  const generation = getActivationGeneration();
  if (!cached || cached.generation !== generation) {
    cached = {
      generation,
      promise: import("@/lib/mcp-server").then((m) => m.buildHostSelfPrimitiveHandlers()),
    };
  }
  const build = cached;
  const startedAt = build.generation;
  let handlers: Map<string, CapturedHostPrimitive>;
  try {
    handlers = await build.promise;
  } catch (error) {
    // Only this build is dropped, never a newer one that another caller started.
    if (cached === build) cached = null;
    // It read an older generation: its failure says nothing about the current one.
    if (getActivationGeneration() !== startedAt) return getHandlersAt();
    throw error;
  }
  // Re-check after the await: a transition during the build may have bumped the
  // generation, so the resolved map is stale. Rebuild against the current
  // generation rather than returning the stale map (closes the in-flight window).
  if (getActivationGeneration() !== startedAt) {
    return getHandlersAt();
  }
  return { handlers, generation: startedAt };
}

/**
 * Resolve the identity the CALLER's invocation will actually dispatch to.
 *
 * This is the difference between "an admission exists for a primitive with this
 * name" and "an admission exists for the package at the version that is about
 * to run". The captured map is a UNION built once per activation generation; the
 * version a given caller is served depends on that caller's own resolved edges,
 * so the planned identity must be re-pinned to the caller before the evaluator
 * sees it. Without this, a same-name admission belonging to another version
 * could authorize a call that dispatches somewhere else entirely.
 *
 * `null` means the identity could not be resolved, which DENIES.
 */
async function resolveCallerBoundIdentity(
  planned: PlannedPrimitive,
  runId?: string,
): Promise<PlannedPrimitive | null> {
  if (planned.identityFailure !== null) return null;
  const target = planned.dispatchTarget;
  if (!target) return null;
  // A core/bundled primitive has no edges — the host identity IS the dispatch.
  if (target.kind === "host") return planned;

  const { resolveEdgeBoundExtensionVersion } = await import("@/lib/extension-edge-bound-serving");
  const decision = await resolveEdgeBoundExtensionVersion({
    targetPackageName: target.packageName,
  }, runId === undefined ? {} : { getVerifiedRunId: () => runId });
  // A fail-closed edge refusal is exactly that: the dispatch would throw, so the
  // decision must not pretend an identity exists.
  if (decision.kind === "refuse") return null;
  const servingVersion = decision.kind === "versioned" ? decision.version : null;

  // THE DECLARATION TRAVELS WITH THE VERSION, SO THE VERSION MAY NOT MOVE ALONE
  // (codex round-1 #3). The captured entry carries ONE registration's declared
  // class and malformed state — the union winner's. Re-pinning only the version
  // would build a primitive that never existed: version B's identity wearing
  // version A's declaration, digested into a tuple no review ever approved, or
  // worse, one that another review did.
  //
  // The union is keyed by NAME, so the losing version's own planned entry is not
  // reachable from here to substitute. Rather than synthesize, this REFUSES: an
  // edge-pinned caller whose pin names a version the captured entry does not
  // describe gets `identity_unresolved`, and the transport — which plans
  // per-request and therefore holds the RIGHT entry — remains the way to reach
  // it. Narrowing, deliberately, and only in the case where the alternative is
  // deciding against a declaration that belongs to something else.
  if (target.kind === "extension-versioned") {
    // A retained-only union entry: it serves ONLY under a pin naming its own
    // version. `none` / `default` means this caller's edges do not pin it, and
    // the strict versioned-only dispatch would refuse anyway.
    return servingVersion === target.version ? planned : null;
  }
  // A default union entry serves ONLY while the caller resolves to the default.
  // A pin to any version — including one that happens to equal the default's
  // resolved version string — is a different registration with its own
  // declaration, so it is not this entry's to authorize.
  if (servingVersion !== null) return null;
  return planned;
}

/**
 * The current planned owner and outward declaration of a host primitive, bound
 * to the caller of the current request frame as `callHostPrimitive` binds it
 * (cinatra#6324: the resume of a held outward call checks them against the
 * park). `null` when no primitive has the name or its identity does not resolve
 * for this caller.
 */
export async function readCallerBoundToolPlan(primitiveName: string): Promise<{
  dispatchTarget: NonNullable<PlannedPrimitive["dispatchTarget"]>;
  declaredOutward: PlannedPrimitive["declaredOutward"];
  /** The activation generation of the map this plan was read from. */
  generation: number;
} | null> {
  const { handlers, generation } = await getHandlersAt();
  const captured = handlers.get(primitiveName);
  if (!captured) return null;
  const identity = await resolveCallerBoundIdentity(captured.planned);
  if (!identity?.dispatchTarget) return null;
  return { dispatchTarget: identity.dispatchTarget, declaredOutward: identity.declaredOutward, generation };
}

/**
 * True when the registration served under `primitiveName` states that its tool
 * acts outward (cinatra#6473): the same planned entry the MCP boundary's callers
 * read. False for a registration that does not state it, and for a name no
 * registration has. A registration pass that fails throws, so a caller never
 * reads a failure as "does not act outward".
 */
export async function readStatesOutward(primitiveName: string): Promise<boolean> {
  const planned = (await getHandlers()).get(primitiveName)?.planned;
  return planned !== undefined && planned.declaredOutward !== null;
}

/**
 * The names of every tool, of core and of the installed extensions, whose
 * registration states that it acts outward (cinatra#6473), from the same planned
 * entries. A registration pass that fails throws.
 */
export async function readOutwardToolNames(): Promise<ReadonlySet<string>> {
  return new Set([...(await getHandlers())].filter(([, tool]) => tool.planned.declaredOutward !== null).map(([name]) => name));
}

/**
 * Test/back-compat helper — drop the memoised map so the next call rebuilds it.
 * Production invalidation flows through the control-plane generation above (a
 * lifecycle transition bumps it; this cache compares + rebuilds), so production
 * call sites bump the generation instead of calling this. Kept for tests and for
 * any path that wants an explicit local clear.
 */
export function __resetHostSelfPrimitiveHandlers(): void {
  cached = null;
}

export type CallHostPrimitiveOptions = {
  /** Trusted actor resolved from the request/run context (NOT caller input). */
  actor?: ActorContext | null;
};

/**
 * Invoke a host primitive by name in-process, under the same deny-by-default MCP
 * authorization boundary the live transport enforces. Throws on an unknown
 * primitive, an authorization denial, or a boundary error (fail-closed).
 */
export async function callHostPrimitive(
  primitiveName: string,
  input: unknown,
  options: CallHostPrimitiveOptions = {},
): Promise<unknown> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  // cinatra#6324: the generation is the registration the boundary binds a
  // confirmed held call to; the handler below comes from this same map.
  const { handlers, generation: registrationGeneration } = await getHandlersAt();
  const captured = handlers.get(primitiveName);
  if (!captured) {
    throw new Error(
      `[extension-self-mcp] ctx.mcp.callPrimitive("${primitiveName}") — no host primitive is ` +
        `registered under that name. Known primitives are the host's MCP tool set; check the name.`,
    );
  }
  // The captured wrapper. A delegated-restricted extension call REPLACES it
  // below with a version-pinned dispatch; everything else runs it as before.
  let handler = captured.handler;

  const { evaluateDelegatedChatAdmission } = await import(
    "@cinatra-ai/mcp-server/delegated-chat-admission"
  );

  const invoke = async () => {
    const ctx = mcpRequestContextStorage.getStore();
    // cinatra#6324: the owner a held chat call parks with — the planned one,
    // re-pinned to this caller below when the request is delegated.
    let heldCallOwner: PlannedPrimitive["dispatchTarget"] =
      captured.planned.identityFailure === null ? captured.planned.dispatchTarget : null;
    // cinatra#5365: where the call goes and, on the delegated perimeter, the
    // snapshot it was admitted under, both handed to the boundary below.
    let chatTarget: PlannedPrimitive["dispatchTarget"] =
      captured.planned.identityFailure === null ? captured.planned.dispatchTarget : null;
    let chatSnapshot: DelegatedChatAdmissionSnapshot | undefined;
    // cinatra#6324: set for a confirmed call once the boundary released it; it
    // throws `overtaken` when what was confirmed is no longer what would run.
    let atInvocation: ((stillRegistered: boolean) => void) | undefined;
    // Says that the handler of a confirmed call starts now, so that its end is never told as "not executed".
    let handlerStarts: (() => void) | undefined;
    // (a) THE SHARED EVALUATOR — parity with the live transport's registration
    // choke point and call-time guard: the same pure function, the same planned
    // primitive identity, the same immutable request snapshot.
    //
    // The identity is re-pinned to THIS CALLER first, so a same-name admission
    // belonging to another owner or another version cannot authorize the call
    // that is actually about to dispatch.
    if (ctx?.delegatedRestricted) {
      // THE REQUEST'S SNAPSHOT, INHERITED WHERE THERE IS ONE (codex round-1 #2,
      // round-2 #2). The transport writes the snapshot it decided against onto
      // the frame it re-enters around the handler, so a self-invocation nested
      // in a live request reuses it rather than loading a fresher one — two
      // snapshots inside one request is exactly the disagreement the immutable
      // snapshot exists to end.
      //
      // Loaded LAZILY and only here. An unrestricted caller has no admission
      // question to answer, so it must not acquire an admission-store
      // dependency (and must not start failing when that store is down).
      // Off the transport there is nothing to inherit, so one is loaded — and an
      // unreadable store denies, as everywhere else.
      const admissionSnapshot =
        ctx.delegatedChatAdmissionSnapshot ??
        (await (
          await import("@/lib/delegated-chat-admission-store")
        ).loadDelegatedChatAdmissionSnapshot());
      // THE SAME CANONICAL-NAME RULE THE TRANSPORT APPLIES (codex whole-diff
      // round #2). The live delegated perimeter refuses a registration whose
      // served name differs from the normalized one it reasoned about; the
      // self-capture keeps mixed-case registrations, so without this a reviewed
      // `Acme_Thing_List` would be absent from the catalog and absent from the
      // live server, yet reachable in-process — the evaluator case-folds, so the
      // admission key would match. Parity here is the whole point of this path.
      if (captured.planned.registeredName !== captured.planned.name) {
        throw new Error(
          `[extension-self-mcp] "${primitiveName}" is not available to delegated chat MCP ` +
            "requests: non_canonical_primitive_name.",
        );
      }
      const identity = await resolveCallerBoundIdentity(captured.planned);
      if (!identity) {
        throw new Error(
          `[extension-self-mcp] "${primitiveName}" is not available to delegated chat MCP ` +
            "requests: identity_unresolved (the caller's serving version could not be resolved).",
        );
      }
      heldCallOwner = identity.dispatchTarget;
      const decision = evaluateDelegatedChatAdmission(identity, admissionSnapshot);
      chatTarget = identity.dispatchTarget;
      chatSnapshot = admissionSnapshot;
      if (!decision.allowed) {
        throw new Error(
          `[extension-self-mcp] "${primitiveName}" is not available to delegated chat MCP ` +
            `requests: ${decision.reason}.`,
        );
      }
      // (a2) PIN THE DISPATCH TO THE IDENTITY THAT WAS AUTHORIZED (codex
      // round-1 #1). The captured wrapper re-resolves the caller's edge and is
      // drift-TOLERANT by design, so an activation landing between the decision
      // above and the call below could execute a version this admission never
      // covered. The pinned dispatch resolves once and REFUSES on any mismatch.
      //
      // Host primitives are unaffected: they have no edges, so there is nothing
      // to drift and the captured handler is already the only thing that runs.
      const pinned = identity.dispatchTarget;
      if (pinned && pinned.kind !== "host") {
        const { dispatchAuthorizedExtensionPrimitive } = await import(
          "@/lib/extension-authorized-dispatch"
        );
        handler = (pinnedInput: unknown) =>
          dispatchAuthorizedExtensionPrimitive(pinned, pinnedInput, atInvocation && ((stillRegistered) => {
            atInvocation?.(stillRegistered);
            handlerStarts?.();
          }));
      }
    }
    // (b) Deny-by-default MCP boundary — identical gate to the live transport.
    // Fail CLOSED on a deny OR any boundary error.
    let decision: { allowed: boolean; shouldBlock?: boolean; reason?: string; message?: string; releasedPendingCallId?: string };
    try {
      const { enforceMcpBoundary } = await import("@/lib/authz/mcp-boundary");
      // cinatra#3745: a run frame's call first proves the run's verified executing
      // source, and the handler gets the frozen copy of its input. Prepared inside
      // this frame, never one an await dropped. A run frame reaches this invoker
      // only from inside a live request's tool handler (a frame is never built here
      // with a run), whose own name the step's declaration already admitted: this
      // call is that tool's inner call, so its own name is not checked against the
      // step's offer (`inner`).
      if (ctx?.runId) {
        const { prepareDeclaredRunToolArguments } = await import("@/lib/extension-host-context");
        // cinatra#4860: an inner call of a tool that declares `bind` is filled
        // from the released decision too, never served with its own arguments.
        input = await mcpRequestContextStorage.run(ctx, () =>
          prepareDeclaredRunToolArguments(primitiveName, input,
            { inner: true, outward: captured.planned.declaredOutward }));
      }
      // cinatra#3745: an inner outward call of a run takes the same guarded
      // outward run action as the transport (the boundary decides; its step
      // tool check and single-use consumption apply to this inner name). The
      // owner is the planned one: a host primitive as planned; an extension
      // primitive that declares outward re-pinned to this caller, and its
      // dispatch pinned to that registration, so what the decision admits is
      // what runs; any other extension primitive names no owner (refused if
      // outward). Off a run frame nothing is passed, as before.
      let outward = {};
      if (ctx?.runId) {
        const target = captured.planned.identityFailure === null ? captured.planned.dispatchTarget : null;
        let outwardOwner: PlannedPrimitive["dispatchTarget"] = null;
        if (target?.kind === "host") {
          outwardOwner = target;
        } else if (target && captured.planned.declaredOutward !== null) {
          outwardOwner = (await resolveCallerBoundIdentity(captured.planned))?.dispatchTarget ?? null;
          const pinned = outwardOwner;
          if (pinned && pinned.kind !== "host") {
            const { dispatchAuthorizedExtensionPrimitive } = await import("@/lib/extension-authorized-dispatch");
            handler = (pinnedInput: unknown) => dispatchAuthorizedExtensionPrimitive(pinned, pinnedInput);
          }
        }
        outward = { outwardOwner, outwardSubject: captured.planned.declaredOutward?.subject ?? null,
          toolArguments: input };
      }
      decision = await enforceMcpBoundary({
        primitiveName,
        ctx,
        delegatedRestricted: !!ctx?.delegatedRestricted,
        // The outward declaration of the captured primitive's planned entry.
        declaresOutward: captured.planned.declaredOutward !== null,
        dispatchTarget: chatTarget,
        delegatedChatAdmissionSnapshot: chatSnapshot,
        ...outward,
        // cinatra#6324: a call in a delegated chat request of a tool that
        // declares an outward effect is held at the boundary; these are what
        // it parks with. Off a chat request nothing reads them.
        ...(ctx?.runId ? {} : {
          // A tool registered without an input schema takes no arguments, so a
          // chat call of it parks with none, as on the transport.
          toolArguments: captured.inputSchema && !captured.takesNoArguments ? input : {},
          outwardDeclaration: captured.planned.declaredOutward,
          heldCallOwner,
          registrationGeneration,
        }),
      });
    } catch (err) {
      // cinatra#3745: a refused run call keeps its refusal class and code (its
      // message is that code only), so the caller answers it with the fixed 403
      // (its own road's reading, `@/lib/run-action-refusal`, keeps the zod
      // precedence). The class is read from the preparation's module, which this
      // invoker already loads for a run frame.
      const refusal = await import("@/lib/extension-host-context")
        .then(({ runActionRefusalClassCode }) => runActionRefusalClassCode(err)).catch(() => null);
      if (refusal) throw err;
      throw new Error(
        `[extension-self-mcp] authorization unavailable for "${primitiveName}" (boundary_error): ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
    if (!decision.allowed && decision.shouldBlock) {
      // cinatra#6324: a held call carries its pending-confirmation text, and a
      // mark by which the tool server answers it as a held call when the handler
      // that made it passes it on.
      const denial = new Error(
        decision.message ??
          `[extension-self-mcp] authorization denied for "${primitiveName}": ${decision.reason}`,
      );
      if (decision.reason === "pending_confirmation") {
        Object.defineProperty(denial, Symbol.for("@cinatra-ai/host:held-call/v1"), { value: true });
      }
      throw denial;
    }
    // (c) RE-ENTER the ALS frame around the handler — the awaits above (boundary
    // import + enforcement) can drop the mcpRequestContextStorage frame on some
    // runtimes, so re-run under `ctx` exactly as policedRegisterTool does, or the
    // handler would see a missing request context.
    const runHandler = () => handler(input, makeMinimalExtra());
    // cinatra#6324: a confirmed call was checked against the generation read
    // above; the admission and boundary checks are awaited after it, and so is
    // the edge reading of the pinned dispatch of an extension's tool. The live
    // generation is read again at the invocation itself: here for a handler
    // called directly, and by the pinned dispatch after its own awaits.
    const overtaken = new Error("not executed");
    const releasedId = decision.releasedPendingCallId;
    if (releasedId !== undefined) {
      handlerStarts = (await import("@/lib/connector-instance-pending-call-store")).markOutwardHoldReleaseStarted;
      atInvocation = (stillRegistered) => {
        if (!stillRegistered || getActivationGeneration() !== registrationGeneration) throw overtaken;
      };
    }
    let answered: unknown;
    try {
      atInvocation?.(true);
      // A handler called directly starts here; the pinned dispatch says when its own starts.
      if (handler === captured.handler) handlerStarts?.();
      answered = await (ctx ? mcpRequestContextStorage.run(ctx, runHandler) : runHandler());
    } catch (err) {
      if (err !== overtaken || releasedId === undefined) throw err;
      const { refuseOvertakenRelease } = await import("@/lib/authz/mcp-boundary");
      const refused = await refuseOvertakenRelease(
        { primitiveName, ctx, delegatedRestricted: !!ctx?.delegatedRestricted }, releasedId);
      throw new Error(refused.allowed ? "not executed" : (refused.message ?? refused.reason));
    }
    const result = answered as
      | { isError?: boolean; structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> }
      | undefined;
    // A failure told in words only is no value: its words are the error, as when the tool throws them. A tool
    // of the host may answer with an error and data; its callers read the data. A confirmed call has no reader of
    // the data, only a record of how it went (cinatra#6324), so its error mark stands, also the mark without words of
    // an extension's tool, which `wrapExtensionToolResult` keeps inside the data, as the run road reads it.
    const markInData = releasedId !== undefined && chatTarget?.kind !== "host" &&
      (result?.structuredContent as { isError?: unknown } | null | undefined)?.isError === true;
    if (markInData || (result?.isError === true && (result.structuredContent === undefined || releasedId !== undefined))) {
      const { readableTexts } = await import("@/lib/extension-edge-bound-serving");
      throw new Error(readableTexts(result).join("\n") || "the tool answered with an error");
    }
    return unwrapCallToolResult(result);
  };

  const existing = mcpRequestContextStorage.getStore();
  if (existing) {
    // Already inside a live MCP request — PRESERVE the full trusted context
    // (delegated-chat / A2A / run / project restrictions). Never rebuild/widen it.
    return invoke();
  }

  // Off the MCP transport (worker/cookie): derive a minimal request-context from
  // the trusted actor so the boundary + handler resolve the right tenant. When
  // no actor resolves, run with an EMPTY context so the boundary denies any
  // privileged primitive (deny-by-default), rather than fabricating identity.
  const actor = options.actor;
  const requestContext = actor
    ? {
        ...(actor.principalType === "HumanUser" ? { userId: actor.principalId } : {}),
        orgId: actor.organizationId ?? null,
        ...(actor.platformRole ? { platformRole: actor.platformRole } : {}),
      }
    : {};
  return mcpRequestContextStorage.run(requestContext, invoke);
}

// ---------------------------------------------------------------------------
// A FLOW STEP'S OWN CALL, WITHOUT A MODEL (cinatra#3745). The agents passthrough
// route serves a registered tool to a step of the running agent only when the
// registration declares it (`passthroughStep`). Which tool that is, is the
// connector's statement; which step calls it, is the flow's.
// ---------------------------------------------------------------------------

/** What the named registration declares for a flow step's call without a model; null for nothing, and for no such tool. */
export async function readDeclaredStepOf(primitiveName: string): Promise<PlannedPassthroughStep | null> {
  return (await getHandlers()).get(primitiveName)?.planned.declaredPassthroughStep ?? null;
}

/**
 * Call a tool declared `passthroughStep` for the step of the current run frame. In order, and refused with a fixed
 * code before the tool runs when any of it fails:
 *   1. a "read" tool declares no `outward`; a "publishing" tool declares no `bind` (the host fills no bound call here);
 *   2. the step is the run's, still current, and its bound flow calls this tool; a "publishing" call gets the
 *      arguments the host builds from the released decision (`prepareDeclaredRunToolArguments`);
 *   3. the arguments pass the registration's own input schema;
 *   4. the MCP boundary, as on every other road. A "publishing" tool takes the guarded outward run action there,
 *      whether or not it also declares `outward`: the person's release is used up, once, before the tool runs.
 * An extension's registration is dispatched pinned to the version that was checked; a run whose agent is bound to
 * another version of it is refused.
 */
export async function callDeclaredStepPrimitive(primitiveName: string, input: unknown): Promise<unknown> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server");
  const ctx = mcpRequestContextStorage.getStore();
  const { OutwardActionRefusal, prepareDeclaredRunToolArguments } = await import("@/lib/extension-host-context");
  const refuse = (code: string): never => { throw new OutwardActionRefusal(code); };
  const captured = (await getHandlers()).get(primitiveName);
  const step = captured?.planned.declaredPassthroughStep;
  const outward = captured?.planned.declaredOutward ?? null;
  if (!captured || !step || (step === "read" ? outward !== null : outward?.bind !== undefined)) {
    return refuse("passthrough_step_declaration_refused");
  }
  if (!ctx?.runId) return refuse("passthrough_step_unverified");
  const owner = (await resolveCallerBoundIdentity(captured.planned, ctx.runId))?.dispatchTarget ?? null;
  if (!owner) return refuse("action_owner_unresolved");
  const prepared = await mcpRequestContextStorage.run(ctx, () =>
    prepareDeclaredRunToolArguments(primitiveName, input, { passthroughStep: step }));
  const accepted = await acceptedBySchema(captured.inputSchema, prepared);
  if (!accepted) return refuse("passthrough_step_arguments_invalid");

  const { enforceMcpBoundary, RECORDED_DECISION_REQUIRED_REASON } = await import("@/lib/authz/mcp-boundary");
  const decision = await enforceMcpBoundary({ primitiveName, ctx, delegatedRestricted: !!ctx.delegatedRestricted,
    declaredPassthroughStep: true, declaresOutward: step === "publishing", dispatchTarget: owner,
    delegatedChatAdmissionSnapshot: ctx.delegatedChatAdmissionSnapshot,
    ...(step === "publishing" ? { outwardOwner: owner, outwardSubject: outward?.subject ?? null, toolArguments: prepared } : {}) });
  if (!decision.allowed) {
    const guarded = `${RECORDED_DECISION_REQUIRED_REASON}:`;
    return refuse(decision.reason.startsWith(guarded) ? decision.reason.slice(guarded.length) : "passthrough_step_not_authorized");
  }
  const result = (await mcpRequestContextStorage.run(ctx, async () => owner.kind === "host"
    ? captured.handler(accepted.value, makeMinimalExtra())
    : (await import("@/lib/extension-authorized-dispatch")).dispatchAuthorizedExtensionPrimitive(owner, accepted.value),
  )) as Parameters<typeof unwrapCallToolResult>[0] & { isError?: boolean };
  // A failure told in words only has no outputs for the flow: it fails the step, it is no answer.
  if (result?.isError === true && result.structuredContent === undefined) throw new Error("the tool answered with an error");
  return unwrapCallToolResult(result);
}

// ---------------------------------------------------------------------------
// A HELD CALL OF AN AGENT RUN (cinatra#6470). A person confirmed it, and it runs
// once, with the held arguments, against the registration it was held for.
// ---------------------------------------------------------------------------

/** What a held call is bound to: who serves the tool, and what its registration says. Plain JSON values. */
export type RunToolRegistration = {
  owner: NonNullable<PlannedPrimitive["dispatchTarget"]>;
  /** The input schema as JSON Schema, as the server advertises it; null when the registration states none. */
  inputSchema: unknown;
  markings: unknown;
  declaredOutward: PlannedPrimitive["declaredOutward"];
};

/** The current registration of a tool for the run of the current frame; null for no such tool, and for one that
 * does not resolve for this run or whose schema cannot be read. */
export async function readRunToolRegistration(primitiveName: string): Promise<RunToolRegistration | null> {
  const captured = (await getHandlers()).get(primitiveName);
  return captured ? registrationForRun(captured) : null;
}

async function registrationForRun(captured: CapturedHostPrimitive): Promise<RunToolRegistration | null> {
  const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
  const runId = mcpRequestContextStorage.getStore()?.runId;
  if (!runId) return null;
  const owner = (await resolveCallerBoundIdentity(captured.planned, runId))?.dispatchTarget ?? null;
  if (!owner) return null;
  let inputSchema: unknown = null;
  if (captured.inputSchema !== undefined && captured.inputSchema !== null) {
    try {
      inputSchema = (captured.inputSchema as { "~standard": { jsonSchema: { input: (o: { target: string }) => unknown } } })[
        "~standard"
      ].jsonSchema.input({ target: "draft-2020-12" });
    } catch {
      return null;
    }
    if (inputSchema === null || typeof inputSchema !== "object" || Array.isArray(inputSchema)) return null;
  }
  return { owner, inputSchema, markings: captured.markings ?? null, declaredOutward: captured.planned.declaredOutward };
}

/** What the release of a held call asks. `changedSinceHold`: a code when this registration is not the held one.
 * `frameNow`: the run's frame as it is now, null when it changed. `inTime`: whether the time limit still runs. */
export type HeldRunCallQuestions = {
  changedSinceHold: (current: RunToolRegistration) => string | null;
  frameNow: () => Promise<import("@cinatra-ai/mcp-server/request-context").McpRequestContext | null>;
  inTime: () => boolean;
};

/**
 * Run a confirmed held call for the run of the current frame. It is refused with a code, and the tool not reached,
 * unless all of this holds:
 *   1. the current registration is the held one;
 *   2. the call's source is the run's and still current, and its step may call the tool
 *      (`prepareDeclaredRunToolArguments`);
 *   3. the MCP boundary lets the call through on its single-use release. A held call is always decided there as one
 *      that acts outward, also when its registration does not say so: that way the proof of an extension's loaded
 *      files is asked of every held call.
 * Each of these waits, and what was read before a wait can be false after it. So the frame is read again after them,
 * and `mayStart` below is the one place that is asked directly before the handler starts, with no wait in between.
 * After the frame only the dispatch of an extension's tool waits once more, for the version that serves the run.
 * An error of the tool itself is thrown.
 */
export async function callHeldRunPrimitive(
  primitiveName: string,
  args: Record<string, unknown>,
  { changedSinceHold, frameNow, inTime }: HeldRunCallQuestions,
): Promise<{ outcome: "refused"; code: string } | { outcome: "answered"; result: unknown }> {
  const refused = (code: string) => ({ outcome: "refused" as const, code });
  let started = false;
  let stop: string | null = null;
  let codeOf: (err: unknown) => string | null = () => null;
  let extensionTool = false;
  let result: Parameters<typeof unwrapCallToolResult>[0] & { isError?: boolean };
  try {
    const { mcpRequestContextStorage } = await import("@cinatra-ai/mcp-server/request-context");
    const { prepareDeclaredRunToolArguments, runActionRefusalClassCode } = await import("@/lib/extension-host-context");
    const { enforceMcpBoundary, RECORDED_DECISION_REQUIRED_REASON } = await import("@/lib/authz/mcp-boundary");
    const { dispatchAuthorizedExtensionPrimitive } = await import("@/lib/extension-authorized-dispatch");
    const { listExtensionMcpTools } = await import("@/lib/extension-mcp-registry");
    const { isLoadedExtensionIdentityCurrent } = await import("@/lib/extension-capabilities-registry");
    codeOf = runActionRefusalClassCode;
    const ctx = mcpRequestContextStorage.getStore();
    if (!ctx?.runId) return refused("run_frame_missing");
    const generation = getActivationGeneration();
    const captured = (await getHandlers()).get(primitiveName);
    const current = captured ? await registrationForRun(captured) : null;
    if (!captured || !current) return refused("tool_not_found");
    const changed = changedSinceHold(current);
    if (changed !== null) return refused(changed);

    const { owner, declaredOutward } = current;
    const prepared = await mcpRequestContextStorage.run(ctx, () =>
      prepareDeclaredRunToolArguments(primitiveName, args, { outward: declaredOutward }));
    const decision = await enforceMcpBoundary({ primitiveName, ctx, delegatedRestricted: false,
      declaresOutward: true, dispatchTarget: owner, outwardOwner: owner,
      outwardSubject: declaredOutward?.subject ?? null, toolArguments: prepared });
    if (!decision.allowed) {
      const guarded = `${RECORDED_DECISION_REQUIRED_REASON}:`;
      return refused(decision.reason.startsWith(guarded) ? decision.reason.slice(guarded.length) : "tool_not_authorized");
    }

    const runFrame = await frameNow();
    if (!runFrame) return refused("run_frame_changed");

    // The map of the host's tools is built again only when an extension is loaded, updated or removed. (The tools of
    // published agents come from the database; the boundary refuses them here.) An extension's registration is compared
    // by object: here for the default one, and for a pinned version by the dispatch itself, right before it asks this.
    extensionTool = owner.kind !== "host";
    const mayStart = () => {
      stop = !inTime() ? "execution_not_started"
        : !extensionTool && getActivationGeneration() !== generation ? "tool_changed"
        : extensionTool && !isLoadedExtensionIdentityCurrent(owner.loadedIdentity) ? "action_loaded_identity_stale"
        : owner.kind === "extension-default" && !listExtensionMcpTools().some((tool) => tool === owner.registration) ? "tool_not_found"
        : null;
      if (stop !== null) throw new Error(stop);
      started = true;
    };
    result = await mcpRequestContextStorage.run(runFrame, async () => {
      if (extensionTool) return dispatchAuthorizedExtensionPrimitive(owner, prepared, mayStart);
      mayStart();
      return captured.handler(prepared, makeMinimalExtra());
    }) as typeof result;
  } catch (err) {
    if (started) throw err;
    return refused(stop ?? codeOf(err) ?? "action_admission_unavailable");
  }
  // An extension's error without a readable text has no mark of its own: `wrapExtensionToolResult` puts the whole answer
  // into the structured part.
  const inner = extensionTool ? result?.structuredContent as { isError?: unknown } | null | undefined : null;
  if (result?.isError === true || inner?.isError === true) {
    const { readableTexts } = await import("@/lib/extension-edge-bound-serving");
    throw new Error(readableTexts(result).join("\n") || "the tool answered with an error");
  }
  return { outcome: "answered", result: unwrapCallToolResult(result) };
}

/** The arguments as the registration's input schema (Standard Schema, as the MCP server reads it) accepts them, or null;
 * null also for a schema that cannot be asked. A registration without a schema accepts every argument. */
async function acceptedBySchema(schema: unknown, value: unknown): Promise<{ value: unknown } | null> {
  if (schema === undefined || schema === null) return { value };
  const standard = (schema as { "~standard"?: { validate?: (v: unknown) => unknown } })["~standard"];
  if (typeof standard?.validate !== "function") return null;
  const answer = (await standard.validate(value)) as { issues?: unknown; value?: unknown };
  return answer.issues ? null : { value: answer.value };
}

function unwrapCallToolResult(result: {
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
} | undefined): unknown {
  if (result && result.structuredContent !== undefined) return result.structuredContent;
  const text = result?.content?.find((c) => c.type === "text")?.text;
  if (typeof text === "string") {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return result ?? null;
}

// A minimal RequestHandlerExtra stand-in for in-process invocation. The host's
// primitive handlers resolve auth from `mcpRequestContextStorage`, not from this
// argument, so an aborted-signal-only stub is sufficient.
function makeMinimalExtra(): unknown {
  return {
    signal: new AbortController().signal,
    requestId: `self:${Math.round(performance.now())}`,
    sendNotification: async () => undefined,
    sendRequest: async () => undefined,
  };
}
