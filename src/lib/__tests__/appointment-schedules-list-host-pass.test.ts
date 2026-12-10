/**
 * The host's MCP registration pass serves `appointment_schedules_list`
 * (cinatra#5291).
 *
 * The real pass (`registerAllCapabilities` of `@/lib/mcp-server`) runs into the
 * real runtime server, as the product builds the server for an agent run. The
 * tool is registered once, owned by the host, and in the plan's servable set.
 * Only the outer edges of the extension boot are stubbed, as in the tool-name
 * border test.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

describe("the host's registration pass serves appointment_schedules_list", () => {
  it("registers it once, as the host's own tool, and serves it", async () => {
    const { registerAllCapabilities } = await import("@/lib/mcp-server");
    const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
    const { plannedServableNames, HOST_PRIMITIVE_OWNER_PACKAGE } = await import(
      "@cinatra-ai/mcp-server/capability-plan"
    );
    let plan: import("@cinatra-ai/mcp-server/capability-plan").CapabilityPlan | undefined;
    await createMcpRuntimeServer({
      name: "cinatra-mcp-server",
      version: "0.2.0",
      registerCapabilities: registerAllCapabilities,
      onCapabilityPlan: (p) => {
        plan = p;
      },
    });
    expect(plan, "the runtime server hands over its capability plan").toBeDefined();
    const entries = plan!.entries.filter((e) => e.registeredName === "appointment_schedules_list");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.ownerPackage).toBe(HOST_PRIMITIVE_OWNER_PACKAGE);
    expect(plannedServableNames(plan!)).toContain("appointment_schedules_list");
    // Registered from the connector inventory module, right after its read, so
    // it keeps that read's place in the pre-connector block.
    const order = plan!.entries.map((e) => e.registeredName);
    expect(order.indexOf("appointment_schedules_list")).toBe(order.indexOf("connector_inventory_list") + 1);
  });
});
