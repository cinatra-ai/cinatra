/**
 * Core's own tools declare the five markings with these values (cinatra#6471, fourth
 * stage: projects, project runs, permissions and role grants).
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
vi.mock("@/lib/auth-session", () => ({ getAuthSession: vi.fn(), isPlatformAdmin: vi.fn() }));

import { HOST_PRIMITIVE_OWNER_PACKAGE, HOST_PRIMITIVE_RELEASE_VERSION, planPrimitiveRegistration } from "@cinatra-ai/mcp-server/capability-plan";
import { registerProjectSeamPrimitives } from "@/lib/project-seam-mcp";
import { registerPermissionsPrimitives } from "../../../packages/permissions/src/mcp/registry";
import { registerProjectsPrimitives } from "../../../packages/projects/src/mcp/registry";

type Registered = Record<string, { annotations?: unknown }>;

/** Each registration a registry makes, by tool name. */
function registrationsOf(register: (server: never) => void): Registered {
  const seen: Registered = {};
  register({
    registerTool: (name: string, config: { annotations?: unknown }) => {
      seen[name] = config;
    },
  } as never);
  return seen;
}

const markingsOf = (register: (server: never) => void) =>
  Object.fromEntries(Object.entries(registrationsOf(register)).map(([name, config]) => [name, config.annotations]));

/** A tool that only reads; `openWorldHint` when it reads a system outside this instance. */
const reads = (title: string, openWorldHint = false) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint });

/** A tool that writes, with the hints that are true for it. */
const writes = (title: string, ...hints: ("destructiveHint" | "idempotentHint" | "openWorldHint")[]) => ({
  title,
  readOnlyHint: false,
  destructiveHint: hints.includes("destructiveHint"),
  idempotentHint: hints.includes("idempotentHint"),
  openWorldHint: hints.includes("openWorldHint"),
});

describe("the markings of core's project, permission and role grant tools", () => {
  it("the project tools", () => {
    expect(markingsOf(registerProjectsPrimitives)).toStrictEqual({
      projects_get: reads("Read a project"),
      projects_list: reads("List projects"),
      projects_create: writes("Create a project"),
      projects_update: writes("Update a project", "destructiveHint", "idempotentHint"),
      projects_archive: writes("Archive a project", "destructiveHint", "idempotentHint"),
      projects_unarchive: writes("Unarchive a project", "destructiveHint", "idempotentHint"),
      project_access_grant: writes("Grant project access", "destructiveHint", "idempotentHint"),
      project_access_revoke: writes("Revoke project access", "destructiveHint", "idempotentHint"),
      project_access_list: reads("List project access"),
      project_access_check: reads("Check project access"),
      project_agent_template_bindings_create: writes("Pin an agent to a project", "destructiveHint", "idempotentHint"),
      project_agent_template_bindings_update: writes("Update a pinned agent", "destructiveHint", "idempotentHint"),
      project_agent_template_bindings_delete: writes("Unpin an agent from a project", "destructiveHint", "idempotentHint"),
      project_agent_template_bindings_list: reads("List pinned agents"),
    });
  });

  it("the project run tools, which reach the project management system outside this instance", () => {
    expect(markingsOf(registerProjectSeamPrimitives)).toStrictEqual({
      project_instantiate: writes("Set up a project from a template", "destructiveHint", "openWorldHint"),
      project_tick_context: reads("Read a project's work items", true),
      project_dispatch_worker: writes("Start a project worker agent", "destructiveHint", "openWorldHint"),
    });
  });

  it("the permission and role grant tools", () => {
    expect(markingsOf(registerPermissionsPrimitives)).toStrictEqual({
      permissions_members_invite: writes("Invite a member", "openWorldHint"),
      permissions_members_update_role: writes("Change a member's role", "destructiveHint", "idempotentHint"),
      permissions_members_remove: writes("Remove a member", "destructiveHint", "idempotentHint"),
      permissions_users_update_platform_role: writes("Change a user's platform role", "destructiveHint"),
      permissions_invitations_cancel: writes("Cancel an invitation", "destructiveHint", "idempotentHint"),
      role_grant_grant: writes("Grant a role", "destructiveHint"),
      role_grant_revoke: writes("Revoke a role", "destructiveHint", "idempotentHint"),
      role_grant_list: reads("List role grants"),
    });
  });

  it("a core tool's plan, and so its chat class, is the same with and without the markings", () => {
    const all: Registered = {
      ...registrationsOf(registerProjectsPrimitives),
      ...registrationsOf(registerProjectSeamPrimitives),
      ...registrationsOf(registerPermissionsPrimitives),
    };
    expect(Object.keys(all)).toHaveLength(25);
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
