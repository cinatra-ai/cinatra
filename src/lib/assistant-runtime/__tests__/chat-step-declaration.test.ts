// The chat step a tool registration declares (cinatra#5102, stage 2).
//
// A `(name, config, handler)` registration may state `chatStep: { label,
// hidden }`: the label the chat shows when a call completes, and whether a call
// gets no step. The runtime reads that declaration first, from the same
// capability plan the turn's catalog comes from; the two name tables in
// ../runtime.ts stay as the fallback.
//
// The harness mirrors chat-turn-prefix-cost.test.ts: the runtime is real, its
// leaf dependencies are stubbed, and the plan builder plans each registration
// with the REAL planner, so the road from a registration config to the chat
// stream is the production one.

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PlannedPrimitive } from "@cinatra-ai/mcp-server/capability-plan";

type ScriptedTool = { name: string; result: string; serverLabel?: string };

const turn = vi.hoisted(() => ({
  /** The registrations the plan builder plans, in registration order. */
  registrations: [] as Array<{ name: string; config: Record<string, unknown> }>,
  /** The tool calls the stubbed provider makes in the turn's one step. */
  calls: [] as ScriptedTool[],
  /** What the plan builder produced for the last turn. */
  planned: [] as unknown[],
}));

vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/app/api/chat/chat-user-context", () => ({
  buildChatUserContextSections: vi.fn(async () => []),
}));
vi.mock("@/app/api/chat/extension-confirmation", () => ({
  buildExtensionImplementationConfirmationPolicy: () => "",
}));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: async () => ({ body: "SYSTEM_PROMPT_BODY" }) },
  }),
}));
vi.mock("@cinatra-ai/skills", () => ({
  ensureInstalledSkillsRegistered: vi.fn(async () => undefined),
  resolveInstalledSkillSourcePath: vi.fn(async () => null),
  retireSupersededChatSkillsOnce: vi.fn(async () => undefined),
}));
vi.mock("@/lib/wizard-staging-store", () => ({ getAllStagedByType: () => [] }));
vi.mock("@/lib/wizard-manifest-registry", () => ({ getAllManifests: vi.fn(async () => []) }));
vi.mock("@/lib/chat-mcp-actor-token", () => ({
  issueChatMcpActorToken: vi.fn(() => "chat-token"),
}));
vi.mock("@/lib/widget-mcp-actor-token", () => ({
  issueWidgetMcpActorToken: vi.fn(() => "widget-token"),
}));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/lib/artifacts/attachment-resolver-ports", () => ({
  buildAttachmentResolverPorts: vi.fn(() => ({})),
}));
vi.mock("@/lib/agent-run-skills-used", () => ({
  recordTurnSkillDelivery: vi.fn(async () => 0),
}));
vi.mock("../pending-confirmation-context", () => ({
  buildPendingConfirmationContext: vi.fn(async () => ""),
}));
vi.mock("@/lib/mcp-server", () => ({
  buildDelegatedChatCapabilityPlan: async () => {
    const plan = await import("@cinatra-ai/mcp-server/capability-plan");
    const servable = turn.registrations.map(({ name, config }, order) =>
      plan.planPrimitiveRegistration({
        name,
        config,
        order,
        host: { packageName: "@cinatra-ai/host", version: "5102.0.0" },
      }),
    );
    turn.planned = servable;
    return {
      entries: servable,
      outcomes: servable.map((planned) => ({ planned, registered: true })),
      servable,
    };
  },
}));
vi.mock("@/lib/connector-inventory.server", () => ({
  DEFAULT_CONNECTOR_INVENTORY_DEPS: {},
  buildConnectorInventory: vi.fn(async () => ({ connectors: [] })),
  buildCapabilityKeyResolver: () => () => null,
}));
vi.mock("@cinatra-ai/llm", () => ({
  withActorContext: (_actor: unknown, run: () => unknown) => run(),
  hasConfiguredLlmRuntime: vi.fn(async () => true),
  checkPublicMcpReachability: vi.fn(async () => ({
    status: "reachable",
    url: "https://mcp.example.test/api/mcp",
  })),
  resolveDefaultAdapter: vi.fn(async () => ({ provider: "openai", defaultModel: "gpt-5.5" })),
  resolveBoundDefaultAdapter: vi.fn(async () => ({ provider: "openai", defaultModel: "gpt-5.5" })),
  BoundDefaultProviderUnavailableError: class extends Error {},
  selectSkillDeliveryAdapter: vi.fn(() => ({
    provider: "openai",
    deliver: vi.fn(async () => ({
      tools: [{ type: "function", name: "shell" }],
      systemContext: "",
      exposure: [],
    })),
  })),
  deliverInjectedSkillsInline: vi.fn(async () => ({
    systemContext: "",
    exposure: [],
    dropped: [],
  })),
  resolveChatExternalMcpTools: vi.fn(async () => []),
  buildLlmMcpServerToolForChat: vi.fn(async () => ({
    type: "mcp",
    name: "cinatra",
    serverLabel: "cinatra",
    serverUrl: "https://mcp.example.test/api/mcp",
  })),
  buildLlmMcpServerToolForWidget: vi.fn(async () => ({
    type: "mcp",
    name: "cinatra",
    serverLabel: "cinatra",
  })),
  // One provider step: every scripted call, then every result, then the step ends.
  stream: vi.fn(async (input: Record<string, unknown>) => {
    (input.onStepStart as (s: number) => void)(1);
    turn.calls.forEach((call, i) => {
      (input.onToolCall as (c: unknown) => void)({
        id: `call-${i}`,
        name: call.name,
        arguments: {},
        serverLabel: call.serverLabel ?? "cinatra",
      });
    });
    turn.calls.forEach((call, i) => {
      (input.onToolResult as (r: unknown) => void)({
        id: `call-${i}`,
        name: call.name,
        result: call.result,
        serverLabel: call.serverLabel ?? "cinatra",
      });
    });
    (input.onStepEnd as (s: number) => void)(1);
    (input.onTextDelta as (d: string) => void)("ok");
  }),
}));

