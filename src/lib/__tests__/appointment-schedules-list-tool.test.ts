/**
 * `appointment_schedules_list` — the host's read of the `appointment-schedules`
 * capability for the request's user (cinatra#5291).
 *
 * What is asserted:
 *   1. the tool returns the capability's rows for the user of the request
 *      frame, as `{ items: [{ id, title, url }], total }`, with an id derived
 *      from the url;
 *   2. with no provider of the capability the result is an empty list;
 *   3. without a user in the frame the tool refuses and reads no provider;
 *   4. through the real runtime server, a call on an agent run's frame whose
 *      step declares the tool is served, and a step that does not declare it
 *      is refused;
 *   5. the chat is not offered the tool: the host declares no chat class for
 *      it, and a delegated-chat server built from the core admission records
 *      does not serve it;
 *   6. its authz classification is connector_instance/list, and the generated
 *      inventory holds its mcp row.
 *
 * The provider is a made-up package registered in the real capability
 * registry; only the audit writer, the extension-registry reader and the run
 * store's answers are test doubles.
 */
import "server-only";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as auditModule from "@/lib/authz/audit";
import { lookupPrimitiveClassification } from "@/lib/authz/inventory-augment";
import * as extensionRegistryModule from "@/lib/extension-mcp-registry";
import {
  __resetCapabilityRegistry,
  registerCapabilityProvider,
} from "@/lib/extension-capabilities-registry";
import {
  APPOINTMENT_SCHEDULES_NO_USER_REASON,
  APPOINTMENT_SCHEDULES_TOOL_NAME,
  appointmentScheduleItemId,
  appointmentSchedulesListSchema,
  appointmentSchedulesToolResponse,
  listAppointmentSchedules,
  readAppointmentSchedulesForCurrentActor,
  toAppointmentSchedulesListResult,
} from "@/lib/appointment-schedules";
import { createConnectorInventoryMcpModule } from "@/lib/connector-inventory-mcp";
import { createMcpRuntimeServer } from "../../../packages/mcp-server/src/runtime-server";
import {
  mcpRequestContextStorage,
  type McpRequestContext,
} from "../../../packages/mcp-server/src/request-context";
import {
  coreDelegatedChatAdmissionRecords,
  hostDeclaredDelegatedChatClass,
  plannedServableNames,
  type CapabilityPlan,
} from "../../../packages/mcp-server/src/capability-plan";
import { createDelegatedChatAdmissionSnapshot } from "../../../packages/mcp-server/src/delegated-chat-admission";
import { isCoreDelegatedChatAdmitted } from "../../../packages/mcp-server/src/core-delegated-chat-surface";

const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const CAPABILITY = "appointment-schedules";
const PROVIDER_A = "@example-org/made-up-booking-pages-a";
const PROVIDER_B = "@example-org/made-up-booking-pages-b";
const URL_ONE = "https://booking.example.test/pages/one";
const URL_TWO = "https://booking.example.test/pages/two";

// The run store's answers for a run frame's verified source and the step's
// declared tools (their own refusals are pinned in packages/agents).
const runStore = vi.hoisted(() => ({
  current: vi.fn(async () => true),
  assert: vi.fn((): unknown => ({ kind: "undeclared" })),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  isRunExecutedSourceCurrent: (...args: unknown[]) => runStore.current(...(args as [])),
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
  readTrustedOptionalStepToolLimit: () => ({ kind: "undeclared" }),
  readCurrentRunStepToolPolicy: async (...args: unknown[]) => {
    if (!(await runStore.current(...(args as [])))) throw new Error("step_tool_run_source_inactive");
    return { source: "bound-source-under-test" };
  },
  assertRunStepToolAllowed: (...args: unknown[]) => runStore.assert(...(args as [])),
}));

const executedSource = {
  contextId: "ctx-1", stepId: "step-1", executionAttemptId: "attempt-1",
  sourceSha256: "a".repeat(64), executedSourceSha256: "b".repeat(64), declarationSourceSha256: "c".repeat(64),
};

const runFrame = (userId = "user-1"): McpRequestContext =>
  ({
    orgId: "org-1", userId, runId: "run-1",
    verifiedStepId: "step-1", verifiedExecutedSource: executedSource,
  }) as McpRequestContext;

