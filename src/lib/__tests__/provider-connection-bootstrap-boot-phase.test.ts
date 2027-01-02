/**
 * THE PROVIDER-CONNECTION BOOTSTRAP BOOT PHASE.
 *
 * When `OPENAI_API_KEY` is present and the connector holds no saved key, the
 * phase hands the environment key to the connector's `storeEnvironmentKey`
 * (cinatra#5114) and completes the model step through the SAME claim/commit
 * machine the setup wizard uses. The commit machine and the step derivation are
 * the real code; the connector is a double that keeps what the surface
 * contract promises. That the key is sealed at rest is proven with the pinned
 * connector on a real database, beside this suite.
 *
 * SECRETS: placeholder keys only, and the log-hygiene cases assert that no
 * captured boot line carries one.
 */
// Before the switch the phase read a row of core itself, which no test database serves.
// red-first-expect: ECONNREFUSED
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV_API_KEY = "fake-bootstrap-env-key-0000";
const SEEDED_API_KEY = "fake-bootstrap-seeded-key-1111";
const ROTATED_AWAY_API_KEY = "fake-bootstrap-third-key-2222";

/** The metadata rows the commit machine reads and writes. */
const kv = new Map<string, string>();
const defaultProvider = { value: "gemini" };

type StoreInput = { apiKey: string; projectId?: string; organizationId?: string; replace?: boolean };

const connector = vi.hoisted(() => ({
  active: true,
  saved: null as null | { apiKey: string; projectId?: string; organizationId?: string },
  /** A saved key that cannot be read, and a connection-service key, are both kept. */
  unreadable: false,
  keeps: false,
  fails: false,
  readFails: false,
  calls: [] as StoreInput[],
}));

vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: (providerId: string) =>
    !connector.active || providerId !== "openai"
      ? null
      : {
          providerId,
          storeEnvironmentKey: async (input: StoreInput) => {
            connector.calls.push(input);
            if (connector.fails) throw new TypeError(`refused ${input.apiKey}`);
            if (connector.keeps || (connector.saved && !input.replace)) return "kept";
            const outcome = connector.saved ? "replaced" : "stored";
            const { replace: _replace, ...saved } = input;
            connector.saved = saved;
            return outcome;
          },
          getConfiguredAPIKey: async () => {
            if (connector.readFails) throw new TypeError(`refused ${connector.saved?.apiKey}`);
            return connector.unreadable ? null : (connector.saved?.apiKey ?? null);
          },
        },
}));

vi.mock("@/lib/database", () => ({
  readRawMetadataStringFromDatabase: (key: string) => kv.get(key) ?? null,
  writeMetadataValueIfAbsentToDatabase: (key: string, value: unknown) => {
    if (!kv.has(key)) kv.set(key, JSON.stringify(value));
  },
  compareAndSwapMetadataValueFromDatabase: (
    key: string,
    value: unknown,
    expectedRaw: string,
  ) => {
    if (kv.get(key) !== expectedRaw) return false;
    if (value === null) kv.delete(key);
    else kv.set(key, JSON.stringify(value));
    return true;
  },
  readDefaultLlmProviderFromDatabase: () => defaultProvider.value,
  writeDefaultLlmProviderToDatabase: (p: string) => {
    defaultProvider.value = p;
  },
}));

// The strict audit sink. Pinned by the audit module's own suites; here it is a
// spy so the boot-time audited write can be asserted for its ACTOR.
const auditEvents: Array<Record<string, unknown>> = [];
vi.mock("@/lib/authz/audit", () => ({
  logAuditEventStrict: async (input: Record<string, unknown>) => {
    auditEvents.push(input);
  },
}));

// The provider-specific readiness inputs (Anthropic-only in practice) and the
// receipt seam. Pinned by setup-readiness-receipt.test.ts.
vi.mock("@/lib/setup-readiness-saga", () => ({
  areProviderReadinessInputsSatisfied: () => true,
  readSetupReadinessState: async () => ({ ready: false, receipt: null }),
  readSetupReadinessReceipt: () => null,
}));

// The live credential fingerprint, bound to the saved key, so that
// `credentialFresh` in the step derivation speaks about what this phase stored.
vi.mock("@/lib/llm-credential-fingerprint", () => ({
  readLiveCredentialFingerprint: async () => {
    const key = connector.saved?.apiKey;
    return key
      ? { status: "readable" as const, fingerprint: `cfv1:fake:${key}` }
      : { status: "absent" as const };
  },
  liveCredentialFingerprintMatches: (
    stored: string | null,
    live: { status: string; fingerprint?: string },
  ) => Boolean(stored) && live.status === "readable" && stored === live.fingerprint,
}));