import { runAssistantTurn } from "../runtime";
import { buildCinatraAssistantRuntimeConfig } from "../cinatra-assistant-config";

async function runTurn() {
  const send = vi.fn();
  await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
    messages: [{ role: "user" as const, content: "go" }],
    actorContext: { actorType: "user", userId: "u1" } as never,
    userId: "u1",
    platformRole: "member" as const,
    sessionOrgId: null,
    send,
    turnIdentity: { turnId: "turn-5102", runId: "run-5102" },
  });
  const events = send.mock.calls as Array<[string, Record<string, unknown>]>;
  const stepNames = (kind: string) =>
    events.filter(([event]) => event === kind).map(([, data]) => data.name as string);
  const labels = new Map(
    events
      .filter(([event]) => event === "tool_result")
      .map(([, data]) => [data.name as string, data.resultLabel as string]),
  );
  return { calls: stepNames("tool_call"), results: stepNames("tool_result"), labels };
}

function plannedFor(name: string): PlannedPrimitive {
  const entry = (turn.planned as PlannedPrimitive[]).find((p) => p.registeredName === name);
  expect(entry, `${name} was planned`).toBeDefined();
  return entry!;
}

beforeEach(() => {
  turn.registrations = [];
  turn.calls = [];
  turn.planned = [];
});

