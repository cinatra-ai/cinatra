// POST /api/cli/extensions/submit (cinatra#6600): `cinatra extensions submit`
// through the instance. On an attached instance WITHOUT
// `MARKETPLACE_INSTANCE_TOKEN` the submission goes to the marketplace with the
// stored login; an env token still wins; the login never reaches the response.
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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

import { MAX_SUBMIT_BODY_BYTES, MAX_SUBMIT_PACKAGE_BYTES } from "@/lib/cli-api/extension-submit";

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

  describe("the size limit", () => {
    // A stated Content-Length over the limit is refused before the body is read.
    // The body sent here is the small SUBMISSION, whatever length is stated.
    const declaring = (length: number) =>
      new Request("https://inst.example.test/api/cli/extensions/submit", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(length) },
        body: JSON.stringify(SUBMISSION),
      });

    afterEach(() => {
      vi.doUnmock("@/lib/cli-api/extension-submit");
      vi.resetModules();
    });

    it("names the package limit for a stated length one byte above the body limit", async () => {
      const res = await POST(declaring(MAX_SUBMIT_BODY_BYTES + 1));
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "The package is larger than the 16 MB limit." });
      expect(stub.calls).toEqual([]);
    });

    it("does not refuse a stated length of exactly the body limit for its size", async () => {
      const res = await POST(declaring(MAX_SUBMIT_BODY_BYTES));
      expect(res.status).toBe(200);
    });

    it("takes the number from the constant", async () => {
      vi.resetModules();
      vi.doMock("@/lib/cli-api/extension-submit", async (importActual) => ({
        ...(await importActual<typeof import("@/lib/cli-api/extension-submit")>()),
        MAX_SUBMIT_PACKAGE_BYTES: 7 * 1024 * 1024,
      }));
      const { POST: changed } = await import("../route");
      const res = await changed(declaring(MAX_SUBMIT_BODY_BYTES + 1));
      expect(await res.json()).toEqual({ error: "The package is larger than the 7 MB limit." });
    });

    // A package of exactly `size` bytes, as the command line sends it.
    const carrying = (size: number, wrap = false) => {
      const base64 = Buffer.alloc(size, 1).toString("base64");
      return {
        ...SUBMISSION,
        artifact_size_bytes: size,
        tarball_base64: wrap ? base64.replace(/.{76}/g, "$&\n") : base64,
      };
    };

    it("refuses a package one byte above the package limit and calls nothing", async () => {
      // The stated size is the caller's word; the route measures the package.
      const res = await POST(post({ ...carrying(MAX_SUBMIT_PACKAGE_BYTES + 1), artifact_size_bytes: 4 }));
      expect(res.status).toBe(413);
      expect(await res.json()).toEqual({ error: "The package is larger than the 16 MB limit." });
      expect(stub.calls).toEqual([]);
    });

    it.each([
      ["on one line", false],
      ["on wrapped lines", true],
    ])("sends on a package of exactly the package limit, %s", async (_form, wrap) => {
      const body = carrying(MAX_SUBMIT_PACKAGE_BYTES, wrap);
      const res = await POST(post(body));
      expect(res.status).toBe(200);
      expect(stub.calls.map((call) => call.args)).toEqual([body]);
    });

    it("leaves more than 1 MB of room in the body limit for a package at its limit in base64", () => {
      const packageAsBase64 = 4 * Math.ceil(MAX_SUBMIT_PACKAGE_BYTES / 3);
      expect(MAX_SUBMIT_BODY_BYTES).toBeGreaterThan(packageAsBase64 + 1024 * 1024);
    });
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

  // The stub is reached over http; a link of the marketplace is https on the same host.
  const marketLink = () => `https://${new URL(process.env.MARKETPLACE_BASE_URL ?? "").host}/product/widget/`;

  it("passes on state, date and link of a received submission", async () => {
    const told = { state: "submitted", since: "2026-03-01 10:00:00" };
    TOOLS["cinatra-extension-submit-for-review"] = (args) => ({
      ...(ORIGINAL_SUBMIT_TOOL(args) as object),
      ...told,
      url: marketLink(),
    });
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(200);
    expect(await res.json()).toStrictEqual({
      submission_id: "sub-from-cli-1",
      target_final_identity: "@acme/widget@1.2.3",
      status: "pending",
      idempotent_replay: false,
      ...told,
      url: marketLink(),
    });
  });

  it("passes on state, date and link of a refused submission without the marketplace's words", async () => {
    const words = "The words of the marketplace about the refusal.";
    const told = { state: "rejected", since: "2026-03-01 10:00:00" };
    TOOLS["cinatra-extension-submit-for-review"] = () => ({
      [RAW_RESULT]: {
        isError: true,
        content: [{ type: "text", text: words }],
        _meta: { "ai.cinatra/refusal": { code: "cinatra.license_missing", ...told, url: marketLink() } },
      },
    });
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(502);
    expect(await res.json()).toStrictEqual({
      error: "The package.json of this extension names no license. Add one and submit again.",
      ...told,
      url: marketLink(),
    });
  });

  /** A marketplace that answers `initialize` and then does `onCall` with the tool call. */
  async function marketplaceThat(onCall: (res: ServerResponse) => void, always?: number) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        if (always) return void res.writeHead(always).end("no");
        const message = req.method === "POST" ? JSON.parse(body) : {};
        if (message.method === "tools/call") return onCall(res);
        if (message.id === undefined) return void res.writeHead(202).end();
        if (message.method !== "initialize") {
          return void res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unknown" } }));
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "s", version: "1.0.0" },
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    process.env.MARKETPLACE_BASE_URL = `http://localhost:${(server.address() as AddressInfo).port}`;
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const FAILED = "The marketplace submit failed.";

  it("answers marketplace-unreachable when no server answers", async () => {
    const stop = await marketplaceThat(() => {});
    await stop();
    const res = await POST(post(SUBMISSION));
    expect(res.status).toBe(502);
    expect(await res.json()).toStrictEqual({ error: FAILED, code: "marketplace-unreachable" });
  });

  it("answers marketplace-unreachable for a server fault before the call", async () => {
    const stop = await marketplaceThat(() => {}, 502);
    const res = await POST(post(SUBMISSION));
    await stop();
    expect(res.status).toBe(502);
    expect(await res.json()).toStrictEqual({ error: FAILED, code: "marketplace-unreachable" });
  });

  it("answers marketplace-too-large with 413 when the marketplace refuses the size", async () => {
    const stop = await marketplaceThat((res) => void res.writeHead(413).end("too large"));
    const res = await POST(post(SUBMISSION));
    await stop();
    expect(res.status).toBe(413);
    expect(await res.json()).toStrictEqual({ error: FAILED, code: "marketplace-too-large" });
  });

  it("names no code when the connection is lost after the submission was sent", async () => {
    const stop = await marketplaceThat((res) => void res.destroy());
    const res = await POST(post(SUBMISSION));
    await stop();
    expect(res.status).toBe(502);
    expect(await res.json()).toStrictEqual({ error: FAILED });
  });

  const fallback = "The marketplace refused the submission (HTTP 502).";
  it.each([
    ["cinatra.license_missing", "The package.json of this extension names no license. Add one and submit again."],
    ["cinatra.target_already_promoted", "This version exists already. Raise the version and submit again."],
    ["cinatra.deps_invalid", "Needed extensions that are neither published nor submitted: @a/b@1.0.0, @a/c@2.0.0. Submit them first."],
    ["cinatra.remote_secret", fallback],
    ["cinatra.constructor", fallback],
    [undefined, fallback],
  ])("returns a local refusal sentence for %s and keeps remote text private", async (code, expected) => {
    const deps = ["@a/b@1.0.0", "@a/remote_secret!@1.0.0", "@a/c@2.0.0"].map((dep) => ({
      dep, reason: "not_published_or_submitted",
    }));
    TOOLS["cinatra-extension-submit-for-review"] = (_args, authorization) => ({
      [RAW_RESULT]: {
        isError: true,
        content: [{ type: "text", text: `remote_secret ${authorization}` }],
        _meta: { "ai.cinatra/refusal": { code, deps, detail: "remote_secret" } },
      },
    });
    const spies = (["error", "warn", "info", "log", "debug", "trace"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const res = await POST(post(SUBMISSION));
      expect(res.status).toBe(502);
      expect(await res.json(), "local refusal sentence").toEqual({ error: expected });
      const calls = spies.flatMap((spy) => spy.mock.calls);
      const output = JSON.stringify(calls) + calls.flat().map(String).join(" ");
      expect(output).not.toContain("remote_secret");
      expect(output).not.toContain(STORED_LOGIN_HEADER);
      expect(output).not.toContain(FAKE_APP_PASSWORD);
      expect(output).not.toContain("cinatra.constructor");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
