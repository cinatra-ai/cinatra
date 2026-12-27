// The license files of a package folder (cinatra#6986). Only a regular file at
// the top level counts: the publishers ship no link, so a license text behind
// one would be missing from the published package.

import { promises as fs } from "node:fs";
import { basename, join } from "node:path";
import { judgeLicenseEntry } from "./license-entry";

/** The files that count as the text of an `UNLICENSED` package, in any letter case. */
const TEXT_FILES: readonly string[] = ["license", "license.md", "license.txt", "copying"];

/**
 * Names that never hold a license text, in any letter case, even when the entry
 * names them: a file of that name does not reach the installed package as it is.
 */
const RESERVED_NAMES: readonly RegExp[] = [
  /^package\.json$/i, // written anew by every publish
  /^manifest\.json$/i, // the envelope of an exported archive
  /^agent\.json$/i, // the old definition file, which is not shipped
  /^\.env/i, // never published
  /^\.cinatra/i, // the marker files that the app writes into a package folder
  /^\.gitignore$/i, // renamed at the installation from a registry
];

export function isReservedName(name: string): boolean {
  return RESERVED_NAMES.some((reserved) => reserved.test(name));
}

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
  const bytes = await fs.readFile(join(packageDir, "package.json")).catch(absentOr("package.json", null));
  if (bytes === null) return null;
  try {
    const text = new TextDecoder("utf-8").decode(bytes);
    return JSON.parse(text) as { name?: unknown; license?: unknown } | null;
  } catch {
    throw new LicenseFileUnreadableError("package.json");
  }
}

/** Match top-level license file names for the package's declared license. */
export function licenseFilePredicate(licenseEntry: unknown): (name: string) => boolean {
  const verdict = judgeLicenseEntry(licenseEntry);
  const named = verdict.ok ? verdict.text?.file : undefined;
  return (name) => name === ".spdx" || TEXT_FILES.includes(name.toLowerCase()) || (name === named && !isReservedName(name));
}

/**
 * Names of the license files at the top level of `packageDir`: the usual ones,
 * the `.spdx` manifest and the one that `SEE LICENSE IN <file>` names. What is
 * installed, exported and handed to the import is this list, so a package keeps
 * the text its entry points at.
 */
export async function listLicenseFiles(packageDir: string, licenseEntry: unknown): Promise<string[]> {
  const wanted = licenseFilePredicate(licenseEntry);
  const found: string[] = [];
  for (const name of (await fs.readdir(packageDir).catch(absentOr("The folder", [] as string[]))).sort()) {
    if (wanted(name) && (await isRegularFile(join(packageDir, name)))) found.push(name);
  }
  return found;
}

/** `listLicenseFiles` with the `license` entry of the folder's own package.json. */
export async function listPackageLicenseFiles(packageDir: string): Promise<string[]> {
  return listLicenseFiles(packageDir, (await readPackageManifest(packageDir))?.license);
}

/** One byte that is not blank, after a leading byte order mark. The text is not decoded. */
function holdsText(bytes: Uint8Array): boolean {
  const marks = [[0xef, 0xbb, 0xbf], [0xff, 0xfe], [0xfe, 0xff]];
  const mark = marks.find((candidate) => candidate.every((byte, at) => bytes[at] === byte));
  return bytes.subarray(mark?.length ?? 0).some((byte) => byte > 0x20);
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
