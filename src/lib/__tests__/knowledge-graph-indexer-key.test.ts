// The search for the key of the selected provider (cinatra#5114).
import { inspect } from "node:util";

import {
  LLM_PROVIDER_ABI_VERSION,
  clearActivatedLlmProviderDeclarationForPackage,
  recordActivatedLlmProviderDeclaration,
} from "@cinatra-ai/agents/llm-provider-policy";
import { listNangoConnectionsByConnector, type NangoConnectionIdentity } from "@cinatra-ai/extensions/connection-identity-store";
import { LLM_PROVIDER_SURFACE_CAPABILITY } from "@cinatra-ai/sdk-extensions/internal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { prepareSealedWrite } from "@/lib/connector-config-secret-fields";
import { readConnectorConfigFromDatabase } from "@/lib/database";
import { __resetCapabilityRegistry, registerCapabilityProvider } from "@/lib/extension-capabilities-registry";
import { getLlmProviderSurfacePackageName } from "@/lib/llm-provider-surfaces";

const state = vi.hoisted(() => ({
  metadata: new Map<string, string>(),
  registrations: [] as NangoConnectionIdentity[],
  /** The stored list of saved connections, by connection key. */
  stored: undefined as unknown,
  install: (() => [["first"]]) as () => unknown,
  declared: ((keys: unknown) => keys) as (keys: unknown) => unknown,
  readMetadata: undefined as undefined | (() => never),
  readRecords: undefined as undefined | (() => never),
  /** Who may be the committed default, and who the setup offers. */
  capable: ["first", "second"],
  eligible: ["first", "second"],
}));
vi.mock("@cinatra-ai/sdk-extensions/llm-provider-contract", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildKnownDefaultCapableProviders: () => state.capable,
  buildKnownWizardEligibleProviders: () => state.eligible,
}));
vi.mock("@cinatra-ai/extensions/connection-identity-store", () => ({
  listNangoConnectionsByConnector: async (_organizationId: string | null, connectorKey: string) =>
    state.registrations.filter((row) => row.connectorKey === connectorKey && row.deletedAt === null),
  readNangoConnectionByNaturalKey: async (connectorKey: string, connectionId: string) =>
    state.registrations.find((row) => row.connectorKey === connectorKey && row.connectionId === connectionId && row.deletedAt === null) ?? null,
}));
vi.mock("@/lib/database", () => import("../database"));
vi.mock("@/lib/static-bundle-lifecycle", () => ({
  readInstalledConnector: async () => state.install(),
  declaredConnectionKeys: (keys: unknown) => state.declared(keys),
}));
// The stored list is read by core's own reader, from the settings row that the test holds.
vi.mock("@/lib/database-metadata", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readMetadataValueInternal: (name: string, fallback: unknown) => {
    const raw = state.metadata.get(name);
    return raw === undefined ? fallback : JSON.parse(raw);
  },
  readRawMetadataStringInternal: (name: string) => (state.readMetadata ? state.readMetadata() : (state.metadata.get(name) ?? null)),
  readConnectorConfigurationForPreflight: async (name: string) => {
    state.readRecords?.();
    return name === "nango_connections" ? { connections: state.stored } : undefined;
  },
}));

const real = await vi.importActual<typeof import("@cinatra-ai/sdk-extensions/llm-provider-contract")>(
  "@cinatra-ai/sdk-extensions/llm-provider-contract",
);
/** The providers that can be the default and that the setup refuses. */
const refusedBySetup: string[] = real.buildKnownDefaultCapableProviders().filter((p) => !real.buildKnownWizardEligibleProviders().includes(p));

