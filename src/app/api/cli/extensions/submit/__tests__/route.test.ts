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

import { POST } from "../route";
import {
  FAKE_ENCRYPTION_KEY,
  FAKE_APP_PASSWORD,
  STORED_LOGIN_HEADER,
  attachedIdentity,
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
});

afterEach(async () => {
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
});
