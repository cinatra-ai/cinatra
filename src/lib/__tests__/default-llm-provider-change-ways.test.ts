// Every way through the change of the default provider (cinatra#5115), for its
// three callers: the settings form, the admin route and the setup at boot. Only
// the store, the session, the audit row and the credential lookup are replaced.
// These ways worked before too:
// red-first-pin: commitment none, stored default same, connector active, through the form
// red-first-pin: commitment none, stored default other, connector active, through the form
// red-first-pin: commitment same, stored default same, connector active, through the form
// red-first-pin: commitment other, stored default same, connector active, through the form
// red-first-pin: commitment other, stored default other, connector active, through the form
// red-first-pin: commitment none, stored default same, connector active, through the route
// red-first-pin: commitment none, stored default other, connector active, through the route
// red-first-pin: commitment same, stored default same, connector active, through the route
// red-first-pin: commitment other, stored default same, connector active, through the route
// red-first-pin: commitment other, stored default other, connector active, through the route
// red-first-pin: puts the earlier default back although its connector is not active
import { afterEach, describe, expect, it, vi } from "vitest";
import { activateDefaults } from "../../../packages/agents/src/__tests__/helpers/active-llm-defaults";
import {
  deleteConnectorConfig,
  readDefaultLlmProviderFromDatabase,
  writeConnectorConfigToDatabase,
  writeDefaultLlmProviderToDatabase,
} from "../database";
import {
  SETUP_PROVIDER_COMMIT_METADATA_KEY,
  beginSetupProviderClaim,
  commitSetupProviderClaim,
  compensateOwnedSetupCommitment,
  readSetupProviderCommitState,
} from "../setup-provider-commit";
import { updateDefaultLlmProviderAtBoot } from "../admin/default-llm-provider-mutation";
import { setDefaultLlmProviderAction } from "@/app/campaigns/actions";
import { PUT } from "@/app/api/admin/default-llm-provider/route";

const rows = vi.hoisted(() => new Map<string, string>());
const during = vi.hoisted(() => ({ lookup: () => {}, audit: vi.fn() }));

vi.mock("@/lib/database-metadata", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../database-metadata")>()),
  readMetadataValueInternal: (key: string, fallback: unknown) => {
    const raw = rows.get(key);
    return raw === undefined ? fallback : JSON.parse(raw);
  },
  writeMetadataValueInternal: (key: string, value: unknown) => void rows.set(key, JSON.stringify(value)),
  deleteMetadataValueInternal: (key: string) => void rows.delete(key),
  readRawMetadataStringInternal: (key: string) => rows.get(key) ?? null,
  writeMetadataValueIfAbsentInternal: (key: string, value: unknown) => {
    if (!rows.has(key)) rows.set(key, JSON.stringify(value));
  },
  compareAndSwapMetadataValueInternal: (key: string, next: string, expected: string) => {
    if (rows.get(key) !== expected) return false;
    rows.set(key, next);
    return true;
  },
}));
vi.mock("@/lib/database", () => import("../database"));
vi.mock("@/lib/llm-credential-fingerprint", () => ({
  readLiveCredentialFingerprint: async () => {
    during.lookup();
    return { status: "readable", fingerprint: "looked up" };
  },
}));
// The lock of the database: one transaction holds it, the next one waits.
vi.mock("@/lib/db/pooled", () => {
  let last = Promise.resolve();
  return {
    getPooledDb: () => ({
      connect: async () => {
        let free = () => {};
        return {
          query: async (text: string) => {
            if (text === "ROLLBACK") free();
            if (!text.includes("pg_advisory_xact_lock")) return;
            const before = last;
            last = new Promise((resolve) => (free = resolve));
            await before;
          },
          release: () => {},
        };
      },
    }),
  };
});
vi.mock("@/lib/authz/audit", () => ({ logAuditEventStrict: during.audit }));
vi.mock("@/lib/auth-session", () => ({
  requireAdminSession: vi.fn(),
  getActorContext: async () => ({
    principalType: "HumanUser",
    principalId: "admin",
    organizationId: "org",
    platformRole: "platform_admin",
    authSource: "ui",
    policyVersion: "v2",
  }),
}));
// Like the real one, it never returns.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
}));
vi.mock("@/lib/setup-readiness-saga", () => ({}));
vi.mock("@/lib/llm-provider-surfaces", () => ({}));
vi.mock("@/lib/external-mcp-registry", () => ({}));
vi.mock("@/lib/external-mcp-keyless-identity", () => ({}));
vi.mock("@/lib/connectors-registry.server", () => ({}));
vi.mock("@/lib/email-system", () => ({}));
vi.mock("@/lib/dev-extensions", () => ({}));
vi.mock("@/lib/mcp-logging", () => ({}));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn() }));
vi.mock("@/lib/nango-system", () => ({ importNangoConnection: vi.fn(), ensureNangoIntegration: vi.fn() }));
vi.mock("@/lib/connector-client-providers", () => ({}));
vi.mock("@/lib/openai-connection-store", () => ({}));

