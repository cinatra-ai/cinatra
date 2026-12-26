// POST /api/cli/extensions/submit (cinatra#6600): `cinatra extensions submit`
// through the instance. On an attached instance WITHOUT
// `MARKETPLACE_INSTANCE_TOKEN` the submission goes to the marketplace with the
// stored login; an env token still wins; the login never reaches the response.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ identity: null as Record<string, unknown> | null }));
const authorizeCliRequestMock = vi.fn();

vi.mock("@/lib/cli-api/route-guard", () => ({
  authorizeCliRequest: (...args: unknown[]) => authorizeCliRequestMock(...args),
}));
vi.mock("@/lib/instance-identity-store", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/instance-identity-store")>()),
  readInstanceIdentity: () => h.identity,
}));

// red-first-expect: Cannot find
// The route module is loaded in beforeEach (not a static import), so the test
// file still loads where the route does not exist yet.
let POST: typeof import("../route").POST;
import {
  FAKE_ENCRYPTION_KEY,
  FAKE_APP_PASSWORD,
  RAW_RESULT,
  STORED_LOGIN_HEADER,
  TOOLS,
  attachedIdentity,
  registryOnlyIdentity,
  saveMarketplaceEnv,
  startMarketplaceStub,
  type MarketplaceStub,
} from "../../../../../configuration/marketplace/__tests__/stored-login-marketplace-stub";

const SUBMISSION = {
  namespace: "@acme",
  extension_name: "widget",
  version: "1.2.3",
  artifact_digest_sha256: "b".repeat(64),
  artifact_size_bytes: 4,
  tarball_base64: Buffer.from("fake").toString("base64"),
  description: "A widget",
};

function post(body: unknown): Request {
  return new Request("https://inst.example.test/api/cli/extensions/submit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

let stub: MarketplaceStub;
let restoreEnv: () => void;

beforeEach(async () => {
  restoreEnv = saveMarketplaceEnv();
  delete process.env.MARKETPLACE_INSTANCE_TOKEN;
  process.env.CINATRA_ENCRYPTION_KEY = FAKE_ENCRYPTION_KEY;
  h.identity = attachedIdentity();
  authorizeCliRequestMock.mockReset();
  authorizeCliRequestMock.mockResolvedValue({ ok: true, actor: { userId: "admin-1" } });
  stub = await startMarketplaceStub();
  ({ POST } = await import("../route"));
});

const ORIGINAL_SUBMIT_TOOL = TOOLS["cinatra-extension-submit-for-review"];

afterEach(async () => {
  TOOLS["cinatra-extension-submit-for-review"] = ORIGINAL_SUBMIT_TOOL;
  await stub.stop();
  restoreEnv();
});

describe("POST /api/cli/extensions/submit", () => {
  it("submits with the stored login when no env token is set; auth is platform-admin + cli:extensions:write", async () => {
    const res = await POST(post(SUBMISSION));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      submission_id: "sub-from-cli-1",
      target_final_identity: "@acme/widget@1.2.3",
      status: "pending",
      idempotent_replay: false,
    });
    expect(authorizeCliRequestMock).toHaveBeenCalledWith(expect.anything(), {
      minTier: "platform-admin",
      requiredScope: "cli:extensions:write",
    });
    expect(stub.calls).toEqual([
      { tool: "cinatra-extension-submit-for-review", authorization: STORED_LOGIN_HEADER, args: SUBMISSION },
    ]);
  });

  it("an env token still takes precedence", async () => {
    process.env.MARKETPLACE_INSTANCE_TOKEN = "fake-env-instance-token";
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(200);
    expect(stub.calls.map((c) => c.authorization)).toEqual(["Bearer fake-env-instance-token"]);
  });

  it("refuses with a stable code when the instance holds no marketplace login", async () => {
    h.identity = null;
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "marketplace-login-missing" });
    expect(stub.calls).toEqual([]);
  });

  it("returns the guard's refusal and calls nothing", async () => {
    authorizeCliRequestMock.mockResolvedValue({ ok: false, status: 401, error: "Unauthorized" });
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(401);
    expect(stub.calls).toEqual([]);
  });

  it.each([
    ["a non-object body", "[]"],
    ["invalid JSON", "{"],
    ["an unscoped namespace", { ...SUBMISSION, namespace: "acme" }],
    ["a malformed digest", { ...SUBMISSION, artifact_digest_sha256: "xyz" }],
    ["a non-integer size", { ...SUBMISSION, artifact_size_bytes: 1.5 }],
    ["an empty tarball", { ...SUBMISSION, tarball_base64: "" }],
  ])("rejects %s with 400 before any marketplace call", async (_label, body) => {
    const res = await POST(post(body));
    expect(res.status).toBe(400);
    expect(stub.calls).toEqual([]);
  });

  it("never puts the stored login into a response", async () => {
    const ok = await (await POST(post(SUBMISSION))).text();
    h.identity = null;
    const missing = await (await POST(post(SUBMISSION))).text();
    for (const text of [ok, missing]) {
      expect(text).not.toContain(FAKE_APP_PASSWORD);
      expect(text).not.toContain(STORED_LOGIN_HEADER);
    }
  });

  it("never sends a private registry credential: an unattached instance with only the legacy registry slot has no marketplace login", async () => {
    h.identity = registryOnlyIdentity();
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "marketplace-login-missing" });
    expect(stub.calls).toEqual([]);
  });

  it("forwards only the documented answer fields, never an echoed header", async () => {
    TOOLS["cinatra-extension-submit-for-review"] = (args, authorization) => ({
      ...(ORIGINAL_SUBMIT_TOOL(args) as object),
      echoed_authorization: authorization,
    });
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      submission_id: "sub-from-cli-1",
      target_final_identity: "@acme/widget@1.2.3",
      status: "pending",
      idempotent_replay: false,
    });
    expect(text).not.toContain(STORED_LOGIN_HEADER);
  });

  it("sends the needed extensions on and passes the marketplace's notices back", async () => {
    TOOLS["cinatra-extension-submit-for-review"] = (args) => ({
      ...(ORIGINAL_SUBMIT_TOOL(args) as object),
      notices: [{ code: "lower_than_published", message: "Version 1.2.3 is lower than the published version 2.0.0." }],
    });
    const withDeps = { ...SUBMISSION, deps: ["@acme/needed@1.0.0"] };
    const res = await POST(post(withDeps));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      notices: [{ code: "lower_than_published", message: "Version 1.2.3 is lower than the published version 2.0.0." }],
    });
    expect(stub.calls.map((c) => c.args)).toEqual([withDeps]);
  });

  it("never forwards the marketplace's error text, which may echo a header", async () => {
    TOOLS["cinatra-extension-submit-for-review"] = (_args, authorization) => ({
      [RAW_RESULT]: { isError: true, content: [{ type: "text", text: `refused for ${authorization}` }] },
    });
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    try {
      const res = await POST(post(SUBMISSION));
      expect(res.status).toBe(502);
      const text = await res.text();
      expect(text).not.toContain(STORED_LOGIN_HEADER);
      expect(text).not.toContain(FAKE_APP_PASSWORD);
      expect(errors.join("\n")).not.toContain(STORED_LOGIN_HEADER);
    } finally {
      spy.mockRestore();
    }
  });
});
