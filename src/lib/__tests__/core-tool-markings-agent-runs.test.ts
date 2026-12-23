/**
 * Core's own tools declare the five markings with these values (cinatra#6471, sixth
 * stage: the run, run trigger, run message and run-scoped email tools of the agents
 * package).
 *
 * scripts/audit/tool-markings-gate.mjs checks that a tool declares the markings, not that
 * they are true. This file pins the value each tool was reviewed with, as the registration
 * makes them: a changed value or a missing `annotations` object fails until the table is
 * changed with it. The same registry also holds the agent definition and source tools; a
 * tool that is not in the table is not read here.
 */
// red-first-expect: to strictly equal
// red-first-pin: a core tool's plan, and so its chat class, is the same with and without the markings
import { beforeAll, describe, expect, it, vi } from "vitest";

// Only the registrations are read, no handler is called: the sign-in modules and the
// tools of the published agents, which need the instance's own store, are not loaded.
vi.mock("@/lib/auth", () => ({ auth: { api: {} } }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(),
  resolveActorGrantsForUserInOrg: vi.fn(),
}));
vi.mock("../../../packages/agents/src/mcp/agent-tools-registry", () => ({ registerPublishedAgentTools: async () => undefined }));
vi.mock("../../../packages/agents/src/mcp/discovery", () => ({ registerAgentBuilderDiscovery: () => undefined }));

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { registerAgentBuilderPrimitives } from "../../../packages/agents/src/mcp/registry";

type Config = { annotations?: unknown };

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

const RUNS = {
  agent_run: writes("Run an agent", "destructiveHint", "openWorldHint"),
  agent_run_get: reads("Read an agent run"),
  agent_run_list: reads("List agent runs"),
  agent_run_messages_list: reads("List an agent run's messages"),
  agent_run_hitl_prompts_list: reads("List a run's captured prompts"),
  agent_run_hitl_prompts_exclude: writes("Exclude a run's captured prompts", "destructiveHint", "idempotentHint"),
  agent_run_update: writes("Move an agent run to a project", "destructiveHint", "idempotentHint"),
  agent_run_move_with_outputs: writes("Move an agent run and its outputs to a project", "destructiveHint", "idempotentHint"),
  agent_run_resume: writes("Resume an agent run", "destructiveHint", "openWorldHint"),
  agent_run_stop: writes("Stop an agent run", "destructiveHint", "idempotentHint"),
  agent_runs_stop: writes("Stop several agent runs", "destructiveHint"),
};
const TRIGGERS = {
  agent_run_trigger_get: reads("Read an agent run's trigger"),
  agent_run_trigger_set: writes("Set an agent run's trigger", "destructiveHint", "openWorldHint"),
  agent_run_trigger_delete: writes("Delete an agent run's trigger", "destructiveHint", "idempotentHint", "openWorldHint"),
};
const EMAIL = {
  email_test_delivery_parse_action: reads("Read a test send answer"),
  campaign_test_send_plan: writes("Plan a test send"),
  email_test_delivery_run_send: writes("Send test emails", "destructiveHint", "openWorldHint"),
  email_outreach_initial_drafts_update: writes("Save reviewed email drafts", "destructiveHint", "idempotentHint"),
  email_outreach_recipients_update: writes("Save reviewed recipients", "destructiveHint", "idempotentHint"),
};

describe("the markings of core's agent run, trigger and run-scoped email tools", () => {
  const seen = new Map<string, Config>();
  beforeAll(async () => {
    await registerAgentBuilderPrimitives({ registerTool: (name: string, config: Config) => void seen.set(name, config) } as never);
  });
  const declared = (table: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(table).map((name) => [name, seen.get(name)?.annotations]));

  it("the run tools that show a run only read; the others write", () => {
    expect(declared(RUNS)).toStrictEqual(RUNS);
  });

  it("the trigger tools; a saved or deleted trigger also reaches the project management system", () => {
    expect(declared(TRIGGERS)).toStrictEqual(TRIGGERS);
  });

  it("the run-scoped email tools; only the send reaches an outside system", () => {
    expect(declared(EMAIL)).toStrictEqual(EMAIL);
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const names = Object.keys({ ...RUNS, ...TRIGGERS, ...EMAIL });
    expect(names).toHaveLength(19);
    const host = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
    for (const name of names) {
      const config = seen.get(name);
      expect(config, name).toBeDefined();
      const { annotations: _markings, ...unmarked } = config as Config;
      expect(planPrimitiveRegistration({ name, config: config as Config, order: 0, host }), name).toStrictEqual(
        planPrimitiveRegistration({ name, config: unmarked, order: 0, host }),
      );
    }
  });
});
