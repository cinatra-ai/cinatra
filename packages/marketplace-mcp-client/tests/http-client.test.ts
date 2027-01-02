import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the MCP client package so we can assert transport + negotiation wiring
// without a live server. `vi.hoisted` keeps the spies available to the hoisted
// `vi.mock` factory; the constructor mocks use regular functions so `new` works.
//
// The REAL error classes are re-exported through the mock (via importActual) —
// `classifyMarketplaceFailure` discriminates on them, so stubbing them would
// make every classification test vacuous.
const { connectMock, callToolMock, closeMock, transportCtor, clientCtor } = vi.hoisted(() => ({
  connectMock: vi.fn().mockResolvedValue(undefined),
  callToolMock: vi.fn(),
  closeMock: vi.fn().mockResolvedValue(undefined),
  transportCtor: vi.fn(),
  clientCtor: vi.fn(),
}));

vi.mock("@modelcontextprotocol/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@modelcontextprotocol/client")>();
  return {
    ...actual,
    Client: vi.fn(function (this: Record<string, unknown>, info: unknown, options: unknown) {
      clientCtor(info, options);
      this.connect = connectMock;
      this.callTool = callToolMock;
      this.close = closeMock;
    }),
    StreamableHTTPClientTransport: vi.fn(function (this: unknown, url: URL, opts: unknown) {
      transportCtor(url, opts);
    }),
  };
});

import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";

import {
  classifyMarketplaceFailure,
  createHttpMarketplaceMcpClient,
  fetchPublicMarketplaceExtensionDetail,
  fetchPublicMarketplaceExtensionList,
  resolveMarketplaceBaseUrl,
  MarketplacePublicCatalogTimeoutError,
  MARKETPLACE_BASE_URL,
  whyNothingArrived,
} from "../src/http-client";
import {
  createMockMarketplaceMcpClient,
  MARKETPLACE_CONNECT_FAILURE,
  MarketplaceMcpError,
} from "../src/client";

