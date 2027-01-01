// The road by which the running application gives the knowledge-graph indexer its provider key (cinatra#5114).
import { globSync } from "node:fs";
import { inspect } from "node:util";

import { PHASE_PRODUCTION_SERVER } from "next/constants";
import { normalizeAppPath } from "next/dist/shared/lib/router/utils/app-paths";
import { getRouteRegex } from "next/dist/shared/lib/router/utils/route-regex";
import { isRewrite, unstable_doesMiddlewareMatch, unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { config, proxy } from "@/proxy";
import nextConfigForPhase from "../../../next.config";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";

vi.mock("@/lib/instance-secrets", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/instance-secrets")>();
  return { ...real, encryptSecret: vi.fn(real.encryptSecret), decryptSecret: vi.fn(real.decryptSecret) };
});
const search = vi.fn();

/** Who the application's session reader gives. Nobody, unless a test signs somebody in. */
const signedIn = vi.hoisted(() => ({ role: null as "user" | "admin" | null }));
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const session = () =>
    signedIn.role && {
      user: { id: `made-up-${signedIn.role}`, role: signedIn.role },
      session: { id: "made-up-session", activeOrganizationId: "made-up-organization" },
    };
  const actor = () =>
    signedIn.role
      ? {
          principalType: "HumanUser", principalId: `made-up-${signedIn.role}`, organizationId: "made-up-organization",
          platformRole: signedIn.role === "admin" ? "platform_admin" : "member", authSource: "ui", policyVersion: "test",
        }
      : undefined;
  return {
    ...(await importOriginal<object>()),
    getAuthSession: async () => session(),
    requireAuthSession: async () => session(),
    requireAdminSession: async () => session(),
    getActorContext: async () => actor(),
    requireActorContext: async () => actor(),
  };
});
vi.mock("@/lib/knowledge-graph-indexer-key", () => ({ readIndexerKey: () => search() }));

const path = "/api/knowledge-graph/indexer-key";
const purpose = "knowledge-graph-indexer-key:request";
const answerFor = (value: string) => `knowledge-graph-indexer-key:answer:${value}`;
const key = "pretend-connector-password";
const found = { state: "configured", provider: "first", key };
/** Every way to the log: each console method and the process's own writers. */
const writers = () => [
  ...(Object.keys(console) as (keyof Console)[])
    .filter((name) => name !== "Console" && typeof console[name] === "function")
    .map((name) => vi.spyOn(console, name as "log").mockImplementation(() => {})),
  vi.spyOn(process.stdout, "write").mockImplementation(() => true),
  vi.spyOn(process.stderr, "write").mockImplementation(() => true),
  vi.spyOn(process, "emitWarning").mockImplementation(() => {}),
];
let spies: ReturnType<typeof writers> = [];

let count = 0;
const fresh = () => (++count).toString(16).padStart(64, "0");
const seal = (value: unknown = fresh(), at: unknown = Date.now(), context = purpose) =>
  JSON.stringify(encryptSecret(JSON.stringify({ value, at }), context));
function request(pass: string | null = seal(), method = "GET", url = path, extra: Record<string, string> = {}) {
  const headers = new Headers(extra);
  if (pass !== null) headers.set("x-cinatra-indexer-request", pass);
  return new NextRequest(`http://localhost${url}`, { method, headers });
}
type Handler = (request: Request) => Response | Promise<Response>;
async function call(req: Request = request()) {
  const route = (await import("@/app/api/knowledge-graph/indexer-key/route")) as unknown as Record<string, Handler>;
  const response = await route[req.method](req);
  return { status: response.status, headers: [...response.headers], text: await response.text() };
}
const refused = { status: 404, headers: [["cache-control", "no-store"]], text: "" };
const failed = { status: 503, headers: [["cache-control", "no-store"]], text: "" };

/** Everything a value holds, nested errors, causes and Headers objects included. */
const shown = (value: unknown) =>
  inspect(value, { depth: Infinity, showHidden: true, getters: true, maxArrayLength: Infinity, maxStringLength: Infinity });
