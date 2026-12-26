// cinatra#658 / cinatra#4853 — the host binds its external-MCP write actions
// (createServer / deleteServer) to the package the generated manifest shows
// declaring BOTH ids in its configSchema. Core names no extension: this proves
// the discovery on a made-up manifest, so it needs no real extension installed.
//
// The discovery itself is unchanged; these two cases pass before and with the change.
// red-first-pin: binds both write actions to the package whose configSchema names both ids
// red-first-pin: binds nothing to a package that names only one write id, or has no configSchema

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/generated/extensions.server", () => ({
  STATIC_EXTENSION_MANIFEST: {
    "@example-vendor/both-writes-connector": {
      uiSurface: "schema-config",
      configSchema: {
        fields: [
          { kind: "record-list", label: "Rows", listActionId: "listRows", deleteActionId: "deleteServer" },
          { kind: "named-action", label: "Add", actionId: "createServer" },
        ],
      },
    },
    "@example-vendor/create-only-connector": {
      uiSurface: "schema-config",
      configSchema: { fields: [{ kind: "named-action", label: "Add", actionId: "createServer" }] },
    },
    "@example-vendor/no-schema-connector": { uiSurface: "bundled-react", configSchema: null },
  },
}));

const { registerMcpServerWriteActions } = await import("@/lib/mcp-server-write-actions");
const { resolveExtensionUiAction, __resetExtensionUiRegistry } = await import(
  "@/lib/extension-ui-registry"
);

beforeEach(() => __resetExtensionUiRegistry());
afterEach(() => __resetExtensionUiRegistry());

describe("registerMcpServerWriteActions discovers its package from the manifest", () => {
  it("binds both write actions to the package whose configSchema names both ids", () => {
    registerMcpServerWriteActions();
    expect(resolveExtensionUiAction("@example-vendor/both-writes-connector", "createServer")).toBeTruthy();
    expect(resolveExtensionUiAction("@example-vendor/both-writes-connector", "deleteServer")).toBeTruthy();
  });

  it("binds nothing to a package that names only one write id, or has no configSchema", () => {
    registerMcpServerWriteActions();
    for (const pkg of ["@example-vendor/create-only-connector", "@example-vendor/no-schema-connector"]) {
      expect(resolveExtensionUiAction(pkg, "createServer")).toBeFalsy();
      expect(resolveExtensionUiAction(pkg, "deleteServer")).toBeFalsy();
    }
  });
});