const chosen = "gemini";
const other = { commitment: "openai", stored: "anthropic" };
const notActive = "The provider was not changed: its connector is not installed or active.";

/** "changed", "refused" when the caller reports the inactive connector, or what else it reports. */
const callers = {
  form: async () => {
    const form = new FormData();
    form.set("provider", chosen);
    const end = await setDefaultLlmProviderAction(form).then(() => "", (error: Error) => error.message);
    if (end === "redirect /configuration/llm") return "changed";
    return end === "redirect /configuration/llm?error=provider-not-active" ? "refused" : end;
  },
  route: async () => {
    const response = await PUT(
      new Request("https://app.test/api/admin/default-llm-provider", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: chosen }),
      }),
    );
    const body = await response.json();
    if (response.status === 200) return "changed";
    return response.status === 400 && body.error === notActive ? "refused" : `${response.status} ${body.error}`;
  },
};

let deactivate = () => {};

function prepare(commitment: string, stored: string, connector: string) {
  if (commitment !== "none") {
    rows.set(
      SETUP_PROVIDER_COMMIT_METADATA_KEY,
      JSON.stringify({
        recordVersion: 1,
        state: "committed",
        commitId: "before",
        provider: commitment === "same" ? chosen : other.commitment,
        credentialFingerprint: null,
        committedAt: new Date(0).toISOString(),
        provenance: "administration",
        actorId: "someone",
      }),
    );
  }
  writeConnectorConfigToDatabase("llm_default_provider", stored === "same" ? chosen : other.stored);
  deactivate = activateDefaults([chosen]);
  if (connector === "inactive") deactivate();
  if (connector === "stops in the credential lookup") during.lookup = () => deactivate();
  if (connector === "stops in the audit") during.audit.mockImplementation(async () => deactivate());
}

afterEach(() => {
  deactivate();
  deleteConnectorConfig("llm_default_provider");
  rows.clear();
  during.lookup = () => {};
  during.audit.mockReset();
});

describe("the change of the default provider", () => {
  // commitment, stored default, connector, what the caller reports, audit rows
  const ways: [string, string, string, string, number][] = [];
  for (const commitment of ["none", "same", "other"]) {
    for (const stored of ["same", "other"]) {
      // Nothing has to be written when both name the provider, so no audit row.
      const audits = commitment === "same" && stored === "same" ? 0 : 1;
      ways.push([commitment, stored, "active", "changed", audits]);
      ways.push([commitment, stored, "inactive", "refused", audits]);
      ways.push([commitment, stored, "stops in the credential lookup", "refused", audits]);
      if (audits) ways.push([commitment, stored, "stops in the audit", "refused", audits]);
    }
  }
  const cases = (["form", "route"] as const).flatMap((caller) =>
    ways.map(([commitment, stored, connector, ...expected]) => [commitment, stored, connector, caller, ...expected] as const),
  );
  it.each(cases)("commitment %s, stored default %s, connector %s, through the %s", async (
    commitment, stored, connector, caller, reported, audits,
  ) => {
    prepare(commitment, stored, connector);
    const before = { commitment: readSetupProviderCommitState(), stored: readDefaultLlmProviderFromDatabase() };

    expect(await callers[caller]()).toBe(reported);

    expect(during.audit).toHaveBeenCalledTimes(audits);
    if (reported === "changed") {
      expect(readDefaultLlmProviderFromDatabase()).toBe(chosen);
      expect(readSetupProviderCommitState()).toMatchObject({ kind: "committed", commitment: { provider: chosen } });
    } else {
      expect(readDefaultLlmProviderFromDatabase()).toBe(before.stored);
      expect(readSetupProviderCommitState()).toEqual(before.commitment);
    }
  });
});

