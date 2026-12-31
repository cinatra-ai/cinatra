import { lstat, mkdir, mkdtemp, open, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// All files of a package, or none (cinatra#8416).
//
// The texts are written into the files themselves, never renamed into their place, so a
// file keeps its mode, its owner and its other names. A copy of the earlier files is kept
// until the write is done or undone.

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

/**
 * Writes the earlier files into a new temporary folder that only its owner can open. It is
 * never beside the package: each folder there is read as a package, also one with a leading dot.
 */
async function copyEarlier(files: ManagedFile[]): Promise<string | null> {
  if (files.every(({ earlier }) => earlier === null)) return null;
  const copies = await mkdtemp(path.join(tmpdir(), "cinatra-package-before-"));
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

/** Puts one file back that this call began to write. One without an earlier text was made by this call. */
async function putFileBack({ at, earlier }: ManagedFile): Promise<void> {
  await (earlier === null ? rm(at, { force: true }) : writeFile(at, earlier));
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
  const made: string[] = [];
  const begun: ManagedFile[] = [];
  let copies: string | null = null;
  await mkdir(path.dirname(root), { recursive: true });
  try {
    // The folders come first: a link can lead to a file only when they are there.
    for (const folder of [...folders, ...files.map((file) => path.dirname(file.path))]) await makeFolder(root, folder, made);
    const managed: ManagedFile[] = [];
    for (const file of files) {
      const at = path.join(root, file.path);
      managed.push({ ...file, at, earlier: await readEarlier(at, file.path) });
    }
    copies = await copyEarlier(managed);
    for (const file of managed) {
      // Makes a file that was not there and fails when it is there by now ("wx"), or opens the
      // one that was and fails when it is gone or read-only ("r+"). Only then is it ours to undo.
      const opened = await open(file.at, file.earlier === null ? "wx" : "r+");
      begun.push(file);
      await opened.close();
      await writeFile(file.at, file.text, "utf8");
    }
  } catch (err) {
    const left: string[] = [];
    const attempt = async (name: string, undo: () => Promise<void>): Promise<void> => {
      await undo().catch((failure: unknown) => {
        left.push(`${name} (${messageOf(failure)})`);
      });
    };
    // The last one first: its new text can fill the space that the others need.
    for (const file of begun.reverse()) await attempt(file.path, () => putFileBack(file));
    // Only empty folders go, so a file that someone else wrote meanwhile stays.
    for (const folder of made.reverse()) await attempt(path.relative(root, folder) || "the folder", () => rmdir(folder));
    if (left.length === 0) {
      await removeCopies(copies);
      throw err;
    }
    const where = copies === null ? "" : `. The earlier files are in ${copies}`;
    throw new Error(`${messageOf(err)}. The package could not be put back completely: ${left.join("; ")}${where}`);
  }
  await removeCopies(copies);
}
