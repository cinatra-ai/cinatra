/**
 * Core's own tools declare the five markings with these values (cinatra#6471, fifth
 * stage: lifecycle cards and gates, assistant threads, chat mentions, triggers, the
 * connector inventory, appointment schedules and the blog post update).
 *
 * scripts/audit/tool-markings-gate.mjs checks that a tool declares the markings, not that
 * they are true. This file pins the value each tool was reviewed with, as the
 * registrations make them: a changed value, a missing `annotations` object or a new tool
 * of these registries fails until the table is changed with it.
 */
// red-first-expect: expected undefined to be false
// red-first-pin: a core tool's plan, and so its chat class, is the same with and without the markings
import { describe, expect, it, vi } from "vitest";

// Only the registrations are read, no handler is called: the sign-in modules, which need
// the instance's own store, are not loaded.
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(),
  resolveActorGrantsForUserInOrg: vi.fn(),
}));

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { createAssistantMcpModule } from "@/lib/assistant-mcp";
import { registerBlogContentPrimitives } from "@/lib/blog/mcp/registry";
import { createConnectorInventoryMcpModule } from "@/lib/connector-inventory-mcp";
import { registerBoundScreenFillPrimitive } from "@/lib/lifecycle/bound-screen-fill-mcp";
import { registerLentActionPrimitive } from "@/lib/lifecycle/lent-action-mcp";
import { registerLifecyclePullPrimitives } from "@/lib/lifecycle/lifecycle-pull-mcp";
import { registerNamedAgentStartPrimitive } from "@/lib/lifecycle/named-agent-start-mcp";
import { registerScheduleProposalPrimitive } from "@/lib/lifecycle/schedule-proposal-mcp";
import { registerChatPrimitives } from "../../../packages/chat/src/mcp/registry";
import { registerTriggerPrimitives } from "../../../packages/trigger/src/mcp/registry";

type Registered = Record<string, { annotations?: unknown }>;
type Register = (server: never) => void;

/** Each registration these registries make, by tool name. */
function registrationsOf(...registries: Register[]): Registered {
  const seen: Registered = {};
  const server = {
    registerTool: (name: string, config: { annotations?: unknown }) => {
      seen[name] = config;
    },
  } as never;
  for (const register of registries) register(server);
  return seen;
}

const markingsOf = (...registries: Register[]) =>
  Object.fromEntries(Object.entries(registrationsOf(...registries)).map(([name, config]) => [name, config.annotations]));

const LIFECYCLE: Register[] = [
  registerLifecyclePullPrimitives,
  registerScheduleProposalPrimitive,
  registerLentActionPrimitive,
  registerBoundScreenFillPrimitive,
  registerNamedAgentStartPrimitive,
];
const CONVERSATION: Register[] = [createAssistantMcpModule().registerCapabilities, registerChatPrimitives];
const OTHER: Register[] = [registerTriggerPrimitives, createConnectorInventoryMcpModule().registerCapabilities, registerBlogContentPrimitives];

/** A tool that only reads this instance's own store. */
const reads = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

/** A tool that writes, with the hints that are true for it. */
const writes = (title: string, ...hints: ("destructiveHint" | "idempotentHint" | "openWorldHint")[]) => ({
  title,
  readOnlyHint: false,
  destructiveHint: hints.includes("destructiveHint"),
  idempotentHint: hints.includes("idempotentHint"),
  openWorldHint: hints.includes("openWorldHint"),
});

describe("the markings of core's lifecycle, assistant, mention, trigger and single tools", () => {
  it("the lifecycle tools that show a card only read; the others write", () => {
    expect(markingsOf(...LIFECYCLE)).toStrictEqual({
      artifact_review_gates_list: reads("List waiting reviews"),
      artifact_review_gate_render: reads("Show a review"),
      verification_record_render: reads("Show a verification"),
      schedule_proposal_render: reads("Propose a schedule"),
      lifecycle_bound_card_decide: writes("Answer a card", "destructiveHint", "openWorldHint"),
      lifecycle_bound_screen_fill: writes("Fill in a form"),
      agent_named_start: writes("Start an agent", "destructiveHint", "openWorldHint"),
    });
  });

  it("the assistant thread and mention tools; reading a thread can store a turn's end status", () => {
    expect(markingsOf(...CONVERSATION)).toStrictEqual({
      assistant_send: writes("Send a message to an assistant", "destructiveHint", "openWorldHint"),
      assistant_thread_list: reads("List assistant threads"),
      assistant_thread_get: writes("Read an assistant thread", "destructiveHint", "idempotentHint"),
      chat_mentions_poll: reads("List pending mentions"),
      // A successful reply marks this assistant’s mention handled before the next call.
      chat_mention_reply: writes("Reply to a mention", "destructiveHint", "idempotentHint"),
    });
  });

  it("the trigger tools, the connector reads and the blog post update", () => {
    expect(markingsOf(...OTHER)).toStrictEqual({
      trigger_config_get: reads("Read a run's trigger"),
      trigger_config_set: writes("Set a run's trigger", "destructiveHint", "openWorldHint"),
      trigger_config_delete: writes("Delete a run's trigger", "destructiveHint", "idempotentHint", "openWorldHint"),
      connector_inventory_list: reads("List connectors"),
      appointment_schedules_list: writes("List booking pages", "destructiveHint", "idempotentHint"),
      blog_post_update: writes("Update a blog post", "destructiveHint"),
    });
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const all = registrationsOf(...LIFECYCLE, ...CONVERSATION, ...OTHER);
    expect(Object.keys(all)).toHaveLength(18);
    const host = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
    for (const [name, config] of Object.entries(all)) {
      const { annotations: _markings, ...unmarked } = config;
      // The marking's own answer (`onlyReads`, cinatra#6459) is no part of the chat class.
      const { onlyReads: _reads, ...plan } = planPrimitiveRegistration({ name, config, order: 0, host });
      const { onlyReads, ...unmarkedPlan } = planPrimitiveRegistration({ name, config: unmarked, order: 0, host });
      expect(onlyReads, name).toBe(false);
      expect(plan, name).toStrictEqual(unmarkedPlan);
    }
  });
});
