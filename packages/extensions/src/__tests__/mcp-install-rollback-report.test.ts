// cinatra#4920: the extensions_install tool turns two install errors into
// structured results. When the batch names packages whose rollback failed
// (`rollbackIncomplete` on the error), both results carry that list.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createExtensionsPrimitiveHandlers } from "../mcp/handlers";
import type { Actor } from "@cinatra-ai/extension-types";

vi.mock("@cinatra-ai/registries", () => ({
  listAgentPackages: vi.fn(),
  listExtensionPackages: vi.fn(),
  getAgentPackage: vi.fn(),
  getPublishedExtensionSummary: vi.fn(async () => ({
    kind: "agent",
    resolvedVersion: "1.0.0",
    manifest: { cinatra: { kind: "agent" } },
  })),
  getPublishedExtensionKind: vi.fn(async () => "agent"),
}));

vi.mock("../index", () => ({
  extensionRegistry: {
    install: vi.fn(),
    update: vi.fn(),
    uninstall: vi.fn(),
    register: vi.fn(),
    validate: vi.fn(),
    _resetForTesting: vi.fn(),
  },
  assertNoLockedCanonicalRow: vi.fn().mockResolvedValue(undefined),
}));

const installBatchMock = vi.fn();
vi.mock("@/lib/extension-install-batch", () => ({
  installExtensionWithDependencies: (...a: unknown[]) =>
    (installBatchMock as (...x: unknown[]) => unknown)(...a),
}));

const actor: Actor = { actorType: "model", userId: "user-1", source: "agent" };
const input = { packageName: "@example-org/root", packageVersion: "1.0.0" };

beforeEach(() => {
  installBatchMock.mockReset();
});

describe("cinatra#4920: extensions_install results name the packages whose rollback failed", () => {
  it("the requiresRebuild result carries rollbackIncomplete", async () => {
    installBatchMock.mockRejectedValueOnce(
      Object.assign(new Error("requires a host rebuild"), {
        code: "REQUIRES_REBUILD",
        rollbackIncomplete: ["@example-org/dep-a"],
      }),
    );
    const result = await createExtensionsPrimitiveHandlers().extensions_install(input, actor);
    expect(result).toMatchObject({
      success: false,
      requiresRebuild: true,
      rollbackIncomplete: ["@example-org/dep-a"],
    });
    expect((result as { message: string }).message).toContain("@example-org/dep-a");
  });

  it("the contractViolation result carries rollbackIncomplete", async () => {
    installBatchMock.mockRejectedValueOnce(
      Object.assign(new Error("fails the metadata contract"), {
        code: "AGENT_PACKAGE_CONTRACT_VIOLATION",
        packageName: "@example-org/dep-b",
        missingFields: ["cinatra.riskLevel"],
        rollbackIncomplete: ["@example-org/dep-a"],
      }),
    );
    const result = await createExtensionsPrimitiveHandlers().extensions_install(input, actor);
    expect(result).toMatchObject({
      success: false,
      contractViolation: true,
      packageName: "@example-org/dep-b",
      missingFields: ["cinatra.riskLevel"],
      rollbackIncomplete: ["@example-org/dep-a"],
    });
    expect((result as { message: string }).message).toContain("@example-org/dep-a");
  });

  // red-first-pin: a result whose rollback finished carries no list
  it("a result whose rollback finished carries no list", async () => {
    installBatchMock.mockRejectedValueOnce(
      Object.assign(new Error("requires a host rebuild"), { code: "REQUIRES_REBUILD" }),
    );
    const result = await createExtensionsPrimitiveHandlers().extensions_install(input, actor);
    expect(result).toMatchObject({ success: false, requiresRebuild: true });
    expect("rollbackIncomplete" in (result as object)).toBe(false);
  });
});
