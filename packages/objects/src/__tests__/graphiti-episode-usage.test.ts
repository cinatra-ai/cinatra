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

function mcpText(obj: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

const EPISODE = {
  name: "Acme Corp",
  episode_body: '{"name":"Acme Corp"}',
  source: "json" as const,
  group_id: "cinatra-org-org-1",
};

const { addEpisode } = await import("../graphiti-client");

beforeEach(() => {
  emitUsageEvent.mockReset();
  mockConnect.mockReset().mockResolvedValue(undefined);
  mockClose.mockReset().mockResolvedValue(undefined);
  mockCallTool.mockReset().mockResolvedValue(mcpText({ message: "Episode added" }));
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

  it("still books an episode whose ACKNOWLEDGEMENT shape we fail to parse", async () => {
    mockCallTool.mockResolvedValue(mcpText({ message: ["wrong"] }));

    await expect(addEpisode(EPISODE)).rejects.toThrow();
    expect(emitUsageEvent).toHaveBeenCalledTimes(1);
    expect(emitUsageEvent.mock.calls[0]?.[0]).toMatchObject({ provider: "unknown" });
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
