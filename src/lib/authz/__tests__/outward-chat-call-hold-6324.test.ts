/**
 * The chat hold of an outward tool call (cinatra#6324).
 *
 * In a delegated chat request (the transport's verified chat delegation), a
 * call of a tool whose registration declares an outward effect is parked in the
 * pending-call record and answered with the pending-confirmation text; the tool
 * does not run. The resume executor's one confirmed call is let through by the
 * single-use release. A tool without the declaration, and every other surface,
 * keep the decision of the boundary's other rules. A call that cannot be parked
 * does not run.
 *
 * These cases drive the real `enforceMcpBoundary` and the real release. The
 * audit writer, the classification reader, the extension-registry reader and the
 * park are test doubles.
 */
import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const park = vi.hoisted(() => ({
  fn: vi.fn(),
}));
vi.mock("@/lib/connector-instance-pending-call-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  parkPendingToolCall: (...args: unknown[]) => park.fn(...args),
}));

import * as auditModule from "../audit";
import * as augmentModule from "../inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import * as boundary from "../mcp-boundary";
import {
  computeOutwardTargetFingerprint,
  computeOutwardToolFingerprint,
  runWithOutwardHoldRelease,
} from "@/lib/connector-instance-pending-call-store";
import { readDeclaredOutward } from "@cinatra-ai/mcp-server/capability-plan";
import { PENDING_CONFIRMATION_MESSAGE_PREFIX } from "@/lib/connector-instance-mcp-transport";

const { enforceMcpBoundary, isHeldOutwardChatCall } = boundary;

// An invented tool name: the hold reads the declaration, never a name.
const TOOL = "example_outward_send";
const FIXTURE_CLASSIFICATION = { resourceType: "agent_run", action: "execute", status: "enforced" } as const;
const OWNER = { kind: "extension", packageName: "@example/mail", version: "1.0.0", name: TOOL };
// The planned declaration a tool with `outward: {}` carries; built per test.
let OUTWARD: ReturnType<typeof readDeclaredOutward>;
const ARGS = { to: "a@example.com", body: "hi" };
const PARKED_ID = `cipc_${"a".repeat(32)}`;
const UNCLASSIFIED = "example_unclassified_tool";

const chatCtx = () => ({
  orgId: "org-1",
  userId: "user-1",
  platformRole: "member" as const,
  delegatedRestricted: true,
  delegatedActor: { delegation: "chat" },
});

function call(overrides: Record<string, unknown> = {}) {
  return enforceMcpBoundary({
    primitiveName: TOOL,
    ctx: chatCtx(),
    delegatedRestricted: true,
    declaresOutward: true,
    toolArguments: ARGS,
    outwardDeclaration: OUTWARD,
    heldCallOwner: OWNER,
    registrationGeneration: 7,
    ...overrides,
  } as Parameters<typeof enforceMcpBoundary>[0]);
}

/** The release the executor opens for the parked call: bound to the park's
 * owner and declaration and to the registration generation it read. */
function release(overrides: Record<string, unknown> = {}) {
  return {
    pendingCallId: PARKED_ID,
    toolName: TOOL,
    args: ARGS,
    toolFingerprint: computeOutwardToolFingerprint({ name: TOOL, declaredOutward: OUTWARD }),
    targetFingerprint: computeOutwardTargetFingerprint(OWNER),
    generation: 7,
    ...overrides,
  };
}

