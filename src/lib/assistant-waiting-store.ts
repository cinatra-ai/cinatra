import "server-only";
/**
 * The messages that wait in a conversation (cinatra#7965). A person wrote them while
 * an answer ran. They are stored in order with their files, and not kept in a browser.
 *
 * EACH CHANGE IS ONE STATEMENT, bound to the version of the lane that was read before.
 * Somebody was faster: the version differs, the statement changes nothing, and the
 * change is decided again on what is there now. So every decision below is made on the
 * state that it changes, and no transaction stays open between two calls.
 *
 * THE CONVERSATION IS LOCKED FIRST, then the lane, the message, its page copy and last
 * its pins. A delete of the conversation begins there too. So the two never wait for each
 * other, and the delete finds every pin that a change has made.
 *
 * A MESSAGE THAT WAITS IS NOT IN THE CONVERSATION. A page saves a new message before it
 * asks for the answer, so the message can be there already: its copy goes when it begins
 * to wait. `assistant-sent-messages.ts` has the rule for a save at the same moment.
 *
 * A FILE STAYS as long as a message has it: each message has a pin of its own.
 *
 * WHO MAY DO IT is the question of the caller (`assistant-waiting-http.ts`): nothing here
 * checks a person. Nothing here sends a message either: `assistant-runtime/waiting-messages.ts`
 * decides that, on the state that `readLane` gives it.
 *
 * WHICH ANSWER HOLDS THEM. When a person stopped an answer, or one ended with an error, the
 * messages wait for the person. `passed_turn_id` is the last answer that does not count any
 * more: the person went on after it, or messages were sent after it.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { extractAttachmentRefsFromThreadPayload } from "@/lib/artifacts/artifact-refs-store";
import { answersMark, storable } from "@/lib/assistant-answer-store";
import { sentRowId } from "@/lib/assistant-sent-messages";
import { buildLegacyMirrorTurnId } from "@/lib/project-inheritance";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

/** So many messages can wait in one place of a conversation. */
export const MAX_WAITING_MESSAGES = 50;
/** How long a page holds a message that it changes. It renews this while the person
 *  types; a page that was closed lets it run out, and the old text counts. */
export const EDIT_LEASE_MS = 120_000;
/** How long the messages wait for an answer that the page saw and that has no row yet. An
 *  answer waits for its place for less than that. */
export const BEHIND_MS = 25_000;
/** How long they wait for the reply of an assistant from outside. Cinatra steps in for one that
 *  is silent when a page is open (`EXTERNAL_TAKEOVER_MS`). This is longer, so that the messages
 *  then find that answer, and not the moment before it. */
export const OUTSIDE_MS = 25_000;
/** A page gives its message the time of its own clock. One that is further ahead than this
 *  does not count, so that the messages never wait for much longer. */
const CLOCK_AHEAD_MS = 5_000;
/** While a card holds the messages, the server looks at each round of its timer, and after
 *  a while more slowly. Its answer often starts no answer of the assistant. */
const CARD_SOON_MS = 600_000;
const CARD_LATER_MS = 60_000;
/** So long a look asks only for the card that held them. Then it reads everything again: the
 *  person can have lost the right to answer the card, or to write here. */
const CARD_KNOWN_MS = 300_000;
/** So many conversations a server looks at in one round of its timer. */
const LANES_IN_A_ROUND = 100;

/** Each lost try means that another change went in, so many tries are a defect. */
const MAX_TRIES = 200;

const table = (name: string) => `"${postgresSchema.replaceAll('"', '""')}"."${name}"`;
const THREADS = table("assistant_threads");
const LANES = table("assistant_waiting_lanes");
const MESSAGES = table("assistant_waiting_messages");
const PINS = table("artifact_refs");
const TURNS = table("assistant_turns");

/** A conversation, and the place in it (`answer_slot` of the answer) that they wait for. */
export type WaitingLane = { threadId: string; place: string };

