import { mkdir, open, readFile, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A file of a package: its place below the package folder, and its new text. */
export type PackageFile = { path: string; text: string };

/** Makes the folder and each missing one above it, and puts every folder it made at the front of `made`. */
async function makeFolder(folder: string, made: string[]): Promise<void> {
  const missing: string[] = [];
  for (let at = folder; !(await stat(at).catch(() => null))?.isDirectory(); at = dirname(at)) missing.unshift(at);
  // One at a time, so that `made` is right when one of them fails.
  for (const at of missing) if (await mkdir(at, { recursive: true })) made.unshift(at);
}

/** Writes the text into the file; `opened` runs as soon as the file is open and so may have changed. */
async function writeInto(place: string, flag: "w" | "wx", text: string | Buffer, opened?: () => void): Promise<void> {
  const file = await open(place, flag);
  opened?.();
  try {
    await file.writeFile(text);
  } finally {
    await file.close();
  }
}

/**
 * Writes the files of a package. The earlier texts are read first, then each new
 * text is written into its file. When a step fails, the earlier texts are
 * written back, the files and folders made here are removed, and the error is
 * thrown; it names each file that did not get its earlier text back, and each
 * file or folder made here that could not be removed. A package that existed is
 * never removed, and files that are not in the list are never touched.
 *
 * The earlier texts are held in memory only: a process that ends during a write
 * can leave a file incomplete, and a text that cannot be written back is lost.
 */
export async function writePackageFiles(
  root: string,
  files: readonly PackageFile[],
  folders: readonly string[] = [],
): Promise<void> {
  const planned: { place: string; text: string; earlier: Buffer | null }[] = [];
  for (const { path, text } of files) {
    const place = join(root, path);
    const earlier = await readFile(place).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    planned.push({ place, text, earlier });
  }
  const made: string[] = [];
  const begun: { place: string; earlier: Buffer | null }[] = [];
  try {
    for (const folder of [root, ...folders.map((name) => join(root, name)), ...planned.map(({ place }) => dirname(place))]) {
      await makeFolder(folder, made);
    }
    for (const { place, text, earlier } of planned) {
      // A file that was not there is only made, never written over: "wx".
      await writeInto(place, earlier ? "w" : "wx", text, () => void begun.unshift({ place, earlier }));
    }
  } catch (err) {
    const [lost, left]: string[][] = [[], []];
    for (const { place, earlier } of begun) {
      if (earlier) await writeInto(place, "w", earlier).catch(() => void lost.push(place));
      else await rm(place, { force: true }).catch(() => void left.push(place));
    }
    for (const folder of made) {
      await rmdir(folder).catch((failed: NodeJS.ErrnoException) => {
        // A folder that is not empty stays: it holds a file of another writer, or one that is named already.
        if (failed.code !== "ENOTEMPTY" && failed.code !== "EEXIST" && failed.code !== "ENOENT") left.push(folder);
      });
    }
    if (lost.length + left.length === 0) throw err;
    throw new Error(
      [
        err instanceof Error ? err.message : String(err),
        ...(lost.length ? [`the earlier text could not be put back in: ${lost.join(", ")}`] : []),
        ...(left.length ? [`could not be removed: ${left.join(", ")}`] : []),
      ].join("; "),
    );
  }
}
