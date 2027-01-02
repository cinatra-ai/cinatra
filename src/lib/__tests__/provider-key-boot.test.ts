/**
 * An installation that has the provider key only in its environment
 * (cinatra#5114): the boot hands it to the connector, which stores it sealed,
 * and the provider's adapter is there afterwards, with a connection service and
 * without one. Core and the pinned extensions are the real ones; the metadata
 * table is held in memory and the provider's model list is answered here.
 */
// Before the switch the phase read a row of core itself, which this test refuses.
// red-first-expect: There is no database in this test.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LLM_PROVIDER_ADAPTER_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";

const table = vi.hoisted(() => ({ rows: new Map<string, string>() }));

// The tests get a stub in place of this module, with a store of its own that nothing here would see.
vi.mock("@/lib/database", () => import("../database"));
vi.mock("@/lib/database-metadata", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/database-metadata")>();
  const { rows } = table;
  const write = (key: string, text: string) => {
    rows.set(key, text);
    return true;
  };
  const readRaw = (key: string) => rows.get(key) ?? null;
  const readValue = <T>(key: string, fallback: T): T => {
    const text = readRaw(key);
    return text ? original.safeParseJson(text, fallback) : fallback;
  };
  const compareAndSwap = (key: string, next: string, expected: string) => readRaw(key) === expected && write(key, next);
  return {
    ...original,
    readMetadataValueInternal: readValue,
    readRawMetadataStringInternal: readRaw,
    writeMetadataValueInternal: (key: string, value: unknown) => void write(key, JSON.stringify(value)),
    writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => !rows.has(key) && write(key, JSON.stringify(value)),
    compareAndSwapMetadataValueInternal: compareAndSwap,
    deleteMetadataValueInternal: (key: string) => void rows.delete(key),
  };
});
// Every statement fails, as it does without a database.
const refuseStatements = vi.hoisted(() => (): never => {
  throw new Error("There is no database in this test.");
});
vi.mock("@/lib/postgres-sync", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesSync: refuseStatements,
}));
vi.mock("@/lib/db/pooled", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runPostgresQueriesAsync: refuseStatements,
}));
vi.mock("next/cache", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  revalidatePath: () => undefined,
}));
vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((name) => [name, "active"])),
}));

const KEY = "fake-environment-key-5114";
const MODEL = "made-up-chosen-model";
const ROW = "connector_config:openai";

const printed: string[] = [];

beforeAll(async () => {
  vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ab".repeat(32));
  vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: MODEL, created: 1 }] }));
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void printed.push(args.map(String).join(" ")));
  }
  await import("@/lib/register-host-connector-services");
  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  await loadStaticBundleExtensions();
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  // Also drops the in-process copy of the row of the test before.
  (await import("@/lib/database")).deleteConnectorConfig("openai");
  table.rows.clear();
  printed.length = 0;
  vi.stubEnv("OPENAI_API_KEY", KEY);
});

async function boot(): Promise<unknown> {
  const { providerConnectionBootstrapPhases } = await import("@/lib/boot/phases/provider-connection-bootstrap");
  return providerConnectionBootstrapPhases()[0]!.run();
}

async function adapter(): Promise<unknown> {
  const { resolveCapabilityProviders } = await import("@/lib/extension-capabilities-registry");
  const surface = resolveCapabilityProviders(LLM_PROVIDER_ADAPTER_CAPABILITY)
    .map((provider) => provider.impl as { providerId: string; createAdapter: () => Promise<unknown> })
    .find((impl) => impl.providerId === "openai");
  return surface!.createAdapter();
}

describe("the environment key after boot", () => {
  it.each([
    ["without a connection service", ""],
    ["with a connection service", "probe-secret"],
  ])("gives the provider its adapter %s", async (_name, serviceSecret) => {
    vi.stubEnv("NANGO_SECRET_KEY", serviceSecret);
    vi.stubEnv("NANGO_SERVER_URL", serviceSecret ? "http://localhost:1" : "");
    expect(await adapter()).toBeNull();

    await boot();

    expect(await adapter()).not.toBeNull();
    const row = JSON.parse(table.rows.get(ROW) ?? "null") as { apiKey?: Record<string, unknown> };
    expect(Object.keys(row.apiKey ?? {}).sort()).toEqual(["ciphertext", "iv"]);
    expect([...table.rows.values()].join("\\n")).not.toContain(KEY);
    expect(printed.join("\\n")).not.toContain(KEY);
  });

  it("gives the agent creation the default model a person chose in the connector", async () => {
    await boot();
    const { writeConnectorConfigToDatabase } = await import("@/lib/database");
    writeConnectorConfigToDatabase("openai", { ...JSON.parse(table.rows.get(ROW)!), defaultModel: MODEL });
    const { resolveAgentCreationDispatch } = await import("../../../packages/agents/src/resolve-agent-creation-dispatch");

    expect(await resolveAgentCreationDispatch({ hasSkillIds: false })).toMatchObject({
      provider: "openai",
      model: MODEL,
    });
  });
});