const readIndexerKey = async () => (await import("@/lib/knowledge-graph-indexer-key")).readIndexerKey();
const key = "pretend-connector-password";
const selection = "connector_config:setup_provider_selection";
const committed = "connector_config:llm_default_provider";
/** Every way to the log: each console method and the process's own writers. */
const writers = () => [
  ...(Object.keys(console) as (keyof Console)[])
    .filter((name) => name !== "Console" && typeof console[name] === "function")
    .map((name) => vi.spyOn(console, name as "log").mockImplementation(() => {})),
  vi.spyOn(process.stdout, "write").mockImplementation(() => true),
  vi.spyOn(process.stderr, "write").mockImplementation(() => true),
  vi.spyOn(process, "emitWarning").mockImplementation(() => {}),
];
let spies: ReturnType<typeof writers> = [];
const read = vi.fn(async (): Promise<string | null> => key);

const declaring = new Set<string>();
function registers(packageName: string, impl: object) {
  registerCapabilityProvider(LLM_PROVIDER_SURFACE_CAPABILITY, { packageName, impl });
}
function declares(name: string, provider: string) {
  declaring.add(name);
  recordActivatedLlmProviderDeclaration(name, {
    abiVersion: LLM_PROVIDER_ABI_VERSION, provider, defaultCapable: true, wizardEligible: true,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "model", allowed: ["model"] },
  });
}
/** The one owner of the provider: it registers the surface and declares the provider. */
function connector(provider: string, getConfiguredAPIKey: () => Promise<string | null> = read) {
  registers(`${provider} package`, { providerId: provider, getConfiguredAPIKey });
  declares(`${provider} package`, provider);
}
const select = (provider: string, name = committed) => state.metadata.set(name, JSON.stringify(provider));

/** Everything a value holds, nested errors, causes and Headers objects included. */
const shown = (value: unknown) =>
  inspect(value, { depth: Infinity, showHidden: true, getters: true, maxArrayLength: Infinity, maxStringLength: Infinity });
const leaky = () =>
  Object.assign(new Error(`failed for ${key}`, { cause: new Error(key) }), {
    headers: new Headers({ authorization: key }),
    detail: { nested: [{ value: key }] },
  });
const thrown = () => {
  throw leaky();
};
/** The search fails with its one fixed message and nothing of the cause. */
async function fails() {
  const error = await readIndexerKey().then(() => null, (e: Error) => e);
  expect(error?.message).toBe("The indexer key could not be read.");
  expect(error?.cause).toBeUndefined();
  expect(shown(error)).not.toContain(key);
}

beforeEach(() => {
  read.mockClear();
  spies = writers();
});
afterEach(() => {
  const written = spies.flatMap((spy) => spy.mock.calls);
  __resetCapabilityRegistry();
  for (const name of declaring) clearActivatedLlmProviderDeclarationForPackage(name);
  declaring.clear();
  state.metadata.clear();
  state.registrations.length = 0;
  Object.assign(state, { stored: undefined, install: () => [["first"]], declared: (keys: unknown) => keys, readMetadata: undefined, readRecords: undefined, capable: ["first", "second"], eligible: ["first", "second"] });
  vi.restoreAllMocks();
  expect(written).toEqual([]);
});

describe("the selection", () => {
  it("asks the committed provider, else the one of the setup", async () => {
    connector("first", async () => key);
    connector("second", async () => null);
    select("second", selection);
    expect(await readIndexerKey()).toEqual({ state: "absent", provider: "second" });
    select("first");
    expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key });
  });

  it("is absent without a selection and asks no connector", async () => {
    connector("first");
    expect(await readIndexerKey()).toEqual({ state: "absent", provider: null });
    expect(read).not.toHaveBeenCalled();
  });

  it("never turns to another provider", async () => {
    connector("first", async () => null);
    connector("second");
    select("first");
    expect(await readIndexerKey()).toEqual({ state: "absent", provider: "first" });
    expect(read).not.toHaveBeenCalled();
  });

  it.each([committed, selection])("asks no connector with a damaged %s", async (name) => {
    connector("first");
    connector("second");
    for (const raw of ["{", "null", '""', '"unknown"', "false", "42", "[]", "{}"]) {
      state.metadata.set(name, raw);
      await fails();
    }
    expect(read).not.toHaveBeenCalled();
  });
});

