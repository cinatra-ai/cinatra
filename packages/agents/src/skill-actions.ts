"use server";

import {
  createInProcessPrimitiveTransport,
  invokePrimitive,
  type PrimitiveActorContext,
} from "@cinatra-ai/mcp-client";
import { deriveSkillRegistration } from "@cinatra-ai/skills";
import { createSkillsPrimitiveHandlers } from "@cinatra-ai/skills/mcp-handlers";
import { getAuthSession } from "@/lib/auth-session";

const ACTOR: PrimitiveActorContext = { actorType: "human", source: "ui" };

type SkillItem = { id: string; name: string; description: string; packageName?: string };

/**
 * The signed-in caller as the actor of a skills read (cinatra#5313).
 *
 * The access check of the read decides per user, so the actor must carry the
 * caller's user id: without it the check sees no user and hides every skill a
 * member may read. The id comes from the session only, never from a caller.
 * No session (or a session read that fails) keeps the actor without a user,
 * which the check treats as before.
 */
async function sessionActor(): Promise<PrimitiveActorContext> {
  try {
    const userId = (await getAuthSession())?.user?.id;
    return typeof userId === "string" && userId.length > 0 ? { ...ACTOR, userId } : ACTOR;
  } catch {
    return ACTOR;
  }
}

async function callSkills<T>(
  primitiveName: string,
  input: Record<string, unknown>,
  actor: PrimitiveActorContext = ACTOR,
): Promise<T> {
  const transport = createInProcessPrimitiveTransport(createSkillsPrimitiveHandlers({ metadataOnly: true }));
  return invokePrimitive<Record<string, unknown>, T>(transport, {
    primitiveName,
    input,
    actor,
    mode: "deterministic",
  });
}

// listPersonalSkillsForAgent returns a plain array (not { items: [] })
export async function fetchPersonalSkillsForAgent(agentId: string): Promise<SkillItem[]> {
  const result = await callSkills<SkillItem[]>("skills_personal_list_for_agent", { agentId });
  return Array.isArray(result) ? result : [];
}

/**
 * The skill id the catalog knows `<slug>` of the package the step names by.
 *
 * There is ONE derivation of a registered skill id: `deriveSkillRegistration`
 * in `@cinatra-ai/skills` (the same call registration makes). It decides the id
 * from the package's manifest name and its directory name, so a few packages
 * register under another id than their own name; this function calls it and
 * keeps no rule of its own. Its two inputs come from the step's package
 * reference: the full scoped package name (`@vendor/name`, or `vendor/name`)
 * of ANY scope as it is, or a bare scope-less slug, the legacy spelling
 * written before steps named a scope, which is read as a package of the first
 * vendor scope ONLY as that fallback. The directory name is the last segment
 * of the package name (the only directory `deriveSkillRegistration` treats
 * specially is named exactly so).
 *
 * `null` when registration refuses the package (a reserved namespace).
 */
function stepSkillId(slug: string, packageSlug: string): string | null {
  const fullName = packageSlug.includes("/") ? packageSlug : `@cinatra-ai/${packageSlug}`;
  const packageName = fullName.startsWith("@") ? fullName : `@${fullName}`;
  const pkgDirName = packageName.split("/").pop() ?? packageName;
  try {
    return deriveSkillRegistration(packageName, pkgDirName, slug).skillId;
  } catch {
    return null;
  }
}

/**
 * Fetches a step-specific system skill by slug + optional package.
 * Looks up the skill id registration derives (`stepSkillId`) and calls
 * skills_installed_get directly — this surfaces system/monorepo skills that
 * skills_installed_list omits due to catalog sync filtering.
 */
export async function fetchSkillsBySlug(slug: string, packageSlug?: string): Promise<SkillItem[]> {
  if (!packageSlug) return [];
  const skillId = stepSkillId(slug, packageSlug);
  if (!skillId) return [];
  try {
    const result = await callSkills<Record<string, unknown>>(
      "skills_installed_get",
      { skillId },
      await sessionActor(),
    );
    if (!result?.id) return [];
    return [{
      id: String(result.id),
      name: String(result.name ?? result.slug ?? slug),
      description: String(result.description ?? ""),
      packageName: result.packageName ? String(result.packageName) : undefined,
    }];
  } catch {
    return [];
  }
}

// Fetches installed skills assigned to the agent, resolved with name + description.
export async function fetchInstalledSkillsForAgent(agentId: string): Promise<SkillItem[]> {
  const actor = await sessionActor();
  const resolved = await callSkills<{ skillIds: string[] }>("skills_installed_resolve_for_agent", { agentId }, actor);
  const assignedIds = new Set(resolved.skillIds ?? []);
  if (assignedIds.size === 0) return [];

  // Page through installed skills and collect those in the assigned set.
  const collected: SkillItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await callSkills<{ items: Array<SkillItem & { packageName?: string }>; nextCursor?: string }>("skills_installed_list", {
      limit: 200,
      ...(cursor ? { cursor } : {}),
    }, actor);
    for (const skill of page.items ?? []) {
      if (assignedIds.has(skill.id)) {
        collected.push({ id: skill.id, name: skill.name, description: skill.description, packageName: skill.packageName });
      }
    }
    cursor = page.nextCursor;
  } while (cursor && collected.length < assignedIds.size);

  return collected;
}