describe("cinatra#5102: the runtime reads a registration's chat step first", () => {
  it("takes the label and the hidden step from the registration's field", async () => {
    turn.registrations = [
      { name: "acme_thing_run", config: { title: "acme_thing_run", chatStep: { label: "Thing done" } } },
      { name: "acme_quiet_list", config: { title: "acme_quiet_list", chatStep: { hidden: true } } },
      // Both table names: the field wins over the table in each direction.
      { name: "agent_run_list", config: { title: "agent_run_list", chatStep: { hidden: false, label: "Runs loaded" } } },
      { name: "agent_source_read", config: { title: "agent_source_read", chatStep: { label: "Source opened" } } },
    ];
    turn.calls = [
      { name: "acme_thing_run", result: "{}" },
      { name: "acme_quiet_list", result: "[]" },
      { name: "agent_run_list", result: "[]" },
      { name: "agent_source_read", result: "{}" },
    ];

    const { calls, results, labels } = await runTurn();

    expect(plannedFor("acme_thing_run").declaredChatStep).toEqual({ label: "Thing done", hidden: null });
    expect(labels.get("acme_thing_run")).toBe("Thing done");
    expect(calls).not.toContain("acme_quiet_list");
    expect(results).not.toContain("acme_quiet_list");
    expect(calls).toContain("agent_run_list");
    expect(labels.get("agent_run_list")).toBe("Runs loaded");
    expect(labels.get("agent_source_read")).toBe("Source opened");
  });

  it("falls back to the tables for a registration without a readable field", async () => {
    turn.registrations = [
      { name: "agent_source_read", config: { title: "agent_source_read" } },
      { name: "skills_catalog_list", config: { title: "skills_catalog_list" } },
      // A field that states only a label leaves the hidden table in force.
      { name: "agent_run_messages_list", config: { title: "agent_run_messages_list", chatStep: { label: "Messages" } } },
      // A field the host cannot read leaves the label table in force.
      { name: "agent_source_write", config: { title: "agent_source_write", chatStep: "Written" } },
      { name: "agent_source_validate", config: { title: "agent_source_validate", chatStep: { label: "  ", hidden: "yes" } } },
      // A declaration made on this instance's tool server never applies to a
      // call on another server.
      { name: "acme_thing_run", config: { title: "acme_thing_run", chatStep: { label: "Thing done" } } },
    ];
    turn.calls = [
      { name: "agent_source_read", result: "{}" },
      { name: "skills_catalog_list", result: "[]" },
      { name: "agent_run_messages_list", result: "[]" },
      { name: "agent_source_write", result: "{}" },
      { name: "agent_source_validate", result: "{}" },
      { name: "acme_thing_run", result: "{}", serverLabel: "external-acme" },
    ];

    const { calls, results, labels } = await runTurn();

    expect(plannedFor("agent_source_read").declaredChatStep).toBeNull();
    expect(plannedFor("agent_source_write").declaredChatStep).toBeNull();
    expect(plannedFor("agent_source_validate").declaredChatStep).toBeNull();
    expect(plannedFor("agent_run_messages_list").declaredChatStep).toEqual({ label: "Messages", hidden: null });

    expect(labels.get("agent_source_read")).toBe("Agent source read");
    expect(calls).not.toContain("skills_catalog_list");
    expect(results).not.toContain("skills_catalog_list");
    expect(calls).not.toContain("agent_run_messages_list");
    expect(results).not.toContain("agent_run_messages_list");
    expect(labels.get("agent_source_write")).toBe("Agent source written");
    expect(labels.get("agent_source_validate")).toBe("Agent source validated");
    expect(labels.get("acme_thing_run")).toBe("Acme · Acme_thing_run");
  });
});

describe("cinatra#5102: core's tables name no connector's tool", () => {
  it("gives a made-up connector's tool its declared step and no step from core's tables", async () => {
    const plan = await import("@cinatra-ai/mcp-server/capability-plan");
    const stamp = plan.primitiveProvenanceStamp({
      ownerPackage: "@example-org/mail-connector",
      resolvedVersion: "1.0.0",
    });
    // Names the pinned connectors register. Core's tables gave them a label or
    // hid them; now only the registration decides their chat step.
    turn.registrations = [
      { name: "gmail_email_send", config: { title: "gmail_email_send", ...stamp, chatStep: { label: "Mail queued" } } },
      { name: "linkedin_post_publish", config: { title: "linkedin_post_publish", ...stamp } },
      { name: "appointment_schedule_list", config: { title: "appointment_schedule_list", ...stamp } },
    ];
    turn.calls = [
      { name: "gmail_email_send", result: "{}" },
      { name: "linkedin_post_publish", result: "{}" },
      { name: "appointment_schedule_list", result: "[]" },
    ];

    const { calls, results, labels } = await runTurn();

    expect(plannedFor("gmail_email_send").ownerPackage).toBe("@example-org/mail-connector");
    expect(plannedFor("gmail_email_send").declaredChatStep).toEqual({ label: "Mail queued", hidden: null });
    expect(labels.get("gmail_email_send")).toBe("Mail queued");
    expect(labels.get("linkedin_post_publish")).not.toBe("LinkedIn post published");
    expect(calls).toContain("appointment_schedule_list");
    expect(results).toContain("appointment_schedule_list");
  });
});

