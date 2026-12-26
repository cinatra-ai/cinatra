import { afterEach, expect, it, vi } from "vitest";
import { onUsageEvent } from "@cinatra-ai/metric-contracts";
import { addEpisode, setKnowledgeGraphIndexingProbe } from "@cinatra-ai/objects/graphiti-client";
import providers from "../../../docker/graphiti/extraction-providers.json";
import { buildGraphitiEnv, generateGraphitiEnv } from "../../../scripts/gen-graphiti-env.mjs";
import { GET, POST } from "../../app/api/knowledge-graph/indexer-key/route";
import { confirmIndexerHandoff, noteIndexerHandoff, readIndexerUsageState } from "../knowledge-graph-indexer-handoff";

const rows = new Map<string, string>();
const connected = new Set<string>();
const unreadable = new Set<string>();
const password = (id: string) => `pretend password for ${id}`;

vi.mock("@/lib/database-metadata", () => ({
  readRawMetadataStringInternal: (name: string) => rows.get(name) ?? null,
  readMetadataValueInternal: (name: string, fallback: unknown) =>
    rows.has(name) ? JSON.parse(rows.get(name)!) : fallback,
  writeMetadataValueInternal: (name: string, value: unknown) => rows.set(name, JSON.stringify(value)),
  deleteMetadataValueInternal: (name: string) => rows.delete(name),
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurfacePackageName: (id: string) => id,
  getLlmProviderSurface: (id: string) => ({
    getConfiguredAPIKey: async () => connected.has(id) && !unreadable.has(id) ? password(id) : null,
  }),
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  readInstalledConnector: async (id: string) => [id],
  declaredConnectionKeys: (id: string) => [id],
}));
vi.mock("@/lib/nango-system", () => ({
  requireNangoSystem: () => ({ listSavedNangoConnections: (id: string) => connected.has(id) ? [{}] : [] }),
}));
vi.mock("@modelcontextprotocol/client", () => ({
  StreamableHTTPClientTransport: class {},
  Client: class {
    async connect() {}
    async close() {}
    async callTool() { return { content: [{ type: "text", text: "{}" }] }; }
  },
}));

afterEach(() => {
  rows.clear();
  connected.clear();
  unreadable.clear();
  setKnowledgeGraphIndexingProbe(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const [first, second] = providers;
const off = /extraction is off/;
const ready = /CONFIGURED/;
const untouched = /could not be verified.*untouched/;
const silent = /^$/;
const selection = "connector_config:llm_default_provider";

type Provider = string | null;
it.each<[string, Provider, Provider, string[], string, Provider, Provider, RegExp]>([
  // Scenario, previous provider, selection, connections, action, container, usage, output
  ["empty", null, null, [], "start", null, null, off],
  ["selected but disconnected", null, first, [second], "start", null, null, off],
  ["fallback", null, null, [second], "start", second, second, ready],
  ["selected", null, second, providers, "start", second, second, ready],
  ["unreadable fallback", null, null, providers, "unreadable", null, "unknown", untouched],
  ["unreadable selection", null, second, providers, "unreadable", null, "unknown", untouched],
  ["damaged selection", null, null, providers, "damaged", null, "unknown", untouched],
  ["switch without refresh", first, second, providers, "skip", first, first, silent],
  ["switch", first, second, providers, "refresh", second, second, ready],
  ["switch to unreadable", first, second, providers, "unreadable", first, first, untouched],
  ["damage after start", first, first, providers, "damaged", first, first, untouched],
  ["disconnect without refresh", first, first, [], "skip", first, first, silent],
  ["disconnect", first, first, [], "refresh", null, null, off],
  ["launcher gone", first, second, providers, "gone", first, "unknown", silent],
  ["compose fails", first, second, providers, "fail", first, "unknown", /^compose failed$/],
])("%s", async (_, former, selected, connections, action, running, booked, message) => {
  const token = "pretend bridge pass";
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", token);
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
  let alive = true;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    const response = await (req.method === "POST" ? POST : GET)(req);
    if (action === "gone") alive = false;
    return response;
  });

  let container: Record<string, string | undefined> = buildGraphitiEnv(null).env;
  const output: string[] = [];
  const log = (line: string) => output.push(line);
  function refresh(mode: string) {
    return generateGraphitiEnv({
      baseEnv: { NODE_ENV: "test", CINATRA_BRIDGE_TOKEN: token }, sweepDir: import.meta.filename,
      command: ["docker", "compose", "up"] as never, waitForApplication: mode === "gone", started: () => alive,
      log, warn: log,
      run: (_bin, _args, env) => {
        if (mode === "fail") {
          log("compose failed");
          return 1;
        }
        container = env;
        return 0;
      },
    });
  }

  if (former) {
    rows.set(selection, JSON.stringify(former));
    connected.add(former);
    expect((await refresh("start")).status).toBe(0);
    output.length = 0;
    connected.clear();
  }
  const previous = container;
  for (const id of connections) connected.add(id);
  if (selected) rows.set(selection, JSON.stringify(selected));
  if (action === "damaged") rows.set(selection, "{");
  if (action === "unreadable") unreadable.add(selected ?? first);
  alive = true;
  if (action !== "skip") await refresh(action);

  expect(output.join()).toMatch(message);
  if (message === ready || message === off) expect(container).not.toBe(previous);
  else expect(container).toBe(previous);
  expect(providers.filter(id => Object.values(container).includes(password(id)))).toEqual(running ? [running] : []);
  if (running) expect(container.LLM__PROVIDER).toBe(running);
  const events: string[] = [];
  const unsubscribe = onUsageEvent(event => {
    if (event.source === "graphiti") events.push(event.provider);
  });
  setKnowledgeGraphIndexingProbe(readIndexerUsageState);
  try {
    await addEpisode({ name: "test", episode_body: "{}", source: "json", group_id: "test" });
    expect(events).toEqual(booked ? [booked] : []);
  } finally {
    unsubscribe();
  }
});

it.each(["the first", "the last"])("books on unknown when two starts crossed and %s is reported first", (order) => {
  const reports = [first, second].map(provider => [provider, noteIndexerHandoff(provider)] as const);
  if (order === "the last") reports.reverse();
  for (const report of reports) confirmIndexerHandoff(...report);
  expect(readIndexerUsageState().providerKey).toBe("unknown");
});

it("refuses a report without its answer and changes nothing", () => {
  expect(confirmIndexerHandoff(first, "made up")).toBe(false);
  expect(rows.size).toBe(0);
  const mark = noteIndexerHandoff(first);
  expect(confirmIndexerHandoff(first, mark)).toBe(true);
  const [state] = [...rows.values()];
  expect(confirmIndexerHandoff(first, mark)).toBe(false);
  expect(confirmIndexerHandoff(second, "made up")).toBe(false);
  expect([...rows.values()]).toEqual([state]);
  const next = noteIndexerHandoff(second);
  expect(confirmIndexerHandoff(null, next)).toBe(false);
  expect(readIndexerUsageState().providerKey).toBe("unknown");
});
