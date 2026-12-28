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
 * WHO MAY DO IT is the question of the caller: nothing here checks a person. Nothing
 * here sends a message either.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { extractAttachmentRefsFromThreadPayload } from "@/lib/artifacts/artifact-refs-store";
import { storable } from "@/lib/assistant-answer-store";
import { buildLegacyMirrorTurnId } from "@/lib/project-inheritance";
import { runPostgresQueriesAsync } from "@/lib/postgres-async";
import { getPostgresConnectionString, postgresSchema } from "@/lib/postgres-config";
import { ensurePostgresSchema } from "@/lib/postgres-schema-init";

/** So many messages can wait in one place of a conversation. */
export const MAX_WAITING_MESSAGES = 50;
/** How long a page holds a message that it changes. It renews this while the person
 *  types; a page that was closed lets it run out, and the old text counts. */
export const EDIT_LEASE_MS = 120_000;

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

type State = { version: string; messages: WaitingMessage[] };

const run = (queries: { text: string; values: unknown[] }[]) =>
  runPostgresQueriesAsync({ connectionString: getPostgresConnectionString(), queries });

const readState = ({ threadId, place }: WaitingLane) => ({
  text: `SELECT l.version::text AS version,
                (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                          'id', m.message_id, 'content', m.content, 'askedByUserId', m.asked_by_user_id,
                          'askedInOrgId', m.asked_in_org_id, 'assistant', m.assistant,
                          'editingBy', m.editing_by, 'beingEdited', COALESCE(m.editing_until > clock_timestamp(), false),
                          'refused', m.refused_at IS NOT NULL)
                        ORDER BY m.position), '[]'::jsonb)
                   FROM ${MESSAGES} m WHERE m.thread_id = l.thread_id AND m.place = l.place) AS messages
           FROM ${LANES} l WHERE l.thread_id = $1 AND l.place = $2`,
  values: [threadId, place],
});

/** The messages that wait, in their order. Empty also when the conversation is gone. */
export async function readWaitingMessages(lane: WaitingLane): Promise<WaitingMessage[]> {
  ensurePostgresSchema();
  const [found] = await run([readState(lane)]);
  return (found?.rows[0] as State | undefined)?.messages ?? [];
}

/** The head of every change: `lane` has a row only when the version is still $3. The
 *  parameters $1 to $3 are the lane's; the parts of a change begin with $4. */
const CHANGED_LANE = `WITH conversation AS (SELECT id FROM ${THREADS} WHERE id = $1 FOR KEY SHARE),
  lane AS (UPDATE ${LANES} l SET version = version + 1 FROM conversation
  WHERE l.thread_id = conversation.id AND l.place = $2 AND l.version = $3::bigint RETURNING l.thread_id, l.place)`;

/** What a change does with the state that it finds: an answer without a write, or the
 *  parts of its statement and the answer after it. */
type Decision<Answer> = { answer: Answer; write?: { parts: string; values: unknown[] } };