export type WaitingMessage = {
  id: string;
  /** The whole message as the page made it, with its files. */
  content: Record<string, unknown>;
  /** Under whose rights it runs. */
  askedByUserId: string;
  askedInOrgId: string | null;
  /** The assistant that the page would name, or null when the message names nobody. */
  assistant: string | null;
  /** The page that changes it, until that page saves or leaves; or null. */
  editingBy: string | null;
  /** That page still holds it. False also when the page was closed and its time is over. */
  beingEdited: boolean;
  /** The person had no right when it was to be sent. A change of its text asks again. */
  refused: boolean;
};

/** Why nothing is sent by itself (`assistant_waiting_lanes` in `assistant-thread-schema.ts`). */
export type LaneHold = "stopped" | "error" | "card" | "unanswered";

type State = {
  version: string;
  messages: WaitingMessage[];
  hold: LaneHold | null;
  /** The message of "Send now". It counts only while it waits. */
  sendNext: string | null;
  /** The message that a change is about was sent already, or a page has asked it itself. */
  sent: boolean;
  /** It was sent, or waited, and a person took it out. */
  removed: boolean;
};

const run = (queries: { text: string; values: unknown[] }[]) =>
  runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries });

const after = (turn: string, other: string) => `(${turn}.created_at, ${turn}.id) > (${other}.created_at, ${other}.id)`;
/** The answers that count for a place: `turn` had it, or gave it up when its page went away,
 *  and nobody has passed it yet. */
const counts = (turn: string) => `${turn}.thread_id = l.thread_id AND ${turn}.run_id IS NOT NULL
  AND (${turn}.answer_slot = l.place OR ${turn}.end_reason = 'left')
  AND NOT EXISTS (SELECT 1 FROM ${TURNS} passed WHERE passed.id = l.passed_turn_id AND NOT ${after(turn, "passed")})`;
/** A message that comes, or that an edit removes, is a row. A change inside one does not
 *  count: the next whole look sees it, after {@link CARD_KNOWN_MS} at the latest. */
const rowsMark = (thread: string) =>
  `(SELECT md5(string_agg(a.id, ',' ORDER BY a.id)) FROM ${TURNS} a WHERE a.thread_id = ${thread} AND a.superseded_at IS NULL)`;
const behindBegan = (message: string) =>
  `EXISTS (SELECT 1 FROM ${TURNS} seen WHERE seen.thread_id = l.thread_id AND seen.message_id = ${message} AND seen.run_id IS NOT NULL)`;

const readState = ({ threadId, place }: WaitingLane, messageId = "", more = "") => ({
  text: `SELECT l.version::text AS version, l.hold, l.send_next AS "sendNext",
                EXISTS (SELECT 1 FROM ${TURNS} WHERE id = $3 AND superseded_at IS NOT NULL) AS removed,
                (EXISTS (SELECT 1 FROM ${TURNS} WHERE id = $3 AND superseded_at IS NULL)
                  OR EXISTS (SELECT 1 FROM ${TURNS} a WHERE a.thread_id = $1 AND a.prompt_message_id = $4
                                AND a.run_id IS NOT NULL AND a.superseded_at IS NULL)) AS sent, ${more}
                (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                          'id', m.message_id, 'content', m.content, 'askedByUserId', m.asked_by_user_id,
                          'askedInOrgId', m.asked_in_org_id, 'assistant', m.assistant,
                          'editingBy', m.editing_by, 'beingEdited', COALESCE(m.editing_until > clock_timestamp(), false),
                          'refused', m.refused_at IS NOT NULL)
                        ORDER BY m.position), '[]'::jsonb)
                   FROM ${MESSAGES} m WHERE m.thread_id = l.thread_id AND m.place = l.place) AS messages
           FROM ${LANES} l WHERE l.thread_id = $1 AND l.place = $2`,
  values: [threadId, place, sentRowId(buildLegacyMirrorTurnId(threadId, messageId)), messageId],
});

/** What a page shows: the messages in their order, and why they wait. Nothing waits also
 *  when the conversation is gone. */
export async function readWaiting(lane: WaitingLane): Promise<Pick<State, "messages" | "hold" | "sendNext">> {
  ensurePostgresSchema();
  const [found] = await run([readState(lane)]);
  const state = found?.rows[0] as State | undefined;
  if (!state || state.messages.length === 0) return { messages: [], hold: null, sendNext: null };
  return { messages: state.messages, hold: state.hold, sendNext: state.sendNext };
}