describe("each row has its own set of providers", () => {
  beforeEach(() => {
    state.capable = real.buildKnownDefaultCapableProviders();
    state.eligible = real.buildKnownWizardEligibleProviders();
  });

  it("has a provider that the setup refuses", () => expect(refusedBySetup).not.toEqual([]));

  it.each(refusedBySetup)("asks no connector for %s in the setup row, and asks it as the committed default", async (provider) => {
    connector(provider);
    select(provider, selection);
    await fails();
    expect(read).not.toHaveBeenCalled();
    select(provider, committed);
    expect(await readIndexerKey()).toEqual({ state: "configured", provider, key });
  });
});

describe("the one owner", () => {
  it.each<[string, () => void]>([
    ["two packages register it", () => { connector("first"); registers("another package", { providerId: "first", getConfiguredAPIKey: read }); }],
    ["another package registers it than declares it", () => { registers("another package", { providerId: "first", getConfiguredAPIKey: read }); declares("first package", "first"); }],
    ["two packages declare it", () => { connector("first"); declares("another package", "first"); }],
    ["no package declares it", () => registers("first package", { providerId: "first", getConfiguredAPIKey: read })],
    ["no package registers it", () => declares("first package", "first")],
    ["its connector has no key reader", () => { registers("first package", { providerId: "first" }); declares("first package", "first"); }],
  ])("reads no key: %s", async (_, arrange) => {
    arrange();
    select("first");
    await fails();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads each provider name once, so a name that changes cannot bring in another package", async () => {
    const other = vi.fn(async () => "another key");
    let reads = 0;
    registers("another package", {
      get providerId() { return ++reads === 1 ? "other" : "first"; },
      getConfiguredAPIKey: other,
    });
    connector("first");
    select("first");
    expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key });
    expect(other).not.toHaveBeenCalled();
    expect(reads).toBe(1);
  });

  it("uses the first key reader with its original receiver", async () => {
    let reads = 0;
    const surface = {
      providerId: "first",
      get getConfiguredAPIKey() {
        return ++reads === 1 ? read : thrown;
      },
    };
    registers("first package", surface);
    declares("first package", "first");
    select("first");
    expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key });
    expect(reads).toBe(1);
    expect(read.mock.contexts[0]).toBe(surface);
  });

  it("keeps the package name of the existing lookup", () => {
    connector("first");
    expect(getLlmProviderSurfacePackageName("first")).toBe("first package");
    expect(getLlmProviderSurfacePackageName("second")).toBeNull();
    registers("another package", { providerId: "first" });
    expect(getLlmProviderSurfacePackageName("first")).toBeNull();
  });
});