// The second one must not take the unfinished first one for an old difference.
it.each([
  ["both fail", false],
  ["the second succeeds", true],
])("two changes to the same provider at a time, %s", async (_, secondWorks) => {
  prepare("other", "other", "active");
  const before = { commitment: readSetupProviderCommitState(), stored: readDefaultLlmProviderFromDatabase() };
  const audits: { fail: (error: Error) => void; pass: () => void }[] = [];
  during.audit.mockImplementation(() => new Promise<void>((pass, fail) => audits.push({ pass, fail })));

  const first = callers.route();
  await vi.waitFor(() => expect(audits).toHaveLength(1));
  const second = callers.form();
  // Time for the second one to come as far as it can.
  await new Promise((resolve) => setTimeout(resolve, 50));
  audits[0].fail(new Error("no audit"));
  expect(await first).toMatch(/^503 /);
  await vi.waitFor(() => expect(audits).toHaveLength(2));
  if (secondWorks) audits[1].pass();
  else audits[1].fail(new Error("no audit"));
  const end = await second;

  const after = { commitment: readSetupProviderCommitState(), stored: readDefaultLlmProviderFromDatabase() };
  if (secondWorks) {
    expect(end).toBe("changed");
    expect(after).toMatchObject({ stored: chosen, commitment: { commitment: { provider: chosen } } });
  } else {
    expect(end).toMatch(/^Audit write failed/);
    expect(after).toEqual(before);
  }
});

describe("the setup at boot", () => {
  const commitAtBoot = async (provider: "openai" | "gemini") => {
    const begun = beginSetupProviderClaim({ provider, actorId: null, startingCredentialFingerprint: null });
    if (!begun.ok) throw new Error(begun.refusal);
    return commitSetupProviderClaim({
      nonce: begun.claim.nonce,
      credentialFingerprint: null,
      writeAuditedDefault: (p) => updateDefaultLlmProviderAtBoot({ provider: p }),
    });
  };

  // Without a stored default the read answers "openai", so only the write can tell.
  it("records no commitment for a provider whose connector is not active", async () => {
    expect(await commitAtBoot("openai")).toMatchObject({ ok: false, message: notActive });
    expect(readSetupProviderCommitState()).toEqual({ kind: "absent" });
  });

  it("puts the earlier default back although its connector is not active", async () => {
    writeConnectorConfigToDatabase("llm_default_provider", "anthropic");
    deactivate = activateDefaults(["gemini"]);
    const result = await commitAtBoot("gemini");
    if (!result.ok) throw new Error(result.message);
    expect(readDefaultLlmProviderFromDatabase()).toBe("gemini");
    compensateOwnedSetupCommitment({ committedRaw: result.raw, committedProvider: "gemini", priorDefault: "anthropic" });
    expect(readDefaultLlmProviderFromDatabase()).toBe("anthropic");
  });
});

it("the write throws and keeps the stored default when the connector is not active", () => {
  writeConnectorConfigToDatabase("llm_default_provider", "anthropic");
  expect(() => writeDefaultLlmProviderToDatabase("gemini")).toThrow(notActive);
  expect(readDefaultLlmProviderFromDatabase()).toBe("anthropic");
});