const leaky = () =>
  Object.assign(new Error(`failed for ${key}`, { cause: new Error(key) }), {
    headers: new Headers({ authorization: key }),
    detail: { nested: [{ value: key }] },
  });

beforeEach(() => {
  vi.clearAllMocks();
  signedIn.role = null;
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", "pretend bridge pass");
  search.mockResolvedValue(found);
  spies = writers();
});
afterEach(() => {
  const written = spies.flatMap((spy) => spy.mock.calls);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(written).toEqual([]);
});

it("sees a key inside a cause, a Headers object and a nested field", () => {
  const error = leaky();
  for (const part of [error.message, error.cause, error.headers, error.detail]) expect(shown([[part]])).toContain(key);
});

it("answers a sealed request with a sealed answer that is bound to its one-time value", async () => {
  const value = fresh();
  const response = await call(request(seal(value)));
  expect(response.status).toBe(200);
  expect(response.headers).toContainEqual(["cache-control", "no-store"]);
  expect(shown(response)).not.toContain(key);
  const sealed = JSON.parse(response.text);
  expect(JSON.parse(decryptSecret(sealed, answerFor(value)))).toEqual(found);
  for (const other of [answerFor(fresh()), purpose, undefined]) expect(() => decryptSecret(sealed, other)).toThrow();
});

describe("everyone else gets the same plain 404", () => {
  const sealedByAnotherInstance = () => {
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "02".repeat(32));
    const pass = seal();
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
    return pass;
  };
  it.each<[string, () => NextRequest]>([
    ["no session", () => request(null)],
    ["the bridge token", () => request(null, "GET", path, { "x-cinatra-bridge-token": "pretend bridge pass", authorization: "Bearer pretend bridge pass" })],
    ["another instance key", () => request(sealedByAnotherInstance())],
    ["another purpose", () => request(seal(fresh(), Date.now(), "another purpose"))],
    ["no JSON", () => request("{")],
    ["null", () => request("null")],
    ["not sealed", () => request(JSON.stringify({ value: fresh(), at: Date.now() }))],
    ["an oversized header", () => request(JSON.stringify(encryptSecret(JSON.stringify({ value: fresh(), at: Date.now(), more: "x".repeat(600) }), purpose)))],
    ["a short value", () => request(seal(fresh().slice(1)))],
    ["a long value", () => request(seal(`${fresh()}0`))],
    ["a value that is no hex", () => request(seal("g".repeat(64)))],
    ["a value that is no text", () => request(seal([fresh()]))],
    ["no time", () => request(seal(fresh(), null))],
    ["a time that is text", () => request(seal(fresh(), `${Date.now()}`))],
    ["an old request", () => request(seal(fresh(), Date.now() - 61_000))],
    ["a request from too far ahead", () => request(seal(fresh(), Date.now() + 31_000))],
  ])("%s", async (_, make) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await call(make())).toEqual(refused);
    expect(search).not.toHaveBeenCalled();
  });

  it.each([["a signed-in member", "user"], ["an administrator", "admin"]] as const)(
    "%s without the sealed request",
    async (_, role) => {
      signedIn.role = role;
      const reader = await import("@/lib/auth-session");
      expect((await reader.getAuthSession())?.user.role).toBe(role);
      expect((await reader.getActorContext())?.principalType).toBe("HumanUser");
      expect(await call(request(null, "GET", path, { cookie: "better-auth.session_token=pretend" }))).toEqual(refused);
      expect(search).not.toHaveBeenCalled();
    },
  );

  it.each(["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])("%s, also with a sealed request", async (method) => {
    expect(await call(request(seal(), method))).toEqual(refused);
    expect(search).not.toHaveBeenCalled();
  });

  it("an instance without an encryption key", async () => {
    const pass = seal();
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
    expect(await call(request(pass))).toEqual(refused);
  });

  it("a repeated request", async () => {
    const pass = seal();
    expect((await call(request(pass))).status).toBe(200);
    expect(await call(request(pass))).toEqual(refused);
    expect(search).toHaveBeenCalledTimes(1);
  });
});

