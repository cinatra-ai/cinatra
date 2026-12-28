import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ActorContext } from "@/lib/authz/actor-context";
import {
  madeUpLlmProviderDeclaration,
  recordLlmProviderDeclarations,
} from "../../../../packages/agents/src/__tests__/helpers/activated-llm-provider-declarations";

const writeDefaultLlmProviderToDatabase = vi.fn();
const logAuditEventStrict = vi.fn();

vi.mock("@/lib/database", () => ({
  writeDefaultLlmProviderToDatabase: (p: unknown) => writeDefaultLlmProviderToDatabase(p),
}));
vi.mock("@/lib/authz/audit", async () => {
  const actual = await vi.importActual<typeof import("@/lib/authz/audit")>("@/lib/authz/audit");
  return { ...actual, logAuditEventStrict: (i: unknown) => logAuditEventStrict(i) };
});

import {
  updateDefaultLlmProvider,
  updateDefaultLlmProviderAtBoot,
  DefaultLlmProviderAuthzError,
  DefaultLlmProviderAuditError,
} from "../default-llm-provider-mutation";

function platformAdmin(): ActorContext {
  return {
    principalType: "HumanUser",
    principalId: "admin-1",
    organizationId: "org-1",
    platformRole: "platform_admin",
    orgRole: "member",
    authSource: "ui",
    policyVersion: "v2",
  };
}
function orgAdmin(): ActorContext {
  return {
    principalType: "HumanUser",
    principalId: "user-2",
    organizationId: "org-1",
    platformRole: "member",
    orgRole: "org_admin",
    authSource: "ui",
    policyVersion: "v2",
  };
}

let deactivateConnectors = () => {};

describe("updateDefaultLlmProvider", () => {
  beforeEach(() => {
    deactivateConnectors = recordLlmProviderDeclarations(
      (["openai", "anthropic", "gemini"] as const).map((provider) => ({
        packageName: `@example/made-up-${provider}-connector`,
        declaration: madeUpLlmProviderDeclaration(provider, { defaultCapable: true }),
      })),
    );
    logAuditEventStrict.mockResolvedValue({ id: "audit-1" });
  });
  afterEach(() => {
    deactivateConnectors();
    vi.clearAllMocks();
  });

  it("rejects an undefined actor (fail-closed) and does not write", async () => {
    await expect(
      updateDefaultLlmProvider({ actor: undefined, provider: "openai" }),
    ).rejects.toBeInstanceOf(DefaultLlmProviderAuthzError);
    expect(writeDefaultLlmProviderToDatabase).not.toHaveBeenCalled();
  });

  it("rejects org_admin (settings.update is not enough) and does not write", async () => {
    await expect(
      updateDefaultLlmProvider({ actor: orgAdmin(), provider: "openai" }),
    ).rejects.toBeInstanceOf(DefaultLlmProviderAuthzError);
    expect(writeDefaultLlmProviderToDatabase).not.toHaveBeenCalled();
    expect(logAuditEventStrict).not.toHaveBeenCalled();
  });

  it("platform admin: audits BEFORE writing", async () => {
    const order: string[] = [];
    logAuditEventStrict.mockImplementation(async () => {
      order.push("audit");
      return { id: "a" };
    });
    writeDefaultLlmProviderToDatabase.mockImplementation(() => order.push("write"));
    await updateDefaultLlmProvider({ actor: platformAdmin(), provider: "gemini" });
    expect(order).toEqual(["audit", "write"]);
    expect(logAuditEventStrict).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "settings.default_llm_provider.update",
        resourceType: "administration",
        resourceId: "llm_default_provider",
        decision: "allowed",
        metadata: expect.objectContaining({ provider: "gemini" }),
      }),
    );
  });

  it("does NOT write if the audit insert throws", async () => {
    logAuditEventStrict.mockRejectedValueOnce(new Error("db down"));
    await expect(
      updateDefaultLlmProvider({ actor: platformAdmin(), provider: "openai" }),
    ).rejects.toBeInstanceOf(DefaultLlmProviderAuditError);
    expect(writeDefaultLlmProviderToDatabase).not.toHaveBeenCalled();
  });

  const notActive = "The provider was not changed: its connector is not installed or active.";

  // red-first-expect: promise resolved "undefined" instead of rejecting
  it("refuses a provider whose connector is not active, without an audit row and without a write", async () => {
    deactivateConnectors();
    await expect(updateDefaultLlmProvider({ actor: platformAdmin(), provider: "gemini" })).rejects.toThrow(notActive);
    expect(logAuditEventStrict).not.toHaveBeenCalled();
    expect(writeDefaultLlmProviderToDatabase).not.toHaveBeenCalled();
  });

  it("does not write when the connector stops while the audit row is written", async () => {
    logAuditEventStrict.mockImplementation(async () => deactivateConnectors());
    await expect(updateDefaultLlmProvider({ actor: platformAdmin(), provider: "gemini" })).rejects.toThrow(notActive);
    expect(writeDefaultLlmProviderToDatabase).not.toHaveBeenCalled();
  });

  // The provisioning command runs in a process of its own, without active connectors.
  // red-first-pin: the boot arm writes its default without an active connector
  it("the boot arm writes its default without an active connector", async () => {
    deactivateConnectors();
    await updateDefaultLlmProviderAtBoot({ provider: "openai" });
    expect(writeDefaultLlmProviderToDatabase).toHaveBeenCalledExactlyOnceWith("openai");
  });
});