describe("createHttpMarketplaceMcpClient", () => {
  beforeEach(() => {
    connectMock.mockClear();
    callToolMock.mockReset();
    closeMock.mockClear();
    transportCtor.mockClear();
    clientCtor.mockClear();
  });

  // -------------------------------------------------------------------------
  // Protocol-revision negotiation (cinatra#2218 L2b).
  //
  // `versionNegotiation` is an OPTIONS OBJECT whose default mode is `legacy`.
  // Passed as a bare string the client reads `options?.mode` as `undefined` and
  // silently negotiates legacy — a working client on an era nobody chose. These
  // assertions are what make the mode a decision instead of a default, and they
  // fail if a refactor drops the option, flattens it to a string, or flips the
  // mode without moving the supported-revisions contract row.
  // -------------------------------------------------------------------------

  it("passes versionNegotiation to the Client as an OBJECT with mode 'auto' (never a bare string)", async () => {
    callToolMock.mockResolvedValue({ structuredContent: {} });
    await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorGetSelf();

    const [info, options] = clientCtor.mock.calls[0] as [
      { name: string },
      { versionNegotiation?: unknown } | undefined,
    ];
    expect(info.name).toBe("cinatra-marketplace-client");

    const negotiation = options?.versionNegotiation;
    // An object, not a string — the bare-string form is the silent-legacy trap.
    expect(typeof negotiation).toBe("object");
    expect(negotiation).not.toBeNull();
    expect(negotiation).toEqual({ mode: "auto" });
    expect((negotiation as { mode?: unknown }).mode).toBe("auto");
  });

  it("uses the SAME negotiation options object on every call (fresh connection per call)", async () => {
    callToolMock.mockResolvedValue({ structuredContent: {} });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    await client.vendorGetSelf();
    await client.vendorApplicationStatus();

    expect(clientCtor).toHaveBeenCalledTimes(2);
    const first = (clientCtor.mock.calls[0][1] as { versionNegotiation: unknown }).versionNegotiation;
    const second = (clientCtor.mock.calls[1][1] as { versionNegotiation: unknown }).versionNegotiation;
    expect(second).toBe(first);
  });

  it("targets the MCP endpoint and uses the cinatra-<kebab> tool name", async () => {
    callToolMock.mockResolvedValue({ structuredContent: { vendor_id: 7, namespace: "@acme" } });
    const client = createHttpMarketplaceMcpClient({ token: "tok-123", baseUrl: "https://mk.test" });

    await client.vendorRegisterSelf({
      namespace: "@acme",
      terms_version: "1",
      terms_digest: "a".repeat(64),
    });

    const [url] = transportCtor.mock.calls[0];
    expect(url.toString()).toBe("https://mk.test/wp-json/cinatra/mcp");
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-vendor-register-self",
      arguments: { namespace: "@acme", terms_version: "1", terms_digest: "a".repeat(64) },
    });
  });

  it("sends a raw token as Bearer and passes a schemed token through unchanged", async () => {
    callToolMock.mockResolvedValue({ structuredContent: {} });

    await createHttpMarketplaceMcpClient({ token: "raw-token", baseUrl: "https://mk.test" }).vendorGetSelf();
    expect((transportCtor.mock.calls[0][1] as { requestInit: { headers: Record<string, string> } }).requestInit.headers.Authorization).toBe("Bearer raw-token");

    transportCtor.mockClear();
    await createHttpMarketplaceMcpClient({ token: "Basic abc==", baseUrl: "https://mk.test" }).vendorGetSelf();
    expect((transportCtor.mock.calls[0][1] as { requestInit: { headers: Record<string, string> } }).requestInit.headers.Authorization).toBe("Basic abc==");
  });

  it("vendorGetSelf calls the right tool with empty args", async () => {
    callToolMock.mockResolvedValue({ structuredContent: { state: "unregistered" } });
    await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorGetSelf();
    expect(callToolMock).toHaveBeenCalledWith({ name: "cinatra-vendor-get-self", arguments: {} });
  });

  it("prefers structuredContent over text content", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: { profile_visibility: "public" },
      content: [{ type: "text", text: '{"profile_visibility":"WRONG"}' }],
    });
    const out = await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" })
      .vendorProfileVisibilitySet({ visibility: "public" });
    expect(out.profile_visibility).toBe("public");
  });

  it("falls back to parsing JSON text content when no structuredContent", async () => {
    callToolMock.mockResolvedValue({
      content: [{ type: "text", text: '{"namespace":"@acme","profile_visibility":"private"}' }],
    });
    const out = await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" })
      .vendorProfileVisibilitySet({ visibility: "private" });
    expect(out.namespace).toBe("@acme");
  });

  it("throws MarketplaceMcpError when the tool result isError", async () => {
    callToolMock.mockResolvedValue({ isError: true, content: [{ type: "text", text: "boom" }] });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorGetSelf(),
    ).rejects.toBeInstanceOf(MarketplaceMcpError);
  });

  // red-first-expect: checked refusal metadata
  it("keeps only checked refusal metadata alongside the original error", async () => {
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const code = "cinatra.deps_invalid";
    const valid = { dep: "@a/b@1.0.0", reason: "not_published_or_submitted" };
    const limit = { dep: "x".repeat(512), reason: "malformed_identity" };
    const ability = "ability_" + "a".repeat(92);
    const cases: [unknown, unknown][] = [
      [{ code, deps: [
        null, { ...valid, extra: "discard" }, { ...valid, dep: 42 },
        { ...valid, reason: "other" }, { ...limit, dep: limit.dep + "x" }, limit,
      ] }, { code, deps: [valid, limit] }],
      [{ code, deps: Array(33).fill(valid) }, { code }],
      [{ code, deps: "bad" }, { code }],
      [{ code: ability, deps: [valid] }, { code: ability }],
      [{ code: ability + "a" }, undefined],
      [{ code: "cinatra.bad-code" }, undefined],
      [{ code: 123 }, undefined],
      [null, undefined],
    ];
    for (const [value, expected] of cases) {
      callToolMock.mockResolvedValue({
        isError: true,
        content: [{ type: "text", text: "boom" }],
        _meta: { "ai.cinatra/refusal": value },
      });
      const error = await client.vendorGetSelf().catch((err: MarketplaceMcpError) => err);
      expect(error).toMatchObject({ httpStatus: 502, responseBody: "boom", message: expect.stringContaining("boom") });
      expect(error instanceof MarketplaceMcpError && error.refusal, "checked refusal metadata").toStrictEqual(expected);
    }
  });

  it("closes the client even after a successful call", async () => {
    callToolMock.mockResolvedValue({ structuredContent: {} });
    await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorGetSelf();
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("orphaned methods (no backing ability yet) throw a clear 501", async () => {
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorGet({ vendorSlug: "acme" }),
    ).rejects.toMatchObject({ httpStatus: 501 });
  });

  it("extensionList targets cinatra-extension-list, passes snake_case args through, returns structuredContent", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        items: [
          {
            package_name: "@cinatra-ai/blog-skills",
            scope: "cinatra-ai",
            extension_name: "blog-skills",
            version: "0.1.0",
            kind_slug: "skill",
            kind_label: "Skill",
            display_name: "@cinatra-ai/blog-skills",
            description: "Blog skills",
            badge: { text: "Open source", variant: "oss", license: "Apache-2.0" },
            freshness_at: "2026-06-01T00:00:00Z",
            rating: { average: 0, count: 0 },
            vendor_logo_key: null,
            permalink: "https://marketplace.cinatra.ai/product/blog-skills",
          },
        ],
        total: 1,
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionList({ kind: "skill", query: "blog", limit: 10, offset: 0 });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-list",
      arguments: { kind: "skill", query: "blog", limit: 10, offset: 0 },
    });
    expect(out.total).toBe(1);
    expect(out.items[0].package_name).toBe("@cinatra-ai/blog-skills");
    expect(out.items[0].version).toBe("0.1.0");
  });

  it("extensionList defaults to empty args and parses JSON text fallback", async () => {
    callToolMock.mockResolvedValue({
      content: [{ type: "text", text: '{"items":[],"total":0}' }],
    });
    const out = await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionList();
    expect(callToolMock).toHaveBeenCalledWith({ name: "cinatra-extension-list", arguments: {} });
    expect(out.items).toEqual([]);
    expect(out.total).toBe(0);
  });

  it("extensionList propagates a tool isError as MarketplaceMcpError (no swallow)", async () => {
    callToolMock.mockResolvedValue({ isError: true, content: [{ type: "text", text: "boom" }] });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionList(),
    ).rejects.toBeInstanceOf(MarketplaceMcpError);
  });

  it("fetchPublicMarketplaceExtensionList uses the anonymous REST catalog without Authorization", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const out = await fetchPublicMarketplaceExtensionList(
        { kind: "skill", query: "blog", limit: 10, offset: 20 },
        { baseUrl: "https://mk.test" },
      );

      expect(out).toEqual({ items: [], total: 0 });
      const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
      expect(url.toString()).toBe(
        "https://mk.test/wp-json/cinatra/v1/extensions?kind=skill&query=blog&limit=10&offset=20",
      );
      expect(init.headers).toEqual({ Accept: "application/json" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionList throws MarketplaceMcpError on non-404 5xx responses", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("bad gateway", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" }),
      ).rejects.toMatchObject({ httpStatus: 502 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionList throws MarketplaceMcpError when the response is not JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("not json", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" }),
      ).rejects.toBeInstanceOf(MarketplaceMcpError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionDetail uses anonymous REST detail without Authorization", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          name: "@example/desk-research-agent",
          scope: "example",
          extension_name: "desk-research-agent",
          kind: "agent",
          latest_version: "0.1.16",
          description: "Research the web.",
          current_visibility: "public",
          last_published_at: "2026-06-07T00:00:00Z",
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const out = await fetchPublicMarketplaceExtensionDetail(
        { packageName: "@example/desk-research-agent" },
        { baseUrl: "https://mk.test" },
      );

      const [url, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
      expect(url.toString()).toBe(
        "https://mk.test/wp-json/cinatra/v1/extensions/example/desk-research-agent",
      );
      expect(init.headers).toEqual({ Accept: "application/json" });
      expect(out.packageName).toBe("@example/desk-research-agent");
      expect(out.kind).toBe("agent");
      expect(out.latestVersion).toBe("0.1.16");
      expect(out.currentVisibility).toBe("public");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionDetail maps the in-app modal contract (rating/reviews/vendor)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          name: "@vendor/weather-agent",
          scope: "vendor",
          extension_name: "weather-agent",
          kind: "agent",
          kind_label: "Agent",
          display_name: "Weather Agent",
          latest_version: "3.1.0",
          description: "Forecasts.",
          current_visibility: "public",
          freshness_at: "2026-06-20T10:00:00Z",
          install_count: 128,
          permalink: "https://marketplace.cinatra.ai/product/weather-agent",
          badge: { text: "Open source", variant: "oss", license: "MIT" },
          icon_url: { url: "https://cdn.example/i.png", width: 46, height: 46 },
          compatible_up_to: "0.2.0",
          rating_summary: { average: 4.5, total: 2, counts: { "5": 1, "4": 1 } },
          reviews: [
            { author: "Grace", verified_owner: true, date: "2026-06-21T08:00:00Z", rating: 5, text: "Accurate." },
            { author: "Ada", verified_owner: false, date: "2026-06-19T08:00:00Z", rating: 4, text: "Handy." },
          ],
          vendor: { name: "WeatherWorks", slug: "weatherworks", store_url: "https://marketplace.cinatra.ai/store/weatherworks/" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const out = await fetchPublicMarketplaceExtensionDetail(
        { packageName: "@vendor/weather-agent" },
        { baseUrl: "https://mk.test" },
      );

      expect(out.displayName).toBe("Weather Agent");
      expect(out.kindLabel).toBe("Agent");
      expect(out.commerceBadge).toEqual({ text: "Open source", variant: "oss", license: "MIT" });
      expect(out.freshnessAt).toBe("2026-06-20T10:00:00Z");
      expect(out.installCount).toBe(128);
      expect(out.permalink).toBe("https://marketplace.cinatra.ai/product/weather-agent");
      expect(out.iconUrl).toBe("https://cdn.example/i.png");
      // §V "Compatible up to" specs row source (snake_case wire mapping).
      expect(out.compatibleUpTo).toBe("0.2.0");
      expect(out.ratingSummary).toEqual({
        average: 4.5,
        total: 2,
        counts: { "1": 0, "2": 0, "3": 0, "4": 1, "5": 1 },
      });
      expect(out.reviews).toEqual([
        { author: "Grace", verifiedOwner: true, date: "2026-06-21T08:00:00Z", rating: 5, text: "Accurate." },
        { author: "Ada", verifiedOwner: false, date: "2026-06-19T08:00:00Z", rating: 4, text: "Handy." },
      ]);
      expect(out.vendor).toEqual({
        name: "WeatherWorks",
        slug: "weatherworks",
        storeUrl: "https://marketplace.cinatra.ai/store/weatherworks/",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionDetail drops a non-http vendor store URL and defaults an absent modal contract", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          name: "@vendor/plain-agent",
          scope: "vendor",
          extension_name: "plain-agent",
          kind: "agent",
          latest_version: "1.0.0",
          current_visibility: "public",
          // A tampered store URL must never survive to the client.
          vendor: { name: "Sneaky", slug: "sneaky", store_url: "javascript:alert(1)" },
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const out = await fetchPublicMarketplaceExtensionDetail(
        { packageName: "@vendor/plain-agent" },
        { baseUrl: "https://mk.test" },
      );
      expect(out.vendor).toEqual({ name: "Sneaky", slug: "sneaky", storeUrl: null });
      // Absent modal-contract fields default safely (older payload shape).
      expect(out.ratingSummary).toBeNull();
      expect(out.reviews).toEqual([]);
      expect(out.installCount).toBeNull();
      expect(out.commerceBadge).toBeNull();
      expect(out.compatibleUpTo).toBeNull();
      // displayName falls back to name when display_name is absent.
      expect(out.displayName).toBe("@vendor/plain-agent");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionDetail maps public REST 404 to MarketplaceMcpError without fallback", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("not found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        fetchPublicMarketplaceExtensionDetail(
          { packageName: "@scope/missing" },
          { baseUrl: "https://mk.test" },
        ),
      ).rejects.toMatchObject({ httpStatus: 404 });
      expect(connectMock).not.toHaveBeenCalled();
      expect(callToolMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fetchPublicMarketplaceExtensionDetail throws MarketplaceMcpError when the response is not JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("not json", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        fetchPublicMarketplaceExtensionDetail(
          { packageName: "@scope/ext" },
          { baseUrl: "https://mk.test" },
        ),
      ).rejects.toBeInstanceOf(MarketplaceMcpError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("extensionSubmitForReview targets the right tool with the input shape", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: { submission_id: "sub-1", target_final_identity: "@acme/foo@1.0.0", status: "pending", idempotent_replay: false },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const result = await client.extensionSubmitForReview({
      namespace: "@acme",
      extension_name: "foo",
      version: "1.0.0",
      artifact_digest_sha256: "a".repeat(64),
      artifact_size_bytes: 12,
      tarball_base64: "AAAA",
    });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submit-for-review",
      arguments: expect.objectContaining({ namespace: "@acme", extension_name: "foo", version: "1.0.0" }),
    });
    expect(result.submission_id).toBe("sub-1");
    expect(result.idempotent_replay).toBe(false);
  });

  it("extensionSubmissionListSelf calls the right tool with empty args", async () => {
    callToolMock.mockResolvedValue({ structuredContent: { submissions: [] } });
    await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionListSelf();
    expect(callToolMock).toHaveBeenCalledWith({ name: "cinatra-extension-submission-list-self", arguments: {} });
  });

  it("extensionSubmissionListSelf passes state, date and link and cuts a refused attempt to what and when", async () => {
    const submission = {
      namespace: "@acme",
      extension_name: "foo",
      version: "1.0.0",
      state: "online",
      since: "2026-03-04 08:00:00",
      url: "https://mk.test/product/foo/",
    };
    const sent = {
      namespace: "@acme",
      extension_name: "foo",
      version: "1.1.0",
      status: "rejected",
      submitted_at: "2026-03-05 09:30:00",
    };
    callToolMock.mockResolvedValue({
      structuredContent: {
        submissions: [submission],
        attempts: [{ ...sent, code: "c", sentence: "s", correction: "f", file: "p" }],
      },
    });
    const out = await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionListSelf();
    expect(out).toStrictEqual({ submissions: [submission], attempts: [sent] });
  });

  it("extensionSubmissionListSelf passes on no attempts where the list of them is none", async () => {
    callToolMock.mockResolvedValue({ structuredContent: { submissions: [], attempts: { sentence: "s" } } });
    const out = await createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionListSelf();
    expect(out).toStrictEqual({ submissions: [], attempts: null });
  });

  it("a refused submission carries where it is listed, as text only", async () => {
    const refusalOf = async (refusal: object) => {
      callToolMock.mockResolvedValue({
        isError: true,
        content: [{ type: "text", text: "no" }],
        _meta: { "ai.cinatra/refusal": refusal },
      });
      const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
      return client.extensionSubmissionListSelf().then(
        () => undefined,
        (error: { refusal?: unknown }) => error.refusal,
      );
    };
    const told = { state: "rejected", since: "2026-03-01 10:00:00", url: "https://mk.test/product/w/" };
    expect(await refusalOf({ code: "cinatra.license_missing", ...told, sentence: "s" }))
      .toStrictEqual({ code: "cinatra.license_missing", ...told });
    expect(await refusalOf({ code: "cinatra.deps_invalid", deps: [], ...told }))
      .toStrictEqual({ code: "cinatra.deps_invalid", deps: [], ...told });
    expect(await refusalOf({ code: "cinatra.license_missing", state: 1, since: null, url: ["u"] }))
      .toStrictEqual({ code: "cinatra.license_missing" });
  });

  describe("why nothing of a call arrived", () => {
    const failure = async (where: "connect" | "call", error: unknown) => {
      if (where === "connect") connectMock.mockRejectedValueOnce(error);
      else callToolMock.mockRejectedValueOnce(error);
      const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
      const thrown = await client.extensionSubmissionListSelf().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(thrown).toBe(error);
      return whyNothingArrived(thrown);
    };
    const unbranded = () => new TypeError("fetch failed");
    const branded = () => Object.assign(new TypeError("fetch failed"), { [MARKETPLACE_CONNECT_FAILURE]: true });
    const http = (status: number) =>
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "refused", { status, statusText: "x" });
    const timeout = () => new SdkError(SdkErrorCode.RequestTimeout, "Request timed out");
    const probe = (cause: unknown) => new SdkError(SdkErrorCode.EraNegotiationFailed, "probe failed", { cause });

    it.each([
      ["no server answers", "connect" as const, branded()],
      ["no server answers the probe", "connect" as const, probe(branded())],
      ["a server fault before the call", "connect" as const, http(502)],
      ["a timeout before the call", "connect" as const, timeout()],
      ["a timeout of the probe", "connect" as const, probe(timeout())],
    ])("is unreachable when %s", async (_what, where, error) => {
      expect(await failure(where, error)).toBe("unreachable");
    });

    it.each([
      ["a timeout after the call was sent", "call" as const, timeout()],
      ["a connection lost after the call was sent", "call" as const, unbranded()],
      ["a server fault on the call", "call" as const, http(502)],
      ["a refusal of the token before the call", "connect" as const, http(401)],
      ["an answer before the call that is no fault of the server", "connect" as const, new SyntaxError("not JSON")],
    ])("names no reason after %s", async (_what, where, error) => {
      expect(await failure(where, error)).toBeNull();
    });

    it("is the size when the server refuses the call with 413", async () => {
      expect(await failure("call", http(413))).toBe("too-large");
    });
  });

  it("extensionSubmissionListAdmin forwards status filter and defaults to empty input", async () => {
    callToolMock.mockResolvedValue({ structuredContent: { submissions: [] } });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    await client.extensionSubmissionListAdmin({ status: "approved", limit: 10 });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submission-list-admin",
      arguments: { status: "approved", limit: 10 },
    });

    callToolMock.mockClear();
    await client.extensionSubmissionListAdmin();
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submission-list-admin",
      arguments: {},
    });
  });

  it("extensionSubmissionWithdraw forwards submission_id", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: { submission_id: "sub-1", status: "withdrawn" },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    await client.extensionSubmissionWithdraw({ submission_id: "sub-1" });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submission-withdraw",
      arguments: { submission_id: "sub-1" },
    });
  });

  it("extensionSubmissionApprove forwards submission_id", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        submission_id: "sub-1",
        status: "approved",
        promotion_state: "in_flight",
        target_final_identity: "@acme/foo@1.0.0",
        promotion_error: null,
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    await client.extensionSubmissionApprove({ submission_id: "sub-1" });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submission-approve",
      arguments: { submission_id: "sub-1" },
    });
  });

  it("extensionSubmissionReject forwards both submission_id and reason", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: { submission_id: "sub-1", status: "rejected" },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    await client.extensionSubmissionReject({
      submission_id: "sub-1",
      reason: "missing license",
    });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submission-reject",
      arguments: { submission_id: "sub-1", reason: "missing license" },
    });
  });

  // ---------------------------------------------------------------------------
  // Structured DECISION errors (#1046). The moderation decide methods
  // (extension-submission + vendor-application approve/reject) opt into
  // preserving refusal-class statuses so a separation-of-duties 409 surfaces
  // with its status + machine-readable code + message instead of collapsing to a
  // generic 502 that is indistinguishable from a transient failure. The decide
  // abilities return a WP_Error(code, message, ['status'=>N]) whose shape is
  // identical to the grant-refresh refusal seam and travels the same MCP
  // envelope path, so the same conservative preservation applies.
  // ---------------------------------------------------------------------------

  const SOD_CODE = "cinatra.approver_separation_violation";
  const SOD_MESSAGE =
    "Separation of duties: the approver must not be the submitter, the submission vendor owner, or the namespace owner.";
  // The realistic marketplace refusal envelope: the WP_Error surfaces as an
  // isError result carrying the code + message + `data.status` in BOTH
  // structuredContent and a JSON text block (the cinatra client reads either).
  const sodRefusal = () => ({
    isError: true as const,
    structuredContent: { code: SOD_CODE, message: SOD_MESSAGE, data: { status: 409 } },
    content: [
      {
        type: "text",
        text: JSON.stringify({ code: SOD_CODE, message: SOD_MESSAGE, data: { status: 409 } }),
      },
    ],
  });

  const decisionMethods: ReadonlyArray<[string, () => Promise<unknown>]> = [
    [
      "extensionSubmissionApprove",
      () =>
        createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionApprove({
          submission_id: "sub-1",
        }),
    ],
    [
      "extensionSubmissionReject",
      () =>
        createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionReject({
          submission_id: "sub-1",
          reason: "not yours to approve",
        }),
    ],
    [
      "vendorApplicationApprove",
      () =>
        createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorApplicationApprove({
          application_id: "app-1",
        }),
    ],
    [
      "vendorApplicationReject",
      () =>
        createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorApplicationReject({
          application_id: "app-1",
          decision_reason: "not yours to approve",
        }),
    ],
  ];

  it.each(decisionMethods)(
    "%s preserves a 409 separation-of-duties refusal with status + code + message",
    async (_name, call) => {
      callToolMock.mockResolvedValue(sodRefusal());
      const promise = call();
      await expect(promise).rejects.toBeInstanceOf(MarketplaceMcpError);
      await expect(promise).rejects.toMatchObject({
        httpStatus: 409,
        // The machine-readable code + message ride in responseBody (the seam the
        // decision helpers / cm-error classifier read) AND the message.
        responseBody: expect.stringContaining(SOD_CODE),
        message: expect.stringContaining(SOD_MESSAGE),
      });
    },
  );

  it("preserves the 409 status from a structuredContent-only refusal (no text block)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: SOD_CODE, message: SOD_MESSAGE, data: { status: 409 } },
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionApprove({
        submission_id: "sub-1",
      }),
    ).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("preserves the 409 status + code from a JSON text-block-only refusal (no structuredContent)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      content: [
        { type: "text", text: JSON.stringify({ code: SOD_CODE, message: SOD_MESSAGE, status: 409 }) },
      ],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorApplicationApprove({
        application_id: "app-1",
      }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      responseBody: expect.stringContaining(SOD_CODE),
    });
  });

  it("preserves a 403 not-authorized refusal on a decision method", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "cinatra.forbidden", data: { status: 403 } },
      content: [{ type: "text", text: "not a moderator" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).vendorApplicationReject({
        application_id: "app-1",
        decision_reason: "x",
      }),
    ).rejects.toMatchObject({ httpStatus: 403 });
  });

  it("does NOT preserve a non-refusal status on a decision method (500 stays 502) — scoped opt-in", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "cinatra.unexpected", data: { status: 500 } },
      content: [{ type: "text", text: "boom" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionApprove({
        submission_id: "sub-1",
      }),
    ).rejects.toMatchObject({ httpStatus: 502 });
  });

  it("leaves a non-decision method unchanged (extensionSubmissionWithdraw 409 collapses to 502)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "cinatra.submission_not_pending", data: { status: 409 } },
      content: [{ type: "text", text: "not pending" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionSubmissionWithdraw({
        submission_id: "sub-1",
      }),
    ).rejects.toMatchObject({ httpStatus: 502 });
  });

  it("extensionSubmissionPromotionRetry forwards submission_id", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        submission_id: "sub-1",
        status: "approved",
        promotion_state: "in_flight",
        promotion_error: null,
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    await client.extensionSubmissionPromotionRetry({ submission_id: "sub-1" });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-submission-promotion-retry",
      arguments: { submission_id: "sub-1" },
    });
  });

  it("extensionGet targets cinatra-extension-get and maps the snake_case wire to what the page reads (kind, latestVersion, currentVisibility)", async () => {
    // The live ability returns snake_case (current_visibility / latest_version /
    // kind). The page reads detail.kind, detail.latestVersion, detail.currentVisibility.
    callToolMock.mockResolvedValue({
      structuredContent: {
        package_name: "@cinatra-ai/blog-skills",
        name: "Blog skills",
        description: "Blog skills bundle",
        kind: "skill",
        category: "skill",
        latest_version: "0.1.0",
        vendor_slug: "cinatra-ai",
        icon_asset_url: null,
        publication_state: "published",
        current_visibility: "public",
        long_description: null,
        readme_markdown: "# Readme",
        marketplace_assets: [],
        license: "Apache-2.0",
        version_history: [{ version: "0.1.0", released_at: "2026-06-01T00:00:00Z", state: "approved" }],
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionGet({ packageName: "@cinatra-ai/blog-skills" });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-get",
      arguments: { packageName: "@cinatra-ai/blog-skills" },
    });
    // The three fields the page reads must be defined (snake → camel mapping ran).
    expect(out.kind).toBe("skill");
    expect(out.latestVersion).toBe("0.1.0");
    expect(out.currentVisibility).toBe("public");
    // Rest of the wire is mapped too.
    expect(out.packageName).toBe("@cinatra-ai/blog-skills");
    expect(out.vendorSlug).toBe("cinatra-ai");
    expect(out.publicationState).toBe("published");
    expect(out.readmeMarkdown).toBe("# Readme");
    expect(out.versionHistory).toEqual([
      { version: "0.1.0", releasedAt: "2026-06-01T00:00:00Z", state: "approved" },
    ]);
  });

  it("extensionGet maps current_visibility:'unknown' (200 not-found shape, null kind/version) → currentVisibility 'unknown' for the page to notFound()", async () => {
    // The ability returns 200 (NOT a 404 throw) for a missing/unlisted package,
    // with current_visibility:"unknown" and null kind/version. The page treats
    // currentVisibility !== "public" as notFound().
    callToolMock.mockResolvedValue({
      structuredContent: {
        package_name: "@scope/missing",
        name: null,
        kind: null,
        latest_version: null,
        current_visibility: "unknown",
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionGet({ packageName: "@scope/missing" });
    expect(out.currentVisibility).toBe("unknown");
    expect(out.latestVersion).toBeNull();
    // null kind coalesces to the legacy "agent" default in the mapper.
    expect(out.kind).toBe("agent");
  });

  it("extensionGet maps current_visibility:'private' → currentVisibility 'private' (not visible to this caller → page notFound())", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        package_name: "@scope/private-ext",
        name: "Private ext",
        kind: "agent",
        latest_version: "2.0.0",
        current_visibility: "private",
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionGet({ packageName: "@scope/private-ext" });
    expect(out.currentVisibility).toBe("private");
    // Even though it is "listed" with a version, "private" is NOT public → the
    // page's `detail.currentVisibility !== "public"` guard fires notFound().
    expect(out.currentVisibility === "public").toBe(false);
  });

  it("extensionGet defaults currentVisibility to 'unknown' when the wire omits the field entirely (fail-closed)", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        package_name: "@scope/no-visibility",
        kind: "agent",
        latest_version: "1.0.0",
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionGet({ packageName: "@scope/no-visibility" });
    // An absent visibility field is NOT treated as public — the page notFound()s.
    expect(out.currentVisibility).toBe("unknown");
  });

  it("extensionInstallAuthorize targets cinatra-extension-install-authorize with snake_case input", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        grant: "opaque.grant.value",
        kind: "agent",
        resolved_version: "1.2.3",
        broker_base_url: "https://marketplace.cinatra.ai/install/v1",
        closure: [{ name: "@scope/dep", version: "1.0.0" }],
        expires_at: 1_780_000_000,
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionInstallAuthorize({
      package_name: "@scope/ext",
      version: "1.2.3",
    });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-install-authorize",
      arguments: { package_name: "@scope/ext", version: "1.2.3" },
    });
    expect(out.grant).toBe("opaque.grant.value");
    expect(out.broker_base_url).toBe("https://marketplace.cinatra.ai/install/v1");
    expect(out.resolved_version).toBe("1.2.3");
    expect(out.closure).toEqual([{ name: "@scope/dep", version: "1.0.0" }]);
  });

  it("the stand-in gives the install expiry in the form the real client hands on", async () => {
    callToolMock.mockResolvedValue({ structuredContent: { expires_at: 1_780_000_000 } });
    const input = { package_name: "@scope/ext", version: "1.2.3" };
    const real = await createHttpMarketplaceMcpClient({
      baseUrl: "https://mk.test",
    }).extensionInstallAuthorize(input);
    const standIn = await createMockMarketplaceMcpClient().extensionInstallAuthorize(input);
    expect(real.expires_at).toBe(1_780_000_000);
    expect(typeof standIn.expires_at).toBe(typeof real.expires_at);
  });

  it("extensionGet not-found result yields MarketplaceMcpError with httpStatus 404 (structuredContent code)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "not_found", message: "no such package" },
      content: [{ type: "text", text: "no such package" }],
    });
    const promise = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionGet({
      packageName: "@scope/missing",
    });
    await expect(promise).rejects.toBeInstanceOf(MarketplaceMcpError);
    await expect(promise).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("extensionGet not-found result yields httpStatus 404 from a JSON text block (no structuredContent)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: '{"code":"rest_post_invalid_id","status":404}' }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionGet({
        packageName: "@scope/missing",
      }),
    ).rejects.toMatchObject({ httpStatus: 404 });
  });

  it("extensionGet non-not-found error keeps httpStatus 502 (no false-positive downgrade)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "forbidden", status: 403 },
      content: [{ type: "text", text: "could not find a valid bearer token" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionGet({
        packageName: "@scope/ext",
      }),
    ).rejects.toMatchObject({ httpStatus: 502 });
  });

  it("extensionInstallAuthorize propagates a tool isError as MarketplaceMcpError (denial)", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "not entitled" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionInstallAuthorize({
        package_name: "@scope/ext",
        version: "1.2.3",
      }),
    ).rejects.toBeInstanceOf(MarketplaceMcpError);
  });

  it("extensionInstallGrantRefresh targets cinatra-extension-install-grant-refresh with {grant} and maps the integer expiry", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        grant: "refreshed.opaque.grant",
        resolved_version: "1.2.3",
        broker_base_url: "https://marketplace.cinatra.ai/install/v1",
        closure: [{ name: "@scope/dep", version: "1.0.0" }],
        expires_at: 1_780_000_000,
        closure_hash: "a".repeat(64),
        op: "op-123",
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.extensionInstallGrantRefresh({ grant: "current.opaque.grant" });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-extension-install-grant-refresh",
      arguments: { grant: "current.opaque.grant" },
    });
    expect(out.grant).toBe("refreshed.opaque.grant");
    // expires_at is an INTEGER (epoch seconds), not an ISO string.
    expect(out.expires_at).toBe(1_780_000_000);
    expect(out.closure_hash).toBe("a".repeat(64));
    expect(out.op).toBe("op-123");
  });

  it("extensionInstallGrantRefresh preserves a 409 closure_changed on httpStatus", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "cinatra.install_closure_changed", data: { status: 409 } },
      content: [{ type: "text", text: "closure changed" }],
    });
    const promise = createHttpMarketplaceMcpClient({
      baseUrl: "https://mk.test",
    }).extensionInstallGrantRefresh({ grant: "g" });
    await expect(promise).rejects.toBeInstanceOf(MarketplaceMcpError);
    await expect(promise).rejects.toMatchObject({ httpStatus: 409 });
  });

  it("extensionInstallGrantRefresh preserves a 429 rate_limited on httpStatus", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { code: "cinatra.install_refresh_rate_limited", status: 429 },
      content: [{ type: "text", text: "rate limited" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionInstallGrantRefresh({
        grant: "g",
      }),
    ).rejects.toMatchObject({ httpStatus: 429 });
  });

  it("extensionInstallGrantRefresh preserves a 403 op_deadline on httpStatus", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: '{"status":403,"code":"op_deadline"}' }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionInstallGrantRefresh({
        grant: "g",
      }),
    ).rejects.toMatchObject({ httpStatus: 403 });
  });

  it("extensionInstallGrantRefresh preserves a 503 internal on httpStatus", async () => {
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { status: 503, code: "internal" },
      content: [{ type: "text", text: "internal" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionInstallGrantRefresh({
        grant: "g",
      }),
    ).rejects.toMatchObject({ httpStatus: 503 });
  });

  it("extensionInstallGrantRefresh keeps an UNLISTED status at 502 (only the allowlist is preserved)", async () => {
    // 418 is not in the refresh allowlist {403,404,409,429,503} → collapses to 502.
    callToolMock.mockResolvedValue({
      isError: true,
      structuredContent: { status: 418, code: "teapot" },
      content: [{ type: "text", text: "teapot" }],
    });
    await expect(
      createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" }).extensionInstallGrantRefresh({
        grant: "g",
      }),
    ).rejects.toMatchObject({ httpStatus: 502 });
  });

  it("instanceAttachSelf forwards the gatekept_install flag verbatim when supplied", async () => {
    callToolMock.mockResolvedValue({
      structuredContent: {
        marketplace_user_id: 1,
        marketplace_username: "cinatra-instance-abc",
        marketplace_token: "tok",
        attached_at: "2026-06-04T00:00:00Z",
        rotated: false,
      },
    });
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test" });
    const out = await client.instanceAttachSelf({
      instance_id: "11111111-1111-4111-8111-111111111111",
      instance_attach_secret: "secret",
      display_name: "Inst",
      gatekept_install: true,
    });
    expect(callToolMock).toHaveBeenCalledWith({
      name: "cinatra-instance-attach-self",
      arguments: expect.objectContaining({ gatekept_install: true }),
    });
    // The gatekept-mode response omits verdaccio_* fields (optional on the type).
    expect(out.verdaccio_read_token).toBeUndefined();
    expect(out.verdaccio_username).toBeUndefined();
  });

  it("ignores a caller-supplied baseUrl in production (single hardcoded marketplace)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    callToolMock.mockResolvedValue({ structuredContent: {} });
    try {
      await createHttpMarketplaceMcpClient({ baseUrl: "https://evil.test" }).vendorGetSelf();
      const [url] = transportCtor.mock.calls[0];
      expect(url.toString()).toBe(`${MARKETPLACE_BASE_URL}/wp-json/cinatra/mcp`);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ---------------------------------------------------------------------------
// Failure-origin classification (cinatra#2218 L2b).
//
// This is the seam the offline-rename gate in
// `src/app/configuration/instance/actions.ts` fails OPEN on, so every case here
// is a security assertion, not a formatting one. The error classes are REAL
// (`importOriginal` above keeps them un-stubbed) and each construction below
// mirrors a shape that was MEASURED escaping a real connect/callTool cycle
// against a real peer.
// ---------------------------------------------------------------------------
describe("classifyMarketplaceFailure", () => {
  /** What `brandConnectFailures` stamps when the `fetch()` call itself rejects. */
  const asConnectFailure = <T extends object>(err: T): T => {
    Object.defineProperty(err, MARKETPLACE_CONNECT_FAILURE, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    return err;
  };

  it("reports a BRANDED connect failure as unreachable", () => {
    // What undici throws for DNS failure / ECONNREFUSED / a TLS error, branded by
    // the client's fetch wrapper. This is the ONLY origin the rename gate is
    // allowed to relax on (cinatra#396).
    expect(
      classifyMarketplaceFailure(
        asConnectFailure(
          Object.assign(new TypeError("fetch failed"), {
            cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
          }),
        ),
      ),
    ).toBe("unreachable");
  });

  it("does NOT report an UNBRANDED TypeError as unreachable — the class is not the evidence", () => {
    // `TypeError: terminated` is what undici raises when a response ARRIVED and
    // its body stream then died; `TypeError` also covers local Headers/URL
    // construction faults. Neither proves the marketplace was unreachable, and
    // treating the class as proof is the fail-open hazard this brand removes.
    expect(classifyMarketplaceFailure(new TypeError("terminated"))).toBe("indeterminate");
    expect(classifyMarketplaceFailure(new TypeError("fetch failed"))).toBe("indeterminate");
  });

  it("reports an unreachable peer as unreachable THROUGH the auto-mode negotiation wrapper", () => {
    // Measured: with `{ mode: 'auto' }` the `server/discover` probe fails first,
    // so a connect failure surfaces as SdkError(EraNegotiationFailed) rather than
    // a bare TypeError — with the original TypeError preserved on `.data.cause`.
    // If this regressed, choosing `auto` would silently break the cinatra#396
    // offline rename, which is exactly the coupling this classifier removes.
    const wrapped = new SdkError(
      SdkErrorCode.EraNegotiationFailed,
      "Version negotiation probe failed: fetch failed",
      { cause: asConnectFailure(new TypeError("fetch failed")) },
    );
    expect(classifyMarketplaceFailure(wrapped)).toBe("unreachable");

    // ...and an UNBRANDED cause through the same wrapper does not qualify.
    expect(
      classifyMarketplaceFailure(
        new SdkError(SdkErrorCode.EraNegotiationFailed, "probe failed", {
          cause: new TypeError("terminated"),
        }),
      ),
    ).toBe("indeterminate");
  });

  it("reports an HTTP status as peer-response — including one the negotiator labels EraNegotiationFailed", () => {
    expect(
      classifyMarketplaceFailure(
        new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Error POSTing to endpoint", {
          status: 503,
          statusText: "Service Unavailable",
        }),
      ),
    ).toBe("peer-response");

    // A probe answered HTTP 5xx carries the SAME code as the network-failure
    // wrapper above, on an SdkHttpError SUBCLASS. Measured. If the subclass were
    // not tested first, a reachable-but-erroring marketplace would be reported
    // unreachable and the gate would fail OPEN.
    expect(
      classifyMarketplaceFailure(
        new SdkHttpError(
          SdkErrorCode.EraNegotiationFailed,
          "Version negotiation failed: the server answered the probe with HTTP 503",
          { status: 503, statusText: "Service Unavailable" },
        ),
      ),
    ).toBe("peer-response");
  });

  it("reports a JSON-RPC error as peer-response (ProtocolError is a separate class tree)", () => {
    expect(classifyMarketplaceFailure(new ProtocolError(-32603, "internal error"))).toBe(
      "peer-response",
    );
    expect(classifyMarketplaceFailure(new ProtocolError(-32010, "Unauthorized: User not authenticated"))).toBe(
      "peer-response",
    );
  });

  it("reports a structured ability error as peer-response", () => {
    expect(classifyMarketplaceFailure(new MarketplaceMcpError("bad gateway", 502, ""))).toBe(
      "peer-response",
    );
  });

  // -------------------------------------------------------------------------
  // The three measured escapes that a DENYLIST let through. Before this change
  // the gate enumerated {MarketplaceMcpError, StreamableHTTPError, McpError} and
  // failed OPEN on everything else, so each of these — all from a REACHABLE
  // marketplace — could relax the rename gate on a local instance.
  // -------------------------------------------------------------------------

  it("does NOT report a malformed 200 body as unreachable (SyntaxError, measured)", () => {
    expect(classifyMarketplaceFailure(new SyntaxError("Unexpected token n in JSON at position 1"))).toBe(
      "indeterminate",
    );
  });

  it("does NOT report a 403 insufficient_scope refusal as unreachable (measured)", () => {
    // The real class is InsufficientScopeError, which extends neither SdkError
    // nor ProtocolError; any Error outside both trees must land indeterminate.
    const insufficientScope = new Error('Insufficient scope: required "mcp:connect"');
    insufficientScope.name = "InsufficientScopeError";
    expect(classifyMarketplaceFailure(insufficientScope)).toBe("indeterminate");
  });

  it("does NOT report an unsupported negotiated revision as unreachable (plain Error, measured)", () => {
    expect(
      classifyMarketplaceFailure(new Error("Server's protocol version is not supported: 1999-01-01")),
    ).toBe("indeterminate");
  });

  it("does NOT report a timeout / closed connection / unexpected content as unreachable", () => {
    expect(
      classifyMarketplaceFailure(new SdkError(SdkErrorCode.RequestTimeout, "Request timed out")),
    ).toBe("indeterminate");
    expect(
      classifyMarketplaceFailure(new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed")),
    ).toBe("indeterminate");
    expect(
      classifyMarketplaceFailure(
        new SdkError(SdkErrorCode.ClientHttpUnexpectedContent, "Unexpected content type: text/plain"),
      ),
    ).toBe("indeterminate");
    expect(
      classifyMarketplaceFailure(new SdkError(SdkErrorCode.InvalidResult, "Invalid result for initialize")),
    ).toBe("indeterminate");
  });

  it("does NOT report a thrown non-Error as unreachable", () => {
    expect(classifyMarketplaceFailure(null)).toBe("indeterminate");
    expect(classifyMarketplaceFailure(undefined)).toBe("indeterminate");
    expect(classifyMarketplaceFailure("fetch failed")).toBe("indeterminate");
    expect(classifyMarketplaceFailure({ message: "fetch failed" })).toBe("indeterminate");
  });

  it("terminates on a self-referential negotiation cause chain", () => {
    const looped = new SdkError(SdkErrorCode.EraNegotiationFailed, "loop", {}) as SdkError & {
      data: { cause?: unknown };
    };
    looped.data.cause = looped;
    expect(classifyMarketplaceFailure(looped)).toBe("indeterminate");
  });
});

// ---------------------------------------------------------------------------
// THE FAIL-OPEN HAZARD THIS PR'S ATOMICITY CONSTRAINT EXISTS FOR.
//
// The pre-migration gate discriminated by CLASS NAME on the v1 SDK. Migrating
// this client without migrating that gate in the same change would leave the
// gate matching classes the client can no longer raise — so a REACHABLE,
// erroring marketplace would look like an unreachable one and the rename gate
// would fail OPEN.
//
// This reproduces the old predicate exactly (as a local counterfactual, so the
// repo keeps no live v1 dependency for it) and proves it now misses; the
// classifier above is the green side.
// ---------------------------------------------------------------------------
describe("counterfactual: the v1 denylist fails OPEN on the v2 error classes", () => {
  /** The gate's pre-migration test, verbatim in behaviour. */
  const v1MarketplaceAnswered = (err: unknown): boolean =>
    err instanceof MarketplaceMcpError ||
    // `instanceof StreamableHTTPError` / `instanceof McpError` against the v1
    // package — reproduced by name because those classes no longer exist here.
    (err instanceof Error &&
      (err.constructor.name === "StreamableHTTPError" || err.constructor.name === "McpError"));

  const v2Errors: ReadonlyArray<[string, unknown]> = [
    [
      "SdkHttpError (was StreamableHTTPError)",
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Error POSTing to endpoint", {
        status: 503,
      }),
    ],
    ["ProtocolError (was McpError)", new ProtocolError(-32603, "internal error")],
  ];

  it.each(v2Errors)("%s is MISSED by the v1 predicate (would fail OPEN)", (_label, err) => {
    expect(v1MarketplaceAnswered(err)).toBe(false);
  });

  it.each(v2Errors)("%s is caught by the migrated classifier (fails CLOSED)", (_label, err) => {
    expect(classifyMarketplaceFailure(err)).toBe("peer-response");
  });

  it("both predicates still agree on the two cases that did NOT change class", () => {
    const structured = new MarketplaceMcpError("bad gateway", 502, "");
    expect(v1MarketplaceAnswered(structured)).toBe(true);
    expect(classifyMarketplaceFailure(structured)).toBe("peer-response");

    const offline = Object.defineProperty(new TypeError("fetch failed"), MARKETPLACE_CONNECT_FAILURE, {
      value: true,
      enumerable: false,
      configurable: true,
    });
    expect(v1MarketplaceAnswered(offline)).toBe(false);
    expect(classifyMarketplaceFailure(offline)).toBe("unreachable");
  });
});

