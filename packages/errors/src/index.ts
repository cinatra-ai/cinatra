// ---------------------------------------------------------------------------
// Sentry runtime-safe shared helpers.
//
// This module is imported by all three Sentry runtime configs
// (sentry.client/server/edge.config.ts) and so MUST NOT pull in any
// server-only modules or Node-only APIs. The server-only surface (capture
// helpers, server-action wrapper) lives in src/lib/sentry.ts and never
// re-exports from this file in a way that re-introduces server-only.
//
// Exports:
//   - shouldInitSentry(): gate for runtime configs
//   - buildSentryClientOptions({ runtime }): init opts per runtime
//   - beforeSendFilter / beforeBreadcrumbFilter: PII scrubbing
// ---------------------------------------------------------------------------

const SENTRY_REDACTED_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

const SENTRY_REDACTED_BODY_KEYS = new Set([
  "password",
  "newpassword",
  "currentpassword",
  "apikey",
  "secret",
  "token",
  "accesstoken",
  "refreshtoken",
  "sessiontoken",
  "clientsecret",
  "privatekey",
]);

const REDACTED_PLACEHOLDER = "[Filtered]";

export type SentryClientRuntime = "node" | "edge" | "browser";

export type SentryClientOptions = Record<string, unknown>;

/**
 * Returns true when the runtime should initialise Sentry.
 *
 * Browser builds receive `SENTRY_DSN` only when it is injected at build time,
 * so the browser path also accepts the conventional `NEXT_PUBLIC_SENTRY_DSN`
 * variable. Server and edge runtimes still read `SENTRY_DSN` directly.
 */
export function shouldInitSentry(): boolean {
  const dsn = resolveDsn();
  return typeof dsn === "string" && dsn.length > 0;
}

function resolveDsn(): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  // Browser bundles can only read NEXT_PUBLIC_* envs (Next inlines those at
  // build time). Server / edge bundles have direct access to SENTRY_DSN.
  return process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN;
}

/**
 * The one path of this instance that takes the answer of the marketplace
 * (marketplace#519). Its query holds a one-time code.
 */
export const MARKETPLACE_CALLBACK_PATH = "/configuration/marketplace/connect/callback";

/**
 * `code` and `state` together are the answer of a sign-in: the code works once
 * and is nobody's to read. Where a text holds a query with both, or an object or
 * a list of pairs has both keys, their values are not kept.
 * A `code` or a `state` that stands alone is not masked; without the stored
 * request neither can be used. The code is exchanged only together with the
 * verifier stored on the server; a state counts only for the session that
 * started the request, which a callback that passes the checks uses up.
 * A parameter name written in percent form is not recognised. A pair in a JSON
 * text is recognised only where an error report parses that text anyway: in its
 * request data, extra and breadcrumb data. A JSON text elsewhere or inside
 * another text, and a pair in another encoding, are not recognised.
 */