/** What became of a message that a page stored here before. Null: it never waited. */
export async function waitedBefore(threadId: string, messageId: string): Promise<"waits-already" | "sent-already" | null> {
  const [found] = await run([
    {
      text: `SELECT CASE WHEN EXISTS (SELECT 1 FROM ${TURNS} WHERE id = $3) THEN 'sent-already'
                         WHEN EXISTS (SELECT 1 FROM ${MESSAGES} WHERE thread_id = $1 AND message_id = $2) THEN 'waits-already' END AS before`,
      values: [threadId, messageId, sentRowId(buildLegacyMirrorTurnId(threadId, messageId))],
    },
  ]);
  return (found?.rows[0]?.before as "waits-already" | "sent-already" | null | undefined) ?? null;
}

/** What the server looks at when it decides whether something is sent. */
export type Lane = Omit<State, "sent" | "removed"> & {
  /** The answer that the page saw running. `awaited`: its row can still come. `missing`: it
   *  should be there by now, so that question got no answer. */
  behind: "none" | "began" | "awaited" | "missing";
  /** `lost`: the answer that has the place has no server any more. */
  place: "free" | "taken" | "lost";
  /** A person stopped one of the answers that count, also when it has not ended yet. */
  stopped: boolean;
  /** One of the answers that count and that kept their place ended with an error. */
  failed: boolean;
  /** An assistant from outside was asked and still has time to reply. */
  outside: boolean;
  /** Every answer as it is now, in one word: it is another one after each change. */
  answers: string | null;
  /** The cards that hold nothing, because they were open before (`waiting-cards.ts`). */
  knownCards: string[];
  /** The card that held them in the last whole look. Null: it needs a whole look, because
   *  the lane or the conversation has changed since, or because it was long ago. */
  heldBy: string | null;
  /** All that is written in the conversation, in one word. */
  rows: string | null;
  /** The newest answer, whatever became of it, and the last question that has one. */
  newestAnswer: string | null;
  lastQuestion: string | null;
};

/** The whole state of a lane in one look. Null: nothing has ever waited there, or the
 *  conversation is gone. */
export async function readLane(lane: WaitingLane): Promise<Lane | null> {
  const [found] = await run([
    readState(lane, "", `
      CASE WHEN l.behind IS NULL THEN 'none' WHEN ${behindBegan("l.behind")} THEN 'began'
           WHEN l.look_after > clock_timestamp() THEN 'awaited' ELSE 'missing' END AS behind,
      COALESCE((SELECT CASE WHEN a.lease_expires_at < clock_timestamp() THEN 'lost' ELSE 'taken' END FROM ${TURNS} a
                 WHERE a.thread_id = l.thread_id AND a.answer_slot = l.place AND a.status = 'running'), 'free') AS place,
      EXISTS (SELECT 1 FROM ${TURNS} a WHERE ${counts("a")}
                 AND (a.stop_reason = 'late' OR a.stop_requested_at IS NOT NULL AND a.stop_reason IS NULL)) AS stopped,
      EXISTS (SELECT 1 FROM ${TURNS} a WHERE ${counts("a")} AND a.answer_slot = l.place AND a.status = 'error') AS failed,
      EXISTS (SELECT 1 FROM ${TURNS} asked
               WHERE asked.thread_id = l.thread_id AND asked.run_id IS NULL AND asked.superseded_at IS NULL
                 AND asked.created_at BETWEEN now() - ${OUTSIDE_MS} * interval '1 millisecond'
                                          AND now() + ${CLOCK_AHEAD_MS} * interval '1 millisecond'
                 AND asked.content @? '$.mentionState.* ? (@ == "pending")'
                 AND NOT EXISTS (SELECT 1 FROM ${TURNS} a WHERE a.thread_id = asked.thread_id
                                    AND a.prompt_message_id = asked.content->>'id')) AS outside,
      ${answersMark("l.thread_id")} AS answers, ${rowsMark("l.thread_id")} AS rows,
      CASE WHEN l.held_by->>'version' = l.version::text AND (l.held_by->>'until')::timestamptz > clock_timestamp()
             AND l.held_by->>'rows' = ${rowsMark("l.thread_id")} THEN l.held_by->>'card' END AS "heldBy",
      COALESCE(l.known_cards, '[]'::jsonb) AS "knownCards",
      (SELECT a.id FROM ${TURNS} a WHERE a.thread_id = l.thread_id AND a.run_id IS NOT NULL
        ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS "newestAnswer",
      (SELECT a.prompt_message_id FROM ${TURNS} a
        WHERE a.thread_id = l.thread_id AND a.run_id IS NOT NULL AND a.prompt_message_id IS NOT NULL AND a.superseded_at IS NULL
        ORDER BY a.created_at DESC, a.id DESC LIMIT 1) AS "lastQuestion",`),
  ]);
  return (found?.rows[0] as Lane | undefined) ?? null;
}