type ToolResult = {
  content?: Array<{ type?: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

const getSchedules = vi.fn(async (input: { userId?: string }) =>
  input.userId === "user-1"
    ? [
        { title: "Intro call", bookingPageUrl: URL_ONE },
        { title: "Demo", bookingPageUrl: URL_TWO },
      ]
    : [],
);

// Every case starts from an empty capability registry, so "no provider" is real.
beforeEach(() => {
  __resetCapabilityRegistry();
  runStore.current.mockReset().mockResolvedValue(true);
  runStore.assert.mockReset().mockReturnValue({ kind: "undeclared" });
  getSchedules.mockClear();
});

afterEach(() => {
  __resetCapabilityRegistry();
});

describe("appointment_schedules_list — the read", () => {
  it("returns the capability's rows for the request's user, with an id derived from the url", async () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: { getSchedules } });
    const read = await readAppointmentSchedulesForCurrentActor({
      resolveSubjectUserId: async () => "user-1",
      listSchedules: listAppointmentSchedules,
    });
    expect(getSchedules).toHaveBeenCalledWith({ userId: "user-1" });
    expect(read).toEqual({
      ok: true,
      result: {
        items: [
          { id: appointmentScheduleItemId(URL_ONE), title: "Intro call", url: URL_ONE },
          { id: appointmentScheduleItemId(URL_TWO), title: "Demo", url: URL_TWO },
        ],
        total: 2,
      },
    });
  });

  it("gives the same id for the same url and different ids for different urls", () => {
    expect(appointmentScheduleItemId(URL_ONE)).toBe(appointmentScheduleItemId(URL_ONE));
    expect(appointmentScheduleItemId(URL_ONE)).not.toBe(appointmentScheduleItemId(URL_TWO));
    expect(appointmentScheduleItemId(URL_ONE)).toMatch(/^schedule-[0-9a-f]{16}$/);
  });

  it("lists a url that two sources both give once, so every id is unique", () => {
    const result = toAppointmentSchedulesListResult([
      { title: "First", bookingPageUrl: URL_ONE },
      { title: "Second copy", bookingPageUrl: URL_ONE },
      { title: "Other", bookingPageUrl: URL_TWO },
    ]);
    expect(result.items.map((i) => i.title)).toEqual(["First", "Other"]);
    expect(result.total).toBe(2);
  });

  it("returns an empty list when no provider has the capability", async () => {
    const listed: string[] = [];
    const read = await readAppointmentSchedulesForCurrentActor({
      resolveSubjectUserId: async () => "user-1",
      listSchedules: async (userId) => {
        listed.push(userId);
        return listAppointmentSchedules(userId);
      },
    });
    expect(listed).toEqual(["user-1"]);
    expect(read).toEqual({ ok: true, result: { items: [], total: 0 } });
  });

  it("refuses without a user and reads no provider", async () => {
    const listSchedules = vi.fn(async () => []);
    const read = await readAppointmentSchedulesForCurrentActor({
      resolveSubjectUserId: async () => null,
      listSchedules,
    });
    expect(read).toEqual({ ok: false, reason: APPOINTMENT_SCHEDULES_NO_USER_REASON });
    expect(listSchedules).not.toHaveBeenCalled();
  });

  it("answers a request without a user with a plain error naming the reason", async () => {
    const response = await appointmentSchedulesToolResponse({
      resolveSubjectUserId: async () => null,
      listSchedules: async () => [],
    });
    expect(response.isError).toBe(true);
    expect(response.content[0]?.text).toContain(APPOINTMENT_SCHEDULES_NO_USER_REASON);
    expect(response.structuredContent).toBeUndefined();
  });

  it("takes no arguments: a user, an organization or a scope in the input is refused", () => {
    expect(Object.keys(appointmentSchedulesListSchema.shape)).toEqual([]);
    for (const smuggled of [{ userId: "user-2" }, { organizationId: "org-2" }, { scope: "team" }]) {
      expect(appointmentSchedulesListSchema.safeParse(smuggled).success, JSON.stringify(smuggled)).toBe(false);
    }
    expect(appointmentSchedulesListSchema.safeParse({}).success).toBe(true);
  });
});

