import { afterEach, expect, it, vi } from "vitest";
import { buildKnownDefaultCapableProviders } from "@cinatra-ai/sdk-extensions/llm-provider-contract";
import { buildGraphitiEnv, generateGraphitiEnv } from "../../../scripts/gen-graphiti-env.mjs";

// red-first-expect: Cannot find module '/src/app/api/knowledge-graph/indexer-key/route'
const providers = ["openai", "anthropic"];
const [first, second] = providers;
const unsupported = buildKnownDefaultCapableProviders().find(id => !providers.includes(id))!;
const selection = "connector_config:llm_default_provider";
const setup = "connector_config:setup_provider_selection";
const rows = new Map<string, string>();
const asked: string[] = [];
const password = (id: string) => `pretend password for ${id}`;
type Connections = Record<string, "readable" | "unreadable" | "undeclared">;
let connections: Connections;

vi.mock("@/lib/database-metadata", () => ({
  readRawMetadataStringInternal: (name: string) => rows.get(name) ?? null,
}));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurfacePackageName: (id: string) => id,
  getLlmProviderSurface: (id: string) => {
    asked.push(id);
    return { getConfiguredAPIKey: async () => connections[id] === "readable" ? password(id) : null };
  },
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  readInstalledConnector: async (id: string) => [id],
  declaredConnectionKeys: (id: string) => connections[id] === "undeclared" ? [] : [id],
}));
vi.mock("@/lib/nango-system", () => ({
  requireNangoSystem: () => ({ listSavedNangoConnections: (id: string) => connections[id] ? [{}] : [] }),
}));

afterEach(() => {
  rows.clear();
  asked.length = 0;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function refresh(former: string | null, saved: Connections, status = 0) {
  const { GET } = await import("../../app/api/knowledge-graph/indexer-key/route");
  connections = saved;
  const token = "pretend bridge pass";
  vi.stubEnv("CINATRA_BRIDGE_TOKEN", token);
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "01".repeat(32));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => GET(new Request(url, init)));

  const previous = former ? buildGraphitiEnv(password(former), former).env : null;
  let container: Record<string, string | undefined> | null = previous;
  const output: string[] = [];
  const log = (line: string) => output.push(line);
  const result = await generateGraphitiEnv({
    baseEnv: { NODE_ENV: "test", CINATRA_BRIDGE_TOKEN: token },
    sweepDir: import.meta.filename,
    command: ["docker", "compose", "up"] as never,
    log, warn: log,
    run: (_bin, _args, env) => {
      container = env;
      return status;
    },
  });
  return { previous, container, output: output.join(), result };
}

it("knows the providers of the image", async () => {
  const { default: list } = await import("../../../docker/graphiti/extraction-providers.json");
  expect(list).toEqual(providers);
});

const both: Connections = { [first]: "readable", [second]: "readable" };
const off = /extraction is off/;
const ready = /CONFIGURED/;
const untouched = /could not be verified.*untouched/;

for (const former of [null, first]) {
  it.each<[string, string | null, Connections, string | null, RegExp]>([
    // Scenario, selection, connections, container afterwards, output
    ["empty", null, {}, null, off],
    ["only second connected", null, { [second]: "readable" }, second, ready],
    ["first unreadable", null, { ...both, [first]: "unreadable" }, former, untouched],
    ["first without a declaration", null, { ...both, [first]: "undeclared" }, former, untouched],
    ["selected and readable", second, both, second, ready],
    ["selected but disconnected", first, { [second]: "readable" }, null, off],
    ["selected and unreadable", second, { ...both, [second]: "unreadable" }, former, untouched],
    ["unsupported by the image", unsupported, both, null, off],
  ])(`former container ${former ? "keyed" : "none"} — %s`, async (_, selected, saved, running, message) => {
    if (selected) rows.set(selection, JSON.stringify(selected));
    const { previous, container, output, result } = await refresh(former, saved);
    expect(output).toMatch(message);
    if (message === untouched) {
      expect(container).toBe(previous);
      expect(result.status).toBe(1);
    } else {
      expect(container).not.toBe(previous);
      expect(result.status).toBe(0);
    }
    if (message === untouched) expect(asked).toEqual([selected ?? first]);
    if (selected === unsupported) expect(asked).toEqual([]);
    expect(providers.filter(id => Object.values(container ?? {}).includes(password(id)))).toEqual(running ? [running] : []);
    if (running) expect(container?.LLM__PROVIDER).toBe(running);
  });
}

it("ends with the exit status of a container start that fails", async () => {
  const { output, result } = await refresh(first, both, 7);
  expect(result).toMatchObject({ state: "failed", status: 7 });
  expect(output).not.toMatch(ready);
});

it.each<[string, string, string | undefined, string | null]>([
  ["absent", selection, undefined, first],
  ["empty", selection, '""', null],
  ["spaces", selection, '"   "', null],
  ["padded name", selection, JSON.stringify(` ${second} `), null],
  ["null", selection, "null", null],
  ["number", selection, "42", null],
  ["object", selection, "{}", null],
  ["list", selection, "[]", null],
  ["broken JSON", selection, "{", null],
  ["unknown name", selection, '"made-up"', null],
  ["damaged setup", setup, "null", null],
  ["exact name", selection, JSON.stringify(second), second],
])("stored selection — %s", async (_, row, raw, expected) => {
  if (raw !== undefined) rows.set(row, raw);
  if (row === selection && raw !== undefined) rows.set(setup, JSON.stringify(first));
  const { previous, container, result } = await refresh(first, both);
  if (expected) {
    expect(asked).toEqual([expected]);
    expect(container?.LLM__PROVIDER).toBe(expected);
    expect(result.state).toBe("configured");
  } else {
    expect(asked).toEqual([]);
    expect(result.state).toBe("unreadable");
    expect(container).toBe(previous);
  }
});
