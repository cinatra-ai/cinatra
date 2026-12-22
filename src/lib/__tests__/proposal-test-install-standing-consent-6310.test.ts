import { describe, expect, it, vi } from "vitest";

// cinatra#6310 — a standing consent never applies to a run of the private test
// install of a proposal (maintainer decision of 2026-12-18). The consent that
// exists on main for a call to a connected site is the organization's override
// that turns the confirmation of destructive calls off for one instance
// (`disabled`), and the run surface's own default (`agent_run` is off). In a
// run of a test install neither applies: the destructive call is refused, with
// a plain sentence, before either is read. Any other run keeps both. A run that
// cannot be read refuses (fail-closed).

import { buildConnectorInstanceDestructiveHook } from "@/lib/connector-instance-destructive-hook";
import { InvokerError } from "@/lib/connector-instance-mcp-transport";
import { PROPOSAL_TEST_INSTALL_OUTWARD_REFUSED_SENTENCE } from "@/lib/extension-trust-config";

const ACTOR = {
  actor: { principalType: "HumanUser", principalId: "u1", organizationId: "org1" },
  userId: "u1",
  orgId: "org1",
  connectorInstancePin: { connectorKey: "wordpress", instanceId: "inst-1" },
} as never;

function fireInput(sourceType: string) {
  return {
    connectorKey: "wordpress",
    instanceId: "inst-1",
    serverId: "wps_default",
    toolName: "core/delete-post",
    actor: ACTOR,
    args: { id: 7 },
    derivedClass: "destructive",
    floorHit: true,
    sourceType,
    endpointUrl: "https://site.example/wp-json/wp/v2/mcp",
    inputSchema: { type: "object" },
    rawAnnotations: { destructiveHint: true },
    primitiveName: "wordpress_site_tool_call",
  } as never;
}

function hookFor(isTestRun: (runId: string) => Promise<boolean>) {
  const readPolicy = vi.fn(async () => ({ mode: "disabled" }) as never);
  const park = vi.fn(async () => ({ outcome: "parked", id: "cipc_1", expiresAt: "x", reused: false }) as never);
  const audit = vi.fn(async () => {});
  const hook = buildConnectorInstanceDestructiveHook({
    readPolicy,
    park,
    audit,
    getForensicsContext: () => ({ runId: "run-test" }),
    isProposalTestInstallRun: isTestRun,
  });
  return { hook, readPolicy, park, audit };
}

describe("a standing consent and a run of a private test install (cinatra#6310)", () => {
  it.each(["agent_run", "chat"])("refuses the destructive call on the %s surface, an org override that turns confirmation off included", async (surface) => {
    const { hook, readPolicy, park } = hookFor(async () => true);
    const refused = await hook.fire(fireInput(surface)).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(InvokerError);
    expect((refused as InvokerError).code).toBe("confirmation_unavailable");
    expect((refused as Error).message).toContain(PROPOSAL_TEST_INSTALL_OUTWARD_REFUSED_SENTENCE);
    expect(readPolicy).not.toHaveBeenCalled();
    expect(park).not.toHaveBeenCalled();
  });

  it("keeps the surface default and the org override in any other run", async () => {
    const off = hookFor(async () => false);
    await expect(off.hook.fire(fireInput("agent_run"))).resolves.toMatchObject({ action: "continue", reason: "surface_default_off" });
    const disabled = hookFor(async () => false);
    await expect(disabled.hook.fire(fireInput("chat"))).resolves.toMatchObject({ action: "continue", reason: "org_disabled" });
  });

  it("refuses when the run cannot be read", async () => {
    const { hook } = hookFor(async () => {
      throw new Error("database unavailable");
    });
    await expect(hook.fire(fireInput("agent_run"))).rejects.toBeInstanceOf(InvokerError);
  });
});
