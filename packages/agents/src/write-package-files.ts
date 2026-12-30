import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { access, constants, copyFile, lstat, mkdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";

/** One file of the package. `path` starts at the folder of the package. */
export type PackageFile = { path: string; text: string };

type StagedFile = {
  target: string;
  /** The new text, complete, beside the file it is for. */
  fresh: string;
  /** A copy of the file as it was; null when there was none. */
  before: string | null;
};

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Makes the folder and notes in `made`, outermost first, each folder that was not there. */
async function makeFolder(folder: string, made: string[]): Promise<void> {
  const missing: string[] = [];
  for (let at = folder; !existsSync(at); at = dirname(at)) missing.unshift(at);
  // mkdir names the folder only when this call made it.
  for (const at of missing) if ((await mkdir(at, { recursive: true })) !== undefined) made.push(at);
}

/** The file that a write to `path` changes: a link stays, and the file it leads to gets the text. */
async function fileBehind(path: string): Promise<{ target: string; exists: boolean }> {
  const entry = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!entry) return { target: path, exists: false };
  const target = await realpath(path);
  if (!(await stat(target)).isFile()) throw new Error(`not a file: ${path}`);
  // A rename also replaces a file that must not be written, so this is asked here.
  await access(target, constants.W_OK);
  return { target, exists: true };
}

/**
 * Writes all files of a package, or none. Every text is first written in full beside
 * its file, and every file that is there is copied; only then does each text take its
 * place by a rename. After a failure the package is as it was before, and a package
 * that did not exist leaves no folder.
 *
 * Throws the first failure. When something could not be put back, the message says
 * what, and the copy of a file that could not be put back stays beside it.
 */
export async function writePackageFiles(root: string, files: PackageFile[], folders: string[] = []): Promise<void> {
  const made: string[] = [];
  const staged: StagedFile[] = [];
  const replaced: StagedFile[] = [];
  try {
    await mkdir(dirname(root), { recursive: true });
    for (const folder of ["", ...folders]) await makeFolder(join(root, folder), made);
    for (const file of files) {
      const path = join(root, file.path);
      await makeFolder(dirname(path), made);
      const { target, exists } = await fileBehind(path);
      const beside = join(dirname(target), `.${basename(target)}.${randomUUID()}`);
      const entry: StagedFile = { target, fresh: `${beside}.new`, before: exists ? `${beside}.before` : null };
      staged.push(entry);
      // The copy also carries the mode of the file to the new text.
      if (entry.before) {
        await copyFile(target, entry.before);
        await copyFile(target, entry.fresh);
      }
      await writeFile(entry.fresh, file.text, "utf8");
    }
    for (const entry of staged) {
      await rename(entry.fresh, entry.target);
      replaced.push(entry);
    }
  } catch (err) {
    const left = await putBack(root, staged, replaced, made);
    if (left.length === 0) throw err;
    throw new Error(`${messageOf(err)}. The package could not be put back completely: ${left.join("; ")}`);
  }
  for (const { before } of staged) {
    if (!before) continue;
    // The new texts are in place, so a copy that stays is no failed write.
    await rm(before, { force: true }).catch((err: unknown) => {
      console.warn(`[write-package-files] a copy of an earlier file stays: ${messageOf(err)}`);
    });
  }
}

/** Undoes a write that failed. Answers what could not be undone. */
async function putBack(root: string, staged: StagedFile[], replaced: StagedFile[], made: string[]): Promise<string[]> {
  const left: string[] = [];
  const attempt = async (path: string, undo: () => Promise<void>, note = ""): Promise<void> => {
    await undo().catch((err: unknown) => {
      left.push(`${relative(root, path) || "the folder"} (${messageOf(err)})${note}`);
    });
  };
  for (const entry of staged) {
    const { target, fresh, before } = entry;
    if (!replaced.includes(entry)) {
      await attempt(fresh, () => rm(fresh, { force: true }));
      if (before) await attempt(before, () => rm(before, { force: true }));
    } else if (before) {
      await attempt(target, () => rename(before, target), `, its earlier text is in ${relative(root, before)}`);
    } else {
      await attempt(target, () => rm(target, { force: true }));
    }
  }
  // Only empty folders go, so a file that someone else wrote meanwhile stays.
  for (const folder of made.reverse()) await attempt(folder, () => rmdir(folder));
  return left;
}
