import "server-only";

import type { ProjectGrant } from "@/lib/authz/actor-context";
import { readProjectById } from "@/lib/projects-store-dao";
import { assertProjectReadAccess } from "@/lib/sealed-room";

/** The project a save or a new chat's turn names. Anything but a text names none. */
export function readThreadProjectId(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

/**
 * THE PROJECT A CONVERSATION IS CREATED IN IS CHECKED HERE (cinatra#2815 S3).
 *
 * The mirror freezes the conversation's assignment scopes as it creates the
 * row, and the project it freezes is the one this request named. The column is
 * written once and no later turn can correct it, so an unchecked project is a
 * permanent grant: a person naming a project of another tenant would receive
 * that project's assigned skills in every turn of that conversation.
 *
 * TWO HALVES, BOTH REQUIRED, and they are the pair an agent-run surface
 * applies to a supplied project:
 *
 *   · TENANCY. The project row must belong to the acting organization. A
 *     platform administrator does NOT bypass this half: standing lets somebody
 *     read across projects, it does not make another tenant's project coherent
 *     with the organization this conversation is anchored in.
 *   · READABILITY. `assertProjectReadAccess` demands a read grant and lets a
 *     platform administrator through, exactly as it does on every other
 *     project-scoped surface. An unresolved grant axis fails closed there.
 *
 * ONE REFUSAL FOR BOTH, and it is the sealed-room answer: a project the caller
 * cannot reach must not be disclosed to exist, so "belongs to another tenant",
 * "no grant" and "no such row" are indistinguishable. REFUSED, never silently
 * dropped: a save that quietly discarded the project would look accepted and
 * leave the person with a conversation that is not in the project they named.
 */
export async function refuseUnreachableThreadProject(input: {
  projectId: string | null;
  orgId: string | null;
  projectGrants: ProjectGrant[];
  isAdmin: boolean;
}): Promise<Response | null> {
  if (!input.projectId) return null;
  const refusal = Response.json({ error: "Project not found" }, { status: 404 });
  if (!input.orgId) return refusal;
  const project = await readProjectById(input.projectId);
  if (!project || project.organizationId !== input.orgId) return refusal;
  try {
    assertProjectReadAccess(
      {
        projectGrants: input.projectGrants,
        ...(input.isAdmin ? { platformRole: "platform_admin" as const } : {}),
      },
      input.projectId,
    );
  } catch {
    return refusal;
  }
  return null;
}
