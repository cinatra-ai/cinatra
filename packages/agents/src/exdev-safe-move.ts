import { randomBytes } from "node:crypto";
import { existsSync, type Stats } from "node:fs";
import {
  access,
  chmod,
  chown,
  constants,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

// ---------------------------------------------------------------------------
// EXDEV-safe directory move (cinatra#846)
// ---------------------------------------------------------------------------
//
// The required-extension materialize path promotes a staged directory to its
// final on-disk location with a `rename`. `rename(2)` throws EXDEV when the
// source and destination are on DIFFERENT mounted filesystems — exactly what
// crash-looped an early prod first boot (the staging/tmp dir and the extensions
// target landed on different mounts because the instance was missing the
// dedicated-agents volume). An infra mount fix removed the cross-device
// condition on prod by co-mounting them; THIS is the defense-in-depth CODE fix
// so a mis-mounted or differently-provisioned instance never crash-loops on the
// same class of failure again.
//
// NOTE (cinatra#846 / cinatra#798): this is a focused, package-local implementation of
// the EXDEV-safe-move discipline that also lives — in stronger and weaker forms
// respectively — in src/lib/fs-safety.ts (`atomicReplaceDir`, app layer, NOT
// importable from this package: packages must not depend on the app's src/lib)
// and packages/skills/src/relocate-worker.ts (an inline copy that copies
// straight into the target and only child-count-verifies). Folding all three
// into ONE shared primitive is the remaining cinatra#798 cross-package consolidation;
// kept cross-linked here so the copies don't silently drift.

/** Injectable IO seam — production omits it; tests force the EXDEV / failure
 * branches without a real cross-mount boundary. */
export type MoveDirExdevSafeDeps = {
  rename?: (from: string, to: string) => Promise<void>;
  cp?: (
    from: string,
    to: string,
    opts: { recursive: boolean; preserveTimestamps: boolean },
  ) => Promise<void>;
};

/**
 * Move `sourceDir` onto `targetDir`, EXDEV-safe.
 *
 * Fast path: a plain intra-filesystem `rename`. On a cross-device boundary
 * (`EXDEV`) fall back to copy → fsync → verify → atomic intra-fs swap → unlink
 * source:
 *
 *   1. Recursively COPY `sourceDir` into a SAME-PARENT, dot-prefixed staging
 *      sibling of `targetDir` (`<dir>/.exdev-staging-<base>-<rand>`), intra-fs
 *      with `targetDir`. We NEVER copy straight into `targetDir` — a crash
 *      mid-copy would expose a partial/torn target.
 *   2. fsync the copied files + directories (children before parents) so a
 *      power loss after we acknowledge success can't leave unflushed data.
 *      Best-effort: fsync is a durability enhancement, never a NEW failure mode
 *      (a filesystem that can't fsync a directory must not fail the move).
 *   3. VERIFY the copied tree matches the source (recursive file-set, stronger
 *      than a top-level child count) — a truncated copy throws here, before any
 *      swap.
 *   4. Atomically `rename(staging, targetDir)` (same parent → intra-fs, atomic).
 *   5. fsync the target's parent directory (best-effort) and remove the
 *      original cross-fs `sourceDir`.
 *
 * `targetDir` MUST NOT already exist — the materialize caller renames any prior
 * dir aside first (its own deferred commit/rollback owns that backup). On ANY
 * failure before the swap, the staging dir is removed and `sourceDir` is left
 * intact, so the caller's prior-dir rollback can restore the previous state; a
 * non-EXDEV rename error propagates unchanged (no copy fallback).
 */
export async function moveDirExdevSafe(
  sourceDir: string,
  targetDir: string,
  deps: MoveDirExdevSafeDeps = {},
): Promise<void> {
  const doRename = deps.rename ?? rename;
  const doCp = deps.cp ?? cp;

  try {
    await doRename(sourceDir, targetDir);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    // Fall through to the cross-filesystem copy fallback.
  }

  // Same PARENT as targetDir (so the swap `rename` is intra-fs) AND dot-prefixed
  // at the leaf so a crash-orphaned staging dir is INVISIBLE to consumers that
  // scan for installed dirs and skip dotfiles — notably the WayFlow agent loader
  // skips `.`-prefixed vendor/slug entries, so a non-dot `${slug}.exdev-staging-*`
  // left behind by a crash between cp and the swap could otherwise be discovered
  // and mounted as a partial/uncommitted agent. Matches the materializer's own
  // `.tmp-`/`.old-` transient-dir convention.
  const staging = path.join(
    path.dirname(targetDir),
    `.exdev-staging-${path.basename(targetDir)}-${randomBytes(6).toString("hex")}`,
  );
  // Defensive: clear any stale staging sibling from a previous crashed attempt.
  await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  try {
    await doCp(sourceDir, staging, { recursive: true, preserveTimestamps: true });
    await fsyncTreeBestEffort(staging);
    await assertDirTreesMatch(sourceDir, staging);
    await doRename(staging, targetDir); // same parent → intra-fs, atomic.
  } catch (copyErr) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw copyErr;
  }
  // Target is durably swapped in. Flush its parent dir entry (best-effort) then
  // drop the original cross-fs source.
  await fsyncPathBestEffort(path.dirname(targetDir));
  await rm(sourceDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Recursively fsync every regular file and directory under `dir` (children
 * before their parent), then `dir` itself. Best-effort — see the durability
 * note above.
 */
async function fsyncTreeBestEffort(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await fsyncTreeBestEffort(full);
    } else if (entry.isFile()) {
      await fsyncPathBestEffort(full);
    }
    // Symlinks/special files: cp copies them; fsync of the link itself is out
    // of scope — the atomic staging swap still gives a consistent tree.
  }
  await fsyncPathBestEffort(dir);
}

