/**
 * Tools whose registration declares that they act outward, on an agent run's
 * frame (cinatra#3745).
 *
 * A tool whose registration declares that it acts outward on a person's behalf
 * reaches the boundary with `declaresOutward: true`. On an agent run's frame (a
 * frame that carries a run id) the boundary holds such a tool: it answers with
 * the named reason `outward_effect_requires_recorded_decision`. A call without
 * the declaration, and a call on a frame without a run id, keep the decision of
 * the boundary's other rules. The declaration alone decides: the boundary holds
 * no list of tool names (cinatra#6473).
 *
 * These cases drive the real `enforceMcpBoundary` and the real predicate. Only
 * the audit writer, the classification reader and the extension-registry reader
 * are test doubles; every double is restored after each case.
 */
import "server-only";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6310: these runs are not the private test install of a proposal.
vi.mock("@/lib/extension-trust-config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runIsProposalTestInstall: async () => false,
}));


import * as auditModule from "../audit";
import * as augmentModule from "../inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as boundary from "../mcp-boundary";

const { enforceMcpBoundary, needsRecordedDecision } = boundary;

const REASON = "outward_effect_requires_recorded_decision";

// An invented tool name.
const DECLARED_TOOL = "example_outward_tool";

// A classification for the names the host inventory does not list, so every
// name of these cases reaches the rule under test.
const FIXTURE_CLASSIFICATION = { resourceType: "agent_run", action: "execute", status: "enforced" } as const;

const runMemberCtx = () => ({ orgId: "org-1", userId: "user-1", runId: "run-1" });
const runAdminCtx = () => ({
  orgId: "org-1",
  userId: "admin-1",
  platformRole: "platform_admin" as const,
  runId: "run-1",
});
const personMemberCtx = () => ({ orgId: "org-1", userId: "user-1" });

describe("a tool whose registration declares that it acts outward, on an agent run's frame", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  let classificationSpy: ReturnType<typeof vi.spyOn>;
  let extensionSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    const realLookup = augmentModule.lookupPrimitiveClassification;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    classificationSpy = vi
      .spyOn(augmentModule, "lookupPrimitiveClassification")
      .mockImplementation((name: string) => realLookup(name) ?? { ...FIXTURE_CLASSIFICATION });
    extensionSpy = vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    auditSpy.mockRestore();
    classificationSpy.mockRestore();
    extensionSpy.mockRestore();
    vi.restoreAllMocks();
  });

  describe("is held", () => {
    it("answers a declared tool with the named reason for an organisation member's run", async () => {
      const d = await enforceMcpBoundary({
        primitiveName: DECLARED_TOOL,
        ctx: runMemberCtx(),
        delegatedRestricted: false,
        declaresOutward: true,
      });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: DECLARED_TOOL,
          decision: "denied",
          runId: "run-1",
          metadata: expect.objectContaining({ reason: REASON }),
        }),
      );
    });

    it("answers a declared tool with the named reason for a platform administrator's run", async () => {
      const d = await enforceMcpBoundary({
        primitiveName: DECLARED_TOOL,
        ctx: runAdminCtx(),
        delegatedRestricted: false,
        declaresOutward: true,
      });
      expect(d).toEqual({ allowed: false, reason: REASON, shouldBlock: true });
      expect(auditSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ via: "platform_admin" }) }),
      );
    });

    it("holds a declared tool on a run's frame in the predicate", () => {
      expect(needsRecordedDecision(runMemberCtx(), true)).toBe(true);
    });
  });

  describe("keeps the decision of the boundary's other rules without the declaration or without a run", () => {
    it.each([
      ["without the field", {}],
      ["with the field false", { declaresOutward: false }],
    ] as const)("decides a tool %s on a run's frame by the other rules", async (_label, flag) => {
      const d = await enforceMcpBoundary({
        primitiveName: DECLARED_TOOL,
        ctx: runMemberCtx(),
        delegatedRestricted: false,
        ...flag,
      });
      expect(d).toEqual({ allowed: true });
      expect(auditSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ reason: REASON }) }),
      );
    });

    it.each([
      ["a person's own frame without a run", false],
      ["the delegated-chat perimeter without a run", true],
    ] as const)("decides a declared tool on %s as it decides the tool without the declaration", async (_label, delegatedRestricted) => {
      const without = await enforceMcpBoundary({
        primitiveName: DECLARED_TOOL,
        ctx: personMemberCtx(),
        delegatedRestricted,
      });
      const declared = await enforceMcpBoundary({
        primitiveName: DECLARED_TOOL,
        ctx: personMemberCtx(),
        delegatedRestricted,
        declaresOutward: true,
      });
      expect(declared).toEqual(without);
    });

    it("answers the predicate with no for a tool without a declaration, and for a call without a run", () => {
      expect(needsRecordedDecision(runMemberCtx(), false)).toBe(false);
      expect(needsRecordedDecision(personMemberCtx(), false)).toBe(false);
      expect(needsRecordedDecision(undefined, false)).toBe(false);
      expect(needsRecordedDecision(personMemberCtx(), true)).toBe(false);
      expect(needsRecordedDecision(undefined, true)).toBe(false);
    });
  });
});