/** The head of every change: `lane` has a row only when the version is still $3. The
 *  parameters $1 to $3 are the lane's; the parts of a change begin with $4. */
const changedLane = (set?: string, version = "version + 1") => `WITH conversation AS (SELECT id FROM ${THREADS} WHERE id = $1 FOR KEY SHARE),
  lane AS (UPDATE ${LANES} l SET version = ${version}${set ? `, ${set}` : ""} FROM conversation
  WHERE l.thread_id = conversation.id AND l.place = $2 AND l.version = $3::bigint RETURNING l.thread_id, l.place)`;

/** What a change does with the state that it finds: an answer without a write, or the
 *  parts of its statement and the answer after it. `set` changes the lane, too. */
type Decision<Answer> = { answer: Answer; write?: { set?: string; parts: string; values: unknown[] } };

/** Decide and write until nobody was faster. Null: the lane, or its conversation, is gone. */
async function change<Answer>(
  lane: WaitingLane,
  before: { text: string; values: unknown[] }[],
  messageId: string,
  decide: (state: State) => Decision<Answer>,
): Promise<Answer | null> {
  ensurePostgresSchema();
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    if (tries > 0) await delay(Math.random() * 20);
    const state = (await run([...before, readState(lane, messageId)])).at(-1)?.rows[0] as State | undefined;
    if (!state) return null;
    const { answer, write } = decide(state);
    if (!write) return answer;
    const [written] = await run([
      {
        text: `${changedLane(write.set)}, ${write.parts} SELECT count(*)::int AS changed FROM lane`,
        values: [lane.threadId, lane.place, state.version, ...write.values],
      },
    ]);
    if (written?.rows[0]?.changed === 1) return answer;
  }
  throw new Error(`the waiting messages of ${lane.threadId} could not be changed: too many tries`);
}

const pinOf = (lane: WaitingLane, messageId: string) => JSON.stringify([lane.threadId, messageId]);

export type AddedMessage =
  | "added"
  /** A page may send the same message twice: it is stored once, as it came first. */
  | "waits-already"
  | "sent-already"
  | "too-many"
  /** The conversation was deleted, or was never stored. */
  | "gone";

/** What a new message changes in its lane; $12 is `behind`, $13 the cards that were open
 *  before it. Who writes one goes on, so no answer from before `behind` holds anything any more;
 *  without `behind` none that has ended, that a person has stopped, or whose server is gone. An
 *  answer that still counts holds them again at the next look. One that was passed once never
 *  holds anything again. When a stop or an error held them, the person has seen the cards and
 *  goes on, too, also when no look has stored that yet. `alone`: nobody else waits that can be
 *  sent. */