const WORD = /[^\s"'<>#]+/g;
// A value ends at the first character that cannot stand unescaped in a query
// value, because each can close the JSON, HTML or text around it: `&`, a
// backslash, a backtick and a brace here, and `#`, a quote, an angle bracket and
// white space where the words end.
const VALUE_OF_PAIR = /((?:^|[?&])(?:code|state)=)[^&\\`{}]*/g;
const hasParameter = (word: string, name: "code" | "state") => new RegExp(`(?:^|[?&])${name}=`).test(word);
const isBoth = (names: unknown[]) => names.includes("code") && names.includes("state");
const isPair = (entry: unknown): entry is [string, unknown] =>
  Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string";

/** An array or a plain object (of any realm), not an instance of a class. */
function isData(value: object): boolean {
  const prototype = Object.getPrototypeOf(value) as object | null;
  return Array.isArray(value) || prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * The places of a report the one walk treats apart. In `body` (request data,
 * extra, breadcrumb data) a secret key's value is redacted and a JSON text is
 * read; `report`, `request`, `crumbs`, `crumb` and `fields` only lead there or
 * hold what the filter reads afterwards; `other` is all the rest.
 */
type Place = "report" | "request" | "crumbs" | "crumb" | "fields" | "body" | "other";

function placeOf(parent: Place, key: string): Place {
  if (parent === "body") return "body";
  if (parent === "crumbs") return "crumb";
  if (parent === "crumb") return key === "data" ? "body" : "other";
  if (parent === "request") return key === "data" ? "body" : key === "headers" ? "fields" : "other";
  if (parent !== "report") return "other";
  if (key === "request") return "request";
  if (key === "extra") return "body";
  if (key === "breadcrumbs") return "crumbs";
  return key === "user" ? "fields" : "other";
}

const define = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });

/**
 * The filter returns a masked copy and never writes to what it was given.
 * Plain objects and arrays are copied, however deep; everything else (a Date, an
 * Error, a Map, an instance of a class) is carried over as it is, except in the
 * places where secret keys are redacted and where the filter reads fields
 * afterwards (request headers, user): there any object is copied by its own
 * fields. Circles and shared parts stay as they are. A getter is read once at
 * most. What cannot be read or masked is left out or filtered; it never stops
 * the report and never lets it out unmasked.
 * A Sentry event (`sentryEvent`) also holds the SDK's live scope and client
 * under its own `sdkProcessingMetadata`, which is dropped before it is sent:
 * that one property of the event is carried over as it is.
 */
function maskedCopy<T>(value: T, place: Place, sentryEvent = false): T {
  const copies = new Map<Place, Map<object, object>>();
  // Filled from a list, not by recursion: no depth is too much for it.
  const open: [source: object, copy: object, place: Place][] = [];
  const lists: unknown[][] = [];
  // What each property of each object gave, so that it is read once however many
  // places hold the object. One that threw gave nothing.
  const given = new Map<object, Map<string, { value: unknown } | null>>();
  const read = (source: object, key: string) => {
    const known = given.get(source) ?? new Map<string, { value: unknown } | null>();
    given.set(source, known);
    if (!known.has(key)) {
      try {
        known.set(key, { value: (source as Record<string, unknown>)[key] });
      } catch {
        known.set(key, null);
      }
    }
    return known.get(key);
  };

  const take = (entry: unknown, at: Place): unknown => {
    if (typeof entry === "string") return maskedText(entry, at);
    if (typeof entry !== "object" || entry === null) return entry;
    try {
      if (at === "other" && !isData(entry)) return entry;
      const made = copies.get(at) ?? new Map<object, object>();
      copies.set(at, made);
      let copy = made.get(entry);
      if (!copy) {
        copy = Array.isArray(entry) ? new Array(entry.length) : {};
        made.set(entry, copy);
        open.push([entry, copy, at]);
        if (Array.isArray(copy)) lists.push(copy);
      }
      return copy;
    } catch {
      return REDACTED_PLACEHOLDER;
    }
  };

  const root = take(value, place);
  for (let next = 0; next < open.length; next += 1) {
    const [source, copy, at] = open[next];
    let keys: string[];
    try {
      keys = Object.keys(source);
    } catch {
      continue;
    }
    for (const key of keys) {
      try {
        if (at === "body" && SENTRY_REDACTED_BODY_KEYS.has(key.toLowerCase())) {
          define(copy, key, REDACTED_PLACEHOLDER);
          continue;
        }
        const property = read(source, key);
        if (!property) continue; // Left out.
        const kept = sentryEvent && source === value && key === "sdkProcessingMetadata";
        define(copy, key, kept ? property.value : take(property.value, placeOf(at, key)));
      } catch {
        // Left out.
      }
    }
    if (!Array.isArray(copy) && isBoth(keys)) {
      define(copy, "code", REDACTED_PLACEHOLDER);
      define(copy, "state", REDACTED_PLACEHOLDER);
    }
  }
  // A list of pairs is known only when all its pairs are filled.
  for (const list of lists) {
    if (!list.every(isPair) || !isBoth(list.map(([name]) => name))) continue;
    // By `forEach`, which passes over an empty slot as `every` does.
    list.forEach((pair) => {
      if (pair[0] === "code" || pair[0] === "state") pair[1] = REDACTED_PLACEHOLDER;
    });
  }
  return root as T;
}

/**
 * A text with the values of a pair taken out of each query it holds. In `body`
 * a JSON text is read and written back masked.
 */
function maskedText(text: string, place: Place): string {
  const masked = text.replace(WORD, (word) =>
    hasParameter(word, "code") && hasParameter(word, "state")
      ? word.replace(VALUE_OF_PAIR, `$1${REDACTED_PLACEHOLDER}`)
      : word,
  );
  if (place !== "body") return masked;
  const trimmed = masked.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return masked;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return masked;
  }
  try {
    return JSON.stringify(maskedCopy(parsed, "body"));
  } catch {
    return REDACTED_PLACEHOLDER;
  }
}

/**
 * A masked copy of a telemetry record (a span's name, attributes and events, a
 * Sentry event) with the values of such a pair taken out. The filter returns a
 * masked copy and never writes to what it was given.
 */
export function withoutCodeAndState<T>(value: T, sentryEvent = false): T {
  return maskedCopy(value, "other", sentryEvent);
}

export function buildSentryClientOptions(
  args: { runtime: SentryClientRuntime },
): SentryClientOptions {
  const dsn = resolveDsn() ?? "";
  const environment =
    (process.env && process.env.SENTRY_ENVIRONMENT) ||
    (process.env && process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT) ||
    (process.env && process.env.NODE_ENV) ||
    "development";
  const release =
    (process.env && process.env.SENTRY_RELEASE) ||
    (process.env && process.env.NEXT_PUBLIC_SENTRY_RELEASE);
  const tracesSampleRate = parseSampleRate(
    (process.env && process.env.SENTRY_TRACES_SAMPLE_RATE) ||
      (process.env && process.env.NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE),
    args.runtime === "browser" ? 0 : 0.1,
  );

  const base: SentryClientOptions = {
    dsn,
    environment,
    release,
    tracesSampleRate,
    sendDefaultPii: false,
    beforeSend: beforeSendFilter,
    // Sentry passes a hint as a second argument; it is not this function's.
    beforeSendTransaction: (event: unknown) => withoutCodeAndState(event, true),
    beforeBreadcrumb: beforeBreadcrumbFilter,
  };

  if (args.runtime === "node") {
    // Cinatra's NodeTracerProvider owns provider.register(). We attach
    // Sentry's OTel pieces in src/lib/otel-bootstrap.ts instead.
    base.skipOpenTelemetrySetup = true;
  }

  return base;
}

function parseSampleRate(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

// ---------------------------------------------------------------------------
// PII scrubbing — minimal allowlist, applied to every event payload.
// ---------------------------------------------------------------------------

type SentryEvent = {
  request?: {
    headers?: Record<string, unknown>;
    data?: unknown;
    cookies?: unknown;
  };
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  user?: Record<string, unknown> | null;
  breadcrumbs?: Array<{
    data?: Record<string, unknown> | undefined;
  }>;
};

export function beforeSendFilter<T extends SentryEvent>(given: T): T {
  // Request data, extra and breadcrumb data are redacted by this walk; what
  // follows writes to the copy only.
  const event = maskedCopy(given, "report", true);
  if (event.request) {
    if (event.request.headers) {
      event.request.headers = redactObject(
        event.request.headers,
        SENTRY_REDACTED_HEADERS,
      );
    }
    if (event.request.cookies) {
      event.request.cookies = REDACTED_PLACEHOLDER;
    }
  }
  if (event.user) {
    // Keep Sentry's identification fields; drop anything else as a safety net.
    const allowedUserKeys = new Set(["id", "email", "username", "ip_address"]);
    const sanitized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(event.user)) {
      if (allowedUserKeys.has(k)) {
        sanitized[k] = v;
      }
    }
    event.user = sanitized;
  }
  return event;
}

export function beforeBreadcrumbFilter<T extends { data?: unknown }>(
  breadcrumb: T,
): T {
  return maskedCopy(breadcrumb, "crumb");
}

function redactObject(
  source: Record<string, unknown>,
  redactKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (redactKeys.has(k.toLowerCase())) {
      out[k] = REDACTED_PLACEHOLDER;
    } else {
      out[k] = v;
    }
  }
  return out;
}

/*
 * URLSearchParams / FormData / Buffer never reach Sentry's event payload as
 * non-redacted plain objects; they would be serialised by the integration
 * before this hook runs. If a future integration ever surfaces them in the
 * redacted places, they are copied by their own fields: the explicit gap is
 * documented in https://docs.cinatra.ai/guides/hosting/error-reporting/.
 */
