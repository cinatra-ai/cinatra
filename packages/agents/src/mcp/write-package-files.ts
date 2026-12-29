import { randomUUID } from "node:crypto";
import { access, chmod, constants, copyFile, lstat, mkdir, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { replaceFileInSameDir } from "../exdev-safe-move";

/** A file of a package: its place below the package folder, and its new text. */
export type PackageFile = { path: string; text: string };

type Staged = {
  target: string;
  /** The new text, beside the target. */
  next: string;
  /** A copy of the earlier file, beside the target; none for a new file. */
  earlier?: string;
  placed: boolean;
};

/** Makes the folder with its parents; returns the folders it made, the deepest first. */
async function makeFolder(folder: string): Promise<string[]> {
  const first = await mkdir(folder, { recursive: true });
  const made: string[] = [];
  if (first === undefined) return made;
  for (let at = folder; ; at = dirname(at)) {
    made.push(at);
    if (at === first || at === dirname(at)) return made;
  }
}

/**
 * Writes the files of a package, all or none. Every new text is written beside
 * its target first, and every earlier file is copied, before one file is
 * replaced. When a step fails, each file has its earlier text again, the
 * folders made here are gone, and the error is thrown. Files that are not named
 * are never touched. A process that ends between two replacements leaves the
 * copies beside the files.
 */
export async function writePackageFiles(
  root: string,
  files: readonly PackageFile[],
  folders: readonly string[] = [],
): Promise<void> {
  const made: string[] = [];
  const staged: Staged[] = [];
  try {
    for (const folder of [root, ...folders.map((name) => join(root, name))]) {
      made.unshift(...(await makeFolder(folder)));
    }
    for (const file of files) {
      const place = join(root, file.path);
      made.unshift(...(await makeFolder(dirname(place))));
      // A link keeps pointing to its file: the file behind it is replaced.
      const target = await realpath(place).catch(async (err: unknown) => {
        if (await lstat(place).catch(() => null)) throw err; // A link that points to nothing.
        return place;
      });
      const beside = join(dirname(target), `.${basename(target)}.${randomUUID()}`);
      const entry: Staged = { target, next: `${beside}.tmp`, placed: false };
      staged.push(entry);
      const before = await stat(target).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") return null;
        throw err;
      });
      if (!before) {
        await writeFile(entry.next, file.text, "utf8");
        continue;
      }
      // Replacing a file needs no right to write it, so that right is asked for here.
      await access(target, constants.W_OK);
      entry.earlier = `${beside}.old`;
      await copyFile(target, entry.earlier);
      // Made with the mode of the earlier file: nobody else reads the new text meanwhile.
      await writeFile(entry.next, file.text, { encoding: "utf8", mode: before.mode & 0o777 });
      await chmod(entry.next, before.mode);
    }
    for (const entry of staged) {
      await replaceFileInSameDir(entry.next, entry.target);
      entry.placed = true;
    }
  } catch (err) {
    const lost: string[] = [];
    for (const entry of staged) {
      await rm(entry.next, { force: true }).catch(() => {});
      if (!entry.placed) continue;
      try {
        if (entry.earlier) await replaceFileInSameDir(entry.earlier, entry.target);
        else await rm(entry.target, { force: true });
      } catch {
        lost.push(entry.earlier ? `${entry.target} (its earlier text is in ${entry.earlier})` : entry.target);
        entry.earlier = undefined;
      }
    }
    await removeCopies(staged);
    // Only empty folders go: another writer may have put a file into one of them.
    for (const folder of made) await rmdir(folder).catch(() => {});
    if (lost.length === 0) throw err;
    throw new Error(`${err instanceof Error ? err.message : String(err)}; not put back: ${lost.join(", ")}`);
  }
  await removeCopies(staged);
}

async function removeCopies(staged: readonly Staged[]): Promise<void> {
  for (const { earlier } of staged) {
    if (earlier) await rm(earlier, { force: true }).catch(() => {});
  }
}
