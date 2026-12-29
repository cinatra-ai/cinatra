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
const chatThreadOpenedFor = vi.fn();
vi.mock("@/lib/chat-route-resolver", () => ({
  chatThreadOpenedFor: (...a: unknown[]) => chatThreadOpenedFor(...a),
}));
vi.mock("@/lib/postgres-config", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "app_test",
}));
vi.mock("@/lib/postgres-schema-init", () => ({
  ensurePostgresSchema: () => undefined,
}));

import { buildChatPath, packageNameToVendorSlug } from "@cinatra-ai/chat/chat-path-codec";
import { IMPLICIT_DEFAULT_ASSISTANT_PACKAGE } from "../assistant-thread-store";

// Loaded in the test, so that each test fails by itself where the module is missing.
const findChatConversationPathForAgentRun = async (runId: string) =>
  (await import("../agent-run-conversation-path")).findChatConversationPathForAgentRun(runId);

const RUN_ID = "85bd2267-3f9a-4f0d-a1da-bb3a54f1a50d";
const THREAD_ID = "cc862657-cbad-4aa9-b815-36eb839510da";
// AMENDED BY cinatra#2930 (lifecycle-b W3). The lookup is one query serving two
// readers now — this path, and the run outbox's read of the TURN it injects the
// moment's card into — so the row carries the turn's own columns and the
// thread's id is aliased. A card injected into one turn and a notification
// pointing at another would be the same defect wearing two hats, which is why
// the two answers come out of one row rather than two queries.
const TURN_ID = "3f0a1f5e-7b3c-4a51-9a2e-1e5f5cbb90aa";

/** One call answers both questions: the turn that names the run, and the chats with a confirmed card. */
function answers({ turns = [], chats = [] }: { turns?: Array<Record<string, unknown>>; chats?: Array<Record<string, unknown>> }) {
  runPostgresQueriesSync.mockReturnValueOnce([{ rows: [] }, { rows: turns }, { rows: chats }]);
}
type Call = { transaction?: boolean; queries: Array<{ text: string; values: unknown[] }> };
const theOneCall = () => {
  expect(runPostgresQueriesSync).toHaveBeenCalledTimes(1);
  return runPostgresQueriesSync.mock.calls[0]![0] as Call;
};

beforeEach(() => {
  runPostgresQueriesSync.mockReset();
  chatThreadOpenedFor.mockReset();
});

describe("findChatConversationPathForAgentRun", () => {
  it("asks both questions about THIS run in one call, over one snapshot", async () => {
    answers({});

    await findChatConversationPathForAgentRun(RUN_ID);

    const { transaction, queries } = theOneCall();
    expect(transaction).toBe(true);
    expect(queries).toHaveLength(3);
    expect(queries[0]!.text).toBe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const [, turn, chats] = queries;
    expect(turn!.text).toContain("assistant_turns");
    expect(turn!.text).toContain("assistant_threads");
    expect(turn!.text).toContain("@>");
    // A turn the user replaced by an edit is not in the transcript any more.
    expect(turn!.text).toContain("tt.superseded_at IS NULL");
    expect(JSON.parse(String(turn!.values[0]))).toEqual({
      parts: [{ name: "agent_run", runId: RUN_ID }],
    });
    expect(chats!.text).toContain("trigger_schedule_proposal_consumes");
    expect(chats!.values[0]).toBe(RUN_ID);
  });

  it("builds the bound container's path, exactly as the chat codec does", async () => {
    answers({ turns: [
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: "@example/helper-assistant",
        instance_id: null,
        title_slug: "draft-a-blog-post",
      },
    ] });

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "example",
        slug: "helper-assistant",
        titleSlug: "draft-a-blog-post",
      }),
    );
    theOneCall();
  });

  it("keeps the site instance for an instance-scoped thread", async () => {
    answers({ turns: [
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: "@acme/site-assistant",
        instance_id: "site-3",
        title_slug: "weekly-sync",
      },
    ] });

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "acme",
        slug: "site-assistant",
        instance: "site-3",
        titleSlug: "weekly-sync",
      }),
    );
    theOneCall();
  });

  it("addresses a thread by its id before a title slug is minted", async () => {
    answers({ turns: [
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: "@example/helper-assistant",
        instance_id: null,
        title_slug: null,
      },
    ] });

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        vendor: "example",
        slug: "helper-assistant",
        titleSlug: THREAD_ID,
      }),
    );
    theOneCall();
  });

  it("puts an UNBOUND thread in the implicit-default container", async () => {
    answers({ turns: [
      {
        id: TURN_ID,
        thread_row_id: THREAD_ID,
        assistant_package: null,
        instance_id: null,
        title_slug: "draft-a-blog-post",
      },
    ] });

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({
        ...packageNameToVendorSlug(IMPLICIT_DEFAULT_ASSISTANT_PACKAGE)!,
        titleSlug: "draft-a-blog-post",
      }),
    );
    theOneCall();
  });

  it("a turn that names the run wins over a chat with a confirmed card", async () => {
    answers({
      turns: [{ thread_row_id: THREAD_ID, assistant_package: null, instance_id: null, title_slug: "named" }],
      chats: [{ thread_row_id: "another-chat", assistant_package: null, instance_id: null, title_slug: "card" }],
    });

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBe(
      buildChatPath({ ...packageNameToVendorSlug(IMPLICIT_DEFAULT_ASSISTANT_PACKAGE)!, titleSlug: "named" }),
    );
    theOneCall();
    expect(chatThreadOpenedFor).not.toHaveBeenCalled();
  });

  it("returns null when no conversation carries the run", async () => {
    answers({});

    expect(await findChatConversationPathForAgentRun(RUN_ID)).toBeNull();
    theOneCall();
  });

  it("returns null for an empty run id, without asking the store", async () => {
    expect(await findChatConversationPathForAgentRun("  ")).toBeNull();
    expect(runPostgresQueriesSync).not.toHaveBeenCalled();
  });

  it("throws when the store cannot answer, and asks nothing else", async () => {
    runPostgresQueriesSync.mockImplementationOnce(() => {
      throw new Error("db down");
    });

    await expect(findChatConversationPathForAgentRun(RUN_ID)).rejects.toThrow("db down");
    theOneCall();
    expect(chatThreadOpenedFor).not.toHaveBeenCalled();
  });
});
