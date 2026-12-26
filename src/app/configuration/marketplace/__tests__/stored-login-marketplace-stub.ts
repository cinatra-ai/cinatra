// Test support for cinatra#6600: a tiny marketplace MCP stand-in that records
// the Authorization header of every tool call, plus an attached instance
// identity whose stored marketplace login is a FAKE app password. No real
// credential and no external network.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { CONSUMER_MARKETPLACE_TOKEN_AAD } from "@/lib/instance-identity-store";
import { encryptSecret } from "@/lib/instance-secrets";

const MCP_PATH = "/wp-json/cinatra/mcp";

export const FAKE_MARKETPLACE_USERNAME = "cinatra-instance-acme-test";
export const FAKE_APP_PASSWORD = "fake test app password";
/** The header an attached instance sends for its stored login (HTTP Basic). */
export const STORED_LOGIN_HEADER =
  "Basic " + Buffer.from(`${FAKE_MARKETPLACE_USERNAME}:${FAKE_APP_PASSWORD}`, "utf8").toString("base64");

export const PENDING_SUBMISSION = {
  submission_id: "sub-stored-login-1",
  namespace: "@acme",
  extension_name: "widget",
  version: "1.0.0",
  status: "pending",
  target_final_identity: "@acme/widget@1.0.0",
  artifact_digest: "a".repeat(64),
  submitted_at: "2026-12-20T10:00:00Z",
  decided_at: null,
  decision_reason: null,
  promotion_state: "none",
  promotion_error: null,
};

const VENDOR_RECORD = {
  vendor_id: 7,
  namespace: "@acme",
  tier: "free",
  state: "approved",
  profile_visibility: "public",
  published_count: 0,
  has_registry_token: true,
  registry_url: "https://registry.example.test",
};

/** A tool answers its output, or `{ [RAW_RESULT]: <MCP result> }` to send a whole result (e.g. an error). */
export const RAW_RESULT = "__rawResult";

export const TOOLS: Record<string, (args: Record<string, unknown>, authorization?: string) => unknown> = {
  "cinatra-extension-submission-list-self": () => ({ submissions: [PENDING_SUBMISSION] }),
  "cinatra-extension-submission-withdraw": (args) => ({ submission_id: args.submission_id, status: "withdrawn" }),
  "cinatra-vendor-get-self": () => VENDOR_RECORD,
  "cinatra-vendor-profile-visibility-set": (args) => ({ ...VENDOR_RECORD, profile_visibility: args.visibility }),
  "cinatra-vendor-registry-token-rotate-self": () => ({
    plaintext_token: "fake-rotated-registry-token",
    created_at: "2026-12-22T00:00:00Z",
  }),
  "cinatra-extension-submit-for-review": (args) => ({
    submission_id: "sub-from-cli-1",
    target_final_identity: `${args.namespace}/${args.extension_name}@${args.version}`,
    status: "pending",
    idempotent_replay: false,
  }),
};

export type ToolCall = { tool: string; authorization: string | undefined; args: Record<string, unknown> };

export type MarketplaceStub = { calls: ToolCall[]; stop: () => Promise<void> };

/** Start the stub and point MARKETPLACE_BASE_URL at it. */
export async function startMarketplaceStub(): Promise<MarketplaceStub> {
  const calls: ToolCall[] = [];
  const server: Server = createServer((req, res) => {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== MCP_PATH || req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const message = JSON.parse(body);
      if (message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (payload: object) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload }));
      if (message.method === "initialize") {
        reply({
          result: {
            protocolVersion: message.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "stored-login-stub", version: "1.0.0" },
          },
        });
        return;
      }
      const name = message.params?.name;
      if (message.method === "tools/call" && Object.hasOwn(TOOLS, name)) {
        const args = message.params.arguments ?? {};
        calls.push({ tool: name, authorization: req.headers.authorization, args });
        const output = TOOLS[name](args, req.headers.authorization) as Record<string, unknown>;
        if (output && typeof output === "object" && RAW_RESULT in output) {
          reply({ result: output[RAW_RESULT] as object });
          return;
        }
        reply({ result: { content: [{ type: "text", text: JSON.stringify(output) }], structuredContent: output } });
        return;
      }
      reply({ error: { code: -32601, message: `the stub does not answer ${message.method} ${name ?? ""}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.MARKETPLACE_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    calls,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** An attached instance: its stored marketplace login is the fake app password. */
export function attachedIdentity(): Record<string, unknown> {
  const enc = encryptSecret(FAKE_APP_PASSWORD, CONSUMER_MARKETPLACE_TOKEN_AAD);
  return {
    instanceNamespace: "acme",
    instanceDisplayName: "Acme",
    tokenCiphertext: "",
    tokenIv: "",
    tokenAlgo: "aes-256-gcm",
    passwordCiphertext: "",
    passwordIv: "",
    firstPublishedAt: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    vendorState: "approved",
    vendorScope: "@acme",
    consumerAttachment: {
      instanceIdAtAttach: "11111111-1111-4111-8111-111111111111",
      attachedAt: "2026-12-01T00:00:00.000Z",
      lastRefreshedAt: "2026-12-01T00:00:00.000Z",
      marketplaceUsername: FAKE_MARKETPLACE_USERNAME,
      verdaccioUsername: "ci-acme-test",
      marketplaceTokenCiphertext: enc.ciphertext,
      marketplaceTokenIv: enc.iv,
      marketplaceTokenAlgo: "aes-256-gcm",
      verdaccioReadTokenCiphertext: "v-ct",
      verdaccioReadTokenIv: "v-iv",
      verdaccioReadTokenAlgo: "aes-256-gcm",
    },
  };
}

export const FAKE_REGISTRY_TOKEN = "fake-private-registry-token";

/**
 * An instance that was never attached to the marketplace, whose setup stored a
 * private REGISTRY credential in the legacy top-level slot. That credential
 * must never be sent to the marketplace.
 */
export function registryOnlyIdentity(): Record<string, unknown> {
  const enc = encryptSecret(FAKE_REGISTRY_TOKEN, "vendor.token");
  const { consumerAttachment: _dropped, ...rest } = attachedIdentity();
  return { ...rest, vendorState: undefined, vendorScope: undefined, tokenCiphertext: enc.ciphertext, tokenIv: enc.iv };
}

const SAVED_KEYS = ["MARKETPLACE_BASE_URL", "MARKETPLACE_INSTANCE_TOKEN", "CINATRA_ENCRYPTION_KEY"] as const;

/** Save the env this support touches; returns a restore function. */
export function saveMarketplaceEnv(): () => void {
  const saved = Object.fromEntries(SAVED_KEYS.map((k) => [k, process.env[k]]));
  return () => {
    for (const k of SAVED_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

/** A fake 32-byte encryption key for the identity's ciphertexts. */
export const FAKE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
