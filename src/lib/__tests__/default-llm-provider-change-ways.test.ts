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
// red-first-pin: puts nothing back when another change came after it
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
import type { PairedMetadataChange } from "../database-metadata";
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
  // One statement in the database: both rows or neither.
  changeMetadataPairInternal: ({ record, value }: PairedMetadataChange) => {
    if ((rows.get(record.key) ?? null) !== record.expectedRaw) return false;
    rows.set(record.key, record.raw);
    if (value.onlyIfRaw === undefined || rows.get(value.key) === value.onlyIfRaw) rows.set(value.key, value.raw);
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

// Two administrators choose the same provider at the same time, and the audits
// of both are open. No state is between two changes, so each ends as if alone,
// except that the second one that gets through is told of the first.
it.each([
  ["both fail", false, false],
  ["the first succeeds", true, false],
  ["the second succeeds", false, true],
  ["both get through", true, true],
])("two changes to the same provider at a time, %s", async (_, firstWorks, secondWorks) => {
  prepare("other", "other", "active");
  const state = () => ({ commitment: readSetupProviderCommitState(), stored: readDefaultLlmProviderFromDatabase() });
  const before = state();
  const audits: { fail: (error: Error) => void; pass: () => void }[] = [];
  during.audit.mockImplementation(() => new Promise<void>((pass, fail) => audits.push({ pass, fail })));
  const end = (index: number, works: boolean) =>
    works ? audits[index].pass() : audits[index].fail(new Error("no audit"));

  const first = callers.route();
  await vi.waitFor(() => expect(audits).toHaveLength(1));
  const second = callers.form();
  await vi.waitFor(() => expect(audits).toHaveLength(2));
  expect(state()).toEqual(before);

  end(0, firstWorks);
  if (firstWorks) expect(await first).toBe("changed");
  else expect(await first).toMatch(/^503 /);
  const between = state();
  if (!firstWorks) expect(between).toEqual(before);

  end(1, secondWorks);
  if (firstWorks && secondWorks) {
    expect(await second).toBe("redirect /configuration/llm?error=provider-change-conflict");
  } else if (secondWorks) expect(await second).toBe("changed");
  else expect(await second).toMatch(/^Audit write failed/);

  if (firstWorks || !secondWorks) expect(state()).toEqual(between);
  if (firstWorks || secondWorks) {
    expect(state()).toMatchObject({ stored: chosen, commitment: { commitment: { provider: chosen } } });
  }
});

describe("the setup at boot", () => {
  const commitAtBoot = async (provider: "openai" | "gemini") => {
    const begun = beginSetupProviderClaim({ provider, actorId: null, startingCredentialFingerprint: null });
    if (!begun.ok) throw new Error(begun.refusal);
    return commitSetupProviderClaim({
      nonce: begun.claim.nonce,
      credentialFingerprint: null,
      writeAuditedDefault: (p, write) => updateDefaultLlmProviderAtBoot({ provider: p, write }),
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

  it("puts nothing back when another change came after it", async () => {
    deactivate = activateDefaults(["openai", chosen]);
    const result = await commitAtBoot("openai");
    if (!result.ok) throw new Error(result.message);
    expect(await callers.route()).toBe("changed");
    expect(
      compensateOwnedSetupCommitment({ committedRaw: result.raw, committedProvider: "openai", priorDefault: "anthropic" }),
    ).toBe(false);
    expect(readDefaultLlmProviderFromDatabase()).toBe(chosen);
    expect(readSetupProviderCommitState()).toMatchObject({ kind: "committed", commitment: { provider: chosen } });
  });
});

it("the write throws and keeps the stored default when the connector is not active", () => {
  writeConnectorConfigToDatabase("llm_default_provider", "anthropic");
  expect(() => writeDefaultLlmProviderToDatabase("gemini")).toThrow(notActive);
  expect(readDefaultLlmProviderFromDatabase()).toBe("anthropic");
});
