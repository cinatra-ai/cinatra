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

vi.mock("@modelcontextprotocol/client", () => ({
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

type ToolAnswer = ReturnType<typeof mcpText> & { isError?: boolean };

const EPISODE = {
  name: "Acme Corp",
  episode_body: '{"name":"Acme Corp"}',
  source: "json" as const,
  group_id: "cinatra-org-org-1",
};

const { addEpisode, deleteEpisode } = await import("../graphiti-client");

beforeEach(() => {
  emitUsageEvent.mockReset();
  mockConnect.mockReset().mockResolvedValue(undefined);
  mockClose.mockReset().mockResolvedValue(undefined);
  mockCallTool.mockReset().mockResolvedValue(mcpText('{"message":"Episode added"}'));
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

  it.each<[string, ToolAnswer | Error, number, boolean]>([
    ["JSON message", mcpText('{"message":"Episode added"}'), 1, false],
    ["plain text", mcpText("Episode added"), 1, true],
    ["broken JSON", mcpText('{"message":'), 1, true],
    ["empty text", mcpText(""), 1, true],
    ["no content items", { content: [] }, 1, true],
    ["wrong shape", mcpText('{"message":["wrong"]}'), 1, true],
    ["MCP error with JSON", { ...mcpText('{"message":"private episode"}'), isError: true }, 0, true],
    ["MCP error with text", { ...mcpText("private episode"), isError: true }, 0, true],
    ["indexer error", mcpText('{"error":"Services not initialized"}'), 0, true],
    ["transport error", new Error("connection refused"), 0, true],
    ["time-out", new DOMException("Timed out", "TimeoutError"), 0, true],
  ])("handles %s", async (_label, answer, count, rejects) => {
    if (answer instanceof Error) mockCallTool.mockRejectedValueOnce(answer);
    else mockCallTool.mockResolvedValueOnce(answer);

    const call = addEpisode(EPISODE);
    if (!rejects) {
      await expect(call).resolves.toBeDefined();
    } else if (count === 0 && !(answer instanceof Error)) {
      await expect(call).rejects.toMatchObject({ message: "Graphiti add_memory: request refused" });
      await expect(call).rejects.not.toThrow(answer.content[0]!.text);
    } else {
      await expect(call).rejects.toThrow();
    }
    expect(emitUsageEvent).toHaveBeenCalledTimes(count);
  });

  it("rejects MCP errors for delete_episode", async () => {
    mockCallTool.mockResolvedValueOnce({ ...mcpText("{}"), isError: true });

    await expect(deleteEpisode({ uuid: "ep-1" })).rejects.toThrow(
      "Graphiti delete_episode: request refused",
    );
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
