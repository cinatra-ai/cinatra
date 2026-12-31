import { lstat, mkdir, mkdtemp, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

// All files of a package, or none (cinatra#8416).
//
// The texts are written into the files themselves, never renamed into their place, so a
// file keeps its mode, its owner and its other names. A copy of the earlier files stands
// beside the package until the write is done or undone.

/** One file of the package. `path` starts at the folder of the package. */
type PackageFile = { path: string; text: string };

type ManagedFile = PackageFile & { at: string; earlier: Buffer | null };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The bytes of the file, or null when there is none. Refuses all that is not a regular file, a link too. */
async function readEarlier(at: string, name: string): Promise<Buffer | null> {
  const entry = await lstat(at).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!entry) return null;
  if (!entry.isFile()) throw new Error(`${name} is not a regular file`);
  return readFile(at);
}

/** Makes the folder `name` of the package, one level after the other, and notes in `made` each one that was not there. */
async function makeFolder(root: string, name: string, made: string[]): Promise<void> {
  let at = root;
  for (const level of ["", ...name.split(path.sep)]) {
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

/** Writes the earlier files into a new folder beside the package that only its owner can open. */
async function copyEarlier(root: string, files: ManagedFile[]): Promise<string | null> {
  if (files.every(({ earlier }) => earlier === null)) return null;
  // The leading dot keeps the folder out of the lists of packages.
  const copies = await mkdtemp(path.join(path.dirname(root), ".before-"));
  try {
    for (const file of files) {
      if (file.earlier === null) continue;
      const copy = path.join(copies, file.path);
      await mkdir(path.dirname(copy), { recursive: true });
      await writeFile(copy, file.earlier);
    }
  } catch (err) {
    await removeCopies(copies);
    throw err;
  }
  return copies;
}

async function removeCopies(copies: string | null): Promise<void> {
  if (copies === null) return;
  await rm(copies, { recursive: true, force: true }).catch((err: unknown) => {
    console.warn(`[writePackageFiles] the copies of the earlier files stay in ${copies}: ${messageOf(err)}`);
  });
}

/** Puts one file back. A file that did not change is not written, so a read-only one is no failure. */
async function putFileBack({ at, earlier }: ManagedFile): Promise<void> {
  if (earlier === null) return rm(at, { force: true });
  const current = await readFile(at).catch(() => null);
  if (!current?.equals(earlier)) await writeFile(at, earlier);
}

/**
 * Writes all files of a package, or none, and makes `folders` in it. After a failure every
 * file has its earlier text again, and all that this call made in the package is removed,
 * a new package itself too.
 *
 * Throws the first failure. When something could not be put back, the message says what,
 * and the copies of the earlier files stay in the folder that it names.
 */
export async function writePackageFiles(root: string, files: PackageFile[], folders: string[] = []): Promise<void> {
  const managed: ManagedFile[] = [];
  for (const file of files) {
    const at = path.join(root, file.path);
    managed.push({ ...file, at, earlier: await readEarlier(at, file.path) });
  }
  await mkdir(path.dirname(root), { recursive: true });
  const copies = await copyEarlier(root, managed);

  const made: string[] = [];
  const begun: ManagedFile[] = [];
  try {
    for (const folder of [...folders, ...files.map((file) => path.dirname(file.path))]) await makeFolder(root, folder, made);
    for (const file of managed) {
      begun.push(file);
      await writeFile(file.at, file.text, "utf8");
    }
  } catch (err) {
    const left: string[] = [];
    const attempt = async (name: string, undo: () => Promise<void>): Promise<void> => {
      await undo().catch((failure: unknown) => {
        left.push(`${name} (${messageOf(failure)})`);
      });
    };
    for (const file of begun) await attempt(file.path, () => putFileBack(file));
    // Only empty folders go, so a file that someone else wrote meanwhile stays.
    for (const folder of made.reverse()) await attempt(path.relative(root, folder) || "the folder", () => rmdir(folder));
    if (left.length === 0) {
      await removeCopies(copies);
      throw err;
    }
    const where = copies === null ? "" : `. The earlier files are in ${path.relative(process.cwd(), copies)}`;
    throw new Error(`${messageOf(err)}. The package could not be put back completely: ${left.join("; ")}${where}`);
  }
  await removeCopies(copies);
}
