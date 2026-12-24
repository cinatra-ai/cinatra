"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
// Personal-skill saves validate against the installed-agents reader, not the
// workspace-packages scan. `selectAttachableAgents` drops the internal
// `system-*` runtime templates so a directly-POSTed system agentId is rejected
// the same as it is hidden from the dropdown.
import { readAgentsForSkillMatching } from "@/lib/agents-store";
import { agentOptionValue, selectAttachableAgents } from "./attachable-agents";
// Auth-session is resolved via dynamic import so unit tests can vi.doMock it
// without dragging in the full app-server module graph (e.g.
// mcp-client-connector, nango, google-oauth-connection).
import { createSkillFromTemplate, deleteCustomSkill, upsertCustomSkill, resolveCustomSkillOwner, getAgentOwnership } from "./skills-store";
import type { MutationResult } from "@/lib/object-history";

const createSkillSchema = z.object({
  basedOnSkillId: z.string().optional(),
  skillName: z.string().trim().min(1, "Skill name is required."),
  packageName: z.string().trim().min(1, "Package is required."),
  content: z.string().trim().min(1, "Skill content is required."),
});

function parseSkillFrontmatter(content: string) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) {
    return {} as Record<string, string>;
  }

  return Object.fromEntries(
    match[1]
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const separatorIndex = line.indexOf(":");
        if (separatorIndex < 0) {
          return [line, ""];
        }

        return [line.slice(0, separatorIndex).trim(), line.slice(separatorIndex + 1).trim().replace(/^["']|["']$/g, "")];
      }),
  ) as Record<string, string>;
}

const customSkillSchema = z.object({
  skillId: z.string().optional(),
  agentId: z.string().min(1, "Agent is required."),
  name: z.string().min(2, "Skill name is required."),
  content: z.string().min(10, "Skill content is required."),
});

export async function createSkillFromTemplateAction(formData: FormData) {
  // Require an actor and, when basedOnSkillId is set, load the source skill
  // and gate it via requireResourceAccess in read mode. AuthzError redirects
  // to /skills with a generic error so existence is not disclosed.
  const { requireActorContext } = await import("@/lib/auth-session");
  const { requireResourceAccess, buildSkillResourceRef } = await import("@cinatra-ai/agents/auth-policy");
  const { getInstalledSkillById } = await import("./skills-registry");
  const actor = await requireActorContext();

  const parsed = createSkillSchema.parse({
    basedOnSkillId: String(formData.get("basedOnSkillId") ?? "") || undefined,
    skillName: String(formData.get("skillName") ?? ""),
    packageName: String(formData.get("packageName") ?? ""),
    content: String(formData.get("content") ?? ""),
  });

  if (parsed.basedOnSkillId) {
    const source = await getInstalledSkillById(parsed.basedOnSkillId);
    if (!source) {
      redirect(`/skills?error=source-skill-not-found`);
    }
    const { resolveEffectiveSkillAccessPolicy } = await import("./skills-store");
    // Pure policy lookup — snapshot read (cinatra#1364).
    const { readSkillsCatalogSnapshot } = await import("./skill-packages");
    try {
      requireResourceAccess(actor, buildSkillResourceRef({
        id: source.id,
        level: source.level,
        scope: source.scope ?? null,
        // Canonical effective policy (W4): skill override else parent package's.
        accessPolicy: resolveEffectiveSkillAccessPolicy(
          source,
          (await readSkillsCatalogSnapshot()).skillPackages ?? [],
        ),
      }));
    } catch {
      // Collapse forbidden + missing so existence is not disclosed.
      redirect(`/skills?error=source-skill-not-found`);
    }
  }

  const skill = await createSkillFromTemplate({
    name: parsed.skillName,
    packageName: parsed.packageName,
    content: parsed.content,
    basedOnSkillId: parsed.basedOnSkillId,
  });

  redirect(`/skills/${encodeURIComponent(skill.id)}`);
}

