import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rm, rmdir, stat, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// All files of a package, or none (cinatra#8416).
//
// The texts are written into the files themselves, never renamed into their place, so a
// file keeps its mode, its owner and its other names. Each file is opened once and stays
// open until the write is done or undone: it is read, written and put back through the open
// file, never again by its name, where another program can put another file meanwhile. A
// copy of the earlier files is kept until then too.

/** One file of the package. `path` starts at the folder of the package. */
type PackageFile = { path: string; text: string };

/** `file` is the open file, and null as long as there is none. */
type ManagedFile = PackageFile & { at: string; file: FileHandle | null; earlier: Buffer | null };
type OpenedFile = ManagedFile & { file: FileHandle };

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Opens the file that is there, or answers null when there is none. Refuses a link and a folder. */
async function openEarlier(at: string, name: string): Promise<FileHandle | null> {
  try {
    return await open(at, constants.O_RDWR | constants.O_NOFOLLOW);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EISDIR") throw new Error(`${name} is not a regular file`);
    throw err;
  }
}

/** Gives the open file exactly these bytes, and ends when the disk has taken them. */
async function writeWhole(file: FileHandle, bytes: Buffer): Promise<void> {
  await file.truncate(0);
  for (let at = 0; at < bytes.length; ) at += (await file.write(bytes, at, bytes.length - at, at)).bytesWritten;
  await file.sync();
}

/** What stands at the name of the opened file now. The file is open, so no other file can have its number. */
async function whatIsThere({ at, file }: OpenedFile): Promise<"this file" | "another file" | "nothing"> {
  const own = await file.stat({ bigint: true });
  const there = await lstat(at, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (!there) return "nothing";
  return there.ino === own.ino && there.dev === own.dev ? "this file" : "another file";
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

/** Puts the earlier text back, or removes the file when this call made it. Another file at its name stays. */
async function putFileBack(opened: OpenedFile): Promise<void> {
  if (opened.earlier) return writeWhole(opened.file, opened.earlier);
  const there = await whatIsThere(opened);
  if (there === "another file") throw new Error("another file is there now");
  if (there === "this file") await rm(opened.at);
  // Its space is free only when it is closed too.
  await opened.file.close();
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
  const opened: FileHandle[] = [];
  const begun: OpenedFile[] = [];
  let copies: string | null = null;
  await mkdir(path.dirname(root), { recursive: true });
  try {
    // The folders come first: a link can lead to a file only when they are there.
    for (const folder of [...folders, ...files.map((file) => path.dirname(file.path))]) await makeFolder(root, folder, made);
    const managed: ManagedFile[] = [];
    for (const { path: name, text } of files) {
      const at = path.join(root, name);
      const file = await openEarlier(at, name);
      if (file) opened.push(file);
      if (file && !(await file.stat()).isFile()) throw new Error(`${name} is not a regular file`);
      managed.push({ path: name, text, at, file, earlier: file && (await file.readFile()) });
    }
    copies = await copyEarlier(managed);
    for (const entry of managed) {
      // "wx" makes the file, and fails when one is there by now.
      const file = entry.file ?? (await open(entry.at, "wx"));
      if (!entry.file) opened.push(file);
      begun.push({ ...entry, file });
      await writeWhole(file, Buffer.from(entry.text, "utf8"));
    }
    for (const file of begun) {
      if ((await whatIsThere(file)) !== "this file") throw new Error(`${file.path} is no longer the file that was opened`);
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
  } finally {
    // Every text is on the disk by now, and closing a file again does nothing.
    for (const file of opened) await file.close().catch(() => undefined);
  }
  await removeCopies(copies);
}
