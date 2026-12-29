// The road by which the running application gives the knowledge-graph indexer its provider key (cinatra#5114).
import { inspect } from "node:util";

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { guardAppRoute } from "@/lib/auth-route-guard";
import { decryptSecret, encryptSecret } from "@/lib/instance-secrets";

vi.mock("@/lib/instance-secrets", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/instance-secrets")>();
  return { ...real, encryptSecret: vi.fn(real.encryptSecret), decryptSecret: vi.fn(real.decryptSecret) };
});
const search = vi.fn();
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
    ["a signed-in person", () => request(null, "GET", path, { cookie: "better-auth.session_token=pretend" })],
    ["an administrator", () => request(null, "GET", path, { cookie: "better-auth.session_token=pretend-admin" })],
    ["the bridge token", () => request(null, "GET", path, { "x-cinatra-bridge-token": "pretend bridge pass", authorization: "Bearer pretend bridge pass" })],
    ["another instance key", () => request(sealedByAnotherInstance())],
    ["another purpose", () => request(seal(fresh(), Date.now(), "another purpose"))],
    ["no JSON", () => request("{")],
    ["null", () => request("null")],
    ["not sealed", () => request(JSON.stringify({ value: fresh(), at: Date.now() }))],
    ["an oversized header", () => request(`{${" ".repeat(600)}${seal().slice(1)}`)],
    ["a short value", () => request(seal("ab"))],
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

describe("the route guard", () => {
  it("lets exactly this path reach its handler without a session", async () => {
    expect((await guardAppRoute(request(null))).headers.get("x-middleware-next")).toBe("1");
  });
  it.each([`${path}/`, `${path}/extra`, "/api/knowledge-graph", `${path}x`])("does not open %s", async (url) => {
    const response = await guardAppRoute(request(null, "GET", url));
    expect(response.headers.get("location")).toContain("/sign-in");
  });
});
