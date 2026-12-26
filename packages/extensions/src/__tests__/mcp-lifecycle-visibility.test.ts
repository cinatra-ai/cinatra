// cinatra#4920: the lifecycle tools that do not run through the install batch
// keep the visibility decision they had, through the shared function.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@cinatra-ai/extension-types";

const seams = vi.hoisted(() => ({
  identity: vi.fn(),
  registry: {
    install: vi.fn(),
    update: vi.fn(),
    uninstall: vi.fn(),
    archive: vi.fn(),
    restore: vi.fn(),
    forceDelete: vi.fn(async () => ({ danglingReferences: [] })),
    register: vi.fn(),
    validate: vi.fn(),
    _resetForTesting: vi.fn(),
  },
}));

vi.mock("@cinatra-ai/registries", () => ({
  listExtensionPackages: vi.fn(),
  getAgentPackage: vi.fn(),
  getPublishedExtensionKind: vi.fn(async () => "skill"),
  getPublishedExtensionSummary: vi.fn(async () => ({
    kind: "skill",
    resolvedVersion: "1.0.0",
    manifest: {
      cinatra: { kind: "skill", origin: { visibility: "private", scope: "@other-vendor" } },
    },
  })),
}));
vi.mock("../index", () => ({
  extensionRegistry: seams.registry,
  assertNoLockedCanonicalRow: vi.fn(),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: seams.identity }));

import { createExtensionsPrimitiveHandlers } from "../mcp/handlers";

const actor: Actor = { actorType: "human", source: "ui", userId: "u1" };
const input = { packageName: "@other-vendor/tool", packageVersion: "1.0.0" };
const handlers = createExtensionsPrimitiveHandlers();
const calls = {
  extensions_uninstall: () => handlers.extensions_uninstall(input, actor),
  extensions_archive: () => handlers.extensions_archive(input, actor),
  extensions_restore: () => handlers.extensions_restore(input, actor),
  extensions_force_delete: () =>
    handlers.extensions_force_delete({ ...input, confirmDestructive: true }, actor),
};

beforeEach(() => vi.clearAllMocks());

describe("the lifecycle tools outside the batch keep the visibility refusal", () => {
  it.each(Object.keys(calls) as (keyof typeof calls)[])(
    "%s refuses a package private to another vendor",
    async (tool) => {
      seams.identity.mockReturnValue({ vendorState: "approved", vendorScope: "@example-org" });
      const refusal = await calls[tool]().then(
        () => undefined,
        (err: Error & { code?: string }) => ({ code: err.code, message: err.message }),
      );
      expect(refusal).toEqual({
        code: "PACKAGE_NOT_VISIBLE",
        message: "Package @other-vendor/tool is private and not accessible from this instance.",
      });
      for (const [op, spy] of Object.entries(seams.registry)) {
        expect(spy, op).not.toHaveBeenCalled();
      }
    },
  );

  // red-first-pin: the package's own vendor may act on it
  it("the package's own vendor may act on it", async () => {
    seams.identity.mockReturnValue({ vendorState: "approved", vendorScope: "@other-vendor" });
    await calls.extensions_uninstall();
    expect(seams.registry.uninstall).toHaveBeenCalledTimes(1);
  });
});
