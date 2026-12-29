// Unit test for the IoC reader facet `listActive` on the connector handler.
// Lives in the UNIT suite (no DB) — the connector catalog is mocked to a
// fixture so the assertion is purely about the intersection logic.
//
// Contract: the connector catalog carries no per-owner visibility, so the
// active-gate `manifests` (run through the shared owner-scope helper) are the
// sole authority for which descriptors this actor may discover. A descriptor
// surfaces only when its `packageId` is BOTH lifecycle-live AND owner-visible.
// The connector's config-declared access tier is NOT enforced here
// (connector-policy owns the read/use/manage gate downstream).

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

vi.mock("@cinatra-ai/connectors-catalog", () => ({
  listConnectorDescriptors: vi.fn(),
}));

import { createConnectorExtensionHandler } from "../connector-handler";
import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog";

const actor = { userId: "u1", actorType: "human", source: "ui" } as never;

function descriptor(packageId: string) {
  return {
    packageId,
    slug: packageId.split("/")[1] ?? packageId,
    displayName: packageId,
    mcpPrimitivePrefixes: [],
    setupSubroute: "setup",
  };
}

// Minimal ActiveExtensionManifest factory. `ownerLevel: "platform"` is
// deployment-wide (visible to every actor); `user`/`organization` rows gate.
function manifest(
  packageName: string,
  over: Partial<{ ownerLevel: string; ownerId: string | null; organizationId: string | null }> = {},
) {
  return {
    id: packageName,
    packageName,
    kind: "connector",
    ownerLevel: over.ownerLevel ?? "platform",
    ownerId: over.ownerId ?? null,
    organizationId: over.organizationId ?? null,
    status: "active",
  };
}

function scope(
  over: Partial<{ userId: string | null; organizationId: string | null; teamIds: string[] }> = {},
) {
  return {
    userId: over.userId ?? "u1",
    organizationId: over.organizationId ?? null,
    teamIds: over.teamIds ?? [],
  } as never;
}

describe("connector handler listActive (IoC reader facet)", () => {
  let handler: ReturnType<typeof createConnectorExtensionHandler>;
  beforeEach(() => {
    vi.resetAllMocks();
    handler = createConnectorExtensionHandler();
  });

  it("INTERSECTS the catalog with the lifecycle-live + owner-visible manifest set by packageId", async () => {
    vi.mocked(listConnectorDescriptors).mockReturnValue([
      descriptor("@example/text-model-connector"),
      descriptor("@example/contact-source-connector"),
      descriptor("@example/mailbox-connector"),
    ] as never);
    const result = (await handler.listActive!({
      actor,
      scope: scope(),
      // gmail is NOT in the live set -> excluded
      manifests: [
        manifest("@example/text-model-connector"),
        manifest("@example/contact-source-connector"),
      ],
    })) as Array<{ packageId: string }>;
    expect(result.map((d) => d.packageId).sort()).toEqual([
      "@example/contact-source-connector",
      "@example/text-model-connector",
    ]);
  });

  it("EXCLUDES a descriptor whose only live manifest is an out-of-scope owner row", async () => {
    vi.mocked(listConnectorDescriptors).mockReturnValue([
      descriptor("@example/text-model-connector"),
      descriptor("@example/contact-source-connector"),
    ] as never);
    const result = (await handler.listActive!({
      actor,
      scope: scope({ userId: "u1" }),
      manifests: [
        // platform row -> visible
        manifest("@example/text-model-connector"),
        // user-owned by a DIFFERENT user -> NOT visible to u1, so apollo drops
        manifest("@example/contact-source-connector", { ownerLevel: "user", ownerId: "someone-else" }),
      ],
    })) as Array<{ packageId: string }>;
    expect(result.map((d) => d.packageId)).toEqual(["@example/text-model-connector"]);
  });

  it("does NOT surface a catalog descriptor that has no lifecycle-live manifest", async () => {
    vi.mocked(listConnectorDescriptors).mockReturnValue([
      descriptor("@example/text-model-connector"),
      descriptor("@example/code-host-connector"),
    ] as never);
    const result = (await handler.listActive!({
      actor,
      scope: scope(),
      manifests: [manifest("@example/text-model-connector")],
    })) as Array<{ packageId: string }>;
    expect(result.map((d) => d.packageId)).toEqual(["@example/text-model-connector"]);
  });

  it("does NOT enforce the config-declared access tier (admin-tier connectors still surface when live + owner-visible)", async () => {
    vi.mocked(listConnectorDescriptors).mockReturnValue([
      descriptor("@example/code-host-connector"),
    ] as never);
    const result = (await handler.listActive!({
      actor,
      scope: scope(),
      manifests: [manifest("@example/code-host-connector")],
    })) as Array<{ packageId: string }>;
    expect(result.map((d) => d.packageId)).toEqual(["@example/code-host-connector"]);
  });
});