describe("resolveMarketplaceBaseUrl", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("honors MARKETPLACE_BASE_URL override outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("MARKETPLACE_BASE_URL", "http://localhost:8081/");
    expect(resolveMarketplaceBaseUrl()).toBe("http://localhost:8081");
  });

  it("ignores the override in production (single hardcoded marketplace)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MARKETPLACE_BASE_URL", "http://evil.test");
    expect(resolveMarketplaceBaseUrl()).toBe(MARKETPLACE_BASE_URL);
  });
});


// ---------------------------------------------------------------------------
// cinatra#2539 — the anonymous public catalog reads are BOUNDED.
//
// `/configuration/marketplace` renders server-side off these two helpers, so an
// unbounded `fetch` let a storefront that accepts the connection and then
// stalls pin the render for undici's 300 s default — a page the viewer cannot
// cancel. Each test drives the REAL `AbortSignal.timeout` (shortened via the
// env override) against a fetch stub that only settles when the signal fires,
// so what is proven is the whole chain: the bound is attached, it trips, and it
// is mapped to a failure the taxonomy classifies honestly.
// ---------------------------------------------------------------------------
describe("public catalog reads are bounded (cinatra#2539)", () => {
  /** A fetch that NEVER answers on its own — it settles only when aborted. */
  function stallingFetch() {
    return vi.fn((_url: URL, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    });
  }

  const previousTimeout = process.env.MARKETPLACE_PUBLIC_CATALOG_TIMEOUT_MS;

  beforeEach(() => {
    process.env.MARKETPLACE_PUBLIC_CATALOG_TIMEOUT_MS = "25";
  });

  afterEach(() => {
    if (previousTimeout === undefined) {
      delete process.env.MARKETPLACE_PUBLIC_CATALOG_TIMEOUT_MS;
    } else {
      process.env.MARKETPLACE_PUBLIC_CATALOG_TIMEOUT_MS = previousTimeout;
    }
    vi.unstubAllGlobals();
  });

  it("attaches an abort signal to the catalog request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" });

    const [, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // The bound must not change what the request IS — still anonymous, still GET.
    expect(init.method).toBe("GET");
    expect(init.headers).toEqual({ Accept: "application/json" });
  });

  it("a stalled storefront fails fast on the catalog read instead of hanging", async () => {
    vi.stubGlobal("fetch", stallingFetch());

    await expect(
      fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" }),
    ).rejects.toBeInstanceOf(MarketplacePublicCatalogTimeoutError);
  });

  it("a stalled storefront fails fast on the detail read too", async () => {
    vi.stubGlobal("fetch", stallingFetch());

    await expect(
      fetchPublicMarketplaceExtensionDetail(
        { packageName: "@scope/name" },
        { baseUrl: "https://mk.test" },
      ),
    ).rejects.toBeInstanceOf(MarketplacePublicCatalogTimeoutError);
  });

  it("classifies a blown bound as indeterminate — never as a peer response, never as unreachable", async () => {
    vi.stubGlobal("fetch", stallingFetch());

    const err = await fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" })
      .then(() => null)
      .catch((e: unknown) => e);

    // A timeout proves nothing about the marketplace: it neither answered
    // (peer-response) nor was shown to be unreachable. Anything that may only
    // relax a gate on a PROVEN-down marketplace must keep refusing.
    expect(classifyMarketplaceFailure(err)).toBe("indeterminate");
  });

  it("leaves non-timeout transport failures — and their connect-failure brand — untouched", async () => {
    const connectFailure = new TypeError("fetch failed");
    Object.defineProperty(connectFailure, MARKETPLACE_CONNECT_FAILURE, { value: true });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(connectFailure));

    const err = await fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(err).toBe(connectFailure);
    expect(classifyMarketplaceFailure(err)).toBe("unreachable");
  });

  it("falls back to the default ceiling when the override is not a positive number", async () => {
    // An unbounded browse read is the defect, so misconfiguration must not be
    // able to switch the bound off.
    process.env.MARKETPLACE_PUBLIC_CATALOG_TIMEOUT_MS = "0";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await fetchPublicMarketplaceExtensionList({}, { baseUrl: "https://mk.test" });

    const [, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect((init.signal as AbortSignal).aborted).toBe(false);
  });
});