describe("cinatra#5102: the WordPress connector's site tools take their steps from its registration", () => {
  // The two labels the pinned WordPress connector declares on its read proxy
  // and its list tool (its own test pins the same two strings). The stamp names
  // a made-up package: core's tests name no pinned pack.
  const DECLARED = {
    wordpress_site_tool_call: "WordPress action performed",
    wordpress_site_tools_list: "WordPress tools loaded",
  } as const;

  it("shows each declared label for a completed call of the tool", async () => {
    const plan = await import("@cinatra-ai/mcp-server/capability-plan");
    const stamp = plan.primitiveProvenanceStamp({
      ownerPackage: "@example-org/site-connector",
      resolvedVersion: "1.0.0",
    });
    turn.registrations = Object.entries(DECLARED).map(([name, label]) => ({
      name,
      config: { title: name, ...stamp, chatStep: { label } },
    }));
    turn.calls = Object.keys(DECLARED).map((name) => ({ name, result: "{}" }));

    const { labels } = await runTurn();

    for (const [name, label] of Object.entries(DECLARED)) {
      expect(plannedFor(name).declaredChatStep, name).toEqual({ label, hidden: null });
      expect(labels.get(name), name).toBe(label);
    }
  });

  it("draws no label from core's tables for a call of either tool without a declaration", async () => {
    turn.registrations = Object.keys(DECLARED).map((name) => ({
      name,
      config: { title: name },
    }));
    turn.calls = Object.keys(DECLARED).map((name) => ({ name, result: "{}" }));

    const { labels } = await runTurn();

    for (const [name, label] of Object.entries(DECLARED)) {
      expect(plannedFor(name).declaredChatStep, name).toBeNull();
      expect(labels.get(name), name).not.toBe(label);
    }
  });
});

describe("cinatra#5102: a completed call of a name no table knows", () => {
  it("gets core's default step, not a label drawn for a connector's tool", async () => {
    // Neither name is in core's label table, and neither registration declares
    // a step. `drupal_content_editor_run` once had a table label (the Drupal
    // connector registers no such tool, so it was dead).
    turn.registrations = [];
    turn.calls = [
      { name: "drupal_content_editor_run", result: "{}" },
      { name: "acme_report_publish", result: "{}" },
    ];

    const { calls, results, labels } = await runTurn();

    expect(calls).toContain("drupal_content_editor_run");
    expect(results).toContain("drupal_content_editor_run");
    expect(labels.get("drupal_content_editor_run")).not.toBe("Drupal node edited");
    expect(labels.get("drupal_content_editor_run")).toBe("Content Editor runed");
    expect(labels.get("acme_report_publish")).toBe("Report published");
  });

  it("takes the WordPress content-edit name the same way: no table label is drawn for it", async () => {
    // The WordPress connector registers no tool of this name either (its content
    // relay is called in-process), so the table's label for it was dead.
    turn.registrations = [];
    turn.calls = [{ name: "wordpress_content_editor_run", result: "{}" }];

    const { calls, results, labels } = await runTurn();

    expect(calls).toContain("wordpress_content_editor_run");
    expect(results).toContain("wordpress_content_editor_run");
    expect(labels.get("wordpress_content_editor_run")).not.toBe("WordPress post edited");
    expect(labels.get("wordpress_content_editor_run")).toBe("Content Editor runed");
  });
});