/** Decide and write until nobody was faster. Null: the lane, or its conversation, is gone. */
async function change<Answer>(
  lane: WaitingLane,
  before: { text: string; values: unknown[] }[],
  decide: (messages: WaitingMessage[]) => Decision<Answer>,
): Promise<Answer | null> {
  ensurePostgresSchema();
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    if (tries > 0) await delay(Math.random() * 20);
    const state = (await run([...before, readState(lane)])).at(-1)?.rows[0] as State | undefined;
    if (!state) return null;
    const { answer, write } = decide(state.messages);
    if (!write) return answer;
    const [written] = await run([
      {
        text: `${CHANGED_LANE}, ${write.parts} SELECT count(*)::int AS changed FROM lane`,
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
  | "too-many"
  /** The conversation was deleted, or was never stored. */
  | "gone";

/** Store a message as the last one that waits, and pin its files. */
export async function addWaitingMessage(
  input: WaitingLane & Omit<WaitingMessage, "editingBy" | "beingEdited" | "refused">,
): Promise<AddedMessage> {
  const files = extractAttachmentRefsFromThreadPayload({ id: input.threadId, messages: [input.content] });
  const makeLane = {
    text: `INSERT INTO ${LANES} (thread_id, place) SELECT id, $2 FROM ${THREADS} WHERE id = $1 FOR KEY SHARE
           ON CONFLICT DO NOTHING`,
    values: [input.threadId, input.place],
  };
  const added = await change<AddedMessage>(input, [makeLane], (messages) => {
    if (messages.some((message) => message.id === input.id)) return { answer: "waits-already" };
    if (messages.length >= MAX_WAITING_MESSAGES) return { answer: "too-many" };
    return {
      answer: "added",
      write: {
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
          input.id, JSON.stringify(input.content, storable), input.askedByUserId, input.askedInOrgId, input.assistant,
          pinOf(input, input.id), JSON.stringify(files.map((file) => ({ id: randomUUID(), ...file }))),
          buildLegacyMirrorTurnId(input.threadId, input.id),
        ],
      },
    };
  });
  return added ?? "gone";
}

export type WaitingChange =
  /** The page changes the message, or still does: nothing is sent by itself meanwhile. */
  | { kind: "edit" }
  /** The person left the change without saving. */
  | { kind: "leave" }
  /** Only the text changes. The message is now the word of the person who saved it.
   *  Needs an `edit` of the same page, which no other page took over since. */
  | { kind: "save"; text: string; userId: string; orgId: string | null }
  | { kind: "delete" };

export type ChangedMessage =
  | "done"
  /** Another page changes the message now. */
  | "being-edited"
  /** The time of this page was over and another page changed the message since. Its
   *  text stays, and the page shows its own to the person. */
  | "edit-lost"
  /** It does not wait: it was sent or deleted, or the conversation is gone. */
  | "not-waiting";

/** Change a message that waits. Its place in the order stays. */
export async function changeWaitingMessage(
  input: WaitingLane & { id: string; page: string; change: WaitingChange },
): Promise<ChangedMessage> {
  const own = `m.thread_id = lane.thread_id AND m.place = lane.place AND m.message_id = $4`;
  const wanted = input.change;
  const changed = await change<ChangedMessage>(input, [], (messages) => {
    const message = messages.find((one) => one.id === input.id);
    if (!message) return { answer: "not-waiting" };
    const mine = message.editingBy === input.page;
    if (message.beingEdited && !mine) return { answer: "being-edited" };
    const update = (set: string, ...values: unknown[]) => ({
      answer: "done" as const,
      write: { parts: `changed AS (UPDATE ${MESSAGES} m SET ${set} FROM lane WHERE ${own})`, values: [input.id, ...values] },
    });
    switch (wanted.kind) {
      case "edit":
        return update(
          "editing_by = $5, editing_until = clock_timestamp() + $6::int * interval '1 millisecond'", input.page, EDIT_LEASE_MS,
        );
      case "leave":
        return mine ? update("editing_by = NULL, editing_until = NULL") : { answer: "done" };
      case "save":
        if (!mine) return { answer: "edit-lost" };
        // The files stay readable for the one who attached them, so a person who
        // changes an own message keeps the organization in which it was written.
        return update(
          `content = jsonb_set(m.content, '{content}', $5::jsonb), editing_by = NULL, editing_until = NULL, refused_at = NULL, updated_at = now(),
           asked_in_org_id = CASE WHEN m.asked_by_user_id = $6 THEN m.asked_in_org_id ELSE $7 END, asked_by_user_id = $6`,
          JSON.stringify(wanted.text, storable), wanted.userId, wanted.orgId,
        );
      case "delete":
        return {
          answer: "done",
          write: {
            parts: `changed AS (DELETE FROM ${MESSAGES} m USING lane WHERE ${own}),
              taken_out AS (DELETE FROM ${TURNS} copy USING lane WHERE copy.id = $6),
              unpinned AS (DELETE FROM ${PINS} p USING lane WHERE p.referrer_kind = 'chat_waiting_message' AND p.referrer_id = $5)`,
            values: [input.id, pinOf(input, input.id), buildLegacyMirrorTurnId(input.threadId, input.id)],
          },
        };
    }
  });
  return changed ?? "not-waiting";
}
