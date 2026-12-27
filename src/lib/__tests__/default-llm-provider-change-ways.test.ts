// Every way through the change of the default provider (cinatra#5115), for both
// callers: the settings form and the admin route. Only the store, the session,
// the audit row and the credential lookup are replaced.
// These ways worked before too, through both callers:
// red-first-pin: commitment none, stored default same, connector active, through the form
// red-first-pin: commitment none, stored default same, connector active, through the route
// red-first-pin: commitment none, stored default other, connector active, through the form
// red-first-pin: commitment none, stored default other, connector active, through the route
// red-first-pin: commitment same, stored default same, connector active, through the form
// red-first-pin: commitment same, stored default same, connector active, through the route
// red-first-pin: commitment same, stored default same, connector stops in the credential lookup, through the form
// red-first-pin: commitment same, stored default same, connector stops in the credential lookup, through the route
// red-first-pin: commitment other, stored default same, connector active, through the form
// red-first-pin: commitment other, stored default same, connector active, through the route
// red-first-pin: commitment other, stored default other, connector active, through the form
// red-first-pin: commitment other, stored default other, connector active, through the route
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateDefaults } from "../../../packages/agents/src/__tests__/helpers/active-llm-defaults";
import { deleteConnectorConfig, readDefaultLlmProviderFromDatabase, writeConnectorConfigToDatabase } from "../database";
import { SETUP_PROVIDER_COMMIT_METADATA_KEY, readSetupProviderCommitState } from "../setup-provider-commit";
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
    return { status: "unreadable", reason: "connector-unavailable" };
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
const other = { commitment: "anthropic", stored: "made-up-offline" };
const notActive = "The provider was not changed: its connector is not installed or active.";

/** "changed", or the refusal the caller reports. */
const callers = {
  form: async () => {
    const form = new FormData();
    form.set("provider", chosen);
    const end = await setDefaultLlmProviderAction(form).then(() => "", (error: Error) => error.message);
    if (end === "redirect /configuration/llm") return "changed";
    // The page draws this code as the sentence the route sends.
    return end === "redirect /configuration/llm?error=provider-not-active" ? notActive : end;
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
    return response.status === 400 ? body.error : `${response.status} ${body.error}`;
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

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  deactivate();
  deleteConnectorConfig("llm_default_provider");
  rows.clear();
  during.lookup = () => {};
  during.audit.mockReset();
  vi.restoreAllMocks();
});

const refused = notActive;
describe("the change of the default provider", () => {
  // commitment, stored default, connector, what the caller reports, audit rows
  const ways: [string, string, string, string, number][] = [
    ["none", "same", "active", "changed", 1],
    ["none", "same", "inactive", refused, 0],
    ["none", "same", "stops in the credential lookup", refused, 1],
    ["none", "same", "stops in the audit", refused, 1],
    ["none", "other", "active", "changed", 1],
    ["none", "other", "inactive", refused, 0],
    ["none", "other", "stops in the credential lookup", refused, 1],
    ["none", "other", "stops in the audit", refused, 1],
    // Nothing has to be written here, so a connector that stops changes nothing.
    ["same", "same", "active", "changed", 0],
    ["same", "same", "inactive", refused, 0],
    ["same", "same", "stops in the credential lookup", "changed", 0],
    ["same", "other", "active", "changed", 1],
    ["same", "other", "inactive", refused, 0],
    ["same", "other", "stops in the credential lookup", refused, 1],
    ["same", "other", "stops in the audit", refused, 1],
    ["other", "same", "active", "changed", 1],
    ["other", "same", "inactive", refused, 0],
    ["other", "same", "stops in the credential lookup", refused, 1],
    ["other", "same", "stops in the audit", refused, 1],
    ["other", "other", "active", "changed", 1],
    ["other", "other", "inactive", refused, 0],
    ["other", "other", "stops in the credential lookup", refused, 1],
    ["other", "other", "stops in the audit", refused, 1],
  ];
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
