import { z } from "zod";
import type { McpRuntimeToolServer, McpToolMarkings } from "@cinatra-ai/mcp-server";
import {
  createPermissionsPrimitiveHandlers,
  inviteMemberSchema,
  updateMemberRoleSchema,
  updateUserPlatformRoleSchema,
  cancelInvitationSchema,
  removeMemberSchema,
  // role_grant CRUD primitives.
  roleGrantGrantSchema,
  roleGrantRevokeSchema,
  roleGrantListSchema,
} from "./handlers";

// `outward: {}` states that the tool acts outward on a person's behalf (cinatra#6473).
type ToolMeta = { description: string; inputSchema: z.ZodTypeAny; outward?: Record<string, never> };

const TOOL_META: Record<string, ToolMeta & { annotations: McpToolMarkings }> = {
  // Sends the invitation to the address.
  "permissions_members_invite": {
    outward: {},
    description: "Invite a new member to an organization by email, assigning them a role.",
    inputSchema: inviteMemberSchema,
    annotations: { title: "Invite a member", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  "permissions_members_update_role": {
    description: "Change the role of an existing organization member.",
    inputSchema: updateMemberRoleSchema,
    annotations: { title: "Change a member's role", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "permissions_members_remove": {
    description: "Remove a member from an organization.",
    inputSchema: removeMemberSchema,
    annotations: { title: "Remove a member", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "permissions_users_update_platform_role": {
    description: "Update a user's platform-level role (user or admin).",
    inputSchema: updateUserPlatformRoleSchema,
    annotations: { title: "Change a user's platform role", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "permissions_invitations_cancel": {
    description: "Cancel a pending organization membership invitation.",
    inputSchema: cancelInvitationSchema,
    annotations: { title: "Cancel an invitation", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  // Per-scope role_grant CRUD.
  "role_grant_grant": {
    description: "Grant a role (developer | release_manager | customer) to a user at a specific scope (user/team/organization/workspace/project). Idempotent; re-granting refreshes granted_by + granted_at.",
    inputSchema: roleGrantGrantSchema,
    annotations: { title: "Grant a role", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  "role_grant_revoke": {
    description: "Revoke an existing role grant at a specific scope.",
    inputSchema: roleGrantRevokeSchema,
    annotations: { title: "Revoke a role", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  "role_grant_list": {
    description: "List role grants — by user, by scope, or whole-org (admin only).",
    inputSchema: roleGrantListSchema,
    annotations: { title: "List role grants", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
};

export function registerPermissionsPrimitives(server: McpRuntimeToolServer) {
  const handlers = createPermissionsPrimitiveHandlers();

  for (const [name, handler] of Object.entries(handlers)) {
    const meta: ToolMeta = TOOL_META[name] ?? { description: name, inputSchema: z.object({}).passthrough() };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: meta.inputSchema,
        ...(meta.outward === undefined ? {} : { outward: meta.outward }),
        annotations: TOOL_META[name]?.annotations,
      },
      async (input) => {
        const result = await handler({
          primitiveName: name,
          input,
          actor: { actorType: "model", source: "agent" },
          mode: "agentic",
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: Array.isArray(result) ? { items: result } : typeof result === "object" && result !== null ? (result as Record<string, unknown>) : { result },
        };
      },
    );
  }
}