vi.mock("@/lib/runtime-mode", () => ({ isAppDevelopmentMode: () => false }));

// ---------------------------------------------------------------------------
// Environment fixture
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_API_PROJECT",
  "OPENAI_API_ORG",
  "CINATRA_PROVIDER_BOOTSTRAP_ROTATE",
] as const;
const originalEnv: Record<string, string | undefined> = {};

type Captured = { level: string; line: string };
let captured: Captured[] = [];
let spies: Array<{ mockRestore: () => void }> = [];

function captureBootOutput() {
  captured = [];
  const capture = (level: string) => (...args: unknown[]) => {
    captured.push({ level, line: args.map((a) => String(a)).join(" ") });
  };
  spies = [
    vi.spyOn(console, "log").mockImplementation(capture("log")),
    vi.spyOn(console, "warn").mockImplementation(capture("warn")),
    vi.spyOn(console, "error").mockImplementation(capture("error")),
  ];
}

beforeEach(() => {
  vi.resetModules();
  kv.clear();
  auditEvents.length = 0;
  Object.assign(connector, { active: true, saved: null, unreadable: false, keeps: false, fails: false });
  connector.calls.length = 0;
  defaultProvider.value = "gemini";
  for (const key of ENV_KEYS) {
    originalEnv[key] = process.env[key];
    delete process.env[key];
  }
  captureBootOutput();
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  spies = [];
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key] as string;
  }
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function bootPhase() {
  const { providerConnectionBootstrapPhases } = await import(
    "@/lib/boot/phases/provider-connection-bootstrap"
  );
  const phases = providerConnectionBootstrapPhases();
  expect(phases).toHaveLength(1);
  expect(phases[0].name).toBe("provider-connection-bootstrap");
  // A missing/refused bootstrap must never gate a deploy — it retries next boot.
  expect(phases[0].policy).toBe("retryable");
  return phases[0];
}

function seedSavedKey(apiKey: string) {
  connector.saved = { apiKey };
}

function everyCapturedLine(): string {
  return captured.map((c) => `${c.level}:${c.line}`).join("\n");
}

// =============================================================================

describe("provider-connection bootstrap — storing from the environment", () => {
  it("skips when OPENAI_API_KEY is not in the environment", async () => {
    const outcome = await (await bootPhase()).run();

    expect(outcome).toEqual({ skipped: expect.stringContaining("OPENAI_API_KEY") });
    expect(connector.calls).toEqual([]);
  });

  it("skips when no connector of the provider is active", async () => {
    connector.active = false;
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    const outcome = await (await bootPhase()).run();

    expect(outcome).toEqual({ skipped: expect.stringContaining("connector") });
    expect(kv.size).toBe(0);
  });

  it("hands the key to the connector, without a replacement", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    expect(await (await bootPhase()).run()).toBeUndefined();

    expect(connector.calls).toEqual([{ apiKey: ENV_API_KEY, replace: false }]);
  });

  it("carries the optional project and organization ids when the environment sets them", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.OPENAI_API_PROJECT = "proj_FAKE_bootstrap";
    process.env.OPENAI_API_ORG = "org_FAKE_bootstrap";

    await (await bootPhase()).run();

    expect(connector.saved).toEqual({
      apiKey: ENV_API_KEY,
      projectId: "proj_FAKE_bootstrap",
      organizationId: "org_FAKE_bootstrap",
    });
  });

  it("leaves OPENAI_API_KEY in the environment for the knowledge-graph indexer", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    await (await bootPhase()).run();

    expect(process.env.OPENAI_API_KEY).toBe(ENV_API_KEY);
  });
});

