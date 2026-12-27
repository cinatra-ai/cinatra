import { once } from "node:events";
import { createServer } from "node:http";
import { inspect } from "node:util";
import { SdkErrorCode } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { processProjectionOutbox } from "../graphiti-projector";

vi.mock("@/lib/database", () => ({
  getPostgresConnectionString: () => "postgres://test",
  postgresSchema: "cinatra",
}));
vi.mock("@/lib/postgres-sync", () => ({ runPostgresQueriesSync: vi.fn() }));

const runPg = vi.mocked(runPostgresQueriesSync);
const marker = "private episode";

afterEach(() => {
  runPg.mockReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Reply = { status?: number; contentType?: string; body: string };
type Answer = (id: number) => Reply;

function rpc(id: number, payload: object): Reply {
  return { body: JSON.stringify({ jsonrpc: "2.0", id, ...payload }) };
}

async function serve(answer: Answer, failAt = "tools/call") {
  const methods: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id } = JSON.parse(body);
    methods.push(method);
    if (method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    const reply = method === failAt
      ? answer(id)
      : rpc(id, {
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "test", version: "1" },
          },
        });
    res.writeHead(reply.status ?? 200, {
      "Content-Type": reply.contentType ?? "application/json",
    }).end(reply.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing TCP address");
  vi.stubEnv("GRAPHITI_URL", `http://127.0.0.1:${address.port}`);
  return {
    methods,
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

async function expectProjectionFailure(message: string) {
  const spies = (["log", "info", "debug", "warn", "error", "trace"] as const).map(
    (method) => vi.spyOn(console, method).mockImplementation(() => {}),
  );
  runPg
    .mockReturnValueOnce([{ rows: [], rowCount: 0 }]) // recovery
    .mockReturnValueOnce([{ rowCount: 1, rows: [{
      id: "ob-1", object_id: "obj-1", object_version: 1, org_id: "org-1",
      operation: "upsert", attempts: 1, payload_hash: null,
    }] }])
    .mockReturnValueOnce([{ rowCount: 1, rows: [{
      id: "obj-1", version: 1, org_id: "org-1", type: "test", source: "agent",
      data: { name: "Acme Corp" }, created_at: "2026-01-01T00:00:00Z",
      run_id: null, agent_id: null, graphiti_episode_uuid: null,
    }] }])
    .mockReturnValue([{ rows: [], rowCount: 1 }]);

  expect(await processProjectionOutbox()).toEqual({ processed: 0, failed: 1 });
  const writes = runPg.mock.calls.slice(3).flatMap(([input]) => input.queries);
  expect(writes).toEqual([
    expect.objectContaining({
      text: expect.stringMatching(/UPDATE "cinatra"\."graphiti_projection_outbox"[\s\S]*last_error = \$1/),
      values: [message, "ob-1"],
    }),
    expect.objectContaining({
      text: expect.stringMatching(/UPDATE "cinatra"\."objects"[\s\S]*graphiti_projection_error = \$1/),
      values: [message, "obj-1"],
    }),
  ]);
  // inspect includes Error messages and causes that JSON.stringify would omit.
  const observed = [writes.map((query) => query.values), ...spies.map((spy) => spy.mock.calls)];
  expect(inspect(observed, { depth: null, maxArrayLength: null, maxStringLength: null }))
    .not.toMatch(/private|episode/i);
}

it.each<{ kind: string; answer: Answer; expected: string }>([
  {
    kind: "non-JSON tool text",
    answer: (id) => rpc(id, { result: { content: [{ type: "text", text: marker }] } }),
    expected: "the answer is not valid JSON",
  },
  {
    kind: "non-JSON HTTP body",
    answer: () => ({ body: marker }),
    expected: "the answer is not valid JSON",
  },
  {
    kind: "invalid protocol message",
    answer: () => ({ body: JSON.stringify({ [marker]: true }) }),
    expected: "the answer has an unexpected shape",
  },
  {
    kind: "HTTP failure",
    answer: () => ({ status: 503, body: marker }),
    expected: "HTTP 503",
  },
  {
    kind: "protocol error",
    answer: (id) => rpc(id, { error: { code: -32603, message: marker } }),
    expected: "protocol error -32603",
  },
  {
    kind: "unexpected content type",
    answer: () => ({ contentType: `text/plain; note="${marker}"`, body: marker }),
    expected: `client error ${SdkErrorCode.ClientHttpUnexpectedContent}`,
  },
])("keeps $kind reply text out of projection errors and logs", async ({ answer, expected }) => {
  const peer = await serve(answer);
  try {
    await expectProjectionFailure(`Graphiti add_memory: ${expected}`);
    expect(peer.methods).toContain("tools/call");
  } finally {
    await peer.close();
  }
});

it("hides HTTP 500 reply text during initialize", async () => {
  const peer = await serve(() => ({ status: 500, body: marker }), "initialize");
  try {
    await expectProjectionFailure("Graphiti add_memory: HTTP 500");
    expect(peer.methods).toEqual(["initialize"]);
  } finally {
    await peer.close();
  }
});

it("keeps the connection error when nothing is listening", async () => {
  const peer = await serve(() => ({ body: "" }));
  await peer.close();
  await expectProjectionFailure("fetch failed");
});
