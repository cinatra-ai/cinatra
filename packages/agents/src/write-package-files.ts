import { randomBytes } from "node:crypto";
import { access, constants, lstat, mkdir, open, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { replaceFileInSameDir } from "./exdev-safe-move";

/** One file of the package. `path` starts at the folder of the package. */
type PackageFile = { path: string; text: string };

/** The mode bits of the file that is there, or undefined when there is none. Refuses all but a regular file that can be written. */
async function earlierMode(at: string, name: string): Promise<number | undefined> {
  const entry = await lstat(at).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return undefined;
    throw err;
  });
  if (!entry) return undefined;
  if (!entry.isFile()) throw new Error(`${name} is not a regular file`);
  // A rename also replaces a file that cannot be written, so this is asked here. Root may write a read-only one too.
  if ((entry.mode & 0o222) === 0) throw new Error(`${name} is read-only`);
  await access(at, constants.W_OK);
  return entry.mode & 0o777;
}

/** Makes the folder `name` of the package, one level after the other, and notes in `made` each one that was not there. */
async function makeFolder(root: string, name: string, made: string[]): Promise<void> {
  let at = root;
  for (const level of name.split(path.sep)) {
    at = path.join(at, level);
    try {
      await mkdir(at);
      made.push(at);
    } catch (err) {
      // A link to a folder is a folder here.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !(await stat(at)).isDirectory()) throw err;
    }
  }
}

/**
 * Writes the files of a package, and makes `folders` in it (cinatra#8416). Every text is
 * first written to a temporary file beside its place and flushed to the disk. Only then is
 * each one renamed into its place, in the order of `files`. So a file is always whole, and
 * a failure before the first rename leaves the package as it was. A package that this call
 * made is removed after any failure.
 */
export async function writePackageFiles(root: string, files: PackageFile[], folders: string[] = []): Promise<void> {
  for (const file of files) await earlierMode(path.join(root, file.path), file.path);

  const made: string[] = [];
  const temps: string[] = [];
  let isNewPackage = false;
  try {
    // mkdir names the first folder it made, and nothing when the package was there.
    isNewPackage = (await mkdir(root, { recursive: true })) !== undefined;
    for (const folder of [...folders, ...files.map((file) => path.dirname(file.path))]) await makeFolder(root, folder, made);
    const staged: { temp: string; at: string }[] = [];
    for (const file of files) {
      const at = path.join(root, file.path);
      // Asked again: a folder that is a link can lead to a file only when all folders are there.
      const mode = await earlierMode(at, file.path);
      const temp = path.join(path.dirname(at), `.${randomBytes(6).toString("hex")}.tmp`);
      const handle = await open(temp, "wx", mode);
      temps.push(temp);
      try {
        // The mode given to `open` is cut by the umask.
        if (mode !== undefined) await handle.chmod(mode);
        await handle.writeFile(file.text, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      staged.push({ temp, at });
    }
    for (const { temp, at } of staged) await replaceFileInSameDir(temp, at);
  } catch (err) {
    // Best-effort cleanup. Of a package that existed before, only what this call made is removed.
    if (isNewPackage) await rm(root, { recursive: true, force: true }).catch(() => {});
    for (const temp of temps) await rm(temp, { force: true }).catch(() => {});
    for (const folder of made.reverse()) await rmdir(folder).catch(() => {});
    throw err;
  }
}
