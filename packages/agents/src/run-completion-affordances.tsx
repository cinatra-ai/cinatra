"use client";
/**
 * Run-completion affordances — what a run offers once it has nothing left to do
 * (cinatra#2412 `StartNewRunButton`, cinatra#2482 `RunCompletionCard`).
 *
 * The two used to live in separate modules (`start-new-run-button.tsx` and
 * `run-completion-card.tsx`). They are merged here because the route-graph
 * ratchet locks the reachable first-party module count of five routes that
 * already carry this component through the run panels, and the card is the only
 * caller that composes the button beyond the failure block: the card IS the
 * terminal state, the button IS its next action. One module, one concern.
 */

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toast } from "@/lib/cinatra-toast";
import { buildAgentWorkspacePath } from "@/lib/agent-url";
import type { AgentRunMessageBody, AgentRunMessageRecord } from "./store";
import { createAndTriggerRun, readRunOutputEvidence } from "./run-actions";
import {
  hasAnswerText,
  resolveRunTerminalOutcome,
  type RunOutputEvidence,
} from "./run-status";

export type StartNewRunButtonProps = {
  agentId: string;
  /**
   * THE LAUNCHER THE SUCCESSOR OPENS (cinatra#3693, cinatra#3786): the run's
   * canonical base where it has one, and `/personal` for a user-anchored run,
   * whose own address stays bare. A run launched from a vantage keeps its next
   * run at that vantage: the press opens that launcher, which mints the anchor
   * itself. Absent for an unanchored run, where the press creates the run
   * exactly as it always has.
   *
   * NOT the run's scope base. The two agree for four of the five anchor kinds
   * and part on the personal one, which is why this prop carries its own name;
   * `src/lib/launch-scope-anchor.ts` answers it with `successorLaunchBase`.
   */
  launchBase?: string | null;
};

export function StartNewRunButton({ agentId, launchBase }: StartNewRunButtonProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  const handleClick = () => {
    if (launchBase) {
      router.push(buildAgentWorkspacePath(agentId, { scopeBase: launchBase }));
      return;
    }
    startTransition(async () => {
      const result = await createAndTriggerRun({ templateSlug: agentId });
      if (result.ok) {
        router.push(`/agents/${agentId}/${encodeURIComponent(result.runId)}`);
      } else {
        toast.error(result.error ?? "Could not create a new run.");
      }
    });
  };

  return (
    <div className="flex flex-col gap-3">
      <Button onClick={handleClick} disabled={isPending}>
        {isPending ? "Starting…" : "Start new run"}
      </Button>
    </div>
  );
}

function buildLabelAndContent(body: AgentRunMessageBody): {
  label: string;
  content: string;
} {
  switch (body.messageType) {
    case "text":
      return {
        label: body.role === "user" ? "Input" : body.role === "system" ? "System" : "Assistant",
        content: body.text,
      };
    case "tool_call":
      return {
        label: `Tool call: ${body.toolName}`,
        content: JSON.stringify(body.args, null, 2),
      };
    case "tool_result":
      return {
        label: `Tool result: ${body.toolName}${body.isError ? " (error)" : ""}`,
        content:
          typeof body.result === "string"
            ? body.result
            : JSON.stringify(body.result, null, 2),
      };
    case "final":
      return { label: "Final response", content: body.text };
  }
}

