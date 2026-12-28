import "server-only";
/**
 * The cards and forms of a conversation that wait for a person (cinatra#7965). When an
 * answer or its agent asked something, the messages that wait stay until the person has
 * answered it: they were written before the question was there.
 *
 * WHAT WAITS IS ASKED WHERE IT IS DECIDED, and not in the message that shows it: the run, the
 * review, the choice of skills, the schedule and the tool that wants a yes have a state of
 * their own. Only a form in the text has none. It is open as long as it stands in the last
 * message, and only then does the page offer it.
 *
 * ONLY A CARD THAT THIS PERSON MAY ANSWER HOLDS. The others would hold for ever. The right is
 * the one that the button of the card needs.
 *
 * A CARD FROM BEFORE HOLDS NOTHING. The person saw it and wrote all the same, so its name is
 * kept with the messages. A run that asks again has a new name each time, and so has a run
 * that was started again.
 *
 * A read that fails throws: nobody knows whether a card waits, and the server looks again.
 */
import { createHash } from "node:crypto";

import { enforceReviewRunAccess } from "@cinatra-ai/agents/artifact-review-gate-store";
import { enforcePublishDecisionAccess } from "@cinatra-ai/agents/publish-decision-actions";
import { PERSON_WAIT_RUN_STATUSES } from "@cinatra-ai/agents/run-status";
import { resolveProposalForReader } from "@cinatra-ai/agents/trigger-schedule-proposal-service";

import { AuthzError } from "@/lib/authz/errors";
import { resolveBoundTurnActor } from "@/lib/lifecycle/bound-turn-actor";
import { decodeLifecycleGateRef, decodeScheduleRunRef } from "@/lib/lifecycle/lifecycle-card-ref";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { getAllManifests } from "@/lib/wizard-manifest-registry";

/** A message as the conversation is read (`reconstructThreadPayload`). */
type Message = Record<string, unknown>;
type Person = { userId: string; orgId: string };

type Card = {
  /** The same card has the same name in each look. */
  name: string;
  /** How {@link stillWaits} finds it again, when its name is not enough. */
  ref?: string;
  /** It was open before the answer that runs began. */
  before: boolean;
  mayAnswer: (person: Person) => Promise<boolean>;
};

const listOf = (value: unknown): Message[] => (Array.isArray(value) ? value : []);
const table = (name: string) => `"${postgresSchema.replaceAll('"', '""')}"."${name}"`;

/** `[widget:<form>:<id>]`, or `[confirm-<kind>:<id>]` after its last step. */
const FORM = /\[(?:widget:([a-z0-9.-]+)|confirm-([a-z_-]+)):[a-f0-9-]{36}\]/gi;

/** The names of the cards that were open before the answer in the message `behind` began.
 *  Null: of all that are open now. They are stored with the first message that waits.
 *  @internal Only tests call it yet: its caller comes with a later pull request of cinatra#7965. */
export async function cardsFromBefore(input: {
  threadId: string;
  messages: Message[];
  behind: string | null;
}): Promise<string[]> {
  const cards = await openCards(input.threadId, input.messages, input.behind);
  return cards.filter((card) => card.before).map((card) => card.name);
}

/** A card that waits for this person and is not one of `known`, as {@link stillWaits} takes
 *  it. Null: none does. */
export async function cardWaitsFor(input: Person & {
  threadId: string;
  messages: Message[];
  known: readonly string[];
}): Promise<string | null> {
  for (const card of await openCards(input.threadId, input.messages, null)) {
    if (!input.known.includes(card.name) && (await card.mayAnswer(input))) return card.ref ?? card.name;
  }
  return null;
}

/**
 * The card that {@link cardWaitsFor} found still waits. A card can wait for days, so this is
 * one question that keeps no other request waiting. It holds only while no message has come
 * or gone in the conversation. The right to answer the card, and a change inside a message,
 * are looked at elsewhere, every few minutes.
 */