describe("connection changes in another process", () => {
  beforeEach(() => {
    vi.stubGlobal("__cinatraConnectorConfigCache", new Map());
    select("first");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([null, "replacement"])("reads the current connection after a change to %s", async (next) => {
    const row = "connector_config:example";
    const readKey = () => readConnectorConfigFromDatabase<{ apiKey: string } | null>("example", null)?.apiKey;
    connector("first", async () => {
      await Promise.resolve();
      return readKey() ?? null;
    });
    state.metadata.set(row, JSON.stringify({ apiKey: key }));
    expect(readKey()).toBe(key);

    if (next === null) state.metadata.delete(row);
    else state.metadata.set(row, JSON.stringify({ apiKey: next }));
    expect(await readIndexerKey()).toEqual(next === null
      ? { state: "absent", provider: "first" }
      : { state: "configured", provider: "first", key: next });
    expect(readKey()).toBe(key);
  });

  it("reads a key reader behind a getter with the current connection", async () => {
    const row = "connector_config:example";
    const readKey = () => readConnectorConfigFromDatabase<{ apiKey: string } | null>("example", null)?.apiKey ?? null;
    registers("first package", {
      providerId: "first",
      get getConfiguredAPIKey() {
        const held = readKey();
        return async () => held;
      },
    });
    declares("first package", "first");
    state.metadata.set(row, JSON.stringify({ apiKey: key }));
    expect(readKey()).toBe(key);

    state.metadata.delete(row);
    expect(await readIndexerKey()).toEqual({ state: "absent", provider: "first" });
  });

  it("shares the fresh read scope across module copies", async () => {
    const startup = await import("../database");
    const opened = await import("../connector-config-fresh-scope");
    vi.resetModules();
    const route = await import("../connector-config-fresh-scope");
    expect(route.withFreshConnectorConfig).not.toBe(opened.withFreshConnectorConfig);

    const readSettings = () => startup.readConnectorConfigFromDatabase<string | null>("example", null);
    const row = "connector_config:example";
    state.metadata.set(row, JSON.stringify("original"));
    expect(readSettings()).toBe("original");
    state.metadata.set(row, JSON.stringify("replacement"));

    const current = await route.withFreshConnectorConfig(async () => {
      await Promise.resolve();
      return readSettings();
    });
    expect(current).toBe("replacement");
    expect(readSettings()).toBe("original");
  });

  it("one reading reads each row once, as it is stored now, also after a wait and in a call inside it", async () => {
    const scope = await import("../connector-config-fresh-scope");
    expect(scope).toHaveProperty("withOneConnectorConfigReading");
    const { withFreshConnectorConfig, withOneConnectorConfigReading } = scope;
    const row = "connector_config:example";
    const read = (fallback: string | null = null) => readConnectorConfigFromDatabase<string | null>("example", fallback);
    state.metadata.set(row, JSON.stringify("kept"));
    expect(read()).toBe("kept");
    state.metadata.set(row, JSON.stringify("first"));
    await withOneConnectorConfigReading(async () => {
      expect(read()).toBe("first");
      state.metadata.set(row, JSON.stringify("second"));
      await Promise.resolve();
      expect([read(), withOneConnectorConfigReading(read), withFreshConnectorConfig(read)]).toEqual(["first", "first", "second"]);
    });
    expect([withOneConnectorConfigReading(read), read()]).toEqual(["second", "kept"]);
    // Without a row, each read keeps its own fallback; a stored null is no missing row.
    state.metadata.delete(row);
    expect(withOneConnectorConfigReading(() => [read("a"), read("b")])).toEqual(["a", "b"]);
    state.metadata.set(row, "null");
    expect(withOneConnectorConfigReading(() => [read("a"), read("b")])).toEqual([null, null]);
  });

  it("unseals the replacement key on each lookup", async () => {
    vi.stubEnv("CINATRA_ENCRYPTION_KEY", "ab".repeat(32));
    const readSettings = () => readConnectorConfigFromDatabase<{ secretKey: string } | null>("nango", null);
    connector("first", async () => readSettings()?.secretKey ?? null);
    for (const secretKey of [key, "replacement"]) {
      state.metadata.set("connector_config:nango", JSON.stringify(prepareSealedWrite("nango", { secretKey }, null)));
      expect(readSettings()?.secretKey).toBe(key);
      expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key: secretKey });
    }
  });
});