async function fsyncPathBestEffort(p: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(p, "r");
    await handle.sync();
  } catch {
    // Filesystem/platform can't fsync this path (e.g. directory fsync
    // unsupported) — the atomic staging swap is the actual torn-tree guarantee;
    // durability here is a best-effort bonus.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Assert `a` and `b` contain the SAME set of relative file paths (dotfiles
 * included — e.g. the published marker). Recursive; stronger than a top-level
 * child count, which would miss a truncated subtree.
 */
async function assertDirTreesMatch(a: string, b: string): Promise<void> {
  const aFiles = await collectRelativeFiles(a);
  const bFiles = await collectRelativeFiles(b);
  if (aFiles.size !== bFiles.size) {
    throw new Error(
      `EXDEV copy verify failed: source has ${aFiles.size} files, target has ${bFiles.size}`,
    );
  }
  for (const rel of aFiles) {
    if (!bFiles.has(rel)) {
      throw new Error(`EXDEV copy verify failed: target is missing ${rel}`);
    }
  }
}

async function collectRelativeFiles(root: string): Promise<Set<string>> {
  const out = new Set<string>();
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(dir, entry.name), rel);
      } else {
        out.add(rel);
      }
    }
  }
  await walk(root, "");
  return out;
}

// ---------------------------------------------------------------------------
// Same-directory file replace (cinatra#4264 A1b)
// ---------------------------------------------------------------------------
//
// A temp file written beside its target and renamed over it replaces the
// target whole or not at all. Both names are in ONE directory, and a directory
// lies on one filesystem, so this rename cannot throw EXDEV. The helper is that
// one rename and refuses any other pair, so it cannot promote a file across
// directories (a staged tree takes moveDirExdevSafe above).

/** Injectable IO seam, as for moveDirExdevSafe. */
export type ReplaceFileInSameDirDeps = {
  rename?: (from: string, to: string) => Promise<void>;
};

/**
 * Replace `targetPath` with `tempPath`: one `rename` inside one directory.
 * Throws, renaming nothing, when the resolved parents differ or both name the
 * same file. A failed rename propagates unchanged; the caller removes its temp
 * file.
 */
export async function replaceFileInSameDir(
  tempPath: string,
  targetPath: string,
  deps: ReplaceFileInSameDirDeps = {},
): Promise<void> {
  const from = path.resolve(tempPath);
  const to = path.resolve(targetPath);
  if (from === to || path.dirname(from) !== path.dirname(to)) {
    throw new Error(`replaceFileInSameDir: ${tempPath} and ${targetPath} are not two files in one directory`);
  }
  const doRename = deps.rename ?? rename;
  await doRename(tempPath, targetPath);
}

// ---------------------------------------------------------------------------
// All files of a package, or none (cinatra#8416)
// ---------------------------------------------------------------------------
//
// Each text takes its place by replaceFileInSameDir above.

/** One file of the package. `path` starts at the folder of the package. */
export type PackageFile = { path: string; text: string };

type StagedFile = {
  target: string;
  /** The new text, complete, beside the file it is for. */
  fresh: string;
  /** The name of the earlier file itself while the new text stands in its place. */
  aside: string;
  isAside: boolean;
  isPlaced: boolean;
};

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Makes the folder and notes in `made`, outermost first, each folder that was not there. */
async function makeFolder(folder: string, made: string[]): Promise<void> {
  const missing: string[] = [];
  for (let at = folder; !existsSync(at); at = path.dirname(at)) missing.unshift(at);
  // mkdir names the folder only when this call made it.
  for (const at of missing) if ((await mkdir(at, { recursive: true })) !== undefined) made.push(at);
  // Refuses a file that stands in the place of the folder.
  await mkdir(folder, { recursive: true });
}

/**
 * The place that a link names, as the file system finds it: every folder on the way must
 * be there and is followed first, so a `..` leaves the folder that a link leads to.
 */