const laneOf = (first: boolean, alone: boolean): string => `
  behind = $12::text, look_after = CASE WHEN $12::text IS NULL OR ${behindBegan("$12::text")} THEN NULL
    ${first ? "" : "WHEN l.behind = $12::text THEN l.look_after"} ELSE clock_timestamp() + ${BEHIND_MS} * interval '1 millisecond' END,
  ${first ? "hold = NULL, send_next = NULL" : "hold = NULLIF(NULLIF(NULLIF(hold, 'stopped'), 'error'), 'unanswered')"},
  known_cards = CASE WHEN ${alone} OR l.hold IN ('stopped', 'error', 'unanswered') OR (l.hold IS NULL AND $12::text IS NULL)
    THEN COALESCE($13::jsonb, l.known_cards) ELSE l.known_cards END,
  passed_turn_id = COALESCE((SELECT a.id FROM ${TURNS} a
    WHERE ${counts("a")} AND (a.status <> 'running' OR a.stop_requested_at IS NOT NULL
        OR a.lease_expires_at < clock_timestamp() OR $12::text IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM ${TURNS} seen WHERE seen.thread_id = l.thread_id AND seen.message_id = $12::text
                         AND seen.run_id IS NOT NULL AND NOT ${after("seen", "a")})
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1), l.passed_turn_id)`;

/** Store a message as the last one that waits, and pin its files. It is always the
 *  message of a person, whatever its content says. */
export async function addWaitingMessage(
  input: WaitingLane & Omit<WaitingMessage, "editingBy" | "beingEdited" | "refused"> & {
    /** The message that shows the answer that the page saw running. The new message shares the
     *  fate of that answer. Null: the page saw none, so the person goes on. */
    behind: string | null;
    /** The cards that were open before that answer began (`cardsFromBefore`). Null: one is open
     *  for those that wait. It goes on holding them, and holds this message too. */
    knownCards: readonly string[] | null;
  },
): Promise<AddedMessage> {
  const content = { ...input.content, id: input.id, role: "user" };
  const files = extractAttachmentRefsFromThreadPayload({ id: input.threadId, messages: [content] });
  const makeLane = {
    text: `INSERT INTO ${LANES} (thread_id, place) SELECT id, $2 FROM ${THREADS} WHERE id = $1 FOR KEY SHARE
           ON CONFLICT DO NOTHING`,
    values: [input.threadId, input.place],
  };
  const added = await change<AddedMessage>(input, [makeLane], input.id, ({ messages, sent, removed }) => {
    if (sent || removed) return { answer: "sent-already" };
    if (messages.some((message) => message.id === input.id)) return { answer: "waits-already" };
    if (messages.length >= MAX_WAITING_MESSAGES) return { answer: "too-many" };
    return {
      answer: "added",
      write: {
        set: laneOf(messages.length === 0, messages.every((message) => message.refused)),
        // Files belong to an organization, so a message without one has none to pin. A
        // file that was deleted meanwhile gets no pin, as in the save of a page.
        parts: `added AS (
            INSERT INTO ${MESSAGES}
              (thread_id, place, message_id, position, content, asked_by_user_id, asked_in_org_id, assistant)
            SELECT thread_id, place, $4,
                   (SELECT COALESCE(max(position), 0) + 1 FROM ${MESSAGES} WHERE thread_id = $1 AND place = $2),
                   $5::jsonb, $6, $7, $8 FROM lane),
          taken_out AS (DELETE FROM ${TURNS} copy USING lane WHERE copy.id = $11),
          pinned AS (
            INSERT INTO ${PINS}
              (id, org_id, artifact_id, representation_revision_id, digest, mime, origin_kind,
               referrer_kind, referrer_id, metadata, created_by)
            SELECT file.id, $7, file."artifactId", file."representationRevisionId", file.digest, file.mime, file."originKind",
                   'chat_waiting_message', $9, jsonb_build_object('threadId', lane.thread_id), $6
              FROM lane, jsonb_to_recordset($10::jsonb)
                AS file(id text, "artifactId" text, "representationRevisionId" text, digest text, mime text, "originKind" text)
             WHERE EXISTS (SELECT 1 FROM ${table("representation")} rep
                             JOIN ${table("resource")} res ON res.id = rep.resource_id AND res.org_id = rep.org_id
                            WHERE rep.org_id = $7 AND rep.artifact_id = file."artifactId"
                              AND rep.id = file."representationRevisionId")
            ON CONFLICT DO NOTHING)`,
        values: [
          input.id, JSON.stringify(content, storable), input.askedByUserId, input.askedInOrgId, input.assistant,
          pinOf(input, input.id), JSON.stringify(files.map((file) => ({ id: randomUUID(), ...file }))),
          buildLegacyMirrorTurnId(input.threadId, input.id), input.behind, input.knownCards && JSON.stringify(input.knownCards),
        ],
      },
    };
  });
  return added ?? "gone";
}