describe("the declared license of the public detail", () => {
  it.each([
    ["a declared one", { license: "MIT" }, "MIT"],
    ["none declared", { license: null }, null],
    ["an empty text", { license: " " }, null],
    ["another type", { license: 7 }, null],
    ["an answer without the field", {}, null],
  ])("maps %s", async (_case, wire, expected) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ name: "@vendor/x", ...wire }), { status: 200 })),
    );
    try {
      const out = await fetchPublicMarketplaceExtensionDetail(
        { packageName: "@vendor/x" },
        { baseUrl: "https://mk.test" },
      );
      expect(out.license).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("the vendor's terms and privacy addresses of the public detail", () => {
  const OTHER = "https://vendor.example/other";

  async function read(wire: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ name: "@vendor/x", ...wire }), { status: 200 })),
    );
    try {
      return await fetchPublicMarketplaceExtensionDetail({ packageName: "@vendor/x" }, { baseUrl: "https://mk.test" });
    } finally {
      vi.unstubAllGlobals();
    }
  }

  const FIELDS = [
    ["terms_url", "termsUrl", "privacy_url", "privacyUrl"],
    ["privacy_url", "privacyUrl", "terms_url", "termsUrl"],
  ] as const;

  describe.each(FIELDS)("%s", (wireKey, key, otherWireKey, otherKey) => {
    it.each([
      "https://vendor.example",
      "https://vendor.example/terms",
      "https://vendor.example:8443/terms?lang=en#top",
      "HTTPS://Vendor.example/Terms",
      "https://vendor.example/a@b",
      "https://vendor.example?mail=a@b",
    ])("is given as sent: %s", async (address) => {
      const out = await read({ [wireKey]: address, [otherWireKey]: OTHER });
      expect([out[key], out[otherKey]]).toEqual([address, OTHER]);
    });

    it.each([
      ["null", null],
      ["an empty text", ""],
      ["a blank text", " "],
      ["a number", 7],
      ["a list", ["https://vendor.example"]],
      ["http", "http://vendor.example/terms"],
      ["another scheme", "ftp://vendor.example/terms"],
      ["a script", "javascript:alert(1)"],
      ["data", "data:text/plain,terms"],
      ["a relative address", "/terms"],
      ["no scheme", "//vendor.example/terms"],
      ["no slashes", "https:vendor.example/terms"],
      ["one slash", "https:/vendor.example/terms"],
      ["three slashes", "https:///vendor.example/terms"],
      ["no host", "https://"],
      ["a user", "https://user@vendor.example/terms"],
      ["a user and password", "https://user:secret@example.com/terms"],
      ["an empty sign-in part", "https://@vendor.example/terms"],
      ["backslashes", "https:\\\\vendor.example"],
      ["a backslash before a sign", "https://vendor.example\\@evil.example"],
      ["a leading space", " https://vendor.example/terms"],
      ["a trailing newline", "https://vendor.example/terms\n"],
      ["a space inside", "https://vendor.example/our terms"],
      ["a backslash for a slash", "https://vendor.example\\terms"],
      ["a newline after the host", "https://vendor.example\n"],
      ["a tab inside the host", "https://vendor.ex\tample/terms"],
      ["a text before it", "see https://vendor.example/terms"],
      ["a port out of range", "https://vendor.example:99999/terms"],
      ["a broken host", "https://[vendor/terms"],
    ])("is not given for %s", async (_case, address) => {
      const out = await read({ [wireKey]: address, [otherWireKey]: OTHER });
      expect([out[key], out[otherKey]]).toEqual([null, OTHER]);
    });

    it("is not given by an older answer without the field", async () => {
      const out = await read({ [otherWireKey]: OTHER });
      expect([out[key], out[otherKey]]).toEqual([null, OTHER]);
    });

    it("keeps the typed shape of a camelCase answer", async () => {
      const out = await read({ [key]: "https://vendor.example/terms" });
      expect(out[key]).toBe("https://vendor.example/terms");
    });
  });
});

