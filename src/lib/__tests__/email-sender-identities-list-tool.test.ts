/**
 * `email_sender_identities_list` — the host's read of the
 * `email-sender-identities` capability for the request's user (cinatra#5649).
 *
 * What is asserted:
 *   1. the tool returns the capability's addresses for the user of the request
 *      frame, as `{ items: [{ id, title, detail }], total }`, where `id` and
 *      `detail` are the address and `title` is "Name <address>" or the address;
 *   2. with no provider of the capability, or no address, the result is empty;
 *   3. without a user in the frame the tool refuses and reads no provider;
 *   4. through the real runtime server, a call on an agent run's frame whose
 *      step declares the tool is served with that run user's addresses only,
 *      and a step that does not declare it is refused;
 *   5. the chat is not offered the tool;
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
  EMAIL_SENDER_IDENTITIES_NO_USER_REASON,
  EMAIL_SENDER_IDENTITIES_TOOL_NAME,
  emailSenderIdentitiesListSchema,
  emailSenderIdentitiesToolResponse,
  listEmailSenderIdentities,
  readEmailSenderIdentitiesForCurrentActor,
  toEmailSenderIdentitiesListResult,
} from "@/lib/email-sender-identities";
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
const CAPABILITY = "email-sender-identities";
const PROVIDER_A = "@example-org/made-up-mailbox-a";
const PROVIDER_B = "@example-org/made-up-mailbox-b";

// The run store's answers for a run frame's verified source and the step's
// declared tools (their own refusals are pinned in packages/agents).
const runStore = vi.hoisted(() => ({
  current: vi.fn(async () => true),
  assert: vi.fn((): unknown => ({ kind: "undeclared" })),
}));
vi.mock("@cinatra-ai/agents/store", () => ({
  isRunExecutedSourceCurrent: (...args: unknown[]) => runStore.current(...(args as [])),
  readRunStepToolPolicy: async () => ({ source: "bound-source-under-test" }),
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

// Each user has their own addresses; user-3 has none.
const getSenderIdentities = vi.fn(async (input: { userId?: string }) => {
  if (input.userId === "user-1") {
    return [
      { email: "ada@one.example.test", displayName: "Ada Example" },
      { email: "sales@one.example.test" },
    ];
  }
  if (input.userId === "user-2") return [{ email: "bob@two.example.test", displayName: "Bob" }];
  return [];
});

const USER_1_ITEMS = [
  { id: "ada@one.example.test", title: "Ada Example <ada@one.example.test>", detail: "ada@one.example.test" },
  { id: "sales@one.example.test", title: "sales@one.example.test", detail: "sales@one.example.test" },
];

// Every case starts from an empty capability registry, so "no provider" is real.
beforeEach(() => {
  __resetCapabilityRegistry();
  runStore.current.mockReset().mockResolvedValue(true);
  runStore.assert.mockReset().mockReturnValue({ kind: "undeclared" });
  getSenderIdentities.mockClear();
});

afterEach(() => {
  __resetCapabilityRegistry();
});

function registerProviderA() {
  registerCapabilityProvider(CAPABILITY, {
    packageName: PROVIDER_A,
    impl: { app: "made-up-mail", getSenderIdentities },
  });
}

describe("email_sender_identities_list — the read", () => {
  it("returns the request user's addresses in the row shape, in the provider's order", async () => {
    // red-first-expect: readEmailSenderIdentitiesForCurrentActor is not a function
    registerProviderA();
    const read = await readEmailSenderIdentitiesForCurrentActor({
      resolveSubjectUserId: async () => "user-1",
      listIdentities: listEmailSenderIdentities,
    });
    expect(getSenderIdentities).toHaveBeenCalledWith({ userId: "user-1" });
    expect(read).toEqual({ ok: true, result: { items: USER_1_ITEMS, total: 2 } });
  });

  it("keeps the sources' order and lists an address that two sources give once", () => {
    const result = toEmailSenderIdentitiesListResult([
      { app: "a", identities: [{ email: "x@example.test", displayName: "X" }, { email: "y@example.test" }] },
      { app: "b", identities: [{ email: "X@example.test" }, { email: "z@example.test" }] },
    ]);
    expect(result.items.map((i) => i.id)).toEqual(["x@example.test", "y@example.test", "z@example.test"]);
    expect(result.items[0]!.title).toBe("X <x@example.test>");
    expect(result.total).toBe(3);
  });

  it("returns an empty list when no provider has the capability", async () => {
    const listed: string[] = [];
    const read = await readEmailSenderIdentitiesForCurrentActor({
      resolveSubjectUserId: async () => "user-1",
      listIdentities: async (userId) => {
        listed.push(userId);
        return listEmailSenderIdentities(userId);
      },
    });
    expect(listed).toEqual(["user-1"]);
    expect(read).toEqual({ ok: true, result: { items: [], total: 0 } });
  });

  it("returns an empty list when the provider has no address for the user", async () => {
    registerProviderA();
    const read = await readEmailSenderIdentitiesForCurrentActor({
      resolveSubjectUserId: async () => "user-3",
      listIdentities: listEmailSenderIdentities,
    });
    expect(getSenderIdentities).toHaveBeenCalledWith({ userId: "user-3" });
    expect(read).toEqual({ ok: true, result: { items: [], total: 0 } });
  });

  it("refuses without a user and reads no provider", async () => {
    const listIdentities = vi.fn(async () => []);
    const read = await readEmailSenderIdentitiesForCurrentActor({
      resolveSubjectUserId: async () => null,
      listIdentities,
    });
    expect(read).toEqual({ ok: false, reason: EMAIL_SENDER_IDENTITIES_NO_USER_REASON });
    expect(listIdentities).not.toHaveBeenCalled();
  });

  it("answers a request without a user with a plain error naming the reason", async () => {
    const response = await emailSenderIdentitiesToolResponse({
      resolveSubjectUserId: async () => null,
      listIdentities: async () => [],
    });
    expect(response.isError).toBe(true);
    expect(response.content[0]?.text).toContain(EMAIL_SENDER_IDENTITIES_NO_USER_REASON);
    expect(response.structuredContent).toBeUndefined();
  });

  it("takes no arguments: a user, an organization or a scope in the input is refused", () => {
    expect(Object.keys(emailSenderIdentitiesListSchema.shape)).toEqual([]);
    for (const smuggled of [{ userId: "user-2" }, { organizationId: "org-2" }, { scope: "team" }]) {
      expect(emailSenderIdentitiesListSchema.safeParse(smuggled).success, JSON.stringify(smuggled)).toBe(false);
    }
    expect(emailSenderIdentitiesListSchema.safeParse({}).success).toBe(true);
  });
});

describe("email_sender_identities_list — served to an agent run step through the runtime server", () => {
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
      name: "email-sender-identities-list-test",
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
    const entry = registry[EMAIL_SENDER_IDENTITIES_TOOL_NAME];
    if (!entry) throw new Error(`"${EMAIL_SENDER_IDENTITIES_TOOL_NAME}" is not registered`);
    return {
      plan: plan!,
      call: async (frame: McpRequestContext): Promise<ToolResult> =>
        (await mcpRequestContextStorage.run(frame, () => entry.handler({}, {}))) as ToolResult,
    };
  }

  it("is in the tool list the server serves an agent run, registered right after the booking pages read", async () => {
    const built = await buildRunServer();
    expect(plannedServableNames(built.plan)).toEqual(
      expect.arrayContaining(["connector_inventory_list", "email_sender_identities_list"]),
    );
    const order = built.plan.entries.map((e) => e.registeredName);
    expect(order.indexOf("email_sender_identities_list")).toBe(order.indexOf("appointment_schedules_list") + 1);
  });

  it("answers a run's step with the addresses of the run's user", async () => {
    registerProviderA();
    runStore.assert.mockReturnValue({ kind: "declared", tools: ["email_sender_identities_list"] });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-1"));
    expect(result.isError).not.toBe(true);
    expect(getSenderIdentities).toHaveBeenCalledWith({ userId: "user-1" });
    expect(getSenderIdentities).toHaveBeenCalledTimes(1);
    expect(result.structuredContent).toEqual({ items: USER_1_ITEMS, total: 2 });
    // cinatra#6459: the step's tool list is not read when the call is prepared.
    expect(runStore.assert).not.toHaveBeenCalled();
  });

  it("answers another user of a run with that user's addresses only, never another user's", async () => {
    registerProviderA();
    runStore.assert.mockReturnValue({ kind: "declared", tools: ["email_sender_identities_list"] });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-2"));
    expect(getSenderIdentities.mock.calls.map((c) => c[0])).toEqual([{ userId: "user-2" }]);
    expect(result.structuredContent).toEqual({
      items: [{ id: "bob@two.example.test", title: "Bob <bob@two.example.test>", detail: "bob@two.example.test" }],
      total: 1,
    });
  });

  it("answers an empty list when no provider has the capability", async () => {
    runStore.assert.mockReturnValue({ kind: "declared", tools: ["email_sender_identities_list"] });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-1"));
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ items: [], total: 0 });
  });

  it("serves a step whose tool list does not name it: the list is not read (cinatra#6459)", async () => {
    registerCapabilityProvider(CAPABILITY, {
      packageName: PROVIDER_B,
      impl: { app: "made-up-mail-b", getSenderIdentities },
    });
    runStore.assert.mockImplementation(() => {
      throw Object.assign(new Error("step_tool_not_declared"), { code: "step_tool_not_declared" });
    });
    const built = await buildRunServer();
    const result = await built.call(runFrame("user-1"));
    expect(result.isError).not.toBe(true);
    expect(getSenderIdentities).toHaveBeenCalledWith({ userId: "user-1" });
    expect(runStore.assert).not.toHaveBeenCalled();
  });
});

describe("email_sender_identities_list — not offered to chat", () => {
  it("has no chat class in the host declaration table and is not chat-admitted", () => {
    expect(hostDeclaredDelegatedChatClass("email_sender_identities_list")).toBeUndefined();
    expect(isCoreDelegatedChatAdmitted("email_sender_identities_list")).toBe(false);
  });

  it("is not served by a delegated-chat server built from the core admission records", async () => {
    let plan: CapabilityPlan | undefined;
    await createMcpRuntimeServer({
      name: "email-sender-identities-list-chat-test",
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
    expect(plan!.entries.map((e) => e.registeredName)).toContain("email_sender_identities_list");
    expect(plannedServableNames(plan!)).not.toContain("email_sender_identities_list");
  });
});

describe("email_sender_identities_list — authz", () => {
  it("is classified connector_instance/list, enforced", () => {
    expect(lookupPrimitiveClassification("email_sender_identities_list")).toEqual({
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
        .filter((p) => p.primitiveName === "email_sender_identities_list")
        .map((p) => ({ file: p.file, road: p.road })),
    ).toEqual([{ file: "src/lib/connector-inventory-mcp.ts", road: "mcp" }]);
  });
});
