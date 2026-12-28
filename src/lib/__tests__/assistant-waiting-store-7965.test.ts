// cinatra#7965: how a change of a waiting message is decided, without a database.
// `assistant-waiting-store-7965.integration.test.ts` asks a real Postgres the rest.
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EXTERNAL_TAKEOVER_MS } from "../../../packages/chat/src/chat-routing";

const runPostgresQueriesAsync = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync }));
vi.mock("@/lib/postgres-schema-init", () => ({ ensurePostgresSchema: () => {} }));

// Loaded here, so a missing module is a failed test and not a file that does not load.
const { addWaitingMessage, changeWaitingMessage, holdAfterStop, OUTSIDE_MS } = (await import("@/lib/assistant-waiting-store")
  .catch(() => ({}))) as typeof import("@/lib/assistant-waiting-store");

const lane = { threadId: "t-1", place: "conversation" };
/** What the database says to a read of the lane, and to a write. */
const state = (version: string, messages: object[] = []) => [{ rows: [{ version, messages }], rowCount: 1 }];
const written = (changed: 0 | 1) => [{ rows: [{ changed }], rowCount: 1 }];
/** The version that each write named. */
const versions = () =>
  runPostgresQueriesAsync.mock.calls.flatMap(([{ queries }]) =>
    queries.filter((q: { text: string }) => q.text.includes("AS changed FROM lane")).map((q: { values: unknown[] }) => q.values[2]));

const add = (knownCards: string[] = []) => {
  expect(addWaitingMessage, "a message can wait").toBeTypeOf("function");
  return addWaitingMessage({
    ...lane, id: "m-1", content: { id: "m-1", content: "Hi" }, askedByUserId: "u-1", askedInOrgId: "org-1", assistant: null, behind: null,
    knownCards,
  });
};

it("the messages wait for an assistant from outside until an open page has asked Cinatra instead of it", () => {
  expect(OUTSIDE_MS, "the messages wait for it").toBeTypeOf("number");
  expect(OUTSIDE_MS).toBeGreaterThanOrEqual(EXTERNAL_TAKEOVER_MS + 5000);
});

describe("a change of the waiting messages", () => {
  beforeEach(() => runPostgresQueriesAsync.mockReset());

  it("stores the cards that the person had before the first message", async () => {
    runPostgresQueriesAsync.mockResolvedValueOnce(state("7")).mockResolvedValueOnce(written(1));
    expect(await add(["card-1"])).toBe("added");
    expect(runPostgresQueriesAsync.mock.calls.at(-1)![0].queries.at(-1).values).toContain('["card-1"]');
  });

  it("is decided again on what is there now, when somebody was faster", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(state("7"))
      .mockResolvedValueOnce(written(0))
      .mockResolvedValueOnce(state("8", [{ id: "m-1" }]));
    expect(await add()).toBe("waits-already");
    expect(versions()).toEqual(["7"]);
  });

  it("names the version that it read last", async () => {
    runPostgresQueriesAsync
      .mockResolvedValueOnce(state("7"))
      .mockResolvedValueOnce(written(0))
      .mockResolvedValueOnce(state("8"))
      .mockResolvedValueOnce(written(1));
    expect(await add()).toBe("added");
    expect(versions()).toEqual(["7", "8"]);
  });

  it("holds after a stop also when somebody was faster", async () => {
    expect(holdAfterStop, "a stop holds what waits").toBeTypeOf("function");
    const found = (version: string) => [{ rows: [{ place: lane.place, version }], rowCount: 1 }];
    runPostgresQueriesAsync
      .mockResolvedValueOnce(found("7"))
      .mockResolvedValueOnce(written(0))
      .mockResolvedValueOnce(found("8"))
      .mockResolvedValueOnce(written(1));
    await holdAfterStop({ threadId: "t-1", answer: "a-1" });
    expect(versions()).toEqual(["7", "8"]);
  });

  it("writes nothing for an answer that needs no write", async () => {
    expect(changeWaitingMessage, "a waiting message can change").toBeTypeOf("function");
    const held = { id: "m-1", editingBy: "page-b", beingEdited: true };
    for (const [messages, answer] of [[[held], "being-edited"], [[{ ...held, beingEdited: false }], "edit-lost"], [[], "not-waiting"]] as const) {
      runPostgresQueriesAsync.mockReset().mockResolvedValueOnce(state("7", [...messages]));
      const change = { kind: "save", text: "x", userId: "u-1", orgId: null } as const;
      expect(await changeWaitingMessage({ ...lane, id: "m-1", page: "page-a", change })).toBe(answer);
      expect(runPostgresQueriesAsync).toHaveBeenCalledTimes(1);
    }
  });

  it("writes nothing for a message that was sent already", async () => {
    const sent = [{ rows: [{ version: "7", messages: [], sent: true }], rowCount: 1 }];
    runPostgresQueriesAsync.mockResolvedValueOnce(sent).mockResolvedValue(written(1));
    expect(await add()).toBe("sent-already");
    runPostgresQueriesAsync.mockReset().mockResolvedValueOnce(sent);
    expect(await changeWaitingMessage({ ...lane, id: "m-1", page: "page-a", change: { kind: "send-now" } })).toBe("already-sent");
    expect(versions()).toEqual([]);
  });
});
