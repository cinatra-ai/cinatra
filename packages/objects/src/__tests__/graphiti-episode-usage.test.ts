import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const emitUsageEvent = vi.fn();
vi.mock("@cinatra-ai/metric-contracts", () => ({
  emitUsageEvent: (...args: unknown[]) => emitUsageEvent(...args),
  onUsageEvent: () => () => {},
}));

const mockCallTool = vi.fn();
const mockConnect = vi.fn();
const mockClose = vi.fn();

const runPg = vi.fn();
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: (...args: unknown[]) => runPg(...args) }));
vi.mock("@/lib/database", () => ({ getPostgresConnectionString: () => "postgres://test", postgresSchema: "cinatra" }));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@modelcontextprotocol/client")>(),
  Client: vi.fn().mockImplementation(function () {
    return { connect: mockConnect, callTool: mockCallTool, close: mockClose };
  }),
  StreamableHTTPClientTransport: vi.fn().mockImplementation(function () {
    return {};
  }),
}));

function mcpText(text: string) {
  return { content: [{ type: "text", text }] };
}

/** An answer of several text items. */
function mcpTexts(...texts: string[]) {
  return { content: texts.map((text) => ({ type: "text", text })) };
}

type ToolAnswer = { content: { type: string; text?: string }[]; isError?: boolean };

const EPISODE = {
  name: "Acme Corp",
  episode_body: '{"name":"Acme Corp"}',
  source: "json" as const,
  group_id: "cinatra-org-org-1",
};

/** What `add_memory` answers for EPISODE at the pinned indexer (docker/graphiti/Dockerfile). */
const ACCEPTED = JSON.stringify({ message: "Episode 'Acme Corp' queued for processing in group 'cinatra-org-org-1'" });

const ROW = {
  id: "obj-1", type: "test", data: { name: "Acme Corp" }, version: 3, org_id: "org-1", run_id: null, agent_id: null,
  graphiti_episode_uuid: null, graphiti_projected_version: null, source: "agent", created_at: "2026-01-01T00:00:00Z",
};

/** The statements that mark a row as projected. */
function projectedMarks() {
  return runPg.mock.calls.filter(([call]) => /SET\s+graphiti_sync_status = 'synced'/.test(call.queries[0].text));
}

const {
  addEpisode, addTriplet, clearGraph, deleteEpisode, getEpisodeEntities, getEpisodes, searchNodes,
} = await import("../graphiti-client");
const { projectObjectToGraphiti } = await import("../graphiti-projector");

beforeEach(() => {
  emitUsageEvent.mockReset();
  mockConnect.mockReset().mockResolvedValue(undefined);
  mockClose.mockReset().mockResolvedValue(undefined);
  mockCallTool.mockReset().mockResolvedValue(mcpText(ACCEPTED));
  runPg.mockReset().mockReturnValue([{ rows: [ROW] }]);
});

