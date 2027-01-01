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

  it("reaches a pair however deep it lies", async () => {
    const deep = (code: string, state: string) => {
      const vars = { payload: { request: { query: { code, state } } } };
      let value: unknown = { exception: { values: [{ stacktrace: { frames: [{ vars }] } }] } };
      for (let level = 0; level < 30; level += 1) value = { level: value };
      return { contexts: { deep: value } };
    };
    expect(await scrubbed(deep("one-time-code", "some-state"))).toEqual(deep(FILTERED, FILTERED));
  });

  it("ends on an event that holds itself, and masks it", async () => {
    const circle: Record<string, unknown> = { code: "one-time-code", state: "some-state" };
    circle.again = circle;
    const event = await scrubbed({ contexts: { circle } });
    expect(event.contexts).toMatchObject({ circle: { code: FILTERED, state: FILTERED } });
  }, 5_000);

  it("does not enter what the SDK drops before sending", async () => {
    const live = () => ({ sdkProcessingMetadata: { scope: { code: "abc", state: "xyz" } } });
    expect(await scrubbed(live())).toEqual(live());
  });

  it("enters the same name one level down", async () => {
    const below = (code: string, state: string) => ({ extra: { sdkProcessingMetadata: { url: `/cb?code=${code}&state=${state}` } } });
    expect(await scrubbed(below("abc", "xyz"))).toEqual(below(FILTERED, FILTERED));
  });

  it("does not assign to a value it does not change", async () => {
    const read = Object.defineProperty({}, "url", { enumerable: true, get: () => "/a?page=1" });
    const event = await scrubbed({ contexts: { read } });
    expect((event.contexts as { read: { url: string } }).read.url).toBe("/a?page=1");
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

describe("a pair in a JSON text that an error report parses", () => {
  const body = (code: string, state: string) => JSON.stringify({ query: { code, state } });
  /** The JSON text itself, and one inside it. */
  const places = (code: string, state: string) => [body(code, state), JSON.stringify({ body: body(code, state) })];

  it.each([0, 1])("is not kept in the request data, extra or a breadcrumb (%i)", async (place) => {
    const { beforeSendFilter } = await import("@cinatra-ai/errors");
    const report = (code: string, state: string) => {
      const text = places(code, state)[place];
      return { request: { data: text }, extra: { body: text }, breadcrumbs: [{ data: { body: text } }] };
    };
    expect(beforeSendFilter(report("one-time-code", "some-state"))).toEqual(report(FILTERED, FILTERED));
  });

  it("is not kept under the name the SDK uses for its own property", async () => {
    const { beforeSendFilter } = await import("@cinatra-ai/errors");
    const report = (code: string, state: string) => ({
      request: { data: JSON.stringify({ sdkProcessingMetadata: { code, state } }) },
    });
    expect(beforeSendFilter(report("one-time-code", "some-state"))).toEqual(report(FILTERED, FILTERED));
  });

  it("is not kept in a breadcrumb as it is recorded", async () => {
    const { beforeBreadcrumbFilter } = await import("@cinatra-ai/errors");
    const crumb = (code: string, state: string) => ({ data: { body: body(code, state) } });
    expect(beforeBreadcrumbFilter(crumb("one-time-code", "some-state"))).toEqual(crumb(FILTERED, FILTERED));
  });
});

describe("the filter works on a copy", () => {
  const url = "/configuration/marketplace/connect/callback?code=abc&state=xyz";
  const masked = `/configuration/marketplace/connect/callback?code=${FILTERED}&state=${FILTERED}`;
  const load = () => import("@cinatra-ai/errors");
  const hooks = async () => {
    const { beforeSendFilter, beforeBreadcrumbFilter, buildSentryClientOptions, withoutCodeAndState } = await load();
    const transaction = buildSentryClientOptions({ runtime: "node" }).beforeSendTransaction as (event: unknown) => unknown;
    return [beforeSendFilter, transaction, beforeBreadcrumbFilter, withoutCodeAndState] as ((value: object) => unknown)[];
  };
  const given = () => {
    const data = { url, query: { code: "abc", state: "xyz" }, pairs: [["code", "abc"], ["state", "xyz"]], password: "p" };
    return {
      data,
      request: { url, data, headers: { authorization: "a", referer: url } },
      extra: { data },
      contexts: { trace: { data } },
      user: { id: "1", other: "2" },
      breadcrumbs: [{ data }],
    };
  };
  const freeze = <T,>(value: T): T => {
    if (typeof value === "object" && value !== null) Object.values(Object.freeze(value)).forEach(freeze);
    return value;
  };

  it("masks a frozen input", async () => {
    for (const hook of await hooks()) {
      expect(JSON.stringify(hook(freeze(given())))).toContain(masked);
      expect(JSON.stringify(hook(freeze(given())))).not.toMatch(/abc|xyz/);
    }
  });

  it("leaves its input whole as it was", async () => {
    for (const hook of await hooks()) {
      const input = given();
      hook(input);
      expect(input).toEqual(given());
    }
  });

  it("lets the original error go out when a part cannot be read", async () => {
    const { beforeSendFilter } = await load();
    const broken = (rest: object) =>
      Object.defineProperty({ ...rest }, "broken", {
        enumerable: true,
        get: () => {
          throw new Error("no");
        },
      });
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const exception = { values: [{ type: "RangeError", value: `failed at ${url}` }] };
    const out = beforeSendFilter({
      exception,
      request: { url, headers: broken({ referer: url }), data: broken({ url }) },
      user: broken({ id: "1" }),
      extra: broken({ url }),
      contexts: { revoked: revoked.proxy, kept: broken({ url }) },
    } as Parameters<typeof beforeSendFilter>[0] & { exception: unknown });
    expect(out).toEqual({
      exception: { values: [{ type: "RangeError", value: `failed at ${masked}` }] },
      request: { url: masked, headers: { referer: masked }, data: { url: masked } },
      user: { id: "1" },
      extra: { url: masked },
      contexts: { revoked: FILTERED, kept: { url: masked } },
    });
  });

  it("reads a getter once", async () => {
    const { beforeSendFilter } = await load();
    let reads = 0;
    const extra = Object.defineProperty({}, "url", { enumerable: true, get: () => (reads++, url) });
    expect(beforeSendFilter({ extra }).extra).toEqual({ url: masked });
    expect(reads).toBe(1);
  });

  it("reads a getter once also when two places hold its object", async () => {
    const { beforeSendFilter } = await load();
    let reads = 0;
    const shared = Object.defineProperty({}, "label", { enumerable: true, get: () => ++reads });
    const out = beforeSendFilter({ contexts: { shared }, extra: { shared } });
    expect([out.contexts, out.extra, reads]).toEqual([{ shared: { label: 1 } }, { shared: { label: 1 } }, 1]);
  });

  it("masks a list of pairs with an empty slot", async () => {
    const { withoutCodeAndState } = await load();
    const list = (code: string, state: string) => [["code", code], , ["state", state]];
    expect(withoutCodeAndState(list("abc", "xyz"))).toEqual(list(FILTERED, FILTERED));
  });

  it("keeps circles and shared parts, and carries other objects over", async () => {
    const { withoutCodeAndState } = await load();
    const shared: Record<string, unknown> = { url };
    shared.self = shared;
    const when = new Date(0);
    const map = new Map([["a", 1]]);
    const error = new TypeError("boom");
    const out = withoutCodeAndState({ first: shared, second: shared, when, map, error });
    expect(out.first).not.toBe(shared);
    expect(out.first).toBe(out.second);
    expect(out.first.self).toBe(out.first);
    expect(out.when).toBe(when);
    expect(out.map).toBe(map);
    expect(out.error).toBe(error);
  });

  it("redacts a secret key in extra also when contexts hold the same object", async () => {
    const { beforeSendFilter } = await load();
    const shared = { password: "p" };
    const out = beforeSendFilter({ contexts: { shared }, extra: { shared } });
    expect(out.extra).toEqual({ shared: { password: FILTERED } });
  });
});

describe("the values end before a character that can close what surrounds them", () => {
  type Make = (code: string, state: string, password: string) => string;
  const address = (code: string, state: string) => `https://cinatra.example/cb?code=${code}&state=${state}`;
  const json = JSON.stringify;

  /** A request body with a password beside the address, in every form the filter meets. */
  const forms: [string, Make][] = [
    ["a plain string, last", (c, s, password) => json({ password, url: address(c, s) })],
    ["a plain string, then a field", (c, s, password) => json({ url: address(c, s), password })],
    ["JSON inside a string", (c, s, password) => json({ inner: json({ url: address(c, s), password }) })],
    [
      "two levels of escaping",
      (c, s, password) => json({ outer: json({ inner: json({ url: address(c, s), password }) }) }),
    ],
    ["quoted in a message", (c, s, password) => json({ message: `failed for "${address(c, s)}"`, password })],
    ["at the end of a line", (c, s, password) => json({ log: `GET ${address(c, s)}\nnext line`, password })],
    ["an HTML attribute", (c, s, password) => json({ html: `<a href="${address(c, s)}">back</a>`, password })],
    ["between backticks", (c, s, password) => json({ text: `see \`${address(c, s)}\` now`, password })],
    ["between braces", (c, s, password) => json({ text: `{${address(c, s)}}`, password })],
  ];

  it.each(forms)("%s: the pair and the password go, the rest stays", async (_name, make) => {
    const { buildSentryClientOptions } = await import("@cinatra-ai/errors");
    const scrub = buildSentryClientOptions({ runtime: "node" }).beforeSend as (event: {
      request: { data: string };
    }) => { request: { data: string } };
    const event = scrub({ request: { data: make("one-time-code", "some-state", "hunter2") } });
    expect(event.request.data).toBe(make(FILTERED, FILTERED, FILTERED));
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