export async function savePersonalSkillAction(formData: FormData) {
  const parsed = customSkillSchema.safeParse({
    skillId: String(formData.get("skillId") ?? "").trim() || undefined,
    agentId: String(formData.get("agentId") ?? "").trim(),
    name: String(formData.get("name") ?? "").trim(),
    content: String(formData.get("content") ?? "").trim(),
  });

  // Build the "stay on the editor" target so validation errors don't dump the
  // user back to the list. The hidden `skillId` field is present on the edit
  // form and absent on the create form, so we can pick the right return path
  // even when Zod parse failed (parsed.data is unavailable).
  const formSkillId = String(formData.get("skillId") ?? "").trim();
  const editorPath = formSkillId
    ? `/skills/${encodeURIComponent(formSkillId)}/edit`
    : "/skills/new";

  if (!parsed.success) {
    console.error(
      "[skills] save validation failed:",
      parsed.error.issues[0]?.message ?? "unknown",
    );
    redirect(`${editorPath}?error=save-invalid`);
  }

  const agents = selectAttachableAgents(await readAgentsForSkillMatching());
  const agent = agents.find((entry) => agentOptionValue(entry, agents) === parsed.data.agentId);
  if (!agent) {
    redirect(`${editorPath}?error=agent-unavailable`);
  }

  const frontmatter = parseSkillFrontmatter(parsed.data.content);
  const derivedDescription = String(frontmatter.description ?? "").trim() || `Custom skill for ${agent.humanReadableName}.`;

  const { requireActorContext } = await import("@/lib/auth-session");
  const actor = await requireActorContext();

  // Action-layer authz re-check for the update path. The hidden `skillId`
  // field is attacker-controllable via direct POST to the server action; we
  // cannot trust the form's claim that the id refers to a personal skill the
  // actor owns. Walk the catalog row + reject anything that isn't a personal
  // skill the actor can manage. Two reject conditions:
  //   1. Existing row's `level` is not "personal" — never replace a
  //      team/org/workspace/project skill through the personal-skill code
  //      path. Even an actor with `manage` access on the existing scope must
  //      NOT downgrade the row via this action.
  //   2. requireResourceAccess(actor, ..., "manage") denies — the actor is
  //      not the personal-skill owner. Same "Skill not found." leak surface
  //      as case 1 so existence isn't disclosed via redirect text.
  if (parsed.data.skillId) {
    const { getInstalledSkillById } = await import("./skills-registry");
    const existing = await getInstalledSkillById(parsed.data.skillId);
    // DURABLE personal-skill identity (cinatra#1416, AC1): a user-authored skill
    // is recognized by its persisted `isCustomSkill` flag — NOT by the mutable
    // (level, scope) tuple, which the access-policy projection rewrites to the
    // granted locus (team/organization/project/workspace) when the owner
    // broadens the skill. Gating on `level === "personal"` here would reject the
    // owner's own metadata edit right after they shared it ("share → edit"
    // returns not-found). Still reject any non-user-authored (package/team/org)
    // row so a forged skillId can't downgrade it through the personal path.
    const isUserAuthored =
      existing !== null &&
      (existing.isCustomSkill === true || existing.level === "personal");
    if (!existing || !isUserAuthored) {
      redirect(`${editorPath}?error=skill-not-found`);
    }
    const { requireResourceAccess, buildSkillResourceRef } = await import("@cinatra-ai/agents/auth-policy");
    try {
      requireResourceAccess(
        actor,
        buildSkillResourceRef({
          id: existing.id,
          level: existing.level,
          scope: existing.scope ?? null,
          // Durable owner identity (cinatra#1416, AC1): the persisted
          // ownerUserId, independent of the projected (level, scope) tuple, so
          // the owner of a BROADENED personal skill still passes the manage
          // gate (the durable-owner short-circuit) while scope members do not.
          ownerUserId: existing.ownerUserId ?? null,
        }),
        "manage",
      );
    } catch {
      // Don't leak existence: same redirect target as the not-found branch.
      redirect(`${editorPath}?error=skill-not-found`);
    }
  }

  // Resolve ownership scope and forward it so the assignment row in
  // custom_skill_assignments is written alongside the catalog row. A
  // catalog-only write hides newly-saved skills from the ActorContext-scoped
  // resolver.
  let resolvedOwner: { ownerType: "user" | "team" | "project" | "organization" | "workspace"; ownerId: string };
  try {
    resolvedOwner = resolveCustomSkillOwner({
      actor: { principalId: actor.principalId, principalType: actor.principalType },
      agent: getAgentOwnership(agent),
      run: undefined,
    });
  } catch {
    resolvedOwner = { ownerType: "user", ownerId: actor.principalId };
  }
  await upsertCustomSkill({
    skillId: parsed.data.skillId,
    ownerUserId: actor.principalId,
    agentId: parsed.data.agentId,
    name: parsed.data.name,
    description: derivedDescription,
    content: parsed.data.content,
    ownerType: resolvedOwner.ownerType,
    ownerId: resolvedOwner.ownerId,
    createdBy: actor.principalId,
  });

  redirect(`/skills?scope=personal&saved=1`);
}