export type WaitingChange =
  /** The page changes the message from now on: nothing is sent by itself meanwhile. */
  | { kind: "edit" }
  /** The page still does. Only when no other page took the change over since: a page that
   *  slept has the text from before, and must not write it over the new one. */
  | { kind: "renew" }
  /** The person left the change without saving. */
  | { kind: "leave" }
  /** Only the text changes. The message is now the word of the person who saved it.
   *  Needs an `edit` of the same page, which no other page took over since. */
  | { kind: "save"; text: string; userId: string; orgId: string | null }
  | { kind: "delete" }
  /** The person wants this one next, alone, whatever holds the others. The caller tells the
   *  running answer to stop. */
  | { kind: "send-now" };

export type ChangedMessage =
  | "done"
  /** Another page changes the message now. For "send-now": any page. */
  | "being-edited"
  /** It was sent, or it is the next one ("send-now") and only a delete is still possible. */
  | "already-sent"
  /** The time of this page was over and another page changed the message since. The text of
   *  that one stays, and this page shows its own to the person. */
  | "edit-lost"
  /** The word of another person would belong to no organization, so it could never be sent. */
  | "no-organization"
  /** It does not wait: it was deleted, or the conversation is gone. */
  | "not-waiting";

/** Change a message that waits. Its place in the order stays. */
export async function changeWaitingMessage(
  input: WaitingLane & { id: string; page: string; change: WaitingChange },
): Promise<ChangedMessage> {
  const own = `m.thread_id = lane.thread_id AND m.place = lane.place AND m.message_id = $4`;
  const wanted = input.change;
  const changed = await change<ChangedMessage>(input, [], input.id, ({ messages, sendNext, sent }) => {
    const message = messages.find((one) => one.id === input.id);
    if (!message) return { answer: sent ? "already-sent" : "not-waiting" };
    const mine = message.editingBy === input.page;
    if (message.beingEdited && (!mine || wanted.kind === "send-now")) return { answer: "being-edited" };
    const next = sendNext === message.id;
    if (next && (wanted.kind === "edit" || wanted.kind === "renew" || wanted.kind === "save")) return { answer: "already-sent" };
    const update = (set: string, ...values: unknown[]) => ({
      answer: "done" as const,
      write: { parts: `changed AS (UPDATE ${MESSAGES} m SET ${set} FROM lane WHERE ${own})`, values: [input.id, ...values] },
    });
    switch (wanted.kind) {
      case "edit":
      case "renew":
        if (wanted.kind === "renew" && !mine) return { answer: "edit-lost" };
        return update(
          "editing_by = $5, editing_until = clock_timestamp() + $6::int * interval '1 millisecond'", input.page, EDIT_LEASE_MS,
        );
      case "leave":
        return mine ? update("editing_by = NULL, editing_until = NULL") : { answer: "done" };
      case "save":
        // The page did not hear the reply and saves again. Its words stand there already.
        if (!mine && message.askedByUserId === wanted.userId && message.content.content === storable("", wanted.text)) return { answer: "done" };
        if (!mine) return { answer: "edit-lost" };
        if (!wanted.orgId && message.askedByUserId !== wanted.userId) return { answer: "no-organization" };
        // The files stay readable for the one who attached them, so a person who
        // changes an own message keeps the organization in which it was written.
        return update(
          `content = jsonb_set(m.content, '{content}', $5::jsonb), editing_by = NULL, editing_until = NULL, refused_at = NULL, updated_at = now(),
           asked_in_org_id = CASE WHEN m.asked_by_user_id = $6 THEN m.asked_in_org_id ELSE $7 END, asked_by_user_id = $6`,
          JSON.stringify(wanted.text, storable), wanted.userId, wanted.orgId,
        );
      case "send-now": {
        const { answer, write } = update("refused_at = NULL, editing_by = NULL, editing_until = NULL");
        return next ? { answer } : { answer, write: { ...write, set: "send_next = $4" } };
      }
      case "delete":
        // As with a sent message that is removed: a row without its words stays, so that neither
        // an old copy of a page nor a request that comes late brings the message back.
        return {
          answer: "done",
          write: {
            parts: `changed AS (DELETE FROM ${MESSAGES} m USING lane WHERE ${own}),
              taken_out AS (DELETE FROM ${TURNS} copy USING lane WHERE copy.id = $6),
              remembered AS (
                INSERT INTO ${TURNS} (id, thread_id, role, status, superseded_at)
                SELECT $7, thread_id, 'user', 'completed', now() FROM lane ON CONFLICT DO NOTHING),
              unpinned AS (DELETE FROM ${PINS} p USING lane WHERE p.referrer_kind = 'chat_waiting_message' AND p.referrer_id = $5)`,
            values: [
              input.id, pinOf(input, input.id), buildLegacyMirrorTurnId(input.threadId, input.id),
              sentRowId(buildLegacyMirrorTurnId(input.threadId, input.id)),
            ],
          },
        };
    }
  });
  return changed ?? "not-waiting";
}

