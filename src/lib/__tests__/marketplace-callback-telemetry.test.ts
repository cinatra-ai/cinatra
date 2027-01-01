/**
 * The code of the marketplace's answer stands beside its state in the query of
 * the callback (marketplace#519). Neither a stored span nor a Sentry event may
 * keep the values of such a pair, wherever it stands.
 */
import { describe, expect, it, vi } from "vitest";

const stored = vi.hoisted(() => [] as { name: string; attributes: unknown; events: { name: string; attributes?: unknown }[] }[]);

vi.mock("@cinatra-ai/metric-cost-api", () => ({
  PostgresSpanExporter: class {
    export(spans: (typeof stored)[number][], done: (result: { code: number }) => void) {
      stored.push(...spans);
      done({ code: 0 });
    }
    async shutdown() {}
  },
}));

const CALLBACK = "/configuration/marketplace/connect/callback";
const QUERY = "?code=one-time-code&state=some-state";
const FILTERED = "[Filtered]";

describe("the stored spans", () => {
  /** Every kind of place of a span, with the two values given. */
  const span = (code: string, state: string) => {
    const query = `code=${code}&iss=x&state=${state}`;
    const url = `https://cinatra.example/any/path?${query}`;
    return {
      name: `GET /any/path?${query}`,
      attributes: {
        "http.target": `/any/path?${query}`,
        "url.query": query,
        "http.url": url,
        "http.request.header.referer": [url],
      },
      event: { name: `redirect to ${url}`, attributes: { "url.full": url, "url.query": `?${query}` } },
    };
  };

  it("keep neither value, in the name, the attributes or an event", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    const { initializeOtelTracing, flushOtelTracing } = await import("@/lib/otel-bootstrap");
    await initializeOtelTracing();
    const { trace } = await import("@opentelemetry/api");
    const tracer = trace.getTracer("test");
    const sent = span("one-time-code", "some-state");
    tracer
      .startSpan(sent.name, { attributes: sent.attributes })
      .addEvent(sent.event.name, sent.event.attributes)
      .end();
    await flushOtelTracing();
    vi.unstubAllEnvs();
    const [kept] = stored;
    expect({
      name: kept.name,
      attributes: kept.attributes,
      event: { name: kept.events[0].name, attributes: kept.events[0].attributes },
    }).toEqual(span(FILTERED, FILTERED));
  });
});

describe.each(["beforeSend", "beforeSendTransaction"] as const)("the Sentry events, %s", (hook) => {
  const scrubbed = async (event: Record<string, unknown>) => {
    const { buildSentryClientOptions } = await import("@cinatra-ai/errors");
    const scrub = buildSentryClientOptions({ runtime: "node" })[hook] as
      | ((event: Record<string, unknown>, hint: object) => Record<string, unknown>)
      | undefined;
    expect(scrub, `a ${hook} hook`).toBeDefined();
    return scrub!(event, {});
  };

  /** Every kind of place of an event, with the two values given. */
  const event = (code: string, state: string) => {
    const query = `code=${code}&state=${state}`;
    // The address of another page, as when the referring page replaced the request's own.
    const url = `https://marketplace.cinatra.ai/any?${query}`;
    return {
      transaction: `GET /any/path?${query}`,
      message: `failed at ${url} after one try`,
      request: { url, query_string: query, headers: { referer: url } },
      contexts: {
        trace: {
          data: {
            "url.query": `?${query}`,
            pairs: [["iss", "x"], ["code", code], ["state", state]],
            query: { code, state, iss: "x" },
            fragment: `/any#${query}`,
          },
        },
      },
      spans: [{ description: `GET /any?${query}` }],
      breadcrumbs: [{ message: `from ${url}`, data: { to: url } }],
    };
  };

  it("keeps neither value of the pair, wherever it stands", async () => {
    expect(await scrubbed(event("one-time-code", "some-state"))).toEqual(event(FILTERED, FILTERED));
  });

  it("leaves a query or an object with only one of the two as it is", async () => {
    const one = () => ({
      message: "GET /a?code=abc&page=1 then /b?state=xyz",
      request: { url: "https://cinatra.example/a?state=xyz", query_string: "code=abc" },
      contexts: { trace: { data: { first: { code: "ECONNRESET" }, second: { state: "open" }, pairs: [["code", "abc"]] } } },
    });
    expect(await scrubbed(one())).toEqual(one());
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