async function goalOf(link: string): Promise<string> {
  const goal = await readlink(link);
  const cut = goal.lastIndexOf("/") + 1;
  // Joined as text: path.join would take a `..` away before the links are followed.
  const start = path.isAbsolute(goal) ? "" : `${await realpath(path.dirname(link))}/`;
  return path.join(await realpath(`${start}${goal.slice(0, cut)}`), goal.slice(cut));
}

/** The file that a write to `file` changes. A link stays: the file it leads to gets the text, also when that one is not there yet. */
async function fileBehind(file: string): Promise<{ target: string; earlier: Stats | null }> {
  let target = file;
  for (let links = 0; links <= 40; links += 1) {
    const earlier = await lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (earlier?.isSymbolicLink()) {
      target = await goalOf(target);
      continue;
    }
    if (earlier && !earlier.isFile()) throw new Error(`not a file: ${file}`);
    // A rename also replaces a file that must not be written, so this is asked here.
    if (earlier) await access(target, constants.W_OK);
    return { target, earlier };
  }
  throw new Error(`too many links: ${file}`);
}

/** Writes the new text beside its file, with the mode and, where the system allows it, the owner of the earlier file. */
async function writeFresh(fresh: string, text: string, earlier: Stats | null): Promise<void> {
  if (!earlier) return writeFile(fresh, text, { encoding: "utf8", flag: "wx" });
  const mode = earlier.mode & 0o777;
  await writeFile(fresh, text, { encoding: "utf8", flag: "wx", mode });
  await chmod(fresh, mode);
  const { uid, gid } = await stat(fresh);
  if (uid !== earlier.uid || gid !== earlier.gid) await chown(fresh, earlier.uid, earlier.gid).catch(() => undefined);
}

/**
 * Writes all files of a package, or none. Every text is first written in full beside
 * its file; only then is each earlier file renamed aside and its new text renamed into
 * its place. After a failure the earlier files themselves are renamed back, so the
 * package is as it was before, and a package that did not exist leaves no folder.
 *
 * Throws the first failure. When something could not be put back, the message says
 * what, and an earlier file that could not be put back stays beside its place.
 */
export async function writePackageFiles(root: string, files: PackageFile[], folders: string[] = []): Promise<void> {
  const made: string[] = [];
  const staged: StagedFile[] = [];
  try {
    await mkdir(path.dirname(root), { recursive: true });
    for (const folder of ["", ...folders]) await makeFolder(path.join(root, folder), made);
    for (const file of files) {
      const at = path.join(root, file.path);
      await makeFolder(path.dirname(at), made);
      const { target, earlier } = await fileBehind(at);
      // A short name of its own: the name of the file can already be as long as the system allows.
      const beside = path.join(path.dirname(target), `.${randomBytes(6).toString("hex")}`);
      const entry = { target, fresh: `${beside}.new`, aside: `${beside}.before`, isAside: false, isPlaced: false };
      staged.push(entry);
      await writeFresh(entry.fresh, file.text, earlier);
    }
    for (const entry of staged) {
      entry.isAside = await setAside(entry);
      await replaceFileInSameDir(entry.fresh, entry.target);
      entry.isPlaced = true;
    }
  } catch (err) {
    const left = await putBack(root, staged, made);
    if (left.length === 0) throw err;
    throw new Error(`${messageOf(err)}. The package could not be put back completely: ${left.join("; ")}`);
  }
  for (const { aside, isAside } of staged) {
    if (!isAside) continue;
    // The new texts are in place, so an earlier file that stays is no failed write.
    await rm(aside, { force: true }).catch((err: unknown) => {
      console.warn(`[writePackageFiles] an earlier file stays: ${messageOf(err)}`);
    });
  }
}

/** Renames the earlier file aside. False when there is none. */
async function setAside({ target, aside }: StagedFile): Promise<boolean> {
  try {
    await replaceFileInSameDir(target, aside);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** Undoes a write that failed. Answers what could not be undone. */
async function putBack(root: string, staged: StagedFile[], made: string[]): Promise<string[]> {
  const left: string[] = [];
  const attempt = async (at: string, undo: () => Promise<void>, note = ""): Promise<void> => {
    await undo().catch((err: unknown) => {
      left.push(`${path.relative(root, at) || "the folder"} (${messageOf(err)})${note}`);
    });
  };
  // The last one first: two paths can lead to one file.
  for (const { target, fresh, aside, isAside, isPlaced } of [...staged].reverse()) {
    if (!isPlaced) await attempt(fresh, () => rm(fresh, { force: true }));
    if (isAside) {
      await attempt(target, () => replaceFileInSameDir(aside, target), `, its earlier text is in ${path.relative(root, aside)}`);
    } else if (isPlaced) {
      await attempt(target, () => rm(target, { force: true }));
    }
  }
  // Only empty folders go, so a file that someone else wrote meanwhile stays.
  for (const folder of made.reverse()) await attempt(folder, () => rmdir(folder));
  return left;
}
