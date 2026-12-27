import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LLM_PROVIDERS } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { runSkillAwareDeterministicLlmTask, type GenerateInput, type LlmMcpServerTool } from "../../../packages/llm/src/index";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/generated/extensions.server", () => ({ STATIC_EXTENSION_MANIFEST: [] }));
vi.mock("@/lib/database", () => ({}));
vi.mock("@/lib/background-jobs", () => ({}));
vi.mock("@/lib/extension-capabilities-registry", () => ({
  resolveCapabilityProviders: () => [{ impl: { toolboxId: "records", build: async () => [connector] } }],
}));
vi.mock("@/lib/external-mcp-toolbox-loader.server", () => ({ loadExternalMcpToolboxBySlug: async () => null }));
vi.mock("@/lib/external-mcp-registry", () => ({
  buildSingleExternalMcpTool: async (id: string) => id === "archive" ? outside : null,
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  declaredSkillDeliveryTransport: () => undefined,
  getLlmProviderAdapterSurface: (provider: string) => ({
    createAdapter: async () => ({ provider, defaultModel: "test", generate }),
  }),
}));

const generate = vi.fn(async (_input: GenerateInput) => ({ text: "", model: "test" }));
let connector: LlmMcpServerTool;
let outside: LlmMcpServerTool;
const servers = new Set<ReturnType<typeof createServer>>();
afterEach(async () => {
  generate.mockClear();
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  }
  servers.clear();
});

const tool = (name: string, marked = true) => ({
  name, inputSchema: { type: "object" }, ...(marked ? { annotations: { readOnlyHint: true } } : {}),
});
type Page = { tools: unknown[]; nextCursor?: string };
async function peer(label: string, pages: Page[], mode: "list" | "silent" | "redirect" = "list") {
  const requests: string[] = [];
  const cursors: unknown[] = [];
  const server = createServer(async (req, res) => {
    requests.push(req.url!);
    if (mode === "silent") return;
    if (mode === "redirect" && req.url === "/mcp") {
      res.writeHead(307, { location: "/other" }).end();
      return;
    }
    if (req.method !== "POST") return void res.writeHead(405).end();
    if (req.headers.authorization !== `Bearer ${label}` || req.headers["x-peer"] !== label) {
      return void res.writeHead(403).end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id, params } = JSON.parse(body);
    if (method === "notifications/initialized") return void res.writeHead(202).end();
    res.setHeader("content-type", "application/json");
    let result: unknown;
    if (method === "initialize") {
      result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: label, version: "1" } };
    } else if (method === "tools/list") {
      cursors.push(params?.cursor);
      result = pages[params?.cursor === "next" ? 1 : 0];
    } else {
      res.writeHead(400).end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "unsupported" } }));
      return;
    }
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  servers.add(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  const serverTool: LlmMcpServerTool = {
    type: "mcp", serverLabel: label, serverUrl: `http://127.0.0.1:${address.port}/mcp`,
    allowedTools: null, authorization: label, headers: { "x-peer": label },
  };
  return { serverTool, requests, cursors };
}

async function offer(ownReads: string[], optional = true) {
  // Loaded inside the test, so this file loads even where the module is absent.
  // red-first-expect: Cannot find module '/src/lib/mcp-server-reads'
  const { listMcpServerReads } = await import("../mcp-server-reads");
  const own: LlmMcpServerTool = {
    type: "mcp", serverLabel: "cinatra", serverUrl: "https://example.test/mcp", allowedTools: ownReads,
  };
  const serverReads = vi.fn(async (server: LlmMcpServerTool) => server === own ? ownReads : listMcpServerReads(server));
  await runSkillAwareDeterministicLlmTask({
    provider: LLM_PROVIDERS[0], system: "s", user: "u", injectedSkills: { members: [], dropped: [] } as never,
    actorContext: { principalType: "HumanUser", principalId: "user", authSource: "ui", policyVersion: "v2" },
    declaredToolboxIds: ["cinatra-mcp", "records", "archive"],
    cinatraMcpToolOverride: async () => own,
    extraTools: [{ type: "web_search" }],
    stepToolPolicy: optional
      ? { kind: "declared", tools: ownReads, builtinTools: ["web_search"], serverReads }
      : { kind: "undeclared" },
  });
  expect(serverReads).toHaveBeenCalledTimes(optional ? 3 : 0);
  expect(generate).toHaveBeenCalledOnce();
  const input = generate.mock.calls[0]![0];
  expect(input).not.toHaveProperty("stepToolPolicy");
  expect(input.tools).toContainEqual({ type: "web_search" });
  return Object.fromEntries((input.tools ?? []).flatMap((t) => t.type === "mcp" ? [[t.serverLabel, t.allowedTools]] : []));
}

describe("optional model step offers by server", () => {
  for (const row of ["cinatra", "connector", "outside"] as const) {
    for (const column of ["marked", "unmarked", "marked elsewhere"] as const) {
      it(`${row} / ${column}`, async () => {
        const owner = column === "marked" ? row : column === "unmarked" ? null
          : row === "cinatra" ? "connector" : "cinatra";
        const probe = `${row}_lookup`;
        const names = (label: string) => owner === label ? [label, probe] : [label];
        const page = (label: string) => ({
          tools: label === row || label === owner ? [tool(label), tool(probe, owner === label)] : [tool(label)],
        });
        connector = (await peer("connector", [page("connector")])).serverTool;
        outside = (await peer("outside", [page("outside")])).serverTool;
        connector.allowedTools = ["connector", probe];
        outside.allowedTools = ["outside", probe];
        expect(await offer(names("cinatra"))).toEqual({
          cinatra: names("cinatra"), connector: names("connector"), outside: names("outside"),
        });
      });
    }
  }

  it("reads every page, intersects the allowlist and removes reserved and shared names", async () => {
    const remote = await peer("outside", [
      { tools: [tool("first"), tool("web_search"), tool("shared")], nextCursor: "next" },
      { tools: [tool("second"), tool("bash")] },
    ]);
    outside = remote.serverTool;
    connector = (await peer("connector", [{ tools: [tool("shared"), tool("excluded"), tool("kept")] }])).serverTool;
    connector.allowedTools = ["shared", "kept"];
    expect(await offer(["local"])).toEqual({ cinatra: ["local"], connector: ["kept"], outside: ["first", "second"] });
    expect(remote.cursors).toEqual([undefined, "next"]);
  });

  for (const mode of ["silent", "redirect", "list"] as const) {
    it(`drops a server with a ${mode === "list" ? "malformed second page" : mode + " response"}`, async () => {
      const remote = await peer("outside", [
        { tools: [tool("first")], nextCursor: "next" }, { tools: [{ name: "broken" }] },
      ], mode);
      outside = remote.serverTool;
      connector = (await peer("connector", [{ tools: [tool("kept")] }])).serverTool;
      expect(await offer(["local"])).toEqual({ cinatra: ["local"], connector: ["kept"] });
      expect(remote.requests).toContain("/mcp");
      expect(remote.requests).not.toContain("/other");
      if (mode === "list") expect(remote.cursors).toEqual([undefined, "next"]);
    }, 10_000);
  }

  it("keeps ordinary offers without contacting either peer", async () => {
    const a = await peer("connector", []);
    const b = await peer("outside", []);
    connector = a.serverTool;
    outside = b.serverTool;
    expect(await offer(["local"], false)).toEqual({ cinatra: ["local"], connector: null, outside: null });
    expect([...a.requests, ...b.requests]).toEqual([]);
  });
});
