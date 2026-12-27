/**
 * Core's own tools declare the five markings with these values (cinatra#6471, last stage:
 * the agent definition, version and source tools, the artifact and skill package tools,
 * the agent proposal tools and the list of agent runs).
 *
 * scripts/audit/tool-markings-gate.mjs checks that a tool declares the markings, not that
 * they are true. This file pins the value each tool was reviewed with, as the registration
 * makes them: a changed value or a missing `annotations` object fails until the table is
 * changed with it.
 */
// red-first-expect: expected undefined to be false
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

const values = (title: string, readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean) => ({
  title,
  readOnlyHint,
  destructiveHint,
  idempotentHint,
  openWorldHint,
});

/** A tool that only reads what this instance holds. */
const reads = (title: string) => values(title, true, false, true, false);

/** A tool that writes, with the hints that are true for it. */
const writes = (title: string, ...hints: ("destructiveHint" | "idempotentHint" | "openWorldHint")[]) =>
  values(title, false, hints.includes("destructiveHint"), hints.includes("idempotentHint"), hints.includes("openWorldHint"));

const TEMPLATES = {
  // Lists the tools of the saved outside MCP servers, then asks the model; it saves
  // nothing but the records of the call itself.
  agent_compile: values("Compile an agent definition", true, false, true, true),
  agent_save: writes("Save an agent template"),
  agent_list: reads("List agent templates"),
  agent_get: reads("Read an agent template"),
  agent_delete: writes("Delete an agent template", "destructiveHint", "idempotentHint"),
  agent_template_duplicate: writes("Duplicate an agent template"),
  agent_update: writes("Update an agent template", "destructiveHint"),
  agent_export: reads("Export an agent package"),
  agent_import: writes("Import an agent package", "destructiveHint"),
  // Asks the package registry.
  agent_registry_list: values("List agent packages in the registry", true, false, true, true),
  agent_version_list: reads("List an agent's versions"),
  agent_version_get: reads("Read an agent version"),
  agent_version_diff: reads("Compare two agent versions"),
  agent_version_rollback: writes("Restore an agent version", "destructiveHint"),
  agents_list: reads("List agent runs by agent"),
};
const SOURCES = {
  agent_source_list: reads("List agent source files"),
  agent_source_read: reads("Read an agent source file"),
  agent_source_write: writes("Write an agent definition file", "destructiveHint"),
  agent_source_write_files: writes("Write an agent's package files", "destructiveHint"),
  agent_source_validate: reads("Validate an agent definition"),
  // Saves the package's skills to the skill catalog, which can be copied to the model provider.
  agent_source_compile: writes("Compile an agent's source", "destructiveHint", "openWorldHint"),
  agent_source_review: reads("Review an agent's source"),
  artifact_source_write: writes("Write an artifact package", "destructiveHint"),
  artifact_source_validate: reads("Validate an artifact package"),
  artifact_source_compile: reads("Check an artifact package"),
  skill_source_write: writes("Write a skill package", "destructiveHint"),
  skill_source_validate: reads("Validate a skill package"),
  skill_source_compile: reads("Check a skill package"),
};
const PROPOSALS = {
  // Progress notifications are deduplicated by recipient, run and milestone.
  agent_creation_review: writes("Review an agent proposal", "idempotentHint"),
  // Each blocked review counts against the author's quota.
  agent_creation_request_edit: writes("Resubmit an agent proposal", "destructiveHint", "openWorldHint"),
  agent_creation_request_list: reads("List agent proposals"),
  agent_creation_request_get: reads("Read an agent proposal"),
};

describe("the markings of core's agent definition, source and proposal tools", () => {
  const seen = new Map<string, Config>();
  beforeAll(async () => {
    await registerAgentBuilderPrimitives({ registerTool: (name: string, config: Config) => void seen.set(name, config) } as never);
  });
  const declared = (table: Record<string, unknown>) =>
    Object.fromEntries(Object.keys(table).map((name) => [name, seen.get(name)?.annotations]));

  it("the template and version tools; the lists and reads only read", () => {
    expect(declared(TEMPLATES)).toStrictEqual(TEMPLATES);
  });

  it("the source tools; a check of a package stores nothing", () => {
    expect(declared(SOURCES)).toStrictEqual(SOURCES);
  });

  it("the proposal tools", () => {
    expect(declared(PROPOSALS)).toStrictEqual(PROPOSALS);
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const names = Object.keys({ ...TEMPLATES, ...SOURCES, ...PROPOSALS });
    expect(names).toHaveLength(32);
    const host = { packageName: HOST_PRIMITIVE_OWNER_PACKAGE, version: HOST_PRIMITIVE_RELEASE_VERSION };
    for (const name of names) {
      const config = seen.get(name);
      expect(config, name).toBeDefined();
      const { annotations: _markings, ...unmarked } = config as Config;
      // The marking's own answer (`onlyReads`, cinatra#6459) is no part of the chat class.
      const { onlyReads: _reads, ...plan } = planPrimitiveRegistration({ name, config: config as Config, order: 0, host });
      const { onlyReads, ...unmarkedPlan } = planPrimitiveRegistration({ name, config: unmarked, order: 0, host });
      expect(onlyReads, name).toBe(false);
      expect(plan, name).toStrictEqual(unmarkedPlan);
    }
  });
});