/** Say why nothing is sent by itself, or that nothing holds the messages any more. A stop and
 *  an error also take back "Send now": the person sees it and decides again. A card is looked
 *  at again, and as long as it holds them nothing changes for anybody, so the version stays.
 *  `found`: the card of a whole look, and the rows of the conversation before that look. It
 *  is a new version, so that an older look cannot put its card there.
 *  False: somebody changed the lane since it was read. */
export async function holdLane(
  lane: WaitingLane, version: string, hold: LaneHold | null, found?: { card: string; rows: string | null },
): Promise<boolean> {
  const next = hold === "card" && !found ? "version + (hold IS DISTINCT FROM $4)::int" : "version + 1";
  const set = hold === "card"
    ? `hold = $4, ${found ? `held_by = jsonb_build_object('card', $5::text, 'rows', $6::text, 'version', (${next})::text,
         'until', clock_timestamp() + ${CARD_KNOWN_MS} * interval '1 millisecond'),` : ""}
       held_at = CASE WHEN hold = $4 THEN held_at ELSE clock_timestamp() END,
       look_after = CASE WHEN hold = $4 AND held_at < clock_timestamp() - ${CARD_SOON_MS} * interval '1 millisecond'
                         THEN clock_timestamp() + ${CARD_LATER_MS} * interval '1 millisecond' END`
    : "hold = $4, send_next = CASE WHEN $4 IN ('error', 'stopped') THEN NULL ELSE send_next END";
  const [held] = await run([
    {
      text: `${changedLane(set, next)} SELECT count(*)::int AS changed FROM lane`,
      values: [lane.threadId, lane.place, version, hold, ...(found ? [found.card, found.rows] : [])],
    },
  ]);
  return held?.rows[0]?.changed === 1;
}

/**
 * A person pressed "Stop" for an answer, named by its run or by the message that shows it.
 * What waits stays for the person, ALSO WHEN THE ANSWER HAD JUST ENDED: then its row learns of
 * the stop here, for a message that was written before and comes only now. Only the last
 * answer that had the place counts, and only when nothing was sent after it: an answer that
 * already runs has a "Stop" of its own.
 *
 * The hold also takes a "Send now" back, WHICHEVER OF THE TWO WAS CLICKED FIRST: a request
 * does not say when its click was, so a "Stop" that is asked again looks like a new one.
 */
