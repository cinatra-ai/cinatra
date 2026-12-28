/**
 * cinatra#6310 — the allow-list of a run of a private test install on the MCP
 * boundary (maintainer decision of 2026-12-18): such a run may only read. On
 * its frame only a tool marked read-only in the inventory (a classification
 * with the action `read` or `list`; an extension tool only when its
 * registration is marked read-only) is served; every other tool, core's own
 * host tools included, is refused with a plain sentence unless a person
 * released the call on the publish card. So it writes nothing and starts or
 * drives no other run, trigger, project or chat. The same calls on any other
 * run, and calls without a run, are decided as before; an unreadable run
 * refuses.
 *
 * The real `enforceMcpBoundary` and the real inventory; the audit writer, the
 * extension-registry readers and the run reading are test doubles.
 */
// red-first-expect: The property "runIsProposalTestInstall" is not defined on the object.
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auditModule from "../authz/audit";
import * as augmentModule from "../authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as trustConfig from "@/lib/extension-trust-config";
import {
  TEST_INSTALL_RUN_OWN_WRITES,
  allowedInTestInstallRun,
  enforceMcpBoundary,
  readOnlyInInventory,
} from "../authz/mcp-boundary";

const REFUSED = `proposal_test_install_refused: ${trustConfig.PROPOSAL_TEST_INSTALL_REFUSED_SENTENCE}`;
const runCtx = () => ({ orgId: "org-1", userId: "user-1", runId: "run-test" });
const adminRunCtx = () => ({ ...runCtx(), userId: "admin-1", platformRole: "platform_admin" as const });

describe("the allow-list of a run of a private test install (cinatra#6310)", () => {
  let testRun: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockImplementation(((name: string) =>
      name === "crm_contact_create" || name === "crm_contact_search"
        ? { packageName: "@fixture/crm-connector" }
        : undefined) as never);
    vi.spyOn(extensionRegistryModule, "effectiveExtensionToolAccessClass").mockImplementation(((name: string) =>
      name === "crm_contact_search" ? "read" : "execute") as never);
    testRun = vi.spyOn(trustConfig, "runIsProposalTestInstall").mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Core's own host tools that write, start or drive another run, a trigger or a chat.
  const hostTools = [
    "trigger_config_set",
    "agent_run_trigger_set",
    "agent_run",
    "agent_named_start",
    "assistant_send",
    "wordpress_site_tool_write",
    // Writes to objects that are not the run's own.
    "objects_update",
    "objects_classify",
  ];

  it.each(hostTools)("refuses the host tool %s, which is not read-only in the inventory", async (tool) => {
    const classification = augmentModule.lookupPrimitiveClassification(tool);
    expect(classification).toBeDefined();
    expect(readOnlyInInventory(classification!)).toBe(false);
    for (const ctx of [runCtx, adminRunCtx]) {
      const d = await enforceMcpBoundary({ primitiveName: tool, ctx: ctx(), delegatedRestricted: false });
      expect(d).toEqual({ allowed: false, reason: REFUSED, shouldBlock: true });
    }
    expect(testRun).toHaveBeenCalledWith("run-test");
  });

  it("refuses an extension tool not marked read-only", async () => {
    const d = await enforceMcpBoundary({ primitiveName: "crm_contact_create", ctx: runCtx(), delegatedRestricted: false });
    expect(d).toEqual({ allowed: false, reason: REFUSED, shouldBlock: true });
  });

  it.each(["agent_get", "agent_list", "crm_contact_search"])("serves %s, which is read-only, without reading the run", async (tool) => {
    const d = await enforceMcpBoundary({ primitiveName: tool, ctx: adminRunCtx(), delegatedRestricted: false });
    expect(d.reason ?? "").not.toMatch(/proposal_test_install/);
    expect(testRun).not.toHaveBeenCalled();
  });

  it("serves a flow step's call of a tool declared as a read only when its registration is marked read-only", async () => {
    const step = { ctx: adminRunCtx(), delegatedRestricted: false, declaredPassthroughStep: true };
    const read = await enforceMcpBoundary({ primitiveName: "crm_contact_search", ...step });
    expect(read.allowed).toBe(true);
    const unmarked = await enforceMcpBoundary({ primitiveName: "crm_contact_create", ...step });
    expect(unmarked).toEqual({ allowed: false, reason: REFUSED, shouldBlock: true });
  });

  it.each(["objects_save", "agent_run_hitl_prompts_exclude"])(
    "serves %s, one of the run's own writes, so the run's steps and result can be seen",
    async (tool) => {
      const d = await enforceMcpBoundary({ primitiveName: tool, ctx: adminRunCtx(), delegatedRestricted: false });
      expect(d.reason ?? "").not.toMatch(/proposal_test_install/);
      expect(testRun).not.toHaveBeenCalled();
    },
  );

  it("names exactly the run's own writes", () => {
    expect([...TEST_INSTALL_RUN_OWN_WRITES].sort()).toEqual(
      ["agent_run_hitl_prompts_exclude", "artifact_materialize", "objects_save", "objects_save_many"],
    );
    expect(allowedInTestInstallRun("objects_update", augmentModule.lookupPrimitiveClassification("objects_update"))).toBe(false);
    expect(allowedInTestInstallRun("artifact_image_generate", undefined)).toBe(false);
    expect(allowedInTestInstallRun("artifact_page_capture", undefined)).toBe(false);
  });

  it("keeps the same calls in a run that is not a test install", async () => {
    testRun.mockResolvedValue(false);
    for (const tool of ["trigger_config_set", "agent_run", "crm_contact_create"]) {
      const d = await enforceMcpBoundary({ primitiveName: tool, ctx: adminRunCtx(), delegatedRestricted: false });
      expect(d.reason ?? "").not.toMatch(/proposal_test_install/);
    }
  });

  it("does not read a run for a call without one", async () => {
    const d = await enforceMcpBoundary({
      primitiveName: "trigger_config_set",
      ctx: { orgId: "org-1", userId: "user-1" },
      delegatedRestricted: false,
    });
    expect(d.reason ?? "").not.toMatch(/proposal_test_install/);
    expect(testRun).not.toHaveBeenCalled();
  });

  it("refuses when the run cannot be read (fail-closed)", async () => {
    testRun.mockRejectedValue(new Error("database unavailable"));
    const d = await enforceMcpBoundary({ primitiveName: "trigger_config_set", ctx: adminRunCtx(), delegatedRestricted: false });
    expect(d.reason).toBe(REFUSED);
  });

  it("reads the allow-list off the inventory's action", () => {
    expect(readOnlyInInventory({ resourceType: "agent", action: "read", status: "enforced" })).toBe(true);
    expect(readOnlyInInventory({ resourceType: "agent", action: "list", status: "enforced" })).toBe(true);
    for (const action of ["create", "update", "execute", "delete", "share", "install", "admin", "cancel"]) {
      expect(readOnlyInInventory({ resourceType: "agent_run", action, status: "enforced" } as never)).toBe(false);
    }
  });
});