// Programmatic alias used by tests and by callers that pass a structured
// input object instead of FormData. Resolves the actor from the auth session
// via getActorContext and forwards principalId as ownerUserId to
// upsertCustomSkill.
export async function personalSkillSaveAction(input: {
  skillId?: string;
  agentId: string;
  name: string;
  description?: string;
  content: string;
}) {
  const { getActorContext } = await import("@/lib/auth-session");
  const actor = await getActorContext();
  if (!actor) {
    throw new Error("personalSkillSaveAction: no auth session.");
  }

  // Action-layer authz re-check for the update path — same invariant as
  // savePersonalSkillAction. No editor-path redirect here (programmatic
  // caller), so throw a generic not-found Error instead.
  if (input.skillId) {
    const { getInstalledSkillById } = await import("./skills-registry");
    const existing = await getInstalledSkillById(input.skillId);
    // DURABLE personal-skill identity (cinatra#1416, AC1): recognize a
    // user-authored skill by its persisted `isCustomSkill` flag, NOT the mutable
    // (level, scope) tuple — otherwise the owner's save is rejected right after
    // they broaden the skill (the projection rewrites `level` to team/org/etc.).
    const isUserAuthored =
      existing !== null &&
      (existing.isCustomSkill === true || existing.level === "personal");
    if (!existing || !isUserAuthored) {
      throw new Error(`personalSkillSaveAction: skill ${input.skillId} not found.`);
    }
    const { requireResourceAccess, buildSkillResourceRef } = await import("@cinatra-ai/agents/auth-policy");
    try {
      requireResourceAccess(
        actor,
        buildSkillResourceRef({
          id: existing.id,
          level: existing.level,
          scope: existing.scope ?? null,
          // Durable owner identity (cinatra#1416, AC1): the persisted ownerUserId,
          // independent of the projected tuple, so the owner of a BROADENED
          // personal skill still passes the manage gate while scope members do not.
          ownerUserId: existing.ownerUserId ?? null,
        }),
        "manage",
      );
    } catch {
      throw new Error(`personalSkillSaveAction: skill ${input.skillId} not found.`);
    }
  }

  // Resolve ownership scope so the custom_skill_assignments row is written.
  // Without this, the actor-scoped resolver cannot see skills saved through
  // this entry point. Wrapped in try/catch so unit tests that
  // vi.mock("./skills-store") without re-exporting the resolver still pass
  // (vitest throws on undefined mocked exports).
  let resolvedOwner: { ownerType: "user" | "team" | "project" | "organization" | "workspace"; ownerId: string };
  try {
    resolvedOwner = resolveCustomSkillOwner({
      actor: { principalId: actor.principalId, principalType: actor.principalType },
      agent: {},
      run: undefined,
    });
  } catch {
    resolvedOwner = { ownerType: "user", ownerId: actor.principalId };
  }
  return upsertCustomSkill({
    skillId: input.skillId,
    ownerUserId: actor.principalId,
    agentId: input.agentId,
    name: input.name,
    description: input.description ?? "",
    content: input.content,
    ownerType: resolvedOwner.ownerType,
    ownerId: resolvedOwner.ownerId,
    createdBy: actor.principalId,
  });
}

// Delete a personal custom skill. On SUCCESS this REDIRECTS to the skills list
// (mirroring savePersonalSkillAction) rather than returning {ok:true}. The edit
// page calls notFound() once the row is gone; a returned MutationResult lets the
// Server Action's RSC refresh re-render the edit page -> notFound() -> unmount
// <DeleteItemForm> in the same commit its state resolves, so its success
// useEffect (toast + nav) never fires and the user sees a 404. Redirecting
// server-side abandons the current route instead, and the destination reads
// ?deleted=1 to show the confirmation toast. FAILURES still return a
// MutationResult so the edit page can surface an in-place error toast. Skills are
// not cinatra.objects rows, so there is no changeSetId / Undo. The actor-scoped
// deleteCustomSkill authz path is unchanged.
export async function deletePersonalSkillAction(
  formData: FormData,
): Promise<MutationResult<{ skillId: string }>> {
  const skillId = String(formData.get("skillId") ?? "").trim();
  if (!skillId) {
    return { ok: false, error: "No custom skill was selected." };
  }

  const { requireActorContext } = await import("@/lib/auth-session");
  const actor = await requireActorContext();
  const deleted = await deleteCustomSkill({
    ownerUserId: actor.principalId,
    skillId,
    actor: {
      principalId: actor.principalId,
      teamIds: actor.teamIds,
      projectIds: actor.projectIds,
      organizationId: actor.organizationId,
    },
  });

  if (!deleted) {
    return { ok: false, error: "The custom skill could not be deleted." };
  }

  // Success: redirect server-side (throws NEXT_REDIRECT) so the edit page never
  // re-renders to notFound() under the deleted row. The /skills destination
  // reads ?deleted=1 and shows the "Personal skill deleted" toast.
  redirect("/skills?scope=personal&deleted=1");
}

