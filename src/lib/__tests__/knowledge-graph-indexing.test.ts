// cinatra#2582 — "is knowledge-graph indexing on?" has ONE answer, and it comes
// from the app's stored provider configuration.
//
// The container used to be handed `${OPENAI_API_KEY:-}` from the shell, which is
// not where the app keeps its OpenAI key, so a normal install indexed nothing
// and said nothing. This module is what the bring-up, the boot log and the
// episode seam all ask instead.
//
// The key comes from the running application, which reads it through the
// connector of the selected provider (cinatra#5114). Nothing here may leak the
// value: the tests assert that every operator-facing string is key-free.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("server-only", () => ({}));

const metadata = new Map<string, unknown>();
const readMetadataValueInternal = vi.fn(
  (key: string, fallback: unknown) => (metadata.has(key) ? metadata.get(key) : fallback),
);
vi.mock("@/lib/database-metadata", () => ({
  readMetadataValueInternal: (key: string, fallback: unknown) =>
    readMetadataValueInternal(key, fallback),
}));

import {
  resolveKnowledgeGraphProviderKey,
  readKnowledgeGraphProviderKeyState,
  describeKnowledgeGraphIndexing,
  __resetKnowledgeGraphIndexingCacheForTests,
} from "@/lib/knowledge-graph-indexing";
import type { IndexerAppAnswer } from "@/lib/indexer-request";

const STORED_KEY = "fake-stored-2582";
const ENV_KEY = "fake-env-2582";

const DEFAULT_PROVIDER_KEY = "connector_config:llm_default_provider";
// The wizard's own selection row, written at click time — BEFORE the saga
// commits `llm_default_provider`.
const SELECTION_KEY = "connector_config:setup_provider_selection";

const saved = (provider: string): (() => Promise<IndexerAppAnswer>) => async () => ({
  state: "configured",
  provider,
  key: STORED_KEY,
});
const none = (provider: string | null): (() => Promise<IndexerAppAnswer>) => async () => ({
  state: "absent",
  provider,
});
const notRunning = async (): Promise<IndexerAppAnswer> => ({ state: "not-running" });
const unreadable = async (): Promise<IndexerAppAnswer> => ({ state: "unreadable" });
const noDatabase = () => {
  throw new Error("ECONNREFUSED: the database does not answer");
};

const originalEnvKey = process.env.OPENAI_API_KEY;

beforeEach(() => {
  __resetKnowledgeGraphIndexingCacheForTests();
  readMetadataValueInternal
    .mockReset()
    .mockImplementation((key: string, fallback: unknown) =>
      metadata.has(key) ? metadata.get(key) : fallback,
    );
  metadata.clear();
  delete process.env.OPENAI_API_KEY;
});

