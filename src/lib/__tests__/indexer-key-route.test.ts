import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guardAppRoute } from "../auth-route-guard";
import { decryptSecret } from "../instance-secrets";

// red-first-expect: Cannot find module '/src/app/api/knowledge-graph/indexer-key/route'
const key = "pretend connector password";
const token = "pretend bridge pass";
const path = "/api/knowledge-graph/indexer-key";
const answer = vi.fn();
vi.mock("@/lib/knowledge-graph-indexer-key", () => ({ readIndexerKey: () => answer() }));

beforeEach(() => {
  vi.clearAllMocks();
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
    for (const secret of [key, token]) {
      expect(lines.flat().map(String).join()).not.toContain(secret);
      expect(JSON.stringify(lines)).not.toContain(secret);
    }
  }
  vi.restoreAllMocks();
});

function request(url = path, method = "GET", pass = token, cookie = "") {
  const headers = new Headers({ cookie });
  if (pass) headers.set("x-cinatra-bridge-token", pass);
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
  return text && JSON.parse(text);
}

it.each([
  ["GET", "", "", token], ["GET", "", "wrong", token], ["GET", "", token, ""],
  ["POST", "", token, token],
  ["HEAD", "", token, token],
  ["GET", "/extra", token, token], ["GET", "/", token, token],
  ["GET", "?provider=other", "", token],
])("treats %s %s as unknown", async (method, suffix, pass, expected) => {
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", expected);
  const req = request(path + suffix, method, pass);
  const unknown = await guardAppRoute(request("/api/unknown" + suffix, method, pass));
  const result = await guardAppRoute(req);
  expect(result.status).toBe(unknown.status);
  expect(result.headers.get("location")?.replace(encodeURIComponent(path), "PATH"))
    .toBe(unknown.headers.get("location")?.replace(encodeURIComponent("/api/unknown"), "PATH"));
  await body(req, 404);
});

it("admits a session at the guard only", async () => {
  const req = request(path, "GET", "", "better-auth.session_token=pretend");
  expect((await guardAppRoute(req)).headers.get("x-middleware-next")).toBe("1");
  await body(req, 404);
});

it("seals only the application's selection", async () => {
  for (const suffix of ["", "?provider=other"]) {
    const req = request(path + suffix);
    Object.defineProperty(req, "body", { get() { throw Error("unexpected body read"); } });
    expect((await guardAppRoute(req)).headers.get("x-middleware-next")).toBe("1");
    const result = await body(req, 200);
    expect(result).toEqual({ state: "configured", provider: "first", apiKey: { ciphertext: expect.any(String), iv: expect.any(String) } });
    const aad = "knowledge-graph-indexer-key:first";
    expect(decryptSecret(result.apiKey, aad)).toBe(key);
    for (const other of ["other:first", "knowledge-graph-indexer-key:second"]) {
      expect(() => decryptSecret(result.apiKey, other)).toThrow();
    }
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "02".repeat(32));
    expect(() => decryptSecret(result.apiKey, aad)).toThrow();
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
  }
});

it("returns only state and provider without a key", async () => {
  for (const state of ["absent", "unsupported", "unreadable"]) {
    answer.mockResolvedValue({ state, provider: "first", key });
    expect(await body(request(), 200)).toEqual({ state, provider: "first" });
  }
});

it("keeps failures private", async () => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "");
  expect(await body(request(), 503)).toEqual({ state: "unreadable" });
  answer.mockRejectedValueOnce(Error(key));
  expect(await body(request(), 503)).toEqual({ state: "unreadable" });
});