describe("a connector without a key", () => {
  beforeEach(() => {
    connector("first", async () => null);
    select("first");
  });
  const absent = { state: "absent", provider: "first" };

  it("is absent without a saved record or registration", async () => {
    expect(await readIndexerKey()).toEqual(absent);
    state.stored = { first: [] };
    expect(await readIndexerKey()).toEqual(absent);
  });

  describe("with a live registration", () => {
    beforeEach(async () => {
      state.registrations.push({
        id: "registration", organizationId: null, connectorPackageId: "first package",
        connectorKey: "first", connectionId: "one", ownerUserId: "owner",
        createdAt: new Date(), deletedAt: null,
      });
      expect(await listNangoConnectionsByConnector(null, "first")).toMatchObject([{ connectionId: "one" }]);
    });

    it("is absent when saved records are missing", async () => {
      expect(await readIndexerKey()).toEqual(absent);
    });

    it("is absent when the saved list is empty", async () => {
      state.stored = { first: [] };
      expect(await readIndexerKey()).toEqual(absent);
    });

    it("fails with a matching saved record", async () => {
      state.stored = { first: [{ connectionId: "one" }] };
      await fails();
    });
  });

  it("fails with a saved record, under any declared key", async () => {
    state.stored = { first: [{ connectionId: "one" }] };
    await fails();
    state.install = () => [["first", "also first"]];
    state.stored = { first: [], "also first": [{ connectionId: "one" }] };
    await fails();
    state.stored = { first: [{ connectionId: "one" }], "also first": [] };
    await fails();
  });

  it.each<[string, unknown[]]>([["no install record", []], ["a record without keys", [[]]], ["one of two records without keys", [["first"], []]]])(
    "fails when the connection cannot be established: %s",
    async (_, rows) => {
      state.install = () => rows;
      await fails();
    },
  );

  it.each<[string, unknown]>([["text", "damaged"], ["a list", []], ["null", null], ["damaged records", { first: "damaged" }], ["null records", { first: null }], ["records that are no list", { first: {} }], ["empty text as records", { first: "" }]])(
    "fails when the saved list is %s",
    async (_, value) => {
      state.stored = value;
      await fails();
    },
  );
});

describe("what a connector gives back", () => {
  it.each<[string, unknown]>([
    ["an object whose trim gives a text", { trim: () => key }],
    ["a text object", new String(key)],
    ["a number", 7],
    ["zero", 0],
    ["undefined", undefined],
    ["false", false],
    ["a list", [key]],
  ])("is no key when it is %s", async (_, value) => {
    connector("first", async () => value as string);
    select("first");
    await fails();
  });

  it.each(["", "  \t\n"])("is no key when it is empty or only blanks: %j", async (value) => {
    connector("first", async () => value);
    select("first");
    expect(await readIndexerKey()).toEqual({ state: "absent", provider: "first" });
    state.stored = { first: [{ connectionId: "one" }] };
    await fails();
  });

  it("is taken as it is when it is a text", async () => {
    connector("first", async () => ` ${key} `);
    select("first");
    expect(await readIndexerKey()).toEqual({ state: "configured", provider: "first", key: ` ${key} ` });
  });
});

describe("an error reaches neither the thrown error nor the log", () => {
  it.each<[string, () => void]>([
    ["the read of the selection", () => (state.readMetadata = thrown)],
    ["a damaged selection that holds a key", () => state.metadata.set(committed, `{${key}`)],
    ["an unknown selection that holds a key", () => select(key)],
    ["the key reader, at once", () => connector("first", () => thrown())],
    ["the key reader, later", () => connector("first", async () => thrown())],
    ["a key that is no text", () => connector("first", async () => ({ trim: thrown }) as unknown as string)],
    ["the install records", () => { connector("first", async () => null); state.install = thrown; }],
    ["the declared keys", () => { connector("first", async () => null); state.declared = thrown; }],
    ["the saved records", () => { connector("first", async () => null); state.readRecords = thrown; }],
    ["a damaged saved list that holds a key", () => { connector("first", async () => null); state.stored = key; }],
  ])("%s", async (_, arrange) => {
    select("first");
    arrange();
    await fails();
  });

  it("the provider name of a surface, beside the one owner of the selected provider", async () => {
    const name = vi.fn(thrown);
    connector("first");
    registers("another package", {
      get providerId(): string {
        return name();
      },
    });
    select("first");
    await fails();
    expect(name).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
});

describe("a saved key that cannot be read", () => {
  const stored = (keyStored: boolean) => {
    registers("first package", {
      providerId: "first",
      getConfiguredAPIKey: async () => null,
      readStoredSettings: async () => ({ keyStored }),
    });
    declares("first package", "first");
    select("first");
    state.stored = {};
  };

  it("is not reported as nothing saved, so the indexer is kept", async () => {
    stored(true);
    await fails();
  });

  it("is absent when the connector holds no key", async () => {
    stored(false);
    await expect(readIndexerKey()).resolves.toEqual({ state: "absent", provider: "first" });
  });
});
