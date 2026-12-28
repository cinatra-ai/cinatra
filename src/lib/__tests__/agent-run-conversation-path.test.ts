// WHICH CONVERSATION IS THIS AGENT RUN PLAYING OUT IN (cinatra#2729).
//
// The "needs your input" notification returns the reader to the conversation
// carrying the run card, so the notifier has to resolve a run id to a `/chat`
// path. `agent_runs` has no conversation column and this lookup does not add
// one: it reads the link the chat already persists — the run card's own part
// inside the turn's content.
//
// The postgres sync leaves are mocked, so this exercises the exact query the
// resolver assembles and the path it builds, without a database. The path is
// pinned against the CHAT CODEC's own builder, so the two can never drift.
// red-first-expect: Cannot find module '/src/lib/agent-run-conversation-path'
import { beforeEach, describe, expect, it, vi } from "vitest";

const runPostgresQueriesSync = vi.fn();

vi.mock("@/lib/postgres-sync", () => ({
  runPostgresQueriesSync: (...a: unknown[]) => runPostgresQueriesSync(...a),
}));
vi.mock("@/lib/chat-route-resolver", () => ({ chatThreadOpenedFor: vi.fn() }));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "app_test",
}));
vi.mock("@/lib/postgres-schema-init", () => ({
  ensurePostgresSchema: () => undefined,
}));

import { buildChatPath } from "@cinatra-ai/chat/chat-path-codec";
import { findChatConversationPathForAgentRun } from "../agent-run-conversation-path";

const RUN_ID = "85bd2267-3f9a-4f0d-a1da-bb3a54f1a50d";
const THREAD_ID = "cc862657-cbad-4aa9-b815-36eb839510da";
// AMENDED BY cinatra#2930 (lifecycle-b W3). The lookup is one query serving two
// readers now — this path, and the run outbox's read of the TURN it injects the
// moment's card into — so the row carries the turn's own columns and the
// thread's id is aliased. A card injected into one turn and a notification
// pointing at another would be the same defect wearing two hats, which is why
// the two answers come out of one row rather than two queries.
const TURN_ID = "3f0a1f5e-7b3c-4a51-9a2e-1e5f5cbb90aa";

// The lookup answers null for a failure too, so a test of "no conversation" says
// how each of its two reads ended: the turn that names the run, then the chats of
// the person who confirmed it on a schedule card.
const readsEnded = () => runPostgresQueriesSync.mock.results.map((read) => read.type);
const queryOf = (read: number) =>
  (runPostgresQueriesSync.mock.calls[read]![0] as { queries: Array<{ text: string; values: unknown[] }> }).queries[0]!;

function rowsOnce(rows: Array<Record<string, unknown>>) {
  runPostgresQueriesSync.mockReturnValueOnce([{ rows }]);
}

beforeEach(() => {
  runPostgresQueriesSync.mockReset();
});

describe("findChatConversationPathForAgentRun", () => {
  it("asks for the turn whose persisted parts carry THIS agent run", async () => {
    rowsOnce([]);
    rowsOnce([]);

    await findChatConversationPathForAgentRun(RUN_ID);

    expect(readsEnded()).toEqual(["return", "return"]);
    const call = { queries: [queryOf(0)] };
    expect(call.queries[0]!.text).toContain("assistant_turns");
    expect(call.queries[0]!.text).toContain("assistant_threads");
    expect(call.queries[0]!.text).toContain("@>");
    // A turn the user replaced by an edit is not in the transcript any more.
    expect(call.queries[0]!.text).toContain("tt.superseded_at IS NULL");
    expect(JSON.parse(String(call.queries[0]!.values[0]))).toEqual({
      parts: [{ name: "agent_run", runId: RUN_ID }],
    });
  });

  it("builds the bound container's path, exactly as the chat codec does", async () => {
    rowsOnce([
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: "@cinatra-ai/cinatra-assistant",
        instance_id: null,
        title_slug: "draft-a-blog-post",
      },
    ]);

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "cinatra-ai",
        slug: "cinatra-assistant",
        titleSlug: "draft-a-blog-post",
      }),
    );
    expect(readsEnded()).toEqual(["return"]);
  });

  it("keeps the site instance for an instance-scoped thread", async () => {
    rowsOnce([
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: "@acme/site-assistant",
        instance_id: "site-3",
        title_slug: "weekly-sync",
      },
    ]);

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "acme",
        slug: "site-assistant",
        instance: "site-3",
        titleSlug: "weekly-sync",
      }),
    );
    expect(readsEnded()).toEqual(["return"]);
  });

  it("addresses a thread by its id before a title slug is minted", async () => {
    rowsOnce([
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: "@cinatra-ai/cinatra-assistant",
        instance_id: null,
        title_slug: null,
      },
    ]);

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "cinatra-ai",
        slug: "cinatra-assistant",
        titleSlug: THREAD_ID,
      }),
    );
    expect(readsEnded()).toEqual(["return"]);
  });

  it("puts an UNBOUND thread in the implicit-default container", async () => {
    rowsOnce([
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: null,
        instance_id: null,
        title_slug: "draft-a-blog-post",
      },
    ]);

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "cinatra-ai",
        slug: "cinatra-assistant",
        titleSlug: "draft-a-blog-post",
      }),
    );
    expect(readsEnded()).toEqual(["return"]);
  });

  it("returns null when no conversation carries the run", async () => {
    rowsOnce([]);
    rowsOnce([]);

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBeNull();
    expect(readsEnded()).toEqual(["return", "return"]);
    expect(queryOf(1).text).toContain("trigger_schedule_proposal_consumes");
    expect(queryOf(1).values[0]).toBe(RUN_ID);
  });

  it("returns null for an empty run id, without asking the store", async () => {
    expect(await findChatConversationPathForAgentRun("  ")).toBeNull();
    expect(runPostgresQueriesSync).not.toHaveBeenCalled();
  });

  // Meant: a failure is no conversation, so the caller keeps the run link.
  it.each([
    ["first", ["throw", "return"]],
    ["second", ["return", "throw"]],
  ])("returns null when the store cannot answer the %s read", async (_name, ends) => {
    for (const end of ends) {
      if (end === "return") rowsOnce([]);
      else runPostgresQueriesSync.mockImplementationOnce(() => { throw new Error("db down"); });
    }

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBeNull();
    expect(readsEnded()).toEqual(ends);
  });
});