describe("the address of a vendor's own license text in the public detail", () => {
  async function licenseUrlOf(wire: Record<string, unknown>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ name: "@vendor/x", ...wire }), { status: 200 })),
    );
    try {
      const out = await fetchPublicMarketplaceExtensionDetail({ packageName: "@vendor/x" }, { baseUrl: "https://mk.test" });
      return out.licenseUrl;
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it.each(["license_url", "licenseUrl"])("gives the https address sent as %s", async (key) => {
    const address = "https://vendor.example/license?v=2#text";
    expect(await licenseUrlOf({ [key]: address })).toBe(address);
  });

  it.each([
    ["an answer without the field", {}],
    ["null", { license_url: null }],
    ["an http address", { license_url: "http://vendor.example/license" }],
    ["a script", { license_url: "javascript:alert(1)" }],
    ["a user and password", { license_url: "https://user:secret@example.com/license" }],
    ["a relative address", { license_url: "/license" }],
    ["a number", { license_url: 7 }],
  ])("gives no address for %s", async (_case, wire) => {
    expect(await licenseUrlOf(wire)).toBeNull();
  });
});

describe("one repeat of a call with the key of a connection", () => {
  // Built from parts: the client only looks at how it begins.
  const KEY = ["cmk", "connection", "part"].join("_");
  const refused = (status: number, body: unknown, code: SdkErrorCode = SdkErrorCode.ClientHttpNotImplemented) =>
    new SdkHttpError(code, `Error POSTing to endpoint (HTTP ${status})`, { status, text: JSON.stringify(body) });
  const unknownSession = () => refused(404, { jsonrpc: "2.0", id: 1, error: { code: -32005, message: "Session not found" } });
  const tryAgain = () => refused(503, { code: "cinatra.temporarily_unavailable", data: { status: 503 } });
  const DONE = { structuredContent: { submission_id: "sub-1" } };

  beforeEach(() => {
    connectMock.mockReset().mockResolvedValue(undefined);
    callToolMock.mockReset();
  });

  async function submit(token: string) {
    const client = createHttpMarketplaceMcpClient({ baseUrl: "https://mk.test", token });
    const outcome = await client
      .extensionSubmitForReview({} as never)
      .then(() => "sent", () => "failed");
    return [outcome, connectMock.mock.calls.length, callToolMock.mock.calls.length];
  }

  it.each([
    ["the session is not known", unknownSession],
    ["the marketplace says to try again", tryAgain],
  ])("repeats the call once when %s", async (_what, failure) => {
    callToolMock.mockRejectedValueOnce(failure()).mockResolvedValue(DONE);
    expect(await submit(KEY)).toEqual(["sent", 2, 2]);
  });

  it("repeats once when the server answers 503 while connecting, whatever it says", async () => {
    connectMock.mockRejectedValueOnce(refused(503, "busy", SdkErrorCode.EraNegotiationFailed));
    callToolMock.mockResolvedValue(DONE);
    expect(await submit(KEY)).toEqual(["sent", 2, 1]);
  });

  it("repeats once only", async () => {
    callToolMock.mockRejectedValue(tryAgain());
    expect(await submit(KEY)).toEqual(["failed", 2, 2]);
  });

  it.each([
    ["a 503 that is not the marketplace's word to try again", () => refused(503, { code: "bad_gateway" })],
    ["a 503 without a body", () => new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "503", { status: 503 })],
    ["a 404 with another code", () => refused(404, { error: { code: -32601 } })],
    ["another server fault", () => refused(502, { code: "cinatra.temporarily_unavailable" })],
    ["a timeout", () => new SdkError(SdkErrorCode.RequestTimeout, "timed out")],
  ])("does not repeat after %s", async (_what, failure) => {
    callToolMock.mockRejectedValueOnce(failure()).mockResolvedValue(DONE);
    expect(await submit(KEY)).toEqual(["failed", 1, 1]);
  });

  it("does not repeat a refusal of the tool itself", async () => {
    callToolMock.mockResolvedValueOnce({ isError: true, content: [] }).mockResolvedValue(DONE);
    expect(await submit(KEY)).toEqual(["failed", 1, 1]);
  });

  it("repeats nothing for another login", async () => {
    callToolMock.mockRejectedValueOnce(unknownSession()).mockResolvedValue(DONE);
    expect(await submit("another-login")).toEqual(["failed", 1, 1]);
  });
});
