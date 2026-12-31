// @vitest-environment node
// red-first-expect: Cannot find module '/src/app/api/extensions/upload/route'
/**
 * POST /api/extensions/upload (cinatra#7230): what the route checks itself —
 * the origin, the session, the right to install, the choices and the size. The
 * install function is a recorder here; its rules are tested through the route
 * beside it, in packages/agents.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  session: null as { user: { id: string; role: string } } | null,
}));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => auth.session),
  isPlatformAdmin: (s: { user: { role: string } }) => s.user.role.split(",").includes("admin"),
}));
const install = vi.hoisted(() => vi.fn(async (_input: unknown) => ({ ok: true, packageName: "@acme/x" })));
vi.mock("@cinatra-ai/agents/supplied-install-actions", () => ({ installSuppliedArchive: install }));


const LIMIT = 52_428_800;
const SENTENCE = "The file is larger than the 50 MB limit.";

/** A body that says whether it was read and whether it was cancelled. */
function body(chunks: number[]) {
  const seen = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const size = chunks[seen.pulls];
        seen.pulls += 1;
        if (size === undefined) controller.close();
        else controller.enqueue(new Uint8Array(size));
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { seen, stream };
}

async function post(stream: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) {
  const { POST } = await import("../route");
  return POST(
    new Request("http://localhost:3000/api/extensions/upload", {
      method: "POST",
      headers: { host: "localhost:3000", ...headers },
      body: stream,
      duplex: "half",
    } as RequestInit),
  );
}

async function answer(response: Response) {
  return [response.status, await response.json()];
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.session = { user: { id: "u1", role: "user,admin" } };
});

describe("who may upload", () => {
  it.each([
    ["another origin", { origin: "http://elsewhere.example" }],
    ["another port", { origin: "http://localhost:3001" }],
    ["an opaque origin", { origin: "null" }],
    ["an origin that is not the host a proxy was asked for", { origin: "http://localhost:3000", "x-forwarded-host": "app.example" }],
  ])("refuses %s with 403, before the body is read", async (_name, headers) => {
    const { seen, stream } = body([1]);
    expect(await answer(await post(stream, headers))).toEqual([403, { ok: false, error: "Forbidden" }]);
    expect([seen.pulls, install.mock.calls.length]).toEqual([0, 0]);
  });

  it.each([
    ["no origin", {}],
    ["its own origin", { origin: "http://localhost:3000" }],
    ["a second address of the application", { origin: "http://second.example:3000", host: "second.example:3000" }],
    ["the address a proxy was asked for", { origin: "https://app.example", "x-forwarded-host": "app.example, inner:3000" }],
  ])("takes a request with %s", async (_name, headers) => {
    expect((await post(new Uint8Array([1]), headers)).status).toBe(200);
    expect(install).toHaveBeenCalledTimes(1);
  });

  it("does not turn a failing session read into a refusal", async () => {
    const { getAuthSession } = await import("@/lib/auth-session");
    vi.mocked(getAuthSession).mockRejectedValueOnce(new Error("database down"));
    await expect(post(new Uint8Array([1]))).rejects.toThrow("database down");
    expect(install).not.toHaveBeenCalled();
  });

  it.each([
    ["a request without a session", null, 401, "Unauthorized"],
    ["a person who is not an administrator", { user: { id: "u2", role: "user" } }, 403, "Forbidden"],
  ])("refuses %s, before the body is read", async (_name, session, status, error) => {
    auth.session = session;
    const { seen, stream } = body([1]);
    expect(await answer(await post(stream, { origin: "http://localhost:3000" }))).toEqual([status, { ok: false, error }]);
    expect([seen.pulls, install.mock.calls.length]).toEqual([0, 0]);
  });
});

describe("the limit of the packed file", () => {
  it("answers 413 for a declared length above it, and reads nothing", async () => {
    const { seen, stream } = body([1]);
    const response = await post(stream, { "content-length": String(LIMIT + 1) });
    expect(await answer(response)).toEqual([413, { ok: false, error: SENTENCE }]);
    expect([seen.pulls, install.mock.calls.length]).toEqual([0, 0]);
  });

  it("answers 413 when a body without a length grows past it, and stops reading", async () => {
    const { seen, stream } = body([LIMIT, 1, 1]);
    expect(await answer(await post(stream))).toEqual([413, { ok: false, error: SENTENCE }]);
    expect(seen).toEqual({ pulls: 2, cancelled: true });
    expect(install).not.toHaveBeenCalled();
  });

  it("takes a file of exactly the limit", async () => {
    const { stream } = body([LIMIT]);
    expect((await post(stream, { "content-length": String(LIMIT) })).status).toBe(200);
    expect((install.mock.calls[0]![0] as { archive: Uint8Array }).archive.byteLength).toBe(LIMIT);
  });
});

describe("what the install function is given", () => {
  it("is the file as it arrived and the four choices, and its answer goes back", async () => {
    const choices = {
      expectedContentDigest: "a".repeat(64),
      accessTarget: { level: "workspace", id: "org-1" },
      anthropicUploadConsent: { granted: true, confirmedClosureDigest: "d".repeat(64) },
      replace: { installedVersion: "1.0.0", contentDigest: "b".repeat(64) },
    };
    const response = await post(new Uint8Array([80, 75, 0, 255]), {
      "x-extension-install": encodeURIComponent(JSON.stringify({ ...choices, archive: "not the file", more: 1 })),
    });
    expect(await answer(response)).toEqual([200, { ok: true, packageName: "@acme/x" }]);
    expect(install.mock.calls).toEqual([[{ ...choices, archive: new Uint8Array([80, 75, 0, 255]) }]]);
  });

  it.each(["%", "not json", encodeURIComponent("[1]"), "null", "7"])(
    "refuses the choices %s with 400 and installs nothing",
    async (header) => {
      const response = await post(new Uint8Array([1]), { "x-extension-install": header });
      expect(await answer(response)).toEqual([400, { ok: false, error: "Invalid install choices" }]);
      expect(install).not.toHaveBeenCalled();
    },
  );
});
