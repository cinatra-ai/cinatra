"use client";

/**
 * Inline AgenticRunPanel wrapper for the chat thread.
 *
 * When the chat dispatches an agent via the hard pre-router
 * (src/app/api/chat/explicit-dispatch-server.ts), the synthetic `tool_result`
 * event carries the runId. ChatPage tracks active run ids in a map and renders
 * <InlineAgentRunCard runId={...}> beneath the assistant message — surfacing
 * the SAME AgenticRunPanel that the /agents/<v>/<s>/<runId> detail page uses.
 *
 * Why this wrapper exists rather than rendering AgenticRunPanel directly:
 *
 *   AgenticRunPanel's props include `initialStatus`, `initialMessages`,
 *   `inputParams`, `templateId`, `agentPackageName`, `agUiEnabled`, `taskId`,
 *   `traceId` — all SSR-loaded directly from the DB on the run-detail page.
 *   The chat thread doesn't have those at render time; it only knows the
 *   runId from the tool_result event. This component performs the one-shot
 *   GET /api/agents/runs/<runId> needed to seed those props, then mounts
 *   AgenticRunPanel with the loaded values. AgenticRunPanel itself owns all
 *   subsequent polling + SSE + HITL drive logic (Continue button, fieldName
 *   wrapping, stale-gate suppression, grouped setup handling).
 *
 * The chat thread renders AgenticRunPanel directly so its inline HITL behavior
 * matches the run-detail page, including fieldName-wrapping, the Continue
 * button, stale-gate suppression, and grouped setup handling.
 */

import { useEffect, useMemo, useState } from "react";
import { sendAcrossRenewal } from "@cinatra-ai/agents/lifecycle-card-runtime";
import type { PublishDecisionCardRead } from "@cinatra-ai/agents/publish-decision-card-view";
import {
  AgenticRunPanel,
  type SerializedAgentRunMessage,
  type ChatGateDescriptor,
  type HitlGateContext,
} from "@cinatra-ai/agents/client-entry";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  useConversationCredential,
  type ConversationCredential,
} from "./conversation-credential";
import { runSeedRequest } from "./run-seed-request";
import { useAgentCreationProgress } from "./use-agent-creation-progress";

/**
 * THE SLUG THE RUN ROUTE IS BUILT FROM (cinatra#3002, fix leg 4).
 *
 * "Start new run" calls `createAndTriggerRun({templateSlug})` and then routes to
 * `/agents/{vendor}/{packageName}/{runId}` — a TWO-segment path. The run's
 * package name yields that slug once its npm scope marker is dropped, but only
 * when the package actually carries a vendor segment. An unscoped package name
 * ("blog-draft-writer-agent") strips to ONE segment: the lookup would then read
 * it as a bare name rather than a package identity, and even a successful
 * create would navigate to a path with no page behind it.
 *
 * So the shape is CHECKED, not assumed (convergence finding, 2026-09-05). A
 * name that cannot produce the route's two non-empty segments yields no slug at
 * all, and the card leaves the control out rather than mount one that routes
 * nowhere — the documented behaviour for a caller without a slug.
 */
export function runRouteSlugFromPackageName(
  packageName: string | null | undefined,
): string | undefined {
  const stripped = (packageName ?? "").replace(/^@/, "");
  const segments = stripped.split("/");
  if (segments.length !== 2) return undefined;
  if (segments.some((segment) => segment.trim() === "")) return undefined;
  return stripped;
}

// THE RUN-PAGE LINK IS GONE (cinatra#2997), AND SO IS THE BUILDER IT NEEDED.
//
// The maintainer's words: "Also, the 'Open the run page' link in the top right
// below the 'Agentic Run Progress' card should be removed." The whole run
// lifecycle plays out in this card now — the placeholder while the agent works,
// the review screen when the work opens one — so a link out of the conversation
// is an invitation to leave the surface that already holds everything.
//
// What used to live here was a four-line verbatim copy of the host's
// `src/lib/agent-url.ts:buildAgentInstancePath`, duplicated for a reachable
// module budget, with a unit test pinning the copy against the original. Both
// are deleted with the link: a copy kept for a caller that no longer exists is
// a drift risk with no benefit, and the two other copies in the tree
// (`packages/notifications/src/agent-run-href.ts`, `execution.ts`) still carry
// their own pins for their own callers.

/**
 * Append-only creation-progress timeline.
 * Rendered ABOVE <AgenticRunPanel>. Empty list → chrome NOT rendered.
 */