describe("appointment_schedules_list — served to an agent run step through the runtime server", () => {
  let auditSpy: ReturnType<typeof vi.spyOn>;
  let extensionSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    auditSpy = vi.spyOn(auditModule, "logAuditEvent").mockResolvedValue(undefined);
    extensionSpy = vi.spyOn(extensionRegistryModule, "getEffectiveExtensionMcpTool").mockReturnValue(undefined);
  });

  afterEach(() => {
    auditSpy.mockRestore();
    extensionSpy.mockRestore();
  });

  async function buildRunServer() {
    let plan: CapabilityPlan | undefined;
    const runtime = await createMcpRuntimeServer({
      name: "appointment-schedules-list-test",
      version: "0.0.0",
      registerCapabilities: createConnectorInventoryMcpModule().registerCapabilities,
      registerRequestContext: { verifiedAgentRunId: "run-1" },
      onCapabilityPlan: (p) => {
        plan = p;
      },
    });
    const registry = (
      runtime as unknown as {
        _registeredTools: Record<string, { handler: (...a: unknown[]) => unknown }>;
      }
    )._registeredTools;
    const entry = registry[APPOINTMENT_SCHEDULES_TOOL_NAME];
    if (!entry) throw new Error(`"${APPOINTMENT_SCHEDULES_TOOL_NAME}" is not registered`);
    return {
      plan: plan!,
      call: async (frame: McpRequestContext): Promise<ToolResult> =>
        (await mcpRequestContextStorage.run(frame, () => entry.handler({}, {}))) as ToolResult,
    };
  }

  it("is in the tool list the server serves an agent run, registered right after the connector inventory read", async () => {
    const built = await buildRunServer();
    expect(plannedServableNames(built.plan)).toEqual(
      expect.arrayContaining(["connector_inventory_list", "appointment_schedules_list"]),
    );
    const order = built.plan.entries.map((e) => e.registeredName);
    expect(order.indexOf("appointment_schedules_list")).toBe(order.indexOf("connector_inventory_list") + 1);
  });

  it("answers a run's step with the capability's rows for the run's user", async () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: { getSchedules } });
    runStore.assert.mockReturnValue({ kind: "declared", tools: ["appointment_schedules_list"] });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-1"));
    expect(result.isError).not.toBe(true);
    expect(getSchedules).toHaveBeenCalledWith({ userId: "user-1" });
    expect(result.structuredContent).toEqual({
      items: [
        { id: appointmentScheduleItemId(URL_ONE), title: "Intro call", url: URL_ONE },
        { id: appointmentScheduleItemId(URL_TWO), title: "Demo", url: URL_TWO },
      ],
      total: 2,
    });
    // cinatra#6459: the step's tool list is not read when the call is prepared.
    expect(runStore.assert).not.toHaveBeenCalled();
  });

  it("answers another user of a run with that user's rows only", async () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_A, impl: { getSchedules } });
    runStore.assert.mockReturnValue({ kind: "declared", tools: ["appointment_schedules_list"] });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-2"));
    expect(getSchedules).toHaveBeenCalledWith({ userId: "user-2" });
    expect(result.structuredContent).toEqual({ items: [], total: 0 });
  });

  it("answers an empty list when no provider has the capability", async () => {
    runStore.assert.mockReturnValue({ kind: "declared", tools: ["appointment_schedules_list"] });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-1"));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ items: [], total: 0 });
  });

  it("serves a step whose tool list does not name it: the list is not read (cinatra#6459)", async () => {
    registerCapabilityProvider(CAPABILITY, { packageName: PROVIDER_B, impl: { getSchedules } });
    runStore.assert.mockImplementation(() => {
      throw Object.assign(new Error("step_tool_not_declared"), { code: "step_tool_not_declared" });
    });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-1"));
    expect(result.isError).not.toBe(true);
    expect(getSchedules).toHaveBeenCalledWith({ userId: "user-1" });
    expect(runStore.assert).not.toHaveBeenCalled();
  });
});

describe("appointment_schedules_list — not offered to chat", () => {
  it("has no chat class in the host declaration table and is not chat-admitted", () => {
    expect(hostDeclaredDelegatedChatClass("appointment_schedules_list")).toBeUndefined();
    expect(isCoreDelegatedChatAdmitted("appointment_schedules_list")).toBe(false);
  });

  it("is not served by a delegated-chat server built from the core admission records", async () => {
    let plan: CapabilityPlan | undefined;
    await createMcpRuntimeServer({
      name: "appointment-schedules-list-chat-test",
      version: "0.0.0",
      toolPolicyMode: "delegated-chat",
      delegatedChatAdmissionSnapshot: createDelegatedChatAdmissionSnapshot({
        rawRecords: [...coreDelegatedChatAdmissionRecords()],
        activationGeneration: 1,
        admissionGeneration: 1,
      }),
      registerCapabilities: createConnectorInventoryMcpModule().registerCapabilities,
      onCapabilityPlan: (p) => {
        plan = p;
      },
    });
    expect(plan!.entries.map((e) => e.registeredName)).toContain("appointment_schedules_list");
    expect(plannedServableNames(plan!)).not.toContain("appointment_schedules_list");
  });
});

describe("appointment_schedules_list — authz", () => {
  it("is classified connector_instance/list, enforced", () => {
    expect(lookupPrimitiveClassification("appointment_schedules_list")).toEqual({
      resourceType: "connector_instance",
      action: "list",
      status: "enforced",
    });
  });

  it("has its mcp row in the generated inventory, on the module that registers it", () => {
    const inventory = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "src/lib/authz/__generated__/inventory.json"), "utf8"),
    ) as { primitives: Array<{ primitiveName: string; file: string; road: string }> };
    expect(
      inventory.primitives
        .filter((p) => p.primitiveName === "appointment_schedules_list")
        .map((p) => ({ file: p.file, road: p.road })),
    ).toEqual([{ file: "src/lib/connector-inventory-mcp.ts", road: "mcp" }]);
  });
});
