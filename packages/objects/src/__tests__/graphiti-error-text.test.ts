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
// A word that no path of a checkout holds: the inspected calls include stack traces.
const marker = "unshowable episode";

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
  const tools: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id, params } = JSON.parse(body);
    methods.push(method);
    if (method === "tools/call") tools.push(params.name);
    if (method === failAt && method === "notifications/initialized") return void answer(id); // It never replies.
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
    tools,
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function setupProjection(operation: "upsert" | "delete") {
  const spies = (["log", "info", "debug", "warn", "error", "trace"] as const).map(
    (method) => vi.spyOn(console, method).mockImplementation(() => {}),
  );
  const canonicalRow = [{ rowCount: 1, rows: [{
      id: "obj-1", version: 1, org_id: "org-1", type: "test", source: "agent",
      data: { name: "Acme Corp" }, created_at: "2026-01-01T00:00:00Z",
      run_id: null, agent_id: null, graphiti_episode_uuid: null, projected_group_id: null,
      ...(operation === "delete" ? { projected_group_id: "lane", deleted_at: "2026-01-02T00:00:00Z" } : {}),
    }] }];
  runPg
    .mockReturnValueOnce([{ rows: [], rowCount: 0 }]) // recovery
    .mockReturnValueOnce([{ rowCount: 1, rows: [{
      id: "ob-1", object_id: "obj-1", object_version: 1, org_id: "org-1",
      operation, attempts: 1, payload_hash: null,
    }] }])
    .mockReturnValueOnce(canonicalRow);
  if (operation === "delete") runPg.mockReturnValueOnce(canonicalRow); // It reads the row again.
  runPg.mockReturnValue([{ rows: [], rowCount: 1 }]);

  return () => {
    // inspect includes Error messages and causes that JSON.stringify would omit.
    const values = runPg.mock.calls.flatMap(([input]) => input.queries.map((query) => query.values));
    const observed = [values, ...spies.map((spy) => spy.mock.calls)];
    return inspect(observed, { depth: null, maxArrayLength: null, maxStringLength: null });
  };
}

async function expectProjectionFailure(message: string) {
  const inspectCalls = setupProjection("upsert");
  expect(await processProjectionOutbox()).toEqual({ processed: 0, failed: 1, waiting: 0 });
  const writes = runPg.mock.calls.slice(3).flatMap(([input]) => input.queries);
  expect(writes).toEqual([
    expect.objectContaining({
      text: expect.stringMatching(/UPDATE "cinatra"\."graphiti_projection_outbox"[\s\S]*last_error = \$1/),
      values: [message, "ob-1"],
    }),
    expect.objectContaining({
      text: expect.stringMatching(/UPDATE "cinatra"\."objects"[\s\S]*graphiti_projection_error = \$1/),
      values: [message, "obj-1", 1],
    }),
  ]);
  expect(inspectCalls()).not.toMatch(/unshowable/i);
}

type Failure = { kind: string; answer: Answer; expected: string };
const toolFailures: Failure[] = [
  {
    kind: "non-JSON tool text",
    answer: (id) => rpc(id, { result: { content: [{ type: "text", text: marker }] } }),
    expected: "the answer is not valid JSON",
  },
  {
    kind: "stated tool error",
    answer: (id) => rpc(id, { result: {
      isError: true, content: [{ type: "text", text: JSON.stringify({ message: marker }) }],
    } }),
    expected: "request refused",
  },
];

it.each<Failure>([
  ...toolFailures,
  {
    kind: "the indexer's own refusal",
    answer: (id) => rpc(id, { result: {
      content: [{ type: "text", text: JSON.stringify({ error: marker }) }],
    } }),
    expected: "the episode was not accepted",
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

it.each(
  toolFailures.flatMap((failure) => ["get_episodes", "delete_episode"].map((tool) => ({ ...failure, tool }))),
)("keeps $kind reply text of $tool out of a failed delete", async ({ answer, expected, tool }) => {
  const listed = { episodes: [{
    uuid: "graph-id", name: "Any name", source_description: '[row "obj-1"] any', group_id: "lane", content: "{}",
  }] };
  const peer = await serve((id) =>
    peer.tools.at(-1) === tool
      ? answer(id)
      : rpc(id, { result: { content: [{ type: "text", text: JSON.stringify(listed) }] } }),
  );
  try {
    const inspectCalls = setupProjection("delete");
    expect(await processProjectionOutbox()).toEqual({ processed: 0, failed: 1, waiting: 0 });
    expect(peer.tools.at(-1)).toBe(tool);
    const writes = runPg.mock.calls.slice(tool === "get_episodes" ? 3 : 4).flatMap(([input]) => input.queries);
    expect(writes.map((write) => write.values)).toEqual([
      [`Graphiti ${tool}: ${expected}`, "ob-1"],
      [`Graphiti ${tool}: ${expected}`, "obj-1", 1],
    ]);
    expect(inspectCalls()).not.toMatch(/unshowable/i);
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

it("ends a call at its one time limit when the handshake is not answered", async () => {
  const limit = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  const peer = await serve(() => {
    limit.abort(new Error("the time is over"));
    return { body: "" };
  }, "notifications/initialized");
  try {
    setupProjection("upsert");
    const open = new Promise((resolve) => setTimeout(resolve, 3000, "still open"));
    expect(await Promise.race([processProjectionOutbox(), open])).toEqual({ processed: 0, failed: 1, waiting: 0 });
    expect(timeout).toHaveBeenCalledWith(120_000);
    expect(peer.methods).toEqual(["initialize", "notifications/initialized"]);
  } finally {
    await peer.close();
  }
});

it("keeps the connection error when nothing is listening", async () => {
  const peer = await serve(() => ({ body: "" }));
  await peer.close();
  await expectProjectionFailure("fetch failed");
});
