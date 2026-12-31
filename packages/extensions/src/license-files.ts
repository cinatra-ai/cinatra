// The license files of a package folder (cinatra#6986). Only a regular file at
// the top level counts: the publishers ship no link, so a license text behind
// one would be missing from the published package.

import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { holdsText, isReservedName, judgeLicenseEntry, TEXT_FILES } from "../check/src/license-entry.mjs";

export { isReservedName };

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

/**
 * Names of the license files at the top level of `packageDir`: the usual ones,
 * the `.spdx` manifest and the one that `SEE LICENSE IN <file>` names. What is
 * installed, exported and handed to the import is this list, so a package keeps
 * the text its entry points at.
 */
export async function listLicenseFiles(packageDir: string, licenseEntry: unknown): Promise<string[]> {
  const verdict = judgeLicenseEntry(licenseEntry);
  const named = verdict.ok ? verdict.text?.file : undefined;
  const found: string[] = [];
  for (const name of (await fs.readdir(packageDir).catch(absentOr("The folder", [] as string[]))).sort()) {
    const wanted = name === ".spdx" || TEXT_FILES.includes(name.toLowerCase()) || (name === named && !isReservedName(name));
    if (wanted && (await isRegularFile(join(packageDir, name)))) found.push(name);
  }
  return found;
}

/** `listLicenseFiles` with the `license` entry of the folder's own package.json. */
export async function listPackageLicenseFiles(packageDir: string): Promise<string[]> {
  return listLicenseFiles(packageDir, (await readPackageManifest(packageDir))?.license);
}

/**
 * Does the package hold the license text its entry points at: `file`, or any
 * usual one when it is null? One that cannot be read is refused beside a good one.
 */
export async function holdsLicenseText(packageDir: string, licenseEntry: unknown, file: string | null): Promise<boolean> {
  let holds = false;
  for (const name of await listLicenseFiles(packageDir, licenseEntry)) {
    const counts = file === null ? TEXT_FILES.includes(name.toLowerCase()) : name === file;
    if (counts && holdsText(await readLicenseFile(packageDir, name))) holds = true;
  }
  return holds;
}