describe("a header without the sealed form is refused and never decrypted", () => {
  const good = () => JSON.parse(seal()) as { ciphertext: string; iv: string };
  const bytes = (length: number) => Buffer.alloc(length, 1).toString("base64");
  it.each<[string, () => unknown]>([
    ["an IV with a length", () => ({ ciphertext: "", iv: { length: 100 } })],
    ["a sealed text with a length", () => ({ ...good(), ciphertext: { length: 100 } })],
    ["an IV that is a list", () => ({ ...good(), iv: [1, 2, 3] })],
    ["an IV inside a list", () => ({ ...good(), iv: [good().iv] })],
    ["a sealed text that is a list", () => ({ ...good(), ciphertext: [good().ciphertext] })],
    ["a list", () => [good().ciphertext, good().iv]],
    ["a number", () => 7],
    ["a text", () => "sealed"],
    ["null", () => null],
    ["numbers as members", () => ({ ciphertext: 7, iv: 7 })],
    ["null members", () => ({ ciphertext: null, iv: null })],
    ["no IV", () => ({ ciphertext: good().ciphertext, other: good().iv })],
    ["one more key", () => ({ ...good(), more: 1 })],
    ["a short IV", () => ({ ...good(), iv: bytes(9) })],
    ["a long IV", () => ({ ...good(), iv: bytes(15) })],
    ["an empty sealed text", () => ({ ...good(), ciphertext: "" })],
    ["a sealed text that is only a short tag", () => ({ ...good(), ciphertext: bytes(4) })],
    ["a sealed text one byte too short", () => ({ ...good(), ciphertext: bytes(79) })],
    ["a sealed text that is no base64", () => ({ ...good(), ciphertext: `${good().ciphertext} ` })],
  ])("%s", async (_, make) => {
    expect(await call(request(JSON.stringify(make())))).toEqual(refused);
    expect(decryptSecret).not.toHaveBeenCalled();
  });

  // A sealed request of a length that base64 ends with two padding signs, so that each other
  // writing of the same bytes can be made of it. Each of them would open.
  type Sealed = { ciphertext: string; iv: string };
  const padded = () => encryptSecret(JSON.stringify({ value: fresh(), at: Date.now(), n: "" }), purpose);
  const text = (change: (sealed: Sealed) => Partial<Sealed>) => () => {
    const sealed = padded();
    return JSON.stringify({ ...sealed, ...change(sealed) });
  };
  const inside = (value: string, what: string) => `${value.slice(0, 8)}${what}${value.slice(8)}`;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  /** The same bytes with a bit set that the last sign does not carry. */
  const trailingBits = (value: string) => `${value.slice(0, -3)}${alphabet[alphabet.indexOf(value.at(-3)!) + 1]}==`;
  const urlAlphabet = () => {
    let sealed = padded();
    while (!/[+/]/.test(sealed.ciphertext)) sealed = padded();
    return JSON.stringify({ ...sealed, ciphertext: sealed.ciphertext.split("+").join("-").split("/").join("_") });
  };

  it("takes the form that the sealing writes, padding included", async () => {
    const sealed = padded();
    expect(sealed.ciphertext).toMatch(/[^=]==$/);
    expect(Buffer.from(trailingBits(sealed.ciphertext), "base64")).toEqual(Buffer.from(sealed.ciphertext, "base64"));
    expect((await call(request(JSON.stringify(sealed)))).status).toBe(200);
  });

  it.each<[string, () => string]>([
    // The sender's own request needs no padding.
    ["a padding sign where none belongs", () => {
      const sealed = JSON.parse(seal()) as Sealed;
      expect(sealed.ciphertext).not.toContain("=");
      return JSON.stringify({ ...sealed, ciphertext: `${sealed.ciphertext}=` });
    }],
    ["surplus padding", text((s) => ({ ciphertext: `${s.ciphertext}=` }))],
    ["surplus padding on the IV", text((s) => ({ iv: `${s.iv}=` }))],
    ["missing padding", text((s) => ({ ciphertext: s.ciphertext.slice(0, -2) }))],
    ["half the padding", text((s) => ({ ciphertext: s.ciphertext.slice(0, -1) }))],
    ["padding in the middle", text((s) => ({ ciphertext: inside(s.ciphertext, "=") }))],
    ["the URL alphabet", urlAlphabet],
    ["white space before", text((s) => ({ ciphertext: ` ${s.ciphertext}` }))],
    ["white space after", text((s) => ({ ciphertext: `${s.ciphertext}\n` }))],
    ["white space inside", text((s) => ({ ciphertext: inside(s.ciphertext, " ") }))],
    ["white space inside the IV", text((s) => ({ iv: inside(s.iv, " ") }))],
    ["non-zero trailing bits", text((s) => ({ ciphertext: trailingBits(s.ciphertext) }))],
    ["white space between the members", () => `{ ${JSON.stringify(padded()).slice(1)}`],
    ["the members in the other order", () => {
      const { ciphertext, iv } = padded();
      return JSON.stringify({ iv, ciphertext });
    }],
    ["a member written twice", () => `{"iv":"",${JSON.stringify(padded()).slice(1)}`],
    ["a sign written as an escape", () => {
      const written = JSON.stringify(padded());
      const at = written.indexOf(":") + 2;
      return `${written.slice(0, at)}\\u${written.charCodeAt(at).toString(16).padStart(4, "0")}${written.slice(at + 1)}`;
    }],
    ["an empty header", () => ""],
    ["an empty header before a sealed one", () => `, ${JSON.stringify(padded())}`],
  ])("%s", async (_, make) => {
    expect(await call(request(make()))).toEqual(refused);
    expect(decryptSecret).not.toHaveBeenCalled();
  });

  it("decodes no value that is no text", async () => {
    const req = request(JSON.stringify({ ciphertext: { length: 100 }, iv: { length: 100 } }));
    const decode = vi.spyOn(Buffer, "from");
    expect(await call(req)).toEqual(refused);
    expect(decode.mock.calls.filter(([value]) => typeof value !== "string")).toEqual([]);
  });

  it("a header sent twice", async () => {
    const req = request();
    req.headers.append("x-cinatra-indexer-request", seal());
    expect(await call(req)).toEqual(refused);
    expect(decryptSecret).not.toHaveBeenCalled();
  });
});

