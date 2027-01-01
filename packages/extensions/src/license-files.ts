// The license files of a package folder (cinatra#6986). Only a regular file at
// the top level counts: the publishers ship no link, so a license text behind
// one would be missing from the published package.

import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { licenseFileNames } from "../check/src/license-entry.mjs";

/** A file that decides the license is there, but cannot be read. It never counts as missing. */
export class LicenseFileUnreadableError extends Error {
  constructor(file: string) {
    super(`${file} of the package cannot be read, so its license is not known. Correct the file or its permissions, then try again.`);
    this.name = "LicenseFileUnreadableError";
  }
}

/** `whenAbsent` for a file that is not there; every other failure is refused. */
function absentOr<T>(file: string, whenAbsent: T): (error: unknown) => T {
  return (error) => {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return whenAbsent;
    throw new LicenseFileUnreadableError(file);
  };
}

export async function isRegularFile(file: string): Promise<boolean> {
  return fs.lstat(file).then((stat) => stat.isFile(), absentOr(basename(file), false));
}

/** The bytes of a license file that the folder holds. */
export async function readLicenseFile(packageDir: string, name: string): Promise<Buffer> {
  return fs.readFile(join(/* turbopackIgnore: true */ packageDir, name)).catch(() => {
    throw new LicenseFileUnreadableError(name);
  });
}

/** The folder's package.json, or null when there is none. */
export async function readPackageManifest(packageDir: string): Promise<{ name?: unknown; license?: unknown } | null> {
  const text = await fs.readFile(join(packageDir, "package.json"), "utf8").catch(absentOr("package.json", null));
  if (text === null) return null;
  try {
    return JSON.parse(text) as { name?: unknown; license?: unknown } | null;
  } catch {
    throw new LicenseFileUnreadableError("package.json");
  }
}

/** The names at the top level of `packageDir`: none when the folder is not there. */
export async function listFolderNames(packageDir: string): Promise<string[]> {
  return fs.readdir(packageDir).catch(absentOr("The folder", [] as string[]));
}

/**
 * Names of the license files at the top level of `packageDir`: the usual ones,
 * the `.spdx` manifest and the one that `SEE LICENSE IN <file>` names. What is
 * installed, exported and handed to the import is this list, so a package keeps
 * the text its entry points at.
 */
export async function listLicenseFiles(packageDir: string, licenseEntry: unknown): Promise<string[]> {
  const found: string[] = [];
  for (const name of licenseFileNames(await listFolderNames(packageDir), licenseEntry)) {
    if (await isRegularFile(join(packageDir, name))) found.push(name);
  }
  return found;
}

/** `listLicenseFiles` with the `license` entry of the folder's own package.json. */
export async function listPackageLicenseFiles(packageDir: string): Promise<string[]> {
  return listLicenseFiles(packageDir, (await readPackageManifest(packageDir))?.license);
}
