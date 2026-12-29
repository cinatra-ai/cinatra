// A save of the page and the answer of an outside assistant (cinatra#7877), on a
// real Postgres. The assistant answers while the page writes a reply, so the copy
// that the page saves afterwards lacks the answer.
//
//   SUPABASE_DB_URL='<your scratch-database DSN>' pnpm test:outside-answer-save
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

import { assistantThreadSchemaQueries } from "@/lib/assistant-thread-schema";

const CONNECTION = process.env.SUPABASE_DB_URL ?? "";
const RUN = process.env.CINATRA_DB_INTEGRATION_TESTS === "1" && CONNECTION.length > 0;
const SCHEMA = `t7877_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;

type Message = { id: string; role: string; content: string } & Record<string, unknown>;
type Thread = { id: string; messages: Message[] } & Record<string, unknown>;

let admin: Client;
let store: typeof import("@/lib/assistant-thread-store");
let inheritance: typeof import("@/lib/project-inheritance");

beforeAll(async () => {
  if (!RUN) return;
  admin = new Client({ connectionString: CONNECTION, connectionTimeoutMillis: 5_000 });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${SCHEMA}"`);
  for (const q of assistantThreadSchemaQueries(SCHEMA)) await admin.query(q.text);
  // The store reads its schema when it is loaded.
  process.env.SUPABASE_SCHEMA = SCHEMA;
  process.env.SUPABASE_DB_URL = CONNECTION;
  (globalThis as { __cinatraPostgresSchemaInitialized?: boolean }).__cinatraPostgresSchemaInitialized = true;
  store = await import("@/lib/assistant-thread-store");
  inheritance = await import("@/lib/project-inheritance");
}, 60_000);

afterAll(async () => {
  if (!RUN || !admin) return;
  await admin.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
  await admin.end();
});

/** The statements that `upsertChatThreadInDatabase` runs. */
async function save(thread: Thread): Promise<void> {
  for (const q of inheritance.buildAssistantThreadMirrorQueries({ schemaName: SCHEMA, thread, explicitMirrorOrgId: "org" })) {
    await admin.query(q.text, q.values);
  }
}

const stored = (id: string) => store.reconstructThreadPayload(id) as Thread;
const ids = (id: string) => stored(id).messages.map((m) => m.id);
/** A rename rebuilds the stored chat and saves it. */
const rename = (id: string) => save({ ...stored(id), title: "Renamed" });

const OTHER = "outside-assistant";
const question = (state: string): Message => ({ id: "u1", role: "user", content: "what is new?", mentionState: { [OTHER]: state } });
const reply: Message = { id: "a1", role: "assistant", content: "reply of the chat's assistant" };
const answer: Message = { id: "o1", role: "assistant", content: "answer from outside", authorUserId: OTHER, answerTo: "u1" };

function chat(id: string, messages: Message[], over: Record<string, unknown> = {}): Thread {
  return { id, title: "T", ownerUserId: "u", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", messages, ...over };
}

/** The page stored the marked message, and the outside assistant answered it. */
async function answered(id: string): Promise<void> {
  await save(chat(id, [question("pending")]));
  await save({ ...stored(id), messages: [question("handled"), answer] });
}

describe.skipIf(!RUN)("a save and the answer of an outside assistant (real Postgres)", () => {
  it("keeps the answer that came during a reply, once, also after a second save and a rename", async () => {
    await answered("during");
    const copy = chat("during", [question("pending"), reply]);
    for (const step of [() => save(copy), () => save(copy), () => rename("during")]) {
      await step();
      expect(ids("during").sort()).toEqual(["a1", "o1", "u1"]);
      expect(stored("during").messages.find((m) => m.id === "u1")?.mentionState).toEqual({ [OTHER]: "handled" });
    }
  });

  it("does not store it twice when the page has read it", async () => {
    await answered("read");
    await save(chat("read", [question("handled"), answer, reply]));
    expect(ids("read")).toEqual(["u1", "o1", "a1"]);
  });

  it("removes it when an edit names it, or when its question is gone", async () => {
    await answered("named");
    await save(chat("named", [question("handled")], { removedMessageIds: ["o1"] }));
    expect(ids("named")).toEqual(["u1"]);

    await answered("gone");
    await save(chat("gone", [{ id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }));
    expect(ids("gone")).toEqual(["u2"]);
  });

  it("removes it with its question while another question for the same assistant stays", async () => {
    const earlier: Message = { ...question("handled"), id: "u0" };
    await save(chat("two", [earlier, question("handled"), answer]));
    await save(chat("two", [earlier, { id: "u2", role: "user", content: "edited" }], { removedMessageIds: ["u1"] }));
    expect(ids("two")).toEqual(["u0", "u2"]);
  });

  it("still removes a reply that the marked assistant gave in the chat itself", async () => {
    await save(chat("own", [question("pending"), { ...reply, authorUserId: OTHER }]));
    await save(chat("own", [question("pending")]));
    expect(ids("own")).toEqual(["u1"]);
  });

  it.each([null, "text", [{ [OTHER]: "handled" }]])("stores a chat whose mark is no mark: %j", async (mark) => {
    const id = `odd-${JSON.stringify(mark).length}`;
    await save(chat(id, [{ ...question("pending"), mentionState: mark }]));
    await save(chat(id, [question("handled")]));
    await save(chat(id, [{ ...question("pending"), mentionState: mark }]));
    expect(stored(id).messages[0].mentionState).toEqual({ [OTHER]: "handled" });
    await save(chat(`${id}-b`, [{ ...question("pending"), mentionState: mark }]));
    await save(chat(`${id}-b`, [{ ...question("pending"), mentionState: mark }]));
    expect(stored(`${id}-b`).messages[0].mentionState).toEqual(mark);
  });

  it("keeps a new mark, and the other marks of a message", async () => {
    await answered("marks");
    await save(chat("marks", [{ ...question("pending"), mentionState: { [OTHER]: "pending", second: "pending" } }]));
    expect(stored("marks").messages[0].mentionState).toEqual({ [OTHER]: "handled", second: "pending" });
  });

  it("still removes every other message that a save leaves out", async () => {
    await save(chat("rest", [question("pending"), reply, { ...answer, authorUserId: "assistant-of-the-chat" }]));
    await save(chat("rest", [question("pending")]));
    expect(ids("rest")).toEqual(["u1"]);
  });

  it("shows an answer with a card once when the page saves it after a rename", async () => {
    const card = { viewType: "artifact_review_gate", schemaVersion: 1, ref: "gate-ref-1" };
    const call = { id: "call-1", name: "artifact_review_gate_render" };
    await save(chat("card", [question("pending")]));
    await admin.query(
      `INSERT INTO "${SCHEMA}"."assistant_turns" (id, thread_id, run_id, role, status, content) VALUES ('turn-1', 'card', 'run-1', 'assistant', 'completed', $1::jsonb)`,
      [JSON.stringify({ format: "assistant-turn-v1", role: "assistant", content: "answer", parts: [{ type: "tool_call", ...call, serverLabel: "cinatra" }], dataParts: [card] })],
    );
    await rename("card");
    expect(ids("card")).toEqual(["u1", "turn-1"]);
    await save(chat("card", [question("pending"), { ...reply, parts: [{ kind: "tool_call", ...call, status: "completed" }], dataParts: [card] }]));
    expect(ids("card")).toEqual(["u1", "a1"]);
  });
});