describe("one-time values", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000_000);
  });

  it("answers one of two equal requests that arrive at once", async () => {
    const pass = seal();
    const responses = await Promise.all([call(request(pass)), call(request(pass))]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 404]);
  });

  it("takes a request up to sixty seconds old and thirty seconds ahead", async () => {
    for (const offset of [-60_000, 30_000]) expect((await call(request(seal(fresh(), Date.now() + offset)))).status).toBe(200);
  });

  it("refuses a used value for as long as its age would pass", async () => {
    const value = fresh();
    const pass = seal(value, Date.now() + 30_000);
    expect((await call(request(pass))).status).toBe(200);
    vi.setSystemTime(Date.now() + 90_000);
    expect(await call(request(pass))).toEqual(refused);
    expect(await call(request(seal(value)))).toEqual(refused);
  });

  it("keeps expired requests invalid after the clock moves back", async () => {
    const start = Date.now();
    const pass = seal();
    expect((await call(request(pass))).status).toBe(200);
    vi.setSystemTime(start + 60_001);
    expect((await call()).status).toBe(200);
    vi.setSystemTime(start + 60_000);
    expect(await call(request(pass))).toEqual(refused);
    expect(search).toHaveBeenCalledTimes(2);
    expect((await call()).status).toBe(200);
  });

  it("remembers at most one thousand values and forgets them with their age", async () => {
    const { openIndexerRequest } = await import("@/lib/indexer-request");
    const open = () => openIndexerRequest(request());
    for (let i = 0; i < 1000; i++) expect(open()).not.toBeNull();
    expect(open()).toBeNull();
    vi.setSystemTime(Date.now() + 60_001);
    expect(open()).not.toBeNull();
  });
});

