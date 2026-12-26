import type { SkillsCatalogSnapshot } from "./skill-packages";
import type { PersistedSkill } from "./skills-store";

function byId(a: PersistedSkill, b: PersistedSkill) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export async function chooseSavedSkill(
  ownerUserId: string,
  skills: PersistedSkill[],
  mode: "save" | { readFor: string },
  packages?: SkillsCatalogSnapshot["skillPackages"],
) {
  const owned = skills.filter((skill) => skill.ownerUserId === ownerUserId);
  if (!owned.length) return null;

  const { readSkillCoOwners, readSkillsCatalogSnapshot, resolveEffectiveSkillAccessPolicy } = await import("./skill-packages");
  const policies = packages ?? (await readSkillsCatalogSnapshot()).skillPackages ?? [];
  owned.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || byId(a, b));
  for (const skill of owned) {
    const policy = resolveEffectiveSkillAccessPolicy(skill, policies);
    if (policy && ![policy.runListVisibility].flat().every((grant) => grant === "owner")) continue;
    if (skill.level !== "personal" || (skill.scope && skill.scope !== ownerUserId)) continue;
    if ((await readSkillCoOwners(skill.id)).every((row) => row.userId === ownerUserId)) return skill;
  }

  if (mode === "save") return null;
  // Prefer the requested name over its package only for the fallback.
  owned.sort(byId);
  return owned.find((skill) => skill.agentId === mode.readFor) ?? owned[0] ?? null;
}