describe("one episode = one usage row", () => {
  it("publishes a counted, UNPRICED graphiti row per episode sent", async () => {
    await addEpisode(EPISODE);

    expect(emitUsageEvent).toHaveBeenCalledTimes(1);
    const event = emitUsageEvent.mock.calls[0]![0] as Record<string, unknown>;
    expect(event).toMatchObject({
      source: "graphiti",
      provider: "unknown",
      operation: "episode",
      // Unknown, and said so — NOT a zero standing in for a number nobody has.
      model: null,
    });
    expect(typeof event.occurredAt).toBe("string");
    // No token fields at all: the contract cannot express a made-up count.
    expect(event).not.toHaveProperty("inputTokens");
    expect(event).not.toHaveProperty("outputTokens");
    // It must never masquerade as an adapter-metered row — exactly one module
    // constructs those (cinatra#2578).
    expect(event.source).not.toBe("llm");
  });

  it("mints a fresh idempotency key per episode so two sends are two rows", async () => {
    await addEpisode(EPISODE);
    await addEpisode(EPISODE);

    expect(emitUsageEvent).toHaveBeenCalledTimes(2);
    const first = emitUsageEvent.mock.calls[0]![0] as { idempotencyKey: string };
    const second = emitUsageEvent.mock.calls[1]![0] as { idempotencyKey: string };
    expect(first.idempotencyKey).toMatch(/^graphiti:episode:/);
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("books nothing when the hand-over itself fails", async () => {
    mockCallTool.mockRejectedValue(new Error("connection refused"));

    await expect(addEpisode(EPISODE)).rejects.toThrow("connection refused");
    expect(emitUsageEvent).not.toHaveBeenCalled();
  });

  it.each<[string, ToolAnswer | Error]>([
    ["the real acknowledgement", mcpText(ACCEPTED)],
    ["an empty object", mcpText("{}")],
    ["an unexpected object", mcpText('{"unexpected":["private episode"]}')],
    ["a message of the wrong type", mcpText('{"message":["private episode"]}')],
    ["an empty message", mcpText('{"message":""}')],
    ["a message beside an error", mcpText('{"message":"private episode","error":"failed"}')],
    ["no object", mcpText("null")],
    ["plain text", mcpText("private episode")],
    ["broken JSON", mcpText('{"message":"private episode')],
    ["empty text", mcpText("")],
    ["no content items", { content: [] }],
    ["an MCP error with JSON", { ...mcpText(ACCEPTED), isError: true }],
    ["an MCP error with text", { ...mcpText("private episode"), isError: true }],
    ["the indexer's own refusal", mcpText('{"error":"private episode"}')],
    ["the acknowledgement before a refusal", mcpTexts(ACCEPTED, '{"error":"private episode"}')],
    ["a refusal before the acknowledgement", mcpTexts('{"error":"private episode"}', ACCEPTED)],
    ["the acknowledgement before broken JSON", mcpTexts(ACCEPTED, '{"error":"private episode')],
    ["the acknowledgement before an item without text", { content: [...mcpText(ACCEPTED).content, { type: "image" }] }],
    ["an item without text before the acknowledgement", { content: [{ type: "image" }, ...mcpText(ACCEPTED).content] }],
    ["two acknowledgements", mcpTexts(ACCEPTED, ACCEPTED)],
    ["a transport error", new Error("connection refused")],
    ["a time-out", new DOMException("Timed out", "TimeoutError")],
  ])("counts the episode and marks the row as projected only for the real acknowledgement: %s", async (label, answer) => {
    mockCallTool.mockImplementation(async ({ name }: { name: string }) => {
      if (name !== "add_memory") return mcpText('{"message":"ok","nodes":[],"edges":[]}');
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const accepted = label === "the real acknowledgement";

    const outcome = await projectObjectToGraphiti({ objectId: ROW.id, objectVersion: ROW.version, orgId: ROW.org_id })
      .then(() => null, (error: unknown) => error as Error);

    expect(mockCallTool.mock.calls.some(([call]) => call.name === "add_memory")).toBe(true);
    expect(emitUsageEvent).toHaveBeenCalledTimes(accepted ? 1 : 0);
    expect(projectedMarks()).toHaveLength(accepted ? 1 : 0);
    if (accepted) expect(outcome).toBeNull();
    else expect(outcome).toHaveProperty("message");
    // An answer can repeat content of the episode; the error does not.
    expect(outcome?.message ?? "").not.toContain("private episode");
  });

  it("rejects MCP errors for delete_episode", async () => {
    mockCallTool.mockResolvedValueOnce({ ...mcpText("{}"), isError: true });

    await expect(deleteEpisode({ uuid: "ep-1" })).rejects.toThrow(
      "Graphiti delete_episode: request refused",
    );
  });

  const REFUSAL = '{"error":"private episode"}';
  const LISTS = '{"message":"ok","nodes":[],"edges":[]}';
  const calls: [string, () => Promise<unknown>, string][] = [
    ["delete_episode", () => deleteEpisode({ uuid: "ep-1" }), '{"message":"ok"}'],
    ["clear_graph", () => clearGraph({ group_ids: ["g-1"] }), '{"message":"ok"}'],
    ["add_triplet", () => addTriplet({
      source_node_name: "a", edge_name: "b", fact: "c", target_node_name: "d", group_id: "g-1",
    }), LISTS],
    ["get_episode_entities", () => getEpisodeEntities({ episode_uuids: ["ep-1"] }), LISTS],
    ["search_nodes", () => searchNodes({ query: "a" }), '{"message":"ok","nodes":[]}'],
    ["get_episodes", () => getEpisodes({ group_ids: ["g-1"] }), '{"message":"ok","episodes":[]}'],
  ];

  it.each(calls)("%s fails when the indexer refuses, in any item of the answer", async (_tool, call, success) => {
    mockCallTool.mockResolvedValue(mcpText(success));
    await call();

    for (const answer of [mcpText(REFUSAL), mcpTexts(success, REFUSAL), mcpTexts(REFUSAL, success), mcpText("{}")]) {
      mockCallTool.mockResolvedValue(answer);
      const outcome = await call().then(() => null, (error: unknown) => error as Error);
      expect(outcome).toBeInstanceOf(Error);
      expect(outcome?.message).not.toContain("private episode");
    }
  });

  it("never lets a metering failure break the projection path", async () => {
    emitUsageEvent.mockImplementation(() => {
      throw new Error("bus exploded");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(addEpisode(EPISODE)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