export async function holdAfterStop(input: { threadId: string; answer: string }): Promise<void> {
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    const [found] = await run([
      {
        text: `WITH ended AS (
                 UPDATE ${TURNS} a SET stop_reason = 'late'
                  WHERE a.thread_id = $1 AND (a.run_id = $2 OR a.message_id = $2) AND a.answer_slot IS NOT NULL
                    AND a.status <> 'running' AND (a.stop_requested_at IS NULL OR a.stop_reason = 'unseen')
                    AND a.stop_reason IS DISTINCT FROM 'late'
                    AND NOT EXISTS (SELECT 1 FROM ${TURNS} later
                                     WHERE later.thread_id = a.thread_id AND later.answer_slot = a.answer_slot AND ${after("later", "a")}))
               SELECT l.place, l.version::text AS version FROM ${LANES} l
                WHERE l.thread_id = $1 AND ${waitsIn()}
                  AND EXISTS (SELECT 1 FROM ${TURNS} a
                               WHERE ${counts("a")} AND (a.run_id = $2 OR a.message_id = $2)
                                 AND NOT EXISTS (SELECT 1 FROM ${TURNS} later
                                                  WHERE later.thread_id = l.thread_id AND later.answer_slot = l.place AND ${after("later", "a")}))`,
        values: [input.threadId, input.answer],
      },
    ]);
    const lanes = (found?.rows ?? []) as { place: string; version: string }[];
    const held = await Promise.all(lanes.map(({ place, version }) => holdLane({ threadId: input.threadId, place }, version, "stopped")));
    if (held.every(Boolean)) return;
  }
  throw new Error(`the messages of ${input.threadId} could not be held after a stop: too many tries`);
}

/** These messages cannot be sent, because the person who wrote them has no right any more.
 *  The others go on. "Send now" of one of them is over. False: as in {@link holdLane}. */
export async function refuseWaitingMessages(lane: WaitingLane, version: string, messageIds: readonly string[]): Promise<boolean> {
  const [refused] = await run([
    {
      text: `${changedLane("send_next = NULL")},
        refused AS (UPDATE ${MESSAGES} m SET refused_at = now() FROM lane
                     WHERE m.thread_id = lane.thread_id AND m.place = lane.place AND m.message_id = ANY($4::text[]))
        SELECT count(*)::int AS changed FROM lane`,
      values: [lane.threadId, lane.place, version, messageIds],
    },
  ]);
  return refused?.rows[0]?.changed === 1;
}

const waitsIn = (more = "") =>
  `EXISTS (SELECT 1 FROM ${MESSAGES} m WHERE m.thread_id = l.thread_id AND m.place = l.place AND m.refused_at IS NULL${more})`;

/** The lanes in which something may be sent now. The timer asks for them: a server can
 *  die, a page can be closed in the middle of a change, a card can be answered. Nothing holds
 *  them that only a person can end, and no answer that lives has the place. */
export async function lanesToLookAt(): Promise<WaitingLane[]> {
  ensurePostgresSchema();
  const [found] = await run([
    {
      text: `SELECT l.thread_id AS "threadId", l.place
               FROM (SELECT DISTINCT thread_id, place FROM ${MESSAGES} WHERE refused_at IS NULL) waits
               JOIN ${LANES} l USING (thread_id, place)
              WHERE (l.look_after IS NULL OR l.look_after <= clock_timestamp())
                AND CASE WHEN l.hold = 'unanswered' AND ${behindBegan("l.behind")} THEN true
                         WHEN COALESCE(l.hold, 'card') = 'card' OR ${waitsIn(" AND m.message_id = l.send_next")}
                           THEN NOT EXISTS (SELECT 1 FROM ${TURNS} a WHERE a.thread_id = l.thread_id AND a.answer_slot = l.place
                                               AND a.status = 'running' AND a.lease_expires_at >= clock_timestamp())
                         ELSE false END
              ORDER BY random() LIMIT ${LANES_IN_A_ROUND}`,
      values: [],
    },
  ]);
  return (found?.rows ?? []) as WaitingLane[];
}

/** The lanes in the conversation of an answer in which something waits. */
export async function lanesOfAnswer(runId: string): Promise<WaitingLane[]> {
  const [found] = await run([
    {
      text: `SELECT l.thread_id AS "threadId", l.place FROM ${TURNS} a JOIN ${LANES} l ON l.thread_id = a.thread_id
              WHERE a.run_id = $1 AND ${waitsIn()}`,
      values: [runId],
    },
  ]);
  return (found?.rows ?? []) as WaitingLane[];
}
