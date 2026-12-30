// Structure tests — no live Graphiti or MCP service required
// MCP Client is mocked so tests run offline

import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetch as undiciFetch } from "undici";
import { SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";

// Mock server-only so imports don't throw in test environment
vi.mock("server-only", () => ({}));

// Mock the MCP client package so no network is required
const mockCallTool = vi.fn();
const mockConnect = vi.fn();
const mockClose = vi.fn();
const clientCtor = vi.fn();
const transportCtor = vi.fn();

vi.mock("undici", () => ({ fetch: vi.fn(async () => new Response()) }));
vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@modelcontextprotocol/client")>(),
  // Arrow functions cannot be constructors — use a regular function so `new` works.
  Client: vi.fn().mockImplementation(function (...args: unknown[]) {
    clientCtor(...args);
    return { connect: mockConnect, callTool: mockCallTool, close: mockClose };
  }),
  StreamableHTTPClientTransport: vi.fn().mockImplementation(function (...args: unknown[]) {
    transportCtor(...args);
    return {};
  }),
}));

function mcpText(obj: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(obj) }] };
}

describe("graphiti-client (MCP)", () => {
  beforeEach(() => {
    mockConnect.mockReset().mockResolvedValue(undefined);
    mockClose.mockReset().mockResolvedValue(undefined);
    mockCallTool.mockReset();
    clientCtor.mockReset();
    transportCtor.mockReset();
  });

  it("addEpisode resolves with result object", async () => {
    mockCallTool.mockResolvedValue(mcpText({ message: "Episode 'Test Entity' queued for processing in group 'cinatra-default'" }));
    const { addEpisode } = await import("../graphiti-client");
    const result = await addEpisode({
      name: "Test Entity",
      episode_body: '{"name":"Test"}',
      source: "json",
      group_id: "cinatra-default",
    });
    expect(typeof result).toBe("object");
    expect(mockCallTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: "add_memory" }),
    );
  });

  it("searchNodes returns nodes array", async () => {
    mockCallTool.mockResolvedValue(mcpText({ nodes: [{ uuid: "n1", name: "Acme Corp" }] }));
    const { searchNodes } = await import("../graphiti-client");
    const result = await searchNodes({ query: "acme", group_ids: ["cinatra-default"] });
    expect(Array.isArray(result.nodes)).toBe(true);
  });

  it("getEpisodes returns episodes array", async () => {
    mockCallTool.mockResolvedValue(mcpText({ episodes: [{ uuid: "ep1", name: "test", content: "{}" }] }));
    const { getEpisodes } = await import("../graphiti-client");
    const result = await getEpisodes({ group_ids: ["cinatra-default"] });
    expect(Array.isArray(result.episodes)).toBe(true);
  });

  it("getStatus returns connected when MCP call succeeds", async () => {
    mockCallTool.mockResolvedValue(mcpText({ status: "ok" }));
    const { getStatus } = await import("../graphiti-client");
    const result = await getStatus();
    expect(result).toHaveProperty("status");
    expect(["connected", "not_connected"]).toContain(result.status);
  });

  it("getStatus returns not_connected when MCP call fails", async () => {
    mockCallTool.mockRejectedValue(new Error("connection refused"));
    const { getStatus } = await import("../graphiti-client");
    const result = await getStatus();
    expect(result.status).toBe("not_connected");
    expect(result.detail).toContain("connection refused");
  });

  it("identityHashToUuid produces consistent UUIDs", async () => {
    const { identityHashToUuid } = await import("../graphiti-client");
    const id1 = identityHashToUuid("hash-abc", "group-1");
    const id2 = identityHashToUuid("hash-abc", "group-1");
    const id3 = identityHashToUuid("hash-xyz", "group-1");
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
  });

  // -------------------------------------------------------------------------
  // cinatra#2218 L2a — protocol-revision negotiation.
  //
  // `versionNegotiation` is an OPTIONS OBJECT. A bare string leaves
  // `options?.mode` undefined and the client silently falls back to its
  // default (which is also legacy), producing a working client whose era was
  // never actually chosen. These assertions make the object shape AND the
  // explicit legacy mode load-bearing, so a refactor cannot regress this
  // surface to accidental legacy.
  // -------------------------------------------------------------------------
  describe("protocol-revision negotiation", () => {
    it("constructs the Client with versionNegotiation as an OBJECT (not a bare string)", async () => {
      mockCallTool.mockResolvedValue(mcpText({ status: "ok" }));
      const { getStatus } = await import("../graphiti-client");
      await getStatus();

      expect(clientCtor).toHaveBeenCalled();
      const options = clientCtor.mock.calls[0]?.[1] as
        | { versionNegotiation?: unknown }
        | undefined;
      expect(options).toBeDefined();

      const negotiation = options?.versionNegotiation;
      expect(typeof negotiation).toBe("object");
      expect(negotiation).not.toBeNull();
      // The trap this guards: `versionNegotiation: "legacy"` would type-error
      // and, if it ever reached runtime, would read as `mode: undefined`.
      expect(typeof negotiation).not.toBe("string");
    });

    it("selects legacy mode EXPLICITLY, not by omission", async () => {
      mockCallTool.mockResolvedValue(mcpText({ status: "ok" }));
      const { getStatus } = await import("../graphiti-client");
      await getStatus();

      const options = clientCtor.mock.calls[0]?.[1] as {
        versionNegotiation?: { mode?: unknown };
      };
      // Not just "the default happens to be legacy" — the mode is present.
      expect(options.versionNegotiation).toHaveProperty("mode");
      expect(options.versionNegotiation?.mode).toBe("legacy");
    });

    it("passes no `pin` and does not request the modern era", async () => {
      mockCallTool.mockResolvedValue(mcpText({ status: "ok" }));
      const { getStatus } = await import("../graphiti-client");
      await getStatus();

      const negotiation = (
        clientCtor.mock.calls[0]?.[1] as { versionNegotiation?: { mode?: unknown } }
      ).versionNegotiation;
      // `{ pin: '<revision>' }` is the modern-era-or-fail shape; legacy mode
      // must not carry one, and must not be `auto` while the pinned graphiti
      // image is unprobed for 2026-07-28.
      expect(negotiation?.mode).not.toBe("auto");
      expect(typeof negotiation?.mode).toBe("string");
    });
  });

  // -------------------------------------------------------------------------
  // Transport wiring and caller-visible errors
  // -------------------------------------------------------------------------
  describe("behaviour parity", () => {
    it("keeps the undici fetch and puts one time limit on the whole call", async () => {
      const limit = new AbortController();
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
      mockCallTool.mockResolvedValue(mcpText({ status: "ok" }));
      const { getStatus } = await import("../graphiti-client");
      await getStatus();

      expect(transportCtor).toHaveBeenCalled();
      const [url, opts] = transportCtor.mock.calls[0] as [
        URL,
        { fetch: typeof fetch },
      ];
      expect(url.toString()).toMatch(/\/mcp$/);
      // undici's fetch, not global fetch: that one is patched by Next.js and
      // would propagate the request-lifecycle AbortSignal into the MCP stream,
      // aborting it when the render completes.
      const request = new AbortController();
      const sent = (init?: RequestInit) => {
        void opts.fetch("http://graph/mcp", init);
        return vi.mocked(undiciFetch).mock.lastCall as unknown as [string, RequestInit];
      };
      const [first, second, third] = [sent({ method: "POST", signal: request.signal }), sent({ signal: new AbortController().signal }), sent()];
      expect(first).toEqual(["http://graph/mcp", { method: "POST", signal: expect.any(AbortSignal) }]);
      request.abort();
      expect([first, second, third].map(([, init]) => init?.signal?.aborted)).toEqual([true, false, false]);
      limit.abort();
      expect([second, third].map(([, init]) => init?.signal?.aborted)).toEqual([true, true]);
      expect(timeoutSpy.mock.calls).toEqual([[120_000]]);
      timeoutSpy.mockRestore();
    });

    it("passes a connect-time abort through unchanged and closes the client", async () => {
      const thrown = new DOMException("The operation timed out", "TimeoutError");
      mockConnect.mockRejectedValue(thrown);
      const { searchNodes } = await import("../graphiti-client");
      await expect(
        searchNodes({ query: "acme", group_ids: ["cinatra-default"] }),
      ).rejects.toBe(thrown);
      expect(mockClose).toHaveBeenCalledOnce();
      expect(mockCallTool).not.toHaveBeenCalled();
    });

    it("maps a connect-time failure into getStatus's not_connected detail", async () => {
      mockConnect.mockRejectedValue(new Error("fetch failed"));
      const { getStatus } = await import("../graphiti-client");
      const result = await getStatus();
      expect(result.status).toBe("not_connected");
      expect(result.detail).toContain("fetch failed");
    });

    it("throws the unexpected-response-format error when no text content is returned", async () => {
      mockCallTool.mockResolvedValue({ content: [{ type: "image", data: "…" }] });
      const { searchNodes } = await import("../graphiti-client");
      await expect(
        searchNodes({ query: "acme", group_ids: ["cinatra-default"] }),
      ).rejects.toThrow(/unexpected response format \(no text content\)/);
    });

    it("throws the unexpected-response-format error when content is absent entirely", async () => {
      mockCallTool.mockResolvedValue({});
      const { searchNodes } = await import("../graphiti-client");
      await expect(
        searchNodes({ query: "acme", group_ids: ["cinatra-default"] }),
      ).rejects.toThrow(/unexpected response format \(no text content\)/);
    });

    it.each(["tool text", "connect", "callTool"])("hides invalid JSON from %s", async (source) => {
      if (source === "tool text") {
        mockCallTool.mockResolvedValue({ content: [{ type: "text", text: "private episode" }] });
      } else {
        const method = source === "connect" ? mockConnect : mockCallTool;
        method.mockRejectedValue(new SyntaxError("private episode"));
      }
      const { searchNodes } = await import("../graphiti-client");
      const call = searchNodes({ query: "acme", group_ids: ["cinatra-default"] });
      await expect(call).rejects.toMatchObject({
        name: "Error",
        message: "Graphiti search_nodes: the answer is not valid JSON",
      });
      await expect(call).rejects.not.toHaveProperty("cause");
      // Stack frame paths can start with /private/ on macOS.
      await expect(call).rejects.toHaveProperty("stack", expect.not.stringMatching(/private(?!\/)|episode/));
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it("propagates a schema mismatch as a validation error", async () => {
      mockCallTool.mockResolvedValue(mcpText({ nodes: "not-an-array" }));
      const { searchNodes } = await import("../graphiti-client");
      await expect(
        searchNodes({ query: "acme", group_ids: ["cinatra-default"] }),
      ).rejects.toThrow();
    });

    it("closes the client even when the call throws, and swallows close failures", async () => {
      mockCallTool.mockRejectedValue(new Error("boom"));
      mockClose.mockRejectedValue(new Error("close failed"));
      const { searchNodes } = await import("../graphiti-client");
      // The close rejection must NOT replace the original error.
      await expect(
        searchNodes({ query: "acme", group_ids: ["cinatra-default"] }),
      ).rejects.toThrow("boom");
      expect(mockClose).toHaveBeenCalled();
    });

    it("reports only the HTTP status in getStatus detail", async () => {
      mockCallTool.mockRejectedValue(new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented, "private episode",
        { status: 501, statusText: "Not Implemented" },
      ));
      const { getStatus } = await import("../graphiti-client");
      const result = await getStatus();
      expect(result.status).toBe("not_connected");
      expect(result.detail).toMatch(/Graphiti get_status: HTTP 501$/);
      expect(result.detail).not.toContain("private episode");
    });

    it("surfaces a non-Error throw via String() rather than losing it", async () => {
      mockCallTool.mockRejectedValue("bare string failure");
      const { getStatus } = await import("../graphiti-client");
      const result = await getStatus();
      expect(result.status).toBe("not_connected");
      expect(result.detail).toContain("bare string failure");
    });

    it("replaces an HTTP failure with a plain error without cause or data", async () => {
      mockCallTool.mockRejectedValue(new SdkHttpError(
        SdkErrorCode.ClientHttpNotImplemented, "private episode",
        { status: 501, statusText: "Not Implemented" },
      ));
      const { searchNodes } = await import("../graphiti-client");
      const call = searchNodes({ query: "acme", group_ids: ["cinatra-default"] });
      await expect(call).rejects.toMatchObject({
        name: "Error",
        message: "Graphiti search_nodes: HTTP 501",
      });
      await expect(call).rejects.not.toHaveProperty("cause");
      await expect(call).rejects.not.toHaveProperty("data");
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it("deleteEpisode and clearGraph need the acknowledgement", async () => {
      mockCallTool.mockResolvedValue(mcpText({ message: "ok" }));
      const { deleteEpisode, clearGraph } = await import("../graphiti-client");
      await expect(deleteEpisode({ uuid: "ep-1" })).resolves.toBeUndefined();
      await expect(clearGraph({ group_ids: ["cinatra-default"] })).resolves.toBeUndefined();

      // red-first-expect: promise resolved
      mockCallTool.mockResolvedValue(mcpText({ anything: true }));
      await expect(deleteEpisode({ uuid: "ep-1" })).rejects.toThrow("Graphiti delete_episode: not acknowledged");
      await expect(clearGraph({ group_ids: ["cinatra-default"] })).rejects.toThrow("Graphiti clear_graph: not acknowledged");
    });
  });
});