afterEach(() => {
  if (originalEnvKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = originalEnvKey;
});

describe("the key the application hands out", () => {
  it.each(["openai", "anthropic"])("runs extraction on %s with its saved key", async (provider) => {
    metadata.set(DEFAULT_PROVIDER_KEY, provider);
    process.env.OPENAI_API_KEY = ENV_KEY;

    const resolved = await resolveKnowledgeGraphProviderKey(saved(provider));
    expect(resolved).toMatchObject({
      provider,
      key: STORED_KEY,
      source: "stored-connection",
      storedReadFailed: false,
    });
    expect(resolved.reason).not.toContain(STORED_KEY);
  });

  it("takes no key of a provider that cannot run extraction", async () => {
    process.env.OPENAI_API_KEY = ENV_KEY;

    const resolved = await resolveKnowledgeGraphProviderKey(saved("gemini"));
    expect(resolved.key).toBeNull();
    expect(resolved.reason).toContain("gemini");
    expect(resolved.reason).not.toContain(STORED_KEY);
  });
});

describe("no saved key", () => {
  it("falls back to the environment for openai and for no selection", async () => {
    process.env.OPENAI_API_KEY = ENV_KEY;

    for (const provider of ["openai", null]) {
      expect(await resolveKnowledgeGraphProviderKey(none(provider))).toMatchObject({
        provider: "openai",
        key: ENV_KEY,
        source: "environment",
        storedReadFailed: false,
      });
    }
  });

  it("NEVER substitutes the other vendor for the selected one", async () => {
    // Extraction sends ROW CONTENT to whichever vendor runs it, so the
    // operator's choice is binding.
    process.env.OPENAI_API_KEY = ENV_KEY;

    const keyless = none("anthropic");
    const resolved = await resolveKnowledgeGraphProviderKey(keyless);
    expect(resolved.key).toBeNull();
    expect(resolved.reason).toContain("anthropic");
    expect(resolved.reason).toContain("belongs to the OTHER vendor");
  });

  it("reads an intentional disconnect as read fine, so it reaches the indexer", async () => {
    const resolved = await resolveKnowledgeGraphProviderKey(none("openai"));
    expect(resolved.key).toBeNull();
    expect(resolved.storedReadFailed).toBe(false);
  });
});

describe("the application is not running", () => {
  it("says in one sentence to start it or to set the variable", async () => {
    metadata.set(DEFAULT_PROVIDER_KEY, "openai");

    const resolved = await resolveKnowledgeGraphProviderKey(notRunning);
    expect(resolved.key).toBeNull();
    expect(resolved.storedReadFailed).toBe(true);
    expect(resolved.reason).toContain("start the application");
    expect(resolved.reason).toContain("OPENAI_API_KEY");
  });

  it("takes the environment key", async () => {
    metadata.set(DEFAULT_PROVIDER_KEY, "openai");
    process.env.OPENAI_API_KEY = ENV_KEY;

    expect(await resolveKnowledgeGraphProviderKey(notRunning)).toMatchObject({
      key: ENV_KEY,
      source: "environment",
      storedReadFailed: true,
    });
  });

  it.each([DEFAULT_PROVIDER_KEY, SELECTION_KEY])(
    "does not take it for another selected vendor (%s)",
    async (row) => {
      metadata.set(row, "anthropic");
      process.env.OPENAI_API_KEY = ENV_KEY;

      const resolved = await resolveKnowledgeGraphProviderKey(notRunning);
      expect(resolved.key).toBeNull();
      expect(resolved.storedReadFailed).toBe(true);
      expect(resolved.reason).not.toContain("set OPENAI_API_KEY");
    },
  );

  it("counts an instance with no selected provider as having no saved key", async () => {
    expect((await resolveKnowledgeGraphProviderKey(notRunning)).storedReadFailed).toBe(false);
  });

  it("takes the environment key when no database answers either", async () => {
    readMetadataValueInternal.mockImplementation(noDatabase);
    process.env.OPENAI_API_KEY = ENV_KEY;

    expect((await resolveKnowledgeGraphProviderKey(notRunning)).key).toBe(ENV_KEY);
  });
});

describe("the running application hands out nothing", () => {
  it("keeps the answer open", async () => {
    metadata.set(DEFAULT_PROVIDER_KEY, "openai");

    const resolved = await resolveKnowledgeGraphProviderKey(unreadable);
    expect(resolved.key).toBeNull();
    expect(resolved.storedReadFailed).toBe(true);
  });

  it("takes no environment key when the selection cannot be read", async () => {
    readMetadataValueInternal.mockImplementation(noDatabase);
    process.env.OPENAI_API_KEY = ENV_KEY;

    expect((await resolveKnowledgeGraphProviderKey(unreadable)).key).toBeNull();
  });

  it("never repeats what a failing question said", async () => {
    const resolved = await resolveKnowledgeGraphProviderKey(async () => {
      throw new Error(`refused ${STORED_KEY}`);
    });
    expect(resolved.storedReadFailed).toBe(true);
    expect(resolved.reason).not.toContain(STORED_KEY);
  });
});

describe("readKnowledgeGraphIndexingState", () => {
  it("answers configured, absent or unknown and never carries the key", async () => {
    const on = await readKnowledgeGraphProviderKeyState(saved("openai"));
    expect(on.providerKey).toBe("configured");
    expect(JSON.stringify(on)).not.toContain(STORED_KEY);

    __resetKnowledgeGraphIndexingCacheForTests();
    expect((await readKnowledgeGraphProviderKeyState(none("openai"))).providerKey).toBe("absent");

    __resetKnowledgeGraphIndexingCacheForTests();
    metadata.set(DEFAULT_PROVIDER_KEY, "openai");
    expect((await readKnowledgeGraphProviderKeyState(unreadable)).providerKey).toBe("unknown");
  });

  it("caches the ANSWER so an outbox drain does not ask per episode", async () => {
    const ask = vi.fn(saved("openai"));
    const t0 = 1_000_000;
    await readKnowledgeGraphProviderKeyState(ask, { now: t0 });
    await readKnowledgeGraphProviderKeyState(ask, { now: t0 + 59_000 });
    expect(ask).toHaveBeenCalledTimes(1);

    await readKnowledgeGraphProviderKeyState(ask, { now: t0 + 61_000 });
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

describe("describeKnowledgeGraphIndexing", () => {
  it("states the OFF case in the operator's terms, without overstating it", () => {
    const line = describeKnowledgeGraphIndexing({ providerKey: "absent", reason: "no key" });
    // EXTRACTION, not "indexing" (cinatra#2591). Saying "indexing OFF" is now
    // itself the overstatement this test guards against: a keyless install still
    // seeds every projected row as a deterministic anchor node and still RANKS it
    // on the local embedder floor. What it cannot do is extract entities.
    expect(line).toContain("knowledge-graph EXTRACTION OFF");
    expect(line).not.toContain("knowledge-graph indexing OFF");
    expect(line).toContain("no provider key");
    // Objects still work — the doc claim this issue also corrects.
    expect(line).toContain("Objects are still saved and listed");
    // And the operator is told BOTH vendors are options (deliverable 2).
    expect(line).toContain("Anthropic");
  });

  it("distinguishes unknown from absent", () => {
    expect(
      describeKnowledgeGraphIndexing({ providerKey: "unknown", reason: "no database" }),
    ).toContain("UNKNOWN");
  });

  it("never claims the INDEXER is running with the key — only that the app has one", () => {
    // The app cannot see inside the running container, and the pinned wrapper
    // reports no readiness. Saying "indexing ON" here would be the same class of
    // overstatement this issue exists to remove.
    const line = describeKnowledgeGraphIndexing({
      providerKey: "configured",
      reason: "resolved from the app's stored OpenAI provider configuration",
    });
    expect(line).toContain("provider key CONFIGURED");
    expect(line).not.toContain("indexing ON");
    // …and it says what to do to make the container agree.
    expect(line).toContain("next bring-up");
  });
});
