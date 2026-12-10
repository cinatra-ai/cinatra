/**
 * The host's MCP registration pass serves `appointment_schedules_list`
 * (cinatra#5291) and `email_sender_identities_list` (cinatra#5649).
 *
 * The real pass (`registerAllCapabilities` of `@/lib/mcp-server`) runs into the
 * real runtime server, as the product builds the server for an agent run. Each
 * tool is registered once, owned by the host, and in the plan's servable set.
 * Only the outer edges of the extension boot are stubbed, as in the tool-name
 * border test. The pass is built once for the file: it is the slow part.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

// The cold pass imports every capability module; under the full parallel suite
// it has taken over 30 s, so each case has the bound the other full-pass tests
// use (made-up-extension-border-proof.test.ts).
const PASS_TIMEOUT_MS = 120_000;

type CapabilityPlan = import("@cinatra-ai/mcp-server/capability-plan").CapabilityPlan;

let built: Promise<CapabilityPlan | undefined> | undefined;
function buildHostPlan(): Promise<CapabilityPlan | undefined> {
  built ??= (async () => {
    const { registerAllCapabilities } = await import("@/lib/mcp-server");
    const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
    let plan: CapabilityPlan | undefined;
    await createMcpRuntimeServer({
      name: "cinatra-mcp-server",
      version: "0.2.0",
      registerCapabilities: registerAllCapabilities,
      onCapabilityPlan: (p) => {
        plan = p;
      },
    });
    return plan;
  })();
  return built;
}

async function expectServedOnceByHost(plan: CapabilityPlan | undefined, name: string) {
  const { plannedServableNames, HOST_PRIMITIVE_OWNER_PACKAGE } = await import(
    "@cinatra-ai/mcp-server/capability-plan"
  );
  expect(plan, "the runtime server hands over its capability plan").toBeDefined();
  const entries = plan!.entries.filter((e) => e.registeredName === name);
  expect(entries).toHaveLength(1);
  expect(entries[0]!.ownerPackage).toBe(HOST_PRIMITIVE_OWNER_PACKAGE);
  expect(plannedServableNames(plan!)).toContain(name);
}

describe("the host's registration pass serves appointment_schedules_list", () => {
  it("registers it once, as the host's own tool, and serves it", async () => {
    const plan = await buildHostPlan();
    await expectServedOnceByHost(plan, "appointment_schedules_list");
    // Registered from the connector inventory module, right after its read, so
    // it keeps that read's place in the pre-connector block.
    const order = plan!.entries.map((e) => e.registeredName);
    expect(order.indexOf("appointment_schedules_list")).toBe(order.indexOf("connector_inventory_list") + 1);
  }, PASS_TIMEOUT_MS);
});

describe("the host's registration pass serves email_sender_identities_list", () => {
  it("registers it once, as the host's own tool, and serves it", async () => {
    // red-first-expect: expected [] to have a length of 1 but got +0
    const plan = await buildHostPlan();
    await expectServedOnceByHost(plan, "email_sender_identities_list");
    // Registered from the connector inventory module, right after the booking
    // pages read, so it keeps the host reads' place in the pre-connector block.
    const order = plan!.entries.map((e) => e.registeredName);
    expect(order.indexOf("email_sender_identities_list")).toBe(order.indexOf("appointment_schedules_list") + 1);
  }, PASS_TIMEOUT_MS);
});
