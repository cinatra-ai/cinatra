/**
 * cinatra#6310 — a run of the private test install of an agent proposal writes
 * nothing outside without a person's release (maintainer decision of
 * 2026-12-18): a test on real data sends or publishes nothing without a click.
 *
 * On such a run's frame, a call that may write to an outside system (an
 * extension's tool that is not marked read-only, a connector-instance tool that
 * is not a read) is refused with a plain sentence, unless it is the guarded
 * outward run action a person released on the publish card. The same calls on
 * any other run, read-only calls, and calls without a run are decided as
 * before. A run that cannot be read refuses (fail-closed).
 *
 * The real `enforceMcpBoundary`; the audit writer, the extension-registry
 * readers and the run reading are test doubles, restored after each case.
 */
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auditModule from "../authz/audit";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as trustConfig from "@/lib/extension-trust-config";
import { enforceMcpBoundary, mayWriteOutside, startsAnotherRunOrChat } from "../authz/mcp-boundary";

const CODE = "proposal_test_install_outward_refused";
const runCtx = () => ({ orgId: "org-1", userId: "user-1", runId: "run-test" });
const adminRunCtx = () => ({ ...runCtx(), userId: "admin-1", platformRole: "platform_admin" as const });

describe("outward calls in a run of a private test install (cinatra#6310)", () => {
  let testRun: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockImplementation(((name: string) =>
      name === "crm_contact_create" || name === "crm_contact_search"
        ? { packageName: "@fixture/crm-connector" }
        : undefined) as never);
    vi.spyOn(extensionRegistryModule, "effectiveExtensionToolAccessClass")
      .mockImplementation(((name: string) => (name === "crm_contact_search" ? "read" : "execute")) as never);
    testRun = vi.spyOn(trustConfig, "runIsProposalTestInstall").mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["a member", runCtx],
    ["a platform administrator", adminRunCtx],
  ] as const)("refuses an extension tool that may write outside, for %s, with a plain sentence", async (_l, ctx) => {
    const d = await enforceMcpBoundary({ primitiveName: "crm_contact_create", ctx: ctx(), delegatedRestricted: false });
    expect(d.allowed).toBe(false);
    expect(d.shouldBlock).toBe(true);
    expect(d.reason).toBe(`${CODE}: ${trustConfig.PROPOSAL_TEST_INSTALL_OUTWARD_REFUSED_SENTENCE}`);
    expect(d.reason).toMatch(/installed only for a test/);
    expect(testRun).toHaveBeenCalledWith("run-test");
  });

  it("refuses a connector-instance tool that is not a read", async () => {
    const d = await enforceMcpBoundary({ primitiveName: "wordpress_site_tool_write", ctx: runCtx(), delegatedRestricted: false });
    expect(d).toMatchObject({ allowed: false, shouldBlock: true });
    expect(d.reason?.startsWith(CODE)).toBe(true);
  });

  it("keeps a read-only extension tool", async () => {
    const d = await enforceMcpBoundary({ primitiveName: "crm_contact_search", ctx: runCtx(), delegatedRestricted: false });
    expect(d.reason ?? "").not.toMatch(CODE);
    // A read-only tool is never checked against the run.
    expect(testRun).not.toHaveBeenCalled();
  });

  it("keeps the same calls in a run that is not a test install", async () => {
    testRun.mockResolvedValue(false);
    const d = await enforceMcpBoundary({ primitiveName: "crm_contact_create", ctx: runCtx(), delegatedRestricted: false });
    expect(d.reason ?? "").not.toMatch(CODE);
  });

  it("does not read a run for a call without one", async () => {
    const d = await enforceMcpBoundary({
      primitiveName: "crm_contact_create",
      ctx: { orgId: "org-1", userId: "user-1" },
      delegatedRestricted: false,
    });
    expect(d.reason ?? "").not.toMatch(CODE);
    expect(testRun).not.toHaveBeenCalled();
  });

  it("refuses when the run cannot be read (fail-closed)", async () => {
    testRun.mockRejectedValue(new Error("database unavailable"));
    const d = await enforceMcpBoundary({ primitiveName: "crm_contact_create", ctx: runCtx(), delegatedRestricted: false });
    expect(d.reason?.startsWith(CODE)).toBe(true);
  });

  // agent_run_resume is refused on every run frame already (the outward-effect set, never admitted there).
  it.each(["agent_run", "agent_named_start", "assistant_send"])(
    "refuses %s, which starts or continues another agent's run or a chat, with a plain sentence",
    async (tool) => {
      const d = await enforceMcpBoundary({ primitiveName: tool, ctx: adminRunCtx(), delegatedRestricted: false });
      expect(d).toMatchObject({ allowed: false, shouldBlock: true });
      expect(d.reason).toBe(`proposal_test_install_other_run_refused: ${trustConfig.PROPOSAL_TEST_INSTALL_OTHER_RUN_REFUSED_SENTENCE}`);
    },
  );

  it("keeps agent_run in a run that is not a test install", async () => {
    testRun.mockResolvedValue(false);
    const d = await enforceMcpBoundary({ primitiveName: "agent_run", ctx: adminRunCtx(), delegatedRestricted: false });
    expect(d.reason ?? "").not.toMatch(/proposal_test_install/);
  });

  it("names the calls that start or continue another run or a chat", () => {
    expect(startsAnotherRunOrChat("agent_run", { resourceType: "agent_run", action: "create", status: "enforced" })).toBe(true);
    expect(startsAnotherRunOrChat("assistant_send", { resourceType: "platform", action: "execute", status: "enforced" })).toBe(true);
    expect(startsAnotherRunOrChat("agent_run_get", { resourceType: "agent_run", action: "read", status: "enforced" })).toBe(false);
  });

  it("reads which calls may write outside from the markings", () => {
    expect(mayWriteOutside({ resourceType: "platform", action: "execute", status: "enforced" }, true)).toBe(true);
    expect(mayWriteOutside({ resourceType: "platform", action: "read", status: "enforced" }, true)).toBe(false);
    expect(mayWriteOutside({ resourceType: "connector_instance", action: "execute", status: "enforced" }, false)).toBe(true);
    expect(mayWriteOutside({ resourceType: "connector_instance", action: "list", status: "enforced" }, false)).toBe(false);
    // Core's own tools act inside the instance (its outward ones are the outward-effect set).
    expect(mayWriteOutside({ resourceType: "artifact", action: "create", status: "enforced" }, false)).toBe(false);
  });
});