describe("the chat hold of an outward tool call", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    OUTWARD = readDeclaredOutward({ outward: {} });
    park.fn.mockReset();
    park.fn.mockResolvedValue({ outcome: "parked", id: PARKED_ID, expiresAt: "2026-12-19T12:15:00.000Z", reused: false });
    const realLookup = augmentModule.lookupPrimitiveClassification;
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    vi.spyOn(augmentModule, "lookupPrimitiveClassification").mockImplementation((name: string) =>
      name === UNCLASSIFIED ? undefined : realLookup(name) ?? { ...FIXTURE_CLASSIFICATION },
    );
    vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function admittedByTheOtherRules(): Promise<boolean> {
    const d = await enforceMcpBoundary({
      primitiveName: TOOL,
      ctx: chatCtx(),
      delegatedRestricted: true,
    });
    return d.allowed || !d.shouldBlock;
  }

  it("parks the call and answers with the pending-confirmation text; the tool does not run", async () => {
    expect(await admittedByTheOtherRules()).toBe(true);
    const d = await call();
    expect(d.allowed).toBe(false);
    expect(d).toMatchObject({ reason: "pending_confirmation", shouldBlock: true });
    // The same prefix a held connector call answers with (the chat's existing
    // pending-confirmation trigger), reused, not re-spelled.
    expect((d as { message?: string }).message?.startsWith(`${PENDING_CONFIRMATION_MESSAGE_PREFIX} `)).toBe(true);
    expect((d as { message?: string }).message).toContain(`pending call ${PARKED_ID}`);
    expect(park.fn).toHaveBeenCalledTimes(1);
    expect(park.fn.mock.calls[0]![0]).toEqual({
      toolName: TOOL,
      args: ARGS,
      owner: OWNER,
      declaredOutward: OUTWARD,
      surface: "chat",
      userId: "user-1",
      orgId: "org-1",
    });
    expect(auditSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: TOOL,
        decision: "denied",
        metadata: expect.objectContaining({ reason: "pending_confirmation", pendingCallId: PARKED_ID }),
      }),
    );
  });

  // A call that reuses a pending confirmation has only the time that confirmation has left.
  it("states the time that is left of the pending confirmation, not a new full term", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-19T12:11:00.000Z"), toFake: ["Date"] });
    try {
      park.fn.mockResolvedValue({ outcome: "parked", id: PARKED_ID, expiresAt: "2026-12-19T12:15:00.000Z", reused: true });
      expect(((await call()) as { message?: string }).message).toContain("(expires in 4 minutes)");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets exactly the released call through once, and holds a changed or repeated call again", async () => {
    await runWithOutwardHoldRelease(release(), async () => {
      expect(await call({ toolArguments: { ...ARGS, body: "changed" } })).toMatchObject({ reason: "pending_confirmation" });
      expect(await call()).toEqual({ allowed: true, releasedPendingCallId: release().pendingCallId });
      expect(await call()).toMatchObject({ reason: "pending_confirmation" });
    });
    expect(park.fn).toHaveBeenCalledTimes(2);
  });

  it("decides a tool without the declaration by the other rules alone", async () => {
    const expected = await enforceMcpBoundary({ primitiveName: TOOL, ctx: chatCtx(), delegatedRestricted: true });
    expect(await call({ declaresOutward: false })).toEqual(expected);
    expect(await call({ declaresOutward: undefined })).toEqual(expected);
    expect(park.fn).not.toHaveBeenCalled();
  });

  it.each([
    ["a person's own session", { orgId: "org-1", userId: "user-1" }],
    ["the site widget", { orgId: "org-1", userId: "user-1", delegatedRestricted: true, delegatedActor: { delegation: "public_site_widget" } }],
    ["an agent run", { orgId: "org-1", userId: "user-1", runId: "run-1", delegatedActor: { delegation: "agent_run" } }],
    ["a chat delegation without the restricted flag", { orgId: "org-1", userId: "user-1", delegatedActor: { delegation: "chat" } }],
  ])("does not hold a call on %s", async (_label, ctx) => {
    expect(isHeldOutwardChatCall({ primitiveName: TOOL, ctx, delegatedRestricted: false, declaresOutward: true } as never)).toBe(false);
    // And the boundary itself parks nothing for it, whatever the other rules decide.
    await call({ ctx, delegatedRestricted: "delegatedRestricted" in ctx });
    expect(park.fn).not.toHaveBeenCalled();
  });

  it("does not read an empty run id as no run: the call is refused, never run unheld", async () => {
    const d = await call({ ctx: { ...chatCtx(), runId: "" } });
    expect(d.allowed).toBe(false);
    expect(d).toMatchObject({ shouldBlock: true, reason: boundary.RECORDED_DECISION_REQUIRED_REASON });
    expect(park.fn).not.toHaveBeenCalled();
  });

  it("reads the surface from the verified frame only, never from the call's arguments", async () => {
    await call({ toolArguments: { ...ARGS, surface: "session" } });
    expect(park.fn.mock.calls[0]![0]).toMatchObject({ surface: "chat" });
  });

  it.each([
    ["the park fails", () => park.fn.mockRejectedValue(new Error("db down")), "park_failed"],
    ["the arguments are too large", () => park.fn.mockResolvedValue({ outcome: "args_too_large", argsBytes: 1 }), "arguments_too_large"],
    ["too many confirmations are pending", () => park.fn.mockResolvedValue({ outcome: "cap_exceeded", pendingCount: 3 }), "too_many_pending_confirmations"],
  ])("refuses without running when %s (fail closed)", async (_label, arrange, detail) => {
    arrange();
    const d = await call();
    expect(d).toMatchObject({ allowed: false, reason: "outward_hold_unavailable", shouldBlock: true });
    expect((d as { message?: string }).message).toContain(detail);
  });

  it("refuses without running when the owner or the caller is unknown", async () => {
    expect(await call({ heldCallOwner: null })).toMatchObject({ reason: "outward_hold_unavailable" });
    expect(await call({ ctx: { ...chatCtx(), userId: null } })).toMatchObject({ allowed: false });
    expect(park.fn).not.toHaveBeenCalled();
  });

  it("keeps a refusal of the other rules and parks nothing", async () => {
    const d = await call({ primitiveName: UNCLASSIFIED });
    expect(d).toMatchObject({ allowed: false, shouldBlock: true });
    expect(d.reason).not.toBe("pending_confirmation");
    expect(park.fn).not.toHaveBeenCalled();
  });

  it("names no tool: the hold's own code carries no tool name and reads no name list", async () => {
    const list = pathToFileURL(path.join(__dirname, "../../../..", "scripts/audit/lib/outward-effect-tool-names.mjs")).href;
    const { OUTWARD_EFFECT_TOOL_NAMES } = (await import(list)) as { OUTWARD_EFFECT_TOOL_NAMES: ReadonlySet<string> };
    expect(OUTWARD_EFFECT_TOOL_NAMES.size).toBeGreaterThan(0);
    const source = readFileSync(path.join(__dirname, "..", "mcp-boundary.ts"), "utf8");
    const start = source.indexOf("// The chat hold of an outward tool call (cinatra#6324).");
    const end = source.indexOf("\ntype PackageJobAgentRun = ");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const hold = source.slice(start, end);
    expect(hold).not.toContain("OUTWARD_EFFECT_TOOL_NAMES");
    expect(hold).not.toContain("NEVER_ADMITTED_ON_RUN_FRAME");
    for (const name of OUTWARD_EFFECT_TOOL_NAMES) expect(hold).not.toContain(name);
  });

  // Review finding 1: the release is bound to the registration the call was
  // parked against and the one the executor read; a call that would run another
  // registration under it is refused, never run and never parked again, and the
  // release is used up.
  it.each([
    ["another owner version", { heldCallOwner: { ...OWNER, version: "2.0.0" } }],
    ["another outward declaration", { outwardDeclaration: { subject: "recipient" } }],
    ["no outward statement any more", { declaresOutward: false, outwardDeclaration: null }],
    ["another registration generation", { registrationGeneration: 8 }],
    ["an unknown registration generation", { registrationGeneration: undefined }],
  ])("refuses the released call when the registration changed: %s", async (_label, overrides) => {
    await runWithOutwardHoldRelease(release(), async () => {
      const d = await call(overrides);
      expect(d).toMatchObject({ allowed: false, shouldBlock: true, reason: boundary.OUTWARD_HOLD_RELEASE_CHANGED_REASON });
      // The release is spent: the original registration does not run after it either.
      expect(await call()).toMatchObject({ reason: "pending_confirmation" });
    });
    expect(park.fn).toHaveBeenCalledTimes(1);
  });
});