describe("provider-connection bootstrap — the saved key wins", () => {
  it("IGNORES the environment and leaves the setup commitment alone", async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    const outcome = await (await bootPhase()).run();

    expect(outcome).toEqual({ skipped: expect.stringContaining("saved") });
    expect(connector.saved?.apiKey).toBe(SEEDED_API_KEY);
    expect(kv.has("setup_provider_commit")).toBe(false);
    expect(defaultProvider.value).toBe("gemini");
    expect(auditEvents).toHaveLength(0);
  });

  it("replaces it under CINATRA_PROVIDER_BOOTSTRAP_ROTATE, and logs the flag's effect", async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.CINATRA_PROVIDER_BOOTSTRAP_ROTATE = "true";

    await (await bootPhase()).run();

    expect(connector.saved?.apiKey).toBe(ENV_API_KEY);
    expect(everyCapturedLine()).toContain("CINATRA_PROVIDER_BOOTSTRAP_ROTATE");
  });

  it("replaces ONCE: a second run in the same process does not rotate again", async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.CINATRA_PROVIDER_BOOTSTRAP_ROTATE = "true";
    const phase = await bootPhase();

    await phase.run();
    process.env.OPENAI_API_KEY = ROTATED_AWAY_API_KEY;
    const second = await phase.run();

    expect(second).toEqual({ skipped: expect.stringContaining("already re-sealed") });
    expect(connector.saved?.apiKey).toBe(ENV_API_KEY);
  });

  it("says so when the connector keeps its key in spite of the flag", async () => {
    connector.keeps = true;
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.CINATRA_PROVIDER_BOOTSTRAP_ROTATE = "true";

    const outcome = await (await bootPhase()).run();

    expect(outcome).toEqual({ skipped: expect.stringContaining("connector kept it") });
    expect(kv.size).toBe(0);
  });

  it("wins also when it cannot be read", async () => {
    seedSavedKey(SEEDED_API_KEY);
    connector.unreadable = true;
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    const outcome = await (await bootPhase()).run();

    expect(outcome).toEqual({ skipped: expect.stringContaining("saved") });
    expect(connector.saved?.apiKey).toBe(SEEDED_API_KEY);
  });

  it('treats any value other than "true" as rotation OFF', async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.CINATRA_PROVIDER_BOOTSTRAP_ROTATE = "1";

    await (await bootPhase()).run();

    expect(connector.saved?.apiKey).toBe(SEEDED_API_KEY);
  });
});

describe("provider-connection bootstrap — the model setup step", () => {
  it("reads COMPLETE after a bootstrap, exactly as a wizard run leaves it", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    await (await bootPhase()).run();

    const { deriveSetupAiStepState } = await import("@/lib/setup-provider-commit");
    const state = await deriveSetupAiStepState();
    expect(state.locked).toBe(true);
    expect(state.credentialFresh).toBe(true);
    expect(state.ready).toBe(true);
  });

  it("records the commitment through the machine, with an honest bootstrap provenance", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    await (await bootPhase()).run();

    const { readSetupProviderCommitState } = await import("@/lib/setup-provider-commit");
    const state = readSetupProviderCommitState();
    expect(state.kind).toBe("committed");
    if (state.kind !== "committed") throw new Error("unreachable");
    expect(state.commitment.provider).toBe("openai");
    expect(state.commitment.provenance).toBe("environment-bootstrap");
    // No human took this action, so no human is named on the record.
    expect(state.commitment.actorId).toBeNull();
  });

  it("writes the default provider through the AUDITED mutation, as a system actor", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    await (await bootPhase()).run();

    expect(defaultProvider.value).toBe("openai");
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      actorPrincipalType: "system",
      resourceType: "administration",
      resourceId: "llm_default_provider",
      operation: "settings.default_llm_provider.update",
      decision: "allowed",
    });
    expect(auditEvents[0].actorPrincipalId).toContain("provider-connection-bootstrap");
  });

  it("RESUMES an interrupted bootstrap: a key saved from THIS environment with no commitment completes the step", async () => {
    // Exactly the state a crash (or a refused commit) between the two writes
    // leaves behind. The saved-key-wins rule must not strand it forever.
    seedSavedKey(ENV_API_KEY);
    expect(kv.has("setup_provider_commit")).toBe(false);
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    const outcome = await (await bootPhase()).run();

    expect(outcome).toBeUndefined();
    const { deriveSetupAiStepState, readSetupProviderCommitState } = await import(
      "@/lib/setup-provider-commit"
    );
    const state = readSetupProviderCommitState();
    expect(state.kind).toBe("committed");
    if (state.kind !== "committed") throw new Error("unreachable");
    expect(state.commitment.provenance).toBe("environment-bootstrap");
    expect((await deriveSetupAiStepState()).ready).toBe(true);
    // The row was NOT re-sealed; only the missing half was written.
    expect(connector.saved?.apiKey).toBe(ENV_API_KEY);
  });

  it("does NOT resume for a row holding some OTHER value — that operator's setup stays theirs", async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    const outcome = await (await bootPhase()).run();

    expect(outcome).toEqual({ skipped: expect.stringContaining("saved") });
    expect(kv.has("setup_provider_commit")).toBe(false);
  });

  it("a ROTATION keeps the step COMPLETE: the commitment's fingerprint is refreshed", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    await (await bootPhase()).run();
    const { deriveSetupAiStepState, readSetupProviderCommitState } = await import(
      "@/lib/setup-provider-commit"
    );
    expect((await deriveSetupAiStepState()).ready).toBe(true);
    const before = readSetupProviderCommitState();
    if (before.kind !== "committed") throw new Error("unreachable");

    // Now rotate. Without refreshing the stored fingerprint the step would read
    // INCOMPLETE on an instance that was complete a moment earlier.
    process.env.OPENAI_API_KEY = ROTATED_AWAY_API_KEY;
    process.env.CINATRA_PROVIDER_BOOTSTRAP_ROTATE = "true";
    await (await bootPhase()).run();

    expect(connector.saved?.apiKey).toBe(ROTATED_AWAY_API_KEY);
    const after = readSetupProviderCommitState();
    expect(after.kind).toBe("committed");
    if (after.kind !== "committed") throw new Error("unreachable");
    // The SAME commitment, refreshed — not a second one, and not a re-commit.
    expect(after.commitment.commitId).toBe(before.commitment.commitId);
    expect(after.commitment.credentialFingerprint).not.toBe(
      before.commitment.credentialFingerprint,
    );
    const state = await deriveSetupAiStepState();
    expect(state.credentialFresh).toBe(true);
    expect(state.ready).toBe(true);
    expect(everyCapturedLine()).not.toContain(ROTATED_AWAY_API_KEY);
  });

  it("leaves an EXISTING commitment alone (the phase never re-commits)", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    const phase = await bootPhase();
    await phase.run();
    const committedRaw = kv.get("setup_provider_commit");

    // A later boot with the row already sealed and committed.
    delete process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    await (await bootPhase()).run();

    expect(kv.get("setup_provider_commit")).toBe(committedRaw);
    expect(auditEvents).toHaveLength(1);
  });
});

