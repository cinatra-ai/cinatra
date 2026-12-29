import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guardAppRoute } from "../auth-route-guard";
import { decryptSecret, encryptSecret } from "../instance-secrets";

// red-first-expect: Cannot find module '/src/app/api/knowledge-graph/indexer-key/route'
const key = "pretend connector password";
const token = "pretend bridge pass";
const path = "/api/knowledge-graph/indexer-key";
const value = "ab".repeat(32);
/** What a test must not find in the log: the secrets, and every sealed request and answer. */
const unlogged = new Set<string>();
const answer = vi.fn();
vi.mock("@/lib/knowledge-graph-indexer-key", () => ({ readIndexerKey: (providers: string[]) => answer(providers) }));

beforeEach(() => {
  vi.clearAllMocks();
  unlogged.clear();
  for (const secret of [key, token, value]) unlogged.add(secret);
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", token);
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
  answer.mockResolvedValue({ state: "configured", provider: "first", key });
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    const lines = vi.mocked(console[level]).mock.calls;
    for (const secret of unlogged) {
      expect(lines.flat().map(String).join()).not.toContain(secret);
      expect(JSON.stringify(lines)).not.toContain(secret);
    }
  }
  vi.restoreAllMocks();
});

const purpose = "knowledge-graph-indexer-key:request";
const aad = "knowledge-graph-indexer-key:answer:" + value;
const image = ["first", "second"];
function seal(nonce = value, context = purpose, providers: unknown = image) {
  const sealed = encryptSecret(JSON.stringify({ value: nonce, providers }), context);
  unlogged.add(sealed.ciphertext);
  return JSON.stringify(sealed);
}

function request(url = path, method = "GET", pass = seal(), cookie = "") {
  const headers = new Headers({ cookie });
  if (pass) headers.set("x-cinatra-indexer-request", pass);
  return new NextRequest("http://localhost" + url, { method, headers });
}

async function body(req: Request, status: number) {
  const { GET } = await import("../../app/api/knowledge-graph/indexer-key/route");
  const response = await GET(req);
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(text).not.toContain(key);
  expect(text).not.toContain(token);
  if (status !== 200) {
    expect(text).toBe("");
    return;
  }
  const sealed = JSON.parse(text);
  expect(sealed).toEqual({ ciphertext: expect.any(String), iv: expect.any(String) });
  unlogged.add(sealed.ciphertext);
  expect(() => decryptSecret(sealed, purpose)).toThrow();
  return JSON.parse(decryptSecret(sealed, aad));
}

it.each([
  ["GET", "", "missing"], ["GET", "", "malformed"], ["GET", "", "bridge"],
  ["GET", "", "purpose"], ["GET", "", "instance"], ["GET", "", "short"],
  ["GET", "", "nonhex"], ["GET", "", "no list"], ["GET", "", "empty list"], ["GET", "", "no names"], ["POST", "", "valid"], ["HEAD", "", "valid"],
  ["GET", "/extra", "valid"], ["GET", "/", "valid"], ["GET", "?provider=other", "missing"],
])("treats %s %s with %s header as unknown", async (method, suffix, kind) => {
  if (kind === "instance") vi.stubEnv("CINATRA_ENCRYPTION_KEY", "02".repeat(32));
  const invalid: Record<string, string> = {
    missing: "", malformed: "{", bridge: "", purpose: seal(value, aad),
    short: seal(value.slice(1)), nonhex: seal("g".repeat(64)),
    "no list": seal(value, purpose, "first"), "empty list": seal(value, purpose, []), "no names": seal(value, purpose, [1]),
  };
  const pass = invalid[kind] ?? seal();
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
  const req = request(path + suffix, method, pass);
  if (kind === "bridge") req.headers.set("x-cinatra-bridge-token", token);
  const unknown = await guardAppRoute(request("/api/unknown" + suffix, method, pass));
  const result = await guardAppRoute(req);
  expect(result.status).toBe(unknown.status);
  expect(result.headers.get("location")?.replace(encodeURIComponent(path), "PATH"))
    .toBe(unknown.headers.get("location")?.replace(encodeURIComponent("/api/unknown"), "PATH"));
  await body(req, 404);
  expect(answer).not.toHaveBeenCalled();
});

it("admits a session at the guard only", async () => {
  const req = request(path, "GET", "", "better-auth.session_token=pretend");
  expect((await guardAppRoute(req)).headers.get("x-middleware-next")).toBe("1");
  await body(req, 404);
  expect(answer).not.toHaveBeenCalled();
});

it("seals only the application's selection", async () => {
  for (const suffix of ["", "?provider=other"]) {
    const req = request(path + suffix);
    Object.defineProperty(req, "body", { get() { throw Error("unexpected body read"); } });
    expect((await guardAppRoute(req)).headers.get("x-middleware-next")).toBe("1");
    const result = await body(req, 200);
    expect(result).toEqual({ state: "configured", provider: "first", key });
    expect(answer).toHaveBeenLastCalledWith(image);
  }
});

it("returns only state and provider without a key", async () => {
  for (const state of ["absent", "unsupported"]) {
    answer.mockResolvedValue({ state, provider: "first", key });
    expect(await body(request(), 200)).toEqual({ state, provider: "first" });
  }
});

it("keeps failures private", async () => {
  answer.mockRejectedValueOnce(Error(key));
  await body(request(), 503);
  answer.mockImplementationOnce(() => {
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
    return { state: "configured", provider: "first", key };
  });
  await body(request(), 503);
});
