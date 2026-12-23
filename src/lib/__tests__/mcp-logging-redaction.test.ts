/**
 * The MCP server log redaction set.
 *
 * An enabled MCP server log writes every request header to a file on disk. Any
 * header that carries a credential must therefore be redacted, and the set is
 * pinned HERE rather than by reading the module: a credential that is added to
 * the product and forgotten in that set is a secret persisted in plain text.
 */
import { describe, expect, it, vi } from "vitest";

const written = vi.hoisted(() => [] as string[]);
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const stub = {
    mkdir: vi.fn(async () => undefined),
    writeFile: vi.fn(async (_file: string, text: string) => void written.push(text)),
  };
  return { ...real, ...stub, default: { ...real, ...stub } };
});
vi.mock("@/lib/database", () => ({
  readConnectorConfigFromDatabase: () => ({ serverLoggingEnabled: true }),
  writeConnectorConfigToDatabase: vi.fn(),
}));

import { redactMcpLogValue, writeMcpServerLogFile } from "@/lib/mcp-logging";
import { DEV_LOCAL_TOKEN_HEADER } from "@cinatra-ai/mcp-server/dev-admin-bypass";

const SECRET = "a".repeat(64);

describe("redactMcpLogValue", () => {
  it("redacts the development admin bypass's per-boot local credential", () => {
    const logged = redactMcpLogValue({
      headers: { [DEV_LOCAL_TOKEN_HEADER]: SECRET },
    });
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(logged).toEqual({ headers: { [DEV_LOCAL_TOKEN_HEADER]: "[REDACTED]" } });
  });

  it("redacts it whatever case the header arrived in, and at any depth", () => {
    const logged = redactMcpLogValue({
      body: [{ headers: { "X-Cinatra-Dev-Local-Token": SECRET } }],
    });
    expect(JSON.stringify(logged)).not.toContain(SECRET);
  });

  it("still redacts the credentials it already carried, and leaves the rest alone", () => {
    const logged = redactMcpLogValue({
      headers: {
        authorization: "Bearer " + SECRET,
        cookie: SECRET,
        "x-api-key": SECRET,
        "x-cinatra-a2a-token": SECRET,
        "x-cinatra-bridge-token": SECRET,
        "content-type": "application/json",
      },
    });
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    expect(logged).toEqual({
      headers: {
        authorization: "[REDACTED]",
        cookie: "[REDACTED]",
        "x-api-key": "[REDACTED]",
        "x-cinatra-a2a-token": "[REDACTED]",
        "x-cinatra-bridge-token": "[REDACTED]",
        "content-type": "application/json",
      },
    });
  });

  it("keeps an idempotency key out of it, however the name is spelled, and keeps its neighbours", () => {
    const logged = redactMcpLogValue({
      idempotencyKey: "task-1", idempotency_key: "task-1", "Idempotency-Key": "task-1", key: "kept", templateId: "tpl-1",
    });
    expect(logged).toEqual({
      idempotencyKey: "[REDACTED]", idempotency_key: "[REDACTED]", "Idempotency-Key": "[REDACTED]", key: "kept", templateId: "tpl-1",
    });
  });

  it("the server log of an agent_run call holds no raw key", async () => {
    const key = "project-7/task-3";
    await writeMcpServerLogFile({
      label: "transport",
      kind: "request",
      body: {
        method: "POST",
        headers: {},
        parsedBody: [{
          jsonrpc: "2.0", id: 1, method: "tools/call",
          params: { name: "agent_run", arguments: { templateId: "tpl-1", idempotencyKey: key } },
        }],
      },
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('"templateId": "tpl-1"');
    expect(written[0]).not.toContain(key);
  });
});
