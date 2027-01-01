/**
 * The code of the marketplace's answer stands in the query of the callback
 * (marketplace#519). The framework records request addresses on its
 * spans and Sentry on its events; neither may keep that query.
 */
import { describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => [] as { name: string; attributes: Record<string, unknown> }[]);

vi.mock("@cinatra-ai/metric-cost-api", () => ({
  PostgresSpanExporter: class {
    export(spans: { name: string; attributes: Record<string, unknown> }[], done: (result: { code: number }) => void) {
      stored.push(...spans);
      done({ code: 0 });
    }
    async shutdown() {}
  },
}));

const CALLBACK = "/configuration/marketplace/connect/callback";
const QUERY = "?code=one-time-code&state=some-state";

describe("the stored spans", () => {
  it("keep the callback's path and not its query, and keep a neighbouring query", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    const { initializeOtelTracing, flushOtelTracing } = await import("@/lib/otel-bootstrap");
    await initializeOtelTracing();
    const { trace } = await import("@opentelemetry/api");
    const tracer = trace.getTracer("test");
    tracer
      .startSpan("GET", {
        attributes: { "http.target": `${CALLBACK}${QUERY}`, "url.query": QUERY.slice(1), "http.method": "GET" },
      })
      .end();
    tracer.startSpan("GET", { attributes: { "http.target": "/configuration/environment?tab=one" } }).end();
    tracer.startSpan("GET", { attributes: { "http.target": `${CALLBACK}s?tab=two`, "url.query": "tab=two" } }).end();
    // Neighbours on both sides of the path.
    const neighbours = [`${CALLBACK}.json?tab=one`, `/projects${CALLBACK}?tab=one`, `https://cinatra.example/projects${CALLBACK}?tab=one`];
    for (const target of neighbours) {
      tracer.startSpan("GET", { attributes: { "http.target": target, "url.query": "tab=one" } }).end();
    }
    // The whole address and a span name with the method lose theirs.
    tracer.startSpan("GET", { attributes: { "http.url": `https://cinatra.example${CALLBACK}${QUERY}`, name: `GET ${CALLBACK}${QUERY}` } }).end();
    // The span's own name is stored too.
    tracer.startSpan(`GET ${CALLBACK}${QUERY}`).end();
    await flushOtelTracing();
    vi.unstubAllEnvs();
    expect(stored.at(-1)!.name).toBe(`GET ${CALLBACK}`);
    expect(stored[0].name).toBe("GET");
    expect(stored.map((span) => span.attributes)).toEqual([
      { "http.target": CALLBACK, "http.method": "GET" },
      { "http.target": "/configuration/environment?tab=one" },
      { "http.target": `${CALLBACK}s?tab=two`, "url.query": "tab=two" },
      ...neighbours.map((target) => ({ "http.target": target, "url.query": "tab=one" })),
      { "http.url": `https://cinatra.example${CALLBACK}`, name: `GET ${CALLBACK}` },
      {},
    ]);
  });
});

describe("the Sentry events", () => {
  it.each(["beforeSend", "beforeSendTransaction"] as const)("%s takes the query out", async (hook) => {
    const { buildSentryClientOptions } = await import("@cinatra-ai/errors");
    const scrub = buildSentryClientOptions({ runtime: "node" })[hook] as
      | ((event: Record<string, unknown>, hint: object) => Record<string, unknown>)
      | undefined;
    expect(scrub, `a ${hook} hook`).toBeDefined();
    const event = scrub!({
      request: { url: `https://cinatra.example${CALLBACK}${QUERY}`, query_string: QUERY.slice(1) },
      contexts: { trace: { data: { "http.target": `${CALLBACK}${QUERY}` } } },
      spans: [{ description: `GET ${CALLBACK}${QUERY}` }],
    }, {});
    expect(JSON.stringify(event)).not.toContain("one-time-code");
    expect(JSON.stringify(event)).toContain(CALLBACK);
  });
});

describe("a real Sentry client", () => {
  // Its events hold its own live objects until they are put into an envelope.
  it("still delivers an error report and a transaction, without the code", async () => {
    const Sentry = await import("@sentry/nextjs");
    const { buildSentryClientOptions } = await import("@cinatra-ai/errors");
    const sent: string[] = [];
    Sentry.init({
      ...buildSentryClientOptions({ runtime: "node" }),
      dsn: "https://abc@example.com/1",
      defaultIntegrations: false,
      transport: () => ({
        send: async (envelope: unknown[]) => {
          sent.push(JSON.stringify(envelope[1]));
          return {};
        },
        flush: async () => true,
      }),
    });
    for (const kind of [{ message: "a report" }, { type: "transaction" as const }]) {
      Sentry.captureEvent({
        ...kind,
        transaction: `GET ${CALLBACK}`,
        request: { url: `https://cinatra.example${CALLBACK}${QUERY}`, query_string: QUERY.slice(1) },
        sdkProcessingMetadata: { capturedSpanScope: Sentry.getCurrentScope() },
      });
    }
    await Sentry.flush(2000);
    await Sentry.close(2000);
    const delivered = sent.join("\n");
    expect(delivered).toContain("a report");
    expect(delivered).toContain('"type":"transaction"');
    expect(delivered).not.toContain("one-time-code");
  });
});