describe("provider-connection bootstrap — log hygiene", () => {
  it("NEVER writes the key value to the boot output on the store path", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.OPENAI_API_PROJECT = "proj_FAKE_bootstrap";

    const outcome = await (await bootPhase()).run();

    expect(captured.length).toBeGreaterThan(0); // it DID narrate the bootstrap
    expect(everyCapturedLine()).not.toContain(ENV_API_KEY);
    expect(JSON.stringify(outcome ?? null)).not.toContain(ENV_API_KEY);
  });

  it("NEVER writes either key value on the saved-key-wins path", async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;

    const outcome = await (await bootPhase()).run();

    const lines = `${everyCapturedLine()}\n${JSON.stringify(outcome ?? null)}`;
    expect(lines).not.toContain(ENV_API_KEY);
    expect(lines).not.toContain(SEEDED_API_KEY);
  });

  it("NEVER writes the key value on the rotate path", async () => {
    seedSavedKey(SEEDED_API_KEY);
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    process.env.CINATRA_PROVIDER_BOOTSTRAP_ROTATE = "true";

    const outcome = await (await bootPhase()).run();

    const lines = `${everyCapturedLine()}\n${JSON.stringify(outcome ?? null)}`;
    expect(lines).toContain("CINATRA_PROVIDER_BOOTSTRAP_ROTATE");
    expect(lines).not.toContain(ENV_API_KEY);
    expect(lines).not.toContain(SEEDED_API_KEY);
  });

  it("names only the error CLASS when the connector fails", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    connector.fails = true;

    await expect((await bootPhase()).run()).rejects.toThrow(
      /provider-connection-bootstrap.*TypeError/,
    );

    const lines = `${everyCapturedLine()}`;
    expect(lines).not.toContain(ENV_API_KEY);
    expect(kv.size).toBe(0);
  });

  it("names only the error CLASS when the read of the kept key fails", async () => {
    process.env.OPENAI_API_KEY = ENV_API_KEY;
    seedSavedKey(ENV_API_KEY);
    connector.readFails = true;

    await expect((await bootPhase()).run()).rejects.toThrow(
      /provider-connection-bootstrap.*TypeError/,
    );
    await expect((await bootPhase()).run()).rejects.not.toThrow(ENV_API_KEY);
  });
});