/** Both run views use the same row for the final response. */
export function ThreadRow({
  message,
}: {
  message: Pick<AgentRunMessageRecord, "messageType" | "body">;
}) {
  const { label, content } = buildLabelAndContent(message.body);
  const isTool =
    message.messageType === "tool_call" || message.messageType === "tool_result";
  const isFinal = message.messageType === "final";
  const containerClass = isTool
    ? "rounded-control border border-line bg-surface-muted px-4 py-3"
    : isFinal
      ? "rounded-card border border-line bg-surface-strong px-4 py-3"
      : "rounded-control border border-line bg-surface px-4 py-3";

  return (
    <div className={containerClass} data-run-transcript-row={message.messageType}>
      <div
        data-run-transcript-label=""
        className={
          isFinal
            ? "text-sm font-semibold text-foreground mb-1.5"
            : "text-xs font-medium text-muted-foreground mb-1"
        }
      >
        {label}
      </div>
      {isFinal ? (
        <p
          data-run-transcript-body=""
          className="text-sm leading-6 text-foreground whitespace-pre-wrap break-words max-h-96 overflow-y-auto"
        >
          {content}
        </p>
      ) : (
        <pre
          data-run-transcript-body=""
          className="text-xs text-foreground whitespace-pre-wrap break-all max-h-40 overflow-y-auto font-mono"
        >
          {content}
        </pre>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// RunCompletionCard — the terminal `completed` state of a run (cinatra#2482)
// ---------------------------------------------------------------------------
//
// Before this card, a `completed` run rendered NOTHING actionable on the
// canonical run view. The immediate-trigger flow ("Run right after setup" →
// Continue) therefore dead-ended: the stepper showed every step complete (a
// `completed` run marks them all so), the right pane was empty, and there was
// no output, no explanation and no next action.
//
// The card answers the issue's three acceptance states for a run that is no
// longer progressing:
//
//   - it produced outputs   → link each one (the artifact detail route)
//   - its output is inline  → say where, so an empty right pane is not read as
//                             "nothing happened"
//   - it produced nothing   → say THAT plainly, and offer the next action
//
// Evidence is read at mount (`readRunOutputEvidence`) rather than threaded from
// the server render, because a run usually completes while the user is watching
// — an SSR snapshot taken while it was `queued` would report "no output" for a
// run that went on to produce some.
// ---------------------------------------------------------------------------

/**
 * Where the host panel renders a completed run's own output, so the card can
 * point at it truthfully instead of guessing:
 *   - `transcript` — AgenticRunPanel renders the message thread below the card.
 *   - `steps`      — The card shows the final response below it, if present.
 *                    Step results stay on the rail.
 *   - `no-steps`   — same step-result evidence as `steps`, but the host has no
 *                    step rail to point at (`stepperSteps.length === 0`, e.g.
 *                    an immediate-trigger run with no declared steps). Naming
 *                    a "select a completed step" affordance that doesn't exist
 *                    on the page is a dead pointer — coderabbit finding on
 *                    cinatra#2519 (orchestrator-stepper-panel.tsx:1819).
 */
export type RunOutputHint = "transcript" | "steps" | "no-steps";

export type RunCompletionCardProps = {
  runId: string;
  /**
   * Template slug, used by "Start new run". Omitted only by callers that do not
   * HAVE one — the button is then left out rather than mounted broken, matching
   * the failed-run recovery affordance's rule. A caller that holds the slug
   * always passes it: the ratified drawing's host rule is that a host "never
   * drops a region, a state or an affordance the card's own section draws, and
   * never adds one", and this control is one the card's own section draws.
   */
  agentId?: string;
  /** The launcher "Start new run" opens (cinatra#3693, cinatra#3786); see
   *  `StartNewRunButtonProps`, which this forwards to unchanged. */
  launchBase?: string | null;
  outputHint: RunOutputHint;
  /**
   * THE HOST'S OWN SYNCHRONOUS FACT (cinatra#3002, fix leg 4): the host is
   * already rendering rows that carry THIS run's produced output, right below
   * this card, and knows it without a read. Purely additive — see the floor in
   * the body. Callers that cannot know it leave it out.
   */
  transcriptCarriesOutput?: boolean;
  /**
   * Test seam: pre-resolved evidence. When provided (including as `null`) the
   * card renders it directly and performs no read.
   */
  initialEvidence?: RunOutputEvidence | null;
};

export function RunCompletionCard({
  runId,
  agentId,
  launchBase,
  outputHint,
  initialEvidence,
  transcriptCarriesOutput,
}: RunCompletionCardProps) {
  // Evidence is stored WITH the run it was read for, and the effective value is
  // derived during render. Keying it this way means a card reused for a
  // different `runId` (or handed different `initialEvidence`) never shows the
  // previous run's outputs while the new read is in flight — and it needs no
  // synchronous setState inside an effect to stay correct.
  // The read's OWN state travels with the evidence it produced (cinatra#3002,
  // fix leg 5). A null evidence used to mean two things at once — "still
  // asking" and "asked, and could not be told" — and the card drew the second
  // one's sentence for both, so a run whose row was a beat away was reported as
  // a load failure. Storing the read state alongside the answer, keyed by the
  // same runId, keeps the two apart without a second effect or a second render.
  const [resolved, setResolved] = useState<{
    runId: string;
    evidence: RunOutputEvidence | null;
    read: "pending" | "settled";
  }>({ runId, evidence: initialEvidence ?? null, read: "pending" });

  const includeFinalResponse = outputHint === "steps";
  useEffect(() => {
    if (initialEvidence !== undefined) return;
    let cancelled = false;
    readRunOutputEvidence(includeFinalResponse ? { runId, includeFinalResponse } : { runId })
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          // The read CAME BACK and could not look. That is the state the
          // load-failure reading belongs to, so record it as settled.
          setResolved({ runId, evidence: null, read: "settled" });
          return;
        }
        setResolved({
          runId,
          read: "settled",
          evidence: result,
        });
      })
      .catch(() => {
        // Fail soft — unresolved evidence takes the conservative
        // "output may exist" branch, never a false "produced nothing". The read
        // is over, though, so it is settled: a thrown read HAS failed.
        if (cancelled) return;
        setResolved({ runId, evidence: null, read: "settled" });
      });
    return () => {
      cancelled = true;
    };
  }, [runId, initialEvidence, includeFinalResponse]);

  const evidence =
    initialEvidence !== undefined
      ? initialEvidence
      : resolved.runId === runId
        ? resolved.evidence
        : null;

  // Pre-resolved evidence is, by definition, an answer the caller already has.
  // A card reused for a different runId is back to asking.
  const evidenceRead: "pending" | "settled" =
    initialEvidence !== undefined
      ? "settled"
      : resolved.runId === runId
        ? resolved.read
        : "pending";

  // THE FLOOR THE HOST ALREADY STANDS ON (cinatra#3002, fix leg 4).
  //
  // The read above is asynchronous, and while it is in flight `evidence` is
  // null — which `resolveRunTerminalOutcome` reads as indeterminate, whose
  // sentence is "its output could not be loaded here". That is the TRUE reading
  // when nothing is known. It is false when the host mounting this card is
  // already drawing the run's output directly beneath it, and the fourth proof
  // round read exactly that: on the conversation, at the live completion
  // instant, the card drew the fallback sentence with the run's Final response
  // row present below it, and a reload — which bought the read nothing but time
  // — turned the same card to the ratified sentence. The conversation mounts a
  // completed run off the stream hand-off with no head start, so the window is
  // a whole paint wide there.
  //
  // So a host that knows the fact states it, and the card takes it as a FLOOR:
  // this can only ADD the transcript fact, never remove one the read
  // established, and it touches nothing else. A genuinely indeterminate run —
  // a read in flight, a failed read, only unlinkable rows — keeps the
  // conservative branch, because the host has no rows to point at either.
  const groundedEvidence: RunOutputEvidence | null = !transcriptCarriesOutput
    ? evidence
    : evidence === null
      ? { outputs: [], hasTranscript: true, hasStepResults: false }
      : evidence.hasTranscript
        ? evidence
        : { ...evidence, hasTranscript: true };

  const outcome = resolveRunTerminalOutcome({
    status: "completed",
    evidence: groundedEvidence,
    evidenceRead,
  });
  if (outcome.kind === "not-terminal") return null;

  const producedNothing = outcome.kind === "completed-no-output";
  const linkedOutputs =
    outcome.kind === "completed-with-output" ? outcome.outputs : [];
  // We could not establish what the run left behind (read in flight, read
  // failed, or only unlinkable rows came back). The card must stay silent about
  // WHERE the output is — pointing at a transcript that is not there is the
  // same species of false claim as "produced nothing".
  const evidenceIndeterminate =
    outcome.kind === "completed-with-output" && outcome.evidenceIndeterminate;
  // …and the read has not come back yet (cinatra#3002, fix leg 5). Nothing has
  // failed here, so the card must not say anything has. It stays exactly as
  // conservative as the branch below — it names no place and claims no
  // emptiness — but the only thing it asserts is the thing that is true: the
  // run finished, and its output is on its way.
  const evidencePending =
    outcome.kind === "completed-with-output" && outcome.evidencePending;
  // WHICH evidence the outcome rests on (cinatra#3002). A run executed on the
  // agent runtime records its answer in `step_results` and nowhere else, and
  // this card used to describe that run exactly like a run with a transcript:
  // "its output is in the run transcript below", above an empty page. The card
  // names a place only when the evidence is the thing that place renders.
  const outputEvidence =
    outcome.kind === "completed-with-output" ? outcome.outputEvidence : "none";

  const finalResponse = includeFinalResponse && evidence && hasAnswerText(evidence.finalResponse)
    ? evidence.finalResponse
    : undefined;
  const transcriptDescription = "This run finished. Its output is in the run transcript below.";
  const description = producedNothing
    ? "This run reached the end of its steps but produced no output — nothing was returned and nothing was saved. Start a new run to try again."
    : finalResponse
      ? transcriptDescription
      : linkedOutputs.length > 0
        ? "This run finished and saved its output."
        : evidencePending
          ? "This run finished. Its output is still loading."
          : evidenceIndeterminate
            ? "This run finished. Its output could not be loaded here — reload the page to try again."
            : outputHint === "transcript"
              ? outputEvidence === "transcript"
                ? transcriptDescription
                : // Step results only: something WAS recorded, so neither the
                  // transcript pointer (there is no transcript) nor the no-output
                  // reading (the run did not finish empty) is true. Say the true
                  // thing instead of choosing which falsehood to tell.
                  "This run finished. Its output was recorded during the run, but it is not part of this run's transcript."
              : outputHint === "steps"
                ? "This run finished. Its output is recorded on the run's steps — select a completed step to review it."
                : "This run finished. Its output was recorded during the run, but there is no step list here to select from.";

  const card = (
    <Card
      data-run-completion={producedNothing ? "no-output" : "with-output"}
      // WHICH state the reading rests on, readable from the DOM (cinatra#3002,
      // fix leg 5) so a proof round can tell "still loading" from "could not be
      // loaded" without matching prose. `pending` and `unresolved` are the two
      // the fifth round could not tell apart.
      data-run-completion-evidence={
        producedNothing
          ? "none"
          : evidencePending
            ? "pending"
            : evidenceIndeterminate
              ? "unresolved"
              : linkedOutputs.length > 0
                ? "outputs"
                : outputEvidence
      }
    >
      <CardHeader>
        <CardTitle className="text-sm font-semibold text-foreground">
          {producedNothing ? "Run finished without output" : "Run complete"}
        </CardTitle>
        <CardDescription className="text-sm leading-6 text-muted-foreground">
          {description}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 p-6 pt-0">
        {linkedOutputs.length > 0 && (
          <ul className="flex flex-col gap-2" data-run-outputs="">
            {linkedOutputs.map((output) => (
              <li key={output.id}>
                <Link
                  href={`/artifacts/${encodeURIComponent(output.id)}`}
                  className="text-sm font-medium text-primary underline-offset-4 hover:underline"
                  data-run-output-link={output.id}
                >
                  {output.title}
                </Link>
              </li>
            ))}
          </ul>
        )}
        {/* Row wrapper: CardContent is a column flex, so an unwrapped button
            stretches to the full card width. */}
        {agentId ? (
          <div className="flex flex-wrap items-center gap-2">
            <StartNewRunButton agentId={agentId} launchBase={launchBase} />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );

  if (!finalResponse) return card;
  return (
    <>
      {card}
      <ThreadRow
        message={{
          messageType: "final",
          body: { messageType: "final", role: "assistant", text: finalResponse },
        }}
      />
    </>
  );
}