describe("an error reaches neither the response nor the log", () => {
  const thrown = () => {
    throw leaky();
  };
  it.each<[string, () => void]>([
    ["the search rejects", () => search.mockRejectedValue(leaky())],
    ["the search throws at once", () => search.mockImplementation(thrown)],
    ["the sealing of the answer throws", () => vi.mocked(encryptSecret).mockImplementationOnce(thrown)],
  ])("%s: 503 without a body", async (_, arrange) => {
    const req = request();
    arrange();
    expect(await call(req)).toEqual(failed);
  });

  it("the search cannot be loaded: 503 without a body", async () => {
    vi.resetModules();
    vi.doMock("@/lib/knowledge-graph-indexer-key", thrown);
    try {
      expect(await call()).toEqual(failed);
    } finally {
      vi.doMock("@/lib/knowledge-graph-indexer-key", () => ({ readIndexerKey: () => search() }));
      vi.resetModules();
    }
  });

  it.each<[string, (req: Request) => void]>([
    ["the opening throws", () => vi.mocked(decryptSecret).mockImplementationOnce(thrown)],
    ["the headers cannot be read", (req) => vi.spyOn(req.headers, "get").mockImplementation(thrown)],
  ])("%s: the plain 404", async (_, arrange) => {
    const req = request();
    arrange(req);
    expect(await call(req)).toEqual(refused);
  });
});

describe("requests without a session", () => {
  const nextConfig = nextConfigForPhase(PHASE_PRODUCTION_SERVER);
  const configured = (url: string) => unstable_getResponseFromNextConfig({ nextConfig, url });

  async function match(req: NextRequest) {
    const response = await configured(req.url);
    expect(response.status).toBe(200);
    expect(isRewrite(response)).toBe(false);
    return unstable_doesMiddlewareMatch({ config, nextConfig, url: req.url });
  }

  async function expectPublicRoute(req: NextRequest) {
    expect(await match(req)).toBe(true);
    expect((await proxy(req)).headers.get("x-middleware-next")).toBe("1");
    expect(await call(req)).toEqual(refused);
    expect(search).not.toHaveBeenCalled();
  }

  it("allows the exact path and returns 404 without a sealed header", async () => {
    await expectPublicRoute(request(null));
  });

  it("redirects a trailing slash to the exact path before the proxy", async () => {
    const response = await configured(request(null, "GET", `${path}/`).url);
    expect(response.status).toBe(308);
    const location = response.headers.get("location");
    expect(location).toBe(request(null).url);
    await expectPublicRoute(new NextRequest(location!));
  });

  it.each([`${path}/extra`, "/api/knowledge-graph", `${path}x`])("redirects %s to sign-in", async (url) => {
    const req = request(null, "GET", url);
    expect(await match(req)).toBe(true);
    const response = await proxy(req);
    expect(response.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/sign-in");
  });

  it("skips the proxy for .js paths and has no route for extra.js", async () => {
    const child = `${path}/extra.js`;
    for (const url of [child, "/other/extra.js"]) {
      expect(await match(request(null, "GET", url))).toBe(false);
    }
    const routes = globSync("**/{page,route}.{js,jsx,ts,tsx}", { cwd: "src/app" })
      .map((file) => normalizeAppPath(file.replaceAll("\\", "/").replace(/\.[^.]+$/, "")));
    expect(routes).toContain(path);
    expect(routes.filter((route) => getRouteRegex(route).re.test(child))).toEqual([]);
  });
});
