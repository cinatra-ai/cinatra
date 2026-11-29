"use server";

import {
  createInProcessPrimitiveTransport,
  invokePrimitive,
  type PrimitiveActorContext,
} from "@cinatra-ai/mcp-client";
import { createSkillsPrimitiveHandlers } from "@cinatra-ai/skills/mcp-handlers";

const ACTOR: PrimitiveActorContext = { actorType: "human", source: "ui" };

type SkillItem = { id: string; name: string; description: string; packageName?: string };

async function callSkills<T>(primitiveName: string, input: Record<string, unknown>): Promise<T> {
  const transport = createInProcessPrimitiveTransport(createSkillsPrimitiveHandlers());
  return invokePrimitive<Record<string, unknown>, T>(transport, {
    primitiveName,
    input,
    actor: ACTOR,
    mode: "deterministic",
  });
}

// listPersonalSkillsForAgent returns a plain array (not { items: [] })
export async function fetchPersonalSkillsForAgent(agentId: string): Promise<SkillItem[]> {
  const result = await callSkills<SkillItem[]>("skills_personal_list_for_agent", { agentId });
  return Array.isArray(result) ? result : [];
}

/**
 * The registered skill id of `<slug>` in the package the step names.
 *
 * A registered skill id is `<full package name>:<slug>` (see
 * `deriveSkillRegistration`), so a package named by its full scoped name
 * (`@vendor/name`, or `vendor/name`, normalized with a leading `@` the same way
 * the derivation does) is used as it is, of ANY scope (cinatra#5061).
 *
 * A bare package slug without a scope is the legacy spelling, written before
 * steps named a scope; it keeps the first-party scope ONLY as that fallback.
 */
function stepSkillId(slug: string, packageSlug: string): string {
  if (packageSlug.includes("/")) {
    const packageName = packageSlug.startsWith("@") ? packageSlug : `@${packageSlug}`;
    return `${packageName}:${slug}`;
  }
  return `@cinatra-ai/${packageSlug}:${slug}`;
}

/**
 * Fetches a step-specific system skill by slug + optional package.
 * Constructs the registered skill ID (`stepSkillId`) and calls
 * skills_installed_get directly — this surfaces system/monorepo skills that
 * skills_installed_list omits due to catalog sync filtering.
 */
export async function fetchSkillsBySlug(slug: string, packageSlug?: string): Promise<SkillItem[]> {
  if (!packageSlug) return [];
  const skillId = stepSkillId(slug, packageSlug);
  try {
    const result = await callSkills<Record<string, unknown>>("skills_installed_get", { skillId });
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
  const resolved = await callSkills<{ skillIds: string[] }>("skills_installed_resolve_for_agent", { agentId });
  const assignedIds = new Set(resolved.skillIds ?? []);
  if (assignedIds.size === 0) return [];

  // Page through installed skills and collect those in the assigned set.
  const collected: SkillItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await callSkills<{ items: Array<SkillItem & { packageName?: string }>; nextCursor?: string }>("skills_installed_list", {
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    for (const skill of page.items ?? []) {
      if (assignedIds.has(skill.id)) {
        collected.push({ id: skill.id, name: skill.name, description: skill.description, packageName: skill.packageName });
      }
    }
    cursor = page.nextCursor;
  } while (cursor && collected.length < assignedIds.size);

  return collected;
}
