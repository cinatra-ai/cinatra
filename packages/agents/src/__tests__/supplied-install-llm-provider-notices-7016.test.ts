// cinatra#7016: an agent installed from an upload or from a repository gets the same answer about
// its LLM providers as one installed by the install tool, beside the notices that the screen shows.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const AGENT = "@acme/thing-agent";
const DIGEST = "b".repeat(64);
const SHA = "e".repeat(40);
const state = vi.hoisted(() => ({ packageJson: "", configured: new Set<string>(), locked: false, looks: [] as string[] }));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } })),
  requireAdminSession: vi.fn(async () => ({ user: { id: "u1" }, session: { activeOrganizationId: "org-1" } })),
  isPlatformAdmin: vi.fn(() => true),
  buildCanDoOptsFromSession: vi.fn(async () => ({ orgRole: "org_admin" })),
}));
vi.mock("../install-target-authz", () => ({
  readActorRolesForInstall: () => ({}),
  assertTargetBelongsToActiveOrg: async () => ({ projectOwnership: null }),
  assertCanInstallAtTarget: async () => undefined,
}));
const candidate = vi.hoisted(() => () => ({
  kind: "agent",
  packageName: "@acme/thing-agent",
  version: "1.1.0",
  provenance: { type: "local", path: "new.tgz", contentDigest: "b".repeat(64) },
  validatorRan: true,
}));
vi.mock("@/lib/supplied-package-install", () => ({
  installSuppliedCandidate: async () => ({ state: "checked", total: 0, warnings: [] }),
  prepareSuppliedArchiveSnapshot: async () => ({ package: { packageJson: state.packageJson } }),
  candidateFromPreparedArchive: candidate,
  prepareSuppliedRepositoryArchiveSnapshot: async () => ({ ...candidate(), packageJson: state.packageJson }),
}));
vi.mock("@cinatra-ai/extensions/canonical-store", () => ({
  readInstalledExtensionsByPackageName: async () => [],
  readInstalledExtensionsByPackageNames: async () => new Map(),
  readInstalledExtensionByIdentity: async () => ({ id: "iext-1", kind: "agent", status: "active" }),
  listInstalledExtensions: async () => [],
}));
vi.mock("@cinatra-ai/extensions/install-access-contract", () => ({ setExtensionInstallAccess: async () => undefined }));
vi.mock("@cinatra-ai/extensions", () => ({ extensionRegistry: { uninstall: vi.fn() } }));
vi.mock("@cinatra-ai/extensions/handler-bootstrap", () => ({}));
vi.mock("../materialize-agent-package", () => ({
  withInstallLock: async (_name: string, run: () => Promise<unknown>) => {
    state.locked = true;
    return run().finally(() => void (state.locked = false));
  },
}));
vi.mock("../store", () => ({ readAgentTemplateByPackageName: async () => ({ id: "template-1" }), readInstalledAgentTemplates: async () => [] }));
vi.mock("../wayflow-reload-client", () => ({ triggerWayflowReload: async () => ({ ok: true, report: { added: ["acme/thing-agent"], changed: [], removed: [], failed: [], agents: 1, last_reload_at: null } }) }));
vi.mock("@cinatra-ai/agents", () => vi.importActual("../llm-provider-policy"));
vi.mock("@cinatra-ai/llm", () => {
  const adapterOf = async (provider: string) => {
    state.looks.push(state.locked ? "under the lock" : "after the lock");
    return state.configured.has(provider) ? { defaultModel: "made-up" } : null;
  };
  return { resolveProviderAdapter: adapterOf, resolveConfiguredLlmRuntime: () => adapterOf("openai") };
});

import { installSuppliedRepositoryAction } from "../supplied-install-actions";
import { madeUpLlmProviderCatalog, recordLlmProviderDeclarations } from "./helpers/activated-llm-provider-declarations";
import { installThroughRoute } from "./upload-route-harness";

const accessTarget = { level: "organization", id: "org-1" };
const installUpload = () => installThroughRoute({ zipBase64: Buffer.from("zip").toString("base64"), accessTarget });
const installRepository = () => installSuppliedRepositoryAction({ repoUrl: "https://github.com/example/thing", ref: "main", pin: { resolvedSha: SHA, contentDigest: DIGEST }, accessTarget });

const needs = (...llmRequirements: unknown[]) =>
  void (state.packageJson = JSON.stringify({ name: AGENT, version: "1.1.0", cinatra: { kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [], llmRequirements } }));

let forget = () => {};
beforeAll(() => {
  forget = recordLlmProviderDeclarations(madeUpLlmProviderCatalog());
});
afterAll(() => forget());
beforeEach(() => {
  state.configured = new Set(["openai"]);
  state.looks = [];
});

const MISSING = {
  ok: true,
  llmProviderNotices: { settingsHref: "/configuration/llm", notices: [{ state: "capability-missing", capability: "media_input", sentence: expect.stringContaining(`${AGENT} cannot start`) }] },
};

describe("the answer about the LLM providers of an agent", () => {
  it("is in the answer of an upload", async () => {
    needs({ capabilityRequired: "media_input" });
    const result = await installUpload();
    expect(result).toMatchObject(MISSING);
    expect(JSON.stringify((result as { warnings?: string[] }).warnings ?? [])).not.toContain("LLM provider");
  });

  it("is in the answer of an installation from a repository", async () => {
    needs({ capabilityRequired: "media_input" });
    const result = await installRepository();
    expect(result).toMatchObject(MISSING);
    expect(JSON.stringify((result as { warnings?: string[] }).warnings ?? [])).not.toContain("LLM provider");
  });

  it("is read after the lock of the install is released", async () => {
    needs({ preferredProvider: "gemini" });
    await installUpload();
    await installRepository();
    expect(new Set(state.looks)).toEqual(new Set(["after the lock"]));
  });

  // red-first-pin: is absent from both when the provider is configured
  it("is absent from both when the provider is configured", async () => {
    needs({ preferredProvider: "openai" });
    for (const result of [await installUpload(), await installRepository()]) {
      expect(result).toMatchObject({ ok: true });
      expect(result).not.toHaveProperty("llmProviderNotices");
    }
  });
});