function CreationProgressTimeline({ runId }: { runId: string }) {
  const rows = useAgentCreationProgress(runId);
  if (rows.length === 0) return null;
  return (
    <Card className="border-line bg-surface backdrop-blur-none mb-2">
      <CardHeader>
        <CardTitle className="text-sm text-foreground">
          Creation progress
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="soft-panel rounded-panel flex flex-col gap-1 p-3">
          {rows.map((row) => (
            <li
              key={row.id}
              className="flex items-baseline gap-2 text-sm text-foreground"
            >
              <span className="font-medium">{row.title}</span>
              {row.body ? (
                <span className="text-muted-foreground">{row.body}</span>
              ) : null}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

type SeedData = {
  status: string;
  error: string | null;
  inputParams: Record<string, unknown>;
  templateId: string;
  agentPackageName: string | null;
  agUiEnabled: boolean | null;
  taskId: string | null;
  traceId: string | null;
  messages: SerializedAgentRunMessage[];
  /**
   * The run's OPEN gate, as the run API already derives it. The seed used to
   * drop this field on the floor and let the panel re-discover the gate on its
   * own poll, which is why a chat card could sit on the formless "awaiting
   * approval" banner while the actionable form was one already-answered request
   * away. It is read off the same response as every other seed value.
   */
  hitlContext?: HitlGateContext | null;
  /**
   * THE RUN'S REVIEW SLOT (cinatra#2997) — the server-minted ticket for this
   * run's own review gate, and whether a produced output's review question is
   * still open. Read off the same response as every other seed value, so the
   * card's first paint already knows whether it is the placeholder or the
   * review screen.
   */
  reviewGate?: {
    ref: string | null;
    awaiting: boolean;
    /** The run is parked on the review of what it produced (cinatra#3046), so
     *  the card draws that review where the run is drawn rather than redrawing
     *  the question the run already moved past. */
    producedReviewPark?: boolean;
    beforePublishDecision?: boolean;
    reviewTaskId?: string | null;
  } | null;
};

type LoadFailureReason = "not-found" | "forbidden" | "transient" | "unaddressable";

function classifyStatus(status: number): LoadFailureReason {
  if (status === 404) return "not-found";
  if (status === 401 || status === 403) return "forbidden";
  return "transient";
}

// THE SEED'S ADDRESS AND THE CREDENTIAL IT TRAVELS ON now live in
// `./run-seed-request` (cinatra#3044): the
// transcript reads the SAME route to learn which lifecycle moment a run stands
// at, and two copies of "how a run is read" is how the two reads drift into two
// credentials. The rules are unchanged and are documented at the definition.
const seedRequest = runSeedRequest;

/**
 * THE SLOT READER THIS SURFACE ASKS WITH (cinatra#2997).
 *
 * The panel re-reads the run's review slot after the run finishes, so the
 * placeholder can become the review screen without anybody asking. That read is
 * the SAME route the seed above uses, and it must therefore travel on the SAME
 * credential — built by the one shared builder, so a widget frame keeps
 * `credentials: "omit"` and never sends an ambient cookie, and a host that
 * cannot say who is asking reads nothing at all.
 */
function reviewSlotReader(
  credential: ConversationCredential,
  runId: string,
):
  | ((
      signal: AbortSignal,
    ) => Promise<{
      ref: string | null;
      awaiting: boolean;
      producedReviewPark: boolean;
      beforePublishDecision: boolean;
      reviewTaskId?: string | null;
    } | null>)
  | undefined {
  const request = seedRequest(credential, runId);
  if (!request) return undefined;
  return async (signal) => {
    // cinatra#4217: the frame renews its credential while it stays open, so the
    // headers are built again for every look, never kept from the first one.
    const current = seedRequest(credential, runId) ?? request;
    const res = await fetch(current.url, { ...current.init, signal });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      reviewGate?: {
        ref?: string | null;
        awaiting?: boolean;
        producedReviewPark?: boolean;
        beforePublishDecision?: boolean;
        reviewTaskId?: unknown;
      } | null;
    };
    if (!data?.reviewGate || typeof data.reviewGate !== "object" || Array.isArray(data.reviewGate)) return null;
    return {
      ref: typeof data.reviewGate.ref === "string" && data.reviewGate.ref.length > 0
        ? data.reviewGate.ref
        : null,
      awaiting: Boolean(data.reviewGate.awaiting),
      beforePublishDecision: data.reviewGate.beforePublishDecision === true,
      // cinatra#3046 — the third fact of the same slot, carried on the SAME
      // credential as the other two. Without it the conversation's card cannot
      // tell a run parked on its own review from a run parked on a question, and
      // it drew the question.
      producedReviewPark: Boolean(data.reviewGate.producedReviewPark),
      // The stable display identity accompanies the opaque ticket unchanged;
      // absent identity never proves that a new seal names the same gate.
      ...("reviewTaskId" in data.reviewGate ? {
        reviewTaskId:
          typeof data.reviewGate.reviewTaskId === "string" && data.reviewGate.reviewTaskId.trim().length > 0
            ? data.reviewGate.reviewTaskId
            : null,
      } : {}),
    };
  };
}

export function InlineAgentRunCard({
  runId,
  onActiveGateChange,
  onReviewReadingChange,
  onRunChangeSignal,
  publishRead,
  recommendationDecided,
}: {
  runId: string;
  /**
   * THIS RUN'S SKILLS WERE DECIDED ON THE RECOMMENDATION CARD
   * (cinatra#2790, epic #2784 S9f).
   *
   * Resolved ONCE by the conversation's own recommendation card and passed
   * down, because inside a transcript the conversation owns that card and the
   * panel mounts none of its own — so the panel has nothing to read it from.
   * The plan's ruling is what it carries: "The agentic run progress card
   * appears once the skills are decided; no skill inside it can be selected."
   * In this turn the bound design's §V supersedes the first half (the turn
   * stands the panel down beneath the settled row, cinatra#3062). The panel
   * draws no skill picker when this is true. Absent/false is the
   * unchanged reading, for a run that never had a recommendation.
   */
  recommendationDecided?: boolean;
  /**
   * Forwarded to AgenticRunPanel so the chat thread can drive an open HITL gate
   * via the prompt window. Fires with a stable descriptor on gate identity
   * change, or null (same runId) when the gate closes.
   */
  onActiveGateChange?: (
    runId: string,
    gate: ChatGateDescriptor | null,
    instanceId: string,
  ) => void;
  /**
   * Forwarded to AgenticRunPanel so the turn that hosts this panel can read
   * which reading the panel is drawing. Fires with `true` only while that
   * reading is the review screen, and `false` for every other one.
   */
  onReviewReadingChange?: (runId: string, drawsReview: boolean, publishFollowsReview?: boolean) => void;
  /** Forwarded to AgenticRunPanel: the publish card read's change signal (status, gate, readings), cinatra#4150. */
  onRunChangeSignal?: (runId: string, signal: string, status: string) => void;
  /** Forwarded to AgenticRunPanel: the turn's ONE publish card read, shared with the turn's card (cinatra#4150). */
  publishRead?: PublishDecisionCardRead;
}) {
  const [seed, setSeed] = useState<SeedData | null>(null);
  const [loadError, setLoadError] = useState<LoadFailureReason | null>(null);
  // THE CREDENTIAL THIS SURFACE ASKS WITH (cinatra#2902). Memoized on the two
  // context values it derives from, which is load-bearing rather than tidy: it
  // is an effect dependency below, and a fresh object every render would make
  // the seed re-fire on every render — a polling loop, not a mount load.
  const credential = useConversationCredential();
  // Memoized on the same two values the seed's credential is, for the same
  // reason: it is a hook input below, and a fresh function every render would
  // restart the panel's slot reader on every render.
  const slotReader = useMemo(
    () => reviewSlotReader(credential, runId),
    [credential, runId],
  );

  useEffect(() => {
    let cancelled = false;
    // Reset state when runId changes — defensive hygiene even though chat
    // typically mounts a fresh component per runId.
    setSeed(null);
    setLoadError(null);

    // The hard pre-router awaits `invokePrimitive("agent_run", ...)` before
    // emitting the synthetic SSE tool_result, so the run row is already in
    // the DB by the time this component mounts. Retry only on the off chance
    // of a transient read race: 2 attempts with 250ms/750ms backoff.
    const RETRY_DELAYS_MS = [250, 750];
    let attempt = 0;
    // cinatra#4217 (pre-1 MF5): the site widget's frame renews its credential
    // while it stays open. Every look builds its request again, so a retry
    // carries the credential held NOW, never the one of the first look. A look
    // refused as forbidden is terminal, unless the request built now carries
    // other headers than the refused one did: then the credential was renewed
    // while the look was on its way, and the look is made once more with it.
    // At most two such looks (RENEWED_SENDS), and each needs new headers, so this
    // cannot loop; a cookie host's headers never change, so its refusal stays
    // terminal exactly as before.
    //
    // FOLD 2 (pre-2 MUST-FIX 1): the server commits the renewed pair before its
    // answer reaches the frame, so the refusal can come back BEFORE the renewed
    // pair is installed, while the headers built now are still the refused
    // ones. A refusal therefore first waits for the host's renewal to settle
    // (bounded by the renewal request's own deadline; at once when none is on
    // its way), and only then compares the headers.
    //
    // FOLD 3: that rule is now the lifecycle runtime's `sendAcrossRenewal`, the
    // one every read of this surface takes (at most two renewed looks, none
    // without a widget user token). An unmount ends its wait.
    const ended = new AbortController();

    const request = seedRequest(credential, runId);
    if (!request) {
      // A host that declared no usable credential asks nothing at all, and says
      // so rather than sitting on the loading line for ever.
      setLoadError("unaddressable");
      return () => {
        cancelled = true;
      };
    }

    const load = async (): Promise<void> => {
      try {
        const res = await sendAcrossRenewal(
          credential.kind === "broker" ? credential.auth : null,
          () => {
            const sent = seedRequest(credential, runId) ?? request;
            return fetch(sent.url, sent.init);
          },
          ended.signal,
        );
        if (cancelled || res === null) return;
        if (!res.ok) {
          const reason = classifyStatus(res.status);
          if (reason !== "forbidden" && attempt < RETRY_DELAYS_MS.length) {
            const delay = RETRY_DELAYS_MS[attempt];
            attempt += 1;
            setTimeout(() => {
              if (!cancelled) void load();
            }, delay);
            return;
          }
          setLoadError(reason);
          return;
        }
        const body = (await res.json()) as SeedData;
        if (cancelled) return;
        setSeed(body);
      } catch {
        if (cancelled) return;
        if (attempt < RETRY_DELAYS_MS.length) {
          const delay = RETRY_DELAYS_MS[attempt];
          attempt += 1;
          setTimeout(() => {
            if (!cancelled) void load();
          }, delay);
          return;
        }
        setLoadError("transient");
      }
    };

    void load();
    return () => {
      cancelled = true;
      ended.abort();
    };
  }, [runId, credential]);

  if (loadError) {
    const message =
      loadError === "not-found"
        ? `Agent run ${runId.slice(0, 8)} is not available yet.`
        : loadError === "forbidden"
          ? "You do not have access to this agent run."
          : loadError === "unaddressable"
            ? `Agent run ${runId.slice(0, 8)} cannot be shown here.`
            : `Could not load agent run ${runId.slice(0, 8)} — please try again.`;
    return (
      <div className="soft-panel rounded-panel p-3 my-2 text-sm text-muted-foreground">
        {message}
      </div>
    );
  }

  if (!seed) {
    return (
      <div className="soft-panel rounded-panel p-3 my-2 text-sm text-muted-foreground">
        Loading agent run…
      </div>
    );
  }

  return (
    // `data-inline-run-card` names the run this panel was mounted for. Passive —
    // it draws nothing and drives nothing — and it exists because the panel's
    // PRESENCE is now a ruled property of the turn: it is withheld while the
    // recommended skills can still be chosen, so a proof of that state has to be
    // able to count it and find none. The same name the transcript suites' own
    // stand-in for this panel has always declared.
    <div className="my-2" data-inline-run-card={runId}>
      <CreationProgressTimeline runId={runId} />
      <AgenticRunPanel
        runId={runId}
        taskId={seed.taskId ?? undefined}
        initialStatus={seed.status}
        initialError={seed.error}
        initialMessages={seed.messages}
        agUiEnabled={seed.agUiEnabled ?? undefined}
        agentPackageName={seed.agentPackageName ?? undefined}
        traceId={seed.traceId ?? undefined}
        inputParams={seed.inputParams}
        // THE SLUG "START NEW RUN" NEEDS (cinatra#3002, fix leg 4). The panel
        // draws that control from `agentId`, and this wrapper used to pass none
        // — so the conversation had nothing to give it even once the panel
        // stopped withholding it. The value is the run's package name in the
        // form the run route (`/agents/{vendor}/{packageName}`) and
        // `createAndTriggerRun`'s template lookup both read, and its shape is
        // checked before it is handed over (see the helper above).
        // `templateId` beside it is the BUILDER's identifier for the
        // HITL-assist endpoints and is not a slug.
        agentId={runRouteSlugFromPackageName(seed.agentPackageName)}
        templateId={seed.templateId}
        initialHitlContext={seed.hitlContext ?? null}
        onActiveGateChange={onActiveGateChange}
        onReviewReadingChange={onReviewReadingChange}
        onRunChangeSignal={onRunChangeSignal}
        publishRead={publishRead}
        recommendationDecided={recommendationDecided}
        surface="chat"
        initialReviewGate={seed.reviewGate ?? null}
        readReviewSlot={slotReader}
      />
    </div>
  );
}