export async function stillWaits(card: string, person: Person): Promise<boolean> {
  const [kind, ...rest] = card.split(":");
  // It is open as long as it stands in the last message, and no other message has come.
  if (kind === "form") return true;
  if (kind === "schedule") return mayConfirm(rest.join(":"), person);
  const id = (kind === "run" ? rest.slice(0, -3) : rest).join(":");
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `SELECT CASE $1
            WHEN 'run' THEN EXISTS (SELECT 1 FROM ${table("agent_runs")} WHERE id = $2 AND ${NAME_OF_RUN} = $3)
            WHEN 'review' THEN EXISTS (SELECT 1 FROM ${table("artifact_review_gates")} WHERE id = $2 AND status = 'pending')
            WHEN 'skills' THEN EXISTS (SELECT 1 FROM ${table("lifecycle_continuation_park")} WHERE id = $2 AND status = 'parked')
            WHEN 'tool' THEN EXISTS (SELECT 1 FROM ${table("connector_instance_pending_call")}
                                      WHERE id = $2 AND status = 'pending' AND expires_at > clock_timestamp())
            ELSE false END AS waits`,
        values: [kind, id, card],
      },
    ],
  });
  return found?.rows[0]?.waits === true;
}

/** The status and both numbers: of its questions, and of its starts after a failure. */
const NAME_OF_RUN = "concat_ws(':', 'run', id, status, pause_generation, reset_generation)";

async function mayConfirm(ref: string, person: Person): Promise<boolean> {
  const proposal = await resolveProposalForReader(ref, person);
  return proposal.phase === "proposal" && proposal.canConfirm;
}

async function openCards(threadId: string, messages: Message[], behind: string | null): Promise<Card[]> {
  const shown = messages.filter((message) => message.role === "assistant");
  const runs: string[] = [];
  const reviews: { runId: string; reviewTaskId: string }[] = [];
  const proposals: Card[] = [];
  for (const message of shown) {
    const calls = [
      ...listOf(message.parts), ...listOf(message.lifecycleParts),
      ...listOf(message.thoughtGroups).flatMap((group) => listOf(group.toolCalls)),
    ];
    for (const { runId } of calls) if (typeof runId === "string") runs.push(runId);
    for (const { viewType, ref } of [...listOf(message.dataParts), ...calls.flatMap((call) => listOf(call.views))]) {
      if (typeof ref !== "string") continue;
      if (viewType === "artifact_review_gate") {
        const review = decodeLifecycleGateRef(ref);
        if (review) reviews.push(review);
      } else if (viewType === "trigger_schedule_proposal") {
        const run = decodeScheduleRunRef(ref);
        if (run) runs.push(run.runId);
        else proposals.push({
          name: `schedule:${createHash("sha256").update(ref).digest("hex").slice(0, 32)}`,
          ref: `schedule:${ref}`,
          before: message.id !== behind,
          mayAnswer: (person) => mayConfirm(ref, person),
        });
      }
    }
  }
  return [...(await openForms(messages.at(-1), behind)), ...proposals, ...(await storedCards(threadId, behind, runs, reviews))];
}

/** The page offers only a form in the last message, and only when its extension is there. */
async function openForms(last: Message | undefined, behind: string | null): Promise<Card[]> {
  if (last?.role !== "assistant" || typeof last.content !== "string") return [];
  const signs = [...last.content.matchAll(FORM)];
  if (signs.length === 0) return [];
  const manifests = await getAllManifests();
  return signs
    .filter(([, form, kind]) => manifests.some(({ id, wizard }) =>
      form
        ? form.startsWith(`${id}.`) || wizard?.steps.some((step) => step.widgetId === form)
        : wizard?.confirmation.resourceType === kind))
    .map(([sign]) => ({ name: `form:${last.id}:${sign}`, before: last.id !== behind, mayAnswer: async () => true }));
}

/** What an answer to each kind of card needs, as its button asks for it. */
const RIGHTS = {
  question: ["execute", "approveHitl"],
  start: ["execute"],
  review: ["approveHitl"],
} as const;
type StoredCard = { name: string; of: string; kind: keyof typeof RIGHTS | "publish" | "tool"; before: boolean };

/**
 * The questions of these runs, and of the runs that they started as their parts. A review
 * goes on in the next one when the work was changed. `since` of a question is the time of its
 * screen; a run that has none waits from its beginning.
 *
 * A tool that destroys something waits for the yes of the person who had it called. Its row
 * does not name the conversation, so it counts where an answer ran at that time.
 */
