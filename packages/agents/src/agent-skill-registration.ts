import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  deleteAgentSkillsForSlugs,
  deriveSkillRegistration,
  parseFrontmatter,
  readSkillsCatalog,
  upsertSkill,
} from "@cinatra-ai/skills";

// Inline slugify — mirrors the same function in packages/agent-builder/src/mcp/handlers.ts
// and packages/skills/src/skills-store.ts so slug shapes stay consistent.
export function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Scan `<skillsDir>/<entry>/SKILL.md` and upsert each into the skills catalog
 *  (shared by the handler, for the package it was called for, and by the
 *  installer, for every other agent it moves). */
export async function upsertSkillsFromDir(skillsDir: string, packageName: string): Promise<void> {
  {
    let entries: { isDirectory(): boolean; name: string }[] = [];
    try {
      entries = await readdir(skillsDir, { withFileTypes: true, encoding: "utf8" }) as unknown as { isDirectory(): boolean; name: string }[];
    } catch {
      // No skills/ directory — nothing to register.
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillMdPath = join(skillsDir, entry.name, "SKILL.md");
      let content: string;
      try {
        content = await readFile(skillMdPath, { encoding: "utf8" });
      } catch {
        continue; // No SKILL.md — skip this entry.
      }
      const { attributes } = parseFrontmatter(content);
      const attrs = attributes as Record<string, string>;
      await upsertSkill({
        type: "agent",
        packageName,
        agentId: packageName,
        name: attrs.name ?? entry.name,
        description: attrs.description ?? "",
        content,
        // The id that the compile of the agent's source and the development start give this skill, too.
        skillId: deriveSkillRegistration(packageName, packageName.split("/").pop()!, entry.name).skillId,
        prefillText: "-",
      });
    }
  }
}

type RegisteredSkill = Awaited<ReturnType<typeof readSkillsCatalog>>["skills"][number];

/** Removes the skills of the agent `packageName`, for an agent that is removed. */
export async function removeRegisteredSkills(packageName: string): Promise<void> {
  await deleteAgentSkillsForSlugs([slugify(packageName)]);
}

/**
 * The skills registered for the agent `packageName`, as the catalog holds them.
 * An access rule can put a skill of the agent on another level, and a step of a
 * run stores a skill that no installation registered for the workspace: the id
 * names the package of both.
 */
export async function readRegisteredSkills(packageName: string): Promise<RegisteredSkill[]> {
  const slug = slugify(packageName);
  return (await readSkillsCatalog()).skills.filter(
    (skill) =>
      skill.id.startsWith(`${packageName}:`) ||
      (skill.level === "agent" && (skill.id.startsWith(`custom:${slug}:`) || skill.packageSlug === slug)),
  );
}

/**
 * Put the skills of `packageName` back to `before` after a failed install over
 * an installed agent (cinatra#5567): skills the attempt added go, skills it
 * rewrote get their text back. Rows are rewritten in place, so their access
 * settings stay. Best effort: the caller reports the failure that led here.
 */
export async function restoreRegisteredSkills(
  packageName: string,
  before: readonly RegisteredSkill[],
): Promise<void> {
  try {
    await deleteAgentSkillsForSlugs([slugify(packageName)], before.map((skill) => skill.id));
    const now = new Map((await readRegisteredSkills(packageName)).map((skill) => [skill.id, skill]));
    for (const skill of before) {
      const current = now.get(skill.id);
      if (
        current?.content === skill.content &&
        current.name === skill.name &&
        current.description === skill.description
      ) {
        continue;
      }
      await upsertSkill({
        type: "agent",
        packageName,
        agentId: skill.agentId ?? packageName,
        name: skill.name,
        description: skill.description,
        content: skill.content,
        skillId: skill.id,
        prefillText: skill.prefillText,
        extensionRegistered: skill.isCustom === false,
      });
    }
  } catch (err) {
    console.error("[agent-skills] Putting the previous skills back failed:", err);
  }
}