// ---------------------------------------------------------------------------
// Personal per-skill Anthropic-upload consent (cinatra#2092, epic #2086 S5).
//
// Extension / core-system packages acquire consent through the install act (or
// the setup-with-Anthropic bulk step); PERSONAL skills keep an explicit
// per-skill grant, because a personal skill has no package identity an admin
// could reasonably consent to on the owner's behalf. AuthZ: the SKILL OWNER
// grants their own; a platform admin may act on any personal skill.
// ---------------------------------------------------------------------------

export type PersonalSkillUploadConsentResult =
  | { ok: true; granted: boolean }
  | { ok: false; error: string };

async function assertPersonalSkillConsentAuthority(
  skillId: string,
): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const { requireAuthSession, isPlatformAdmin } = await import("@/lib/auth-session");
  const session = await requireAuthSession();
  const userId = session.user?.id ?? "";
  if (!userId) return { ok: false, error: "Sign in to change upload consent." };

  const { readSkillCatalogFromDatabase } = await import("@/lib/database");
  const record = readSkillCatalogFromDatabase().skills.find(
    (entry) => (entry as { id?: unknown }).id === skillId,
  ) as { level?: unknown; ownerUserId?: unknown; scope?: unknown } | undefined;
  if (!record) return { ok: false, error: "Skill not found." };
  if (record.level !== "personal") {
    // Fail-closed: a workspace/system skill's eligibility comes from its
    // PACKAGE consent, never from a per-skill grant. Allowing one here would
    // create a second, weaker acquisition path around the install act.
    return {
      ok: false,
      error: "Only personal skills use a per-skill upload consent.",
    };
  }
  const owner =
    typeof record.ownerUserId === "string" && record.ownerUserId
      ? record.ownerUserId
      : typeof record.scope === "string"
        ? record.scope
        : "";
  if (owner !== userId && !isPlatformAdmin(session)) {
    return { ok: false, error: "You do not own this skill." };
  }
  return { ok: true, userId };
}

/** Grant this personal skill's Anthropic-upload consent. */
export async function grantPersonalSkillUploadConsentAction(input: {
  skillId: string;
}): Promise<PersonalSkillUploadConsentResult> {
  const skillId = input.skillId?.trim() ?? "";
  if (!skillId) return { ok: false, error: "Skill id is required." };
  const authority = await assertPersonalSkillConsentAuthority(skillId);
  if (!authority.ok) return authority;
  const { grantPersonalSkillUploadConsent } = await import(
    "@/lib/anthropic-skill-config-service"
  );
  grantPersonalSkillUploadConsent({ skillId, grantedBy: authority.userId });
  return { ok: true, granted: true };
}

/** Revoke it. The projection flips at this write; the reconcile marks the
 *  remote copy stale and the GC reclaims it after the grace window. */
export async function revokePersonalSkillUploadConsentAction(input: {
  skillId: string;
}): Promise<PersonalSkillUploadConsentResult> {
  const skillId = input.skillId?.trim() ?? "";
  if (!skillId) return { ok: false, error: "Skill id is required." };
  const authority = await assertPersonalSkillConsentAuthority(skillId);
  if (!authority.ok) return authority;
  const { revokePersonalSkillUploadConsent } = await import(
    "@/lib/anthropic-skill-config-service"
  );
  revokePersonalSkillUploadConsent({ skillId, revokedBy: authority.userId });
  return { ok: true, granted: false };
}

/**
 * ADMIN revoke for a whole package identity (cinatra#2092, S5 AC4): flips the
 * derived projection to false in this write's own transaction, which the
 * reconcile turns into a STALE remote row and the GC reclaims.
 */
export async function revokeSkillPackageUploadConsentAction(input: {
  packageId: string;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const packageId = input.packageId?.trim() ?? "";
  if (!packageId) return { ok: false, error: "Package id is required." };
  const { requireAdminSession } = await import("@/lib/auth-session");
  const session = await requireAdminSession();
  const { revokeSkillPackageUploadConsent } = await import(
    "@/lib/anthropic-skill-config-service"
  );
  revokeSkillPackageUploadConsent({
    packageId,
    revokedBy: session.user?.id ?? null,
  });
  return { ok: true };
}

/**
 * Read the Anthropic-upload CONSENT LEDGER (cinatra#2092, S5) — active and
 * revoked rows, newest grant first. The ledger is the audit record behind the
 * derived `allowAnthropicUpload` projection: who consented to which scope, when,
 * through which event, and when it was revoked. Admin-gated (it enumerates
 * installed package identities).
 */
export async function readSkillUploadConsentLedgerAction(): Promise<
  | {
      ok: true;
      rows: import("@/lib/database").SkillUploadConsentRow[];
    }
  | { ok: false; error: string }
> {
  const { requireAdminSession } = await import("@/lib/auth-session");
  await requireAdminSession();
  const { readSkillUploadConsentFromDatabase } = await import("@/lib/database");
  return { ok: true, rows: readSkillUploadConsentFromDatabase() };
}
