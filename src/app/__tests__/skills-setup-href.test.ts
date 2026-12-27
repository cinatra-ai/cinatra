import { expect, it, vi } from "vitest";

vi.mock("@/lib/connection-identity-seam", () => ({
  connectorPackageForKey: async (key: string) => {
    if (key === "quill") return "@sample/ink";
    if (key === "unlisted") return "@sample/missing";
    return null;
  },
}));
vi.mock("@/lib/connectors-registry.server", () => ({
  getConnectorRegistryEntryByPackageId: (id: string) =>
    id === "@sample/ink" ? { setupHref: "/connectors/sample/inkwell/setup" } : undefined,
}));

// red-first-expect: Cannot find module
it("links Skills to the setup page of the package declaring the connection key", async () => {
  const { setupHrefForConnection } = await import("../configuration/skills/setup-href-for-connection");
  expect(await setupHrefForConnection("quill")).toBe("/connectors/sample/inkwell/setup");
});

// red-first-expect: Cannot find module
it.each(["unclaimed", "unlisted"])("links Skills to the connector list for %s", async (key) => {
  const { setupHrefForConnection } = await import("../configuration/skills/setup-href-for-connection");
  expect(await setupHrefForConnection(key)).toBe("/connectors");
});