async function storedCards(
  threadId: string,
  behind: string | null,
  runs: string[],
  reviews: { runId: string; reviewTaskId: string }[],
): Promise<Card[]> {
  const [found] = await runPostgresQueriesAsync({
    connectionString: getPostgresConnectionString(),
    queries: [
      {
        text: `WITH RECURSIVE
            run AS (
              SELECT id, status, pause_generation, reset_generation, created_at FROM ${table("agent_runs")} WHERE id = ANY($3::text[])
              UNION
              SELECT part.id, part.status, part.pause_generation, part.reset_generation, part.created_at
                FROM run JOIN ${table("agent_runs")} part ON part.parent_run_id = run.id),
            review AS (
              SELECT id, run_id, status, created_at FROM ${table("artifact_review_gates")}
               WHERE run_id IN (SELECT id FROM run)
                  OR (run_id, review_task_id) IN (SELECT * FROM unnest($4::text[], $5::text[]))
              UNION
              SELECT next.id, next.run_id, next.status, next.created_at
                FROM review JOIN ${table("lifecycle_repair")} repair ON repair.gate_id = review.id
                JOIN ${table("artifact_review_gates")} next ON next.id = repair.successor_gate_id),
            card AS (
              SELECT ${NAME_OF_RUN} AS name, id AS of,
                     CASE WHEN status <> 'pending_approval' THEN 'start' WHEN publish.since IS NULL THEN 'question' ELSE 'publish' END AS kind,
                     COALESCE(publish.since, (SELECT max(screen.materialized_at) FROM ${table("agent_run_hitl_gates")} screen
                                               WHERE screen.run_id = run.id), created_at) AS since
                FROM run, LATERAL (SELECT max(created_at) AS since FROM ${table("agent_run_publish_decisions")} asked
                                    WHERE asked.run_id = run.id AND asked.status = 'parked'
                                      AND COALESCE(asked.run_generation, run.reset_generation) = run.reset_generation) publish
               WHERE status = ANY($6::text[])
              UNION ALL
              SELECT 'review:' || id, run_id, 'review', created_at FROM review WHERE status = 'pending'
              UNION ALL
              SELECT 'skills:' || id, run_id, 'start', created_at FROM ${table("lifecycle_continuation_park")}
               WHERE run_id IN (SELECT id FROM run) AND checkpoint = 'recommendation' AND status = 'parked'
              UNION ALL
              SELECT 'tool:' || id, concat_ws(' ', org_id, user_id), 'tool', created_at FROM ${table("connector_instance_pending_call")} call
               WHERE status = 'pending' AND expires_at > clock_timestamp() AND surface = 'chat'
                 AND EXISTS (SELECT 1 FROM ${table("assistant_turns")} answer
                              WHERE answer.thread_id = $1 AND answer.run_id IS NOT NULL AND answer.superseded_at IS NULL
                                AND call.created_at BETWEEN answer.created_at AND answer.updated_at))
          SELECT name, of, kind,
                 since < COALESCE((SELECT max(created_at) FROM ${table("assistant_turns")}
                                    WHERE thread_id = $1 AND message_id = $2 AND run_id IS NOT NULL), clock_timestamp()) AS before
            FROM card ORDER BY since`,
        values: [
          threadId, behind, runs, reviews.map((review) => review.runId), reviews.map((review) => review.reviewTaskId),
          [...PERSON_WAIT_RUN_STATUSES],
        ],
      },
    ],
  });
  return ((found?.rows ?? []) as StoredCard[]).map((card) => ({
    name: card.name,
    before: card.before,
    mayAnswer: (person) => mayAnswer(card, person),
  }));
}

async function mayAnswer({ kind, of }: StoredCard, person: Person): Promise<boolean> {
  if (kind === "tool") return of === `${person.orgId} ${person.userId}`;
  const as = await resolveBoundTurnActor(person);
  // The caller has just found this person in the organization.
  if (!as) throw new Error("the rights of the person could not be read");
  if (kind === "publish") {
    // Asked as for the person at the button; it only reads.
    const access = { runId: of, actorContext: { ...as.actor, source: "route" as const }, roleHints: as.roleHints };
    return enforcePublishDecisionAccess(access).then(() => true, (error: unknown) => {
      if (error instanceof AuthzError) return false;
      throw error;
    });
  }
  for (const right of RIGHTS[kind]) {
    const access = await enforceReviewRunAccess(of, as.actor, right, as.roleHints);
    if (!access.ok) return false;
  }
  return true;
}
