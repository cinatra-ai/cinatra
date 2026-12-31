import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { revalidatePath } from "next/cache";
import { replaceSkillCatalogInDatabase } from "@/lib/database";
import { readCurrentSkillBundleFromDatabase } from "@/lib/skill-bundle-store";
import { readSkillsCatalogSnapshot } from "./skill-packages";
import { buildUpsertRevisionWrite, computeSkillSourceRevision } from "./skill-source";
import { getSkillStoreRootPath, type PersistedSkill } from "./skills-store";
import { commitSkillChange } from "./storage/git-commit";

/** An edit that was refused, or whose file was not written. The message is for the person who edits. */
export class SkillEditError extends Error {}

/**
 * Opens the file of a stored skill for writing, without changing it. All that
 * decides is read from the opened file: it is a regular file with one name, that
 * name is its stored place, and no other stored skill's path leads to it.
 * Undefined when the skill has no `SKILL.md` in the store.
 */
async function openSkillFile(skill: PersistedSkill, skills: readonly PersistedSkill[]): Promise<{ handle: FileHandle; isAtItsPlace: () => Promise<boolean> } | undefined> {
  const root = path.resolve(getSkillStoreRootPath());
  const file = path.resolve(skill.sourcePath ?? "");
  if (!file.startsWith(root + path.sep) || path.basename(file) !== "SKILL.md") return undefined;
  const refused = (reason: string) => new SkillEditError(`The file of the skill "${skill.name}" ${reason}, so the skill was not changed.`);
  let handle: FileHandle;
  try {
    // Not through a link, and without waiting for a reader of a pipe.
    handle = await open(file, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    throw refused((err as NodeJS.ErrnoException).code === "ENOENT" ? "is missing at its stored place" : "cannot be written at its stored place");
  }
  try {
    const opened = await handle.stat({ bigint: true });
    const isOpened = async (at: string) => {
      const found = await stat(at, { bigint: true }).catch(() => undefined);
      return found !== undefined && found.dev === opened.dev && found.ino === opened.ino;
    };
    for (const other of skills) {
      if (other.id !== skill.id && other.sourcePath && (await isOpened(other.sourcePath))) throw refused("is also the file of another skill");
    }
    const isAtItsPlace = async () => {
      const [realRoot, real] = await Promise.all([root, file].map((at) => realpath(at).catch(() => undefined)));
      if (!realRoot || real !== path.join(realRoot, path.relative(root, file))) return false;
      return (await handle.stat({ bigint: true })).nlink === BigInt(1) && (await isOpened(real));
    };
    if (!opened.isFile() || !(await isAtItsPlace())) throw refused("is not a file of its own at its stored place");
    return { handle, isAtItsPlace };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

/**
 * Changes the text and the description of a stored skill, at its place in the
 * store, and nothing else of it. The new revision takes the recorded files, not
 * those in the folder: a rollback leaves the folder as it was.
 *
 * The file is opened before the catalog is written, and the text goes into that
 * open file afterwards. When the write fails, when the file is no longer at its
 * place, or when the catalog has another text by then, the file may not hold the
 * text of the catalog: the error says so.
 *
 * Undefined when the skill is not stored, or has no `SKILL.md` in the store.
 */
export async function editStoredSkill(input: {
  skillId: string;
  content: string;
  description?: string;
  /** The statements that run under the lock of the catalog write. */
  rowGuard: Array<{ text: string; values: unknown[] }>;
}): Promise<PersistedSkill | undefined> {
  const { skillId, content, rowGuard } = input;
  const { skillPackages, skills } = await readSkillsCatalogSnapshot();
  const stored = skills.find((skill) => skill.id === skillId);
  const opened = stored && (await openSkillFile(stored, skills));
  if (!opened) return undefined;
  const { handle, isAtItsPlace } = opened;
  try {
    const digest = computeSkillSourceRevision(content);
    const edited: PersistedSkill = {
      ...stored,
      content,
      description: input.description?.trim() || stored.description,
      source: stored.source && { ...stored.source, revision: { ...stored.source.revision, value: digest } },
      updatedAt: new Date().toISOString(),
    };
    // The revision needs the digest also for a row that names no source; the row still names none.
    const recorded = { ...edited, source: edited.source ?? { revision: { value: digest } } };
    replaceSkillCatalogInDatabase({
      rowGuard,
      skillPackages,
      skills: skills.map((skill) => (skill === stored ? edited : skill)),
      lifecycleWrites: [buildUpsertRevisionWrite(recorded, false, null, undefined, readCurrentSkillBundleFromDatabase(skillId)?.files)],
    });
    let failed: string | undefined;
    try {
      const bytes = Buffer.from(content, "utf8");
      await handle.writeFile(bytes);
      await handle.truncate(bytes.length);
      await handle.sync();
      if (!(await isAtItsPlace())) failed = "the file was moved";
      else if ((await readSkillsCatalogSnapshot()).skills.find((skill) => skill.id === skillId)?.content !== content) failed = "the skill changed meanwhile";
      await handle.close();
    } catch (err) {
      failed = (err as NodeJS.ErrnoException).code ?? String(err);
    }
    if (failed) {
      throw new SkillEditError(`The new text of the skill "${stored.name}" was saved in the catalog, but the file of the skill may not hold the text of the catalog (${failed}). Save the skill again.`);
    }
    commitSkillChange(`skill: save skill '${edited.name}'`).catch(() => undefined);
    return edited;
  } finally {
    await handle.close();
    try {
      revalidatePath("/skills");
    } catch {
      // Outside a request there is no page to refresh.
    }
  }
}
