// The license files of a package folder (cinatra#6986). Only a regular file at
// the top level counts: the publishers ship no link, so a license text behind
// one would be missing from the published package.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { judgeLicenseEntry } from "./license-entry";

/** The files that count as the text of an `UNLICENSED` package, in any letter case. */
const TEXT_FILES: readonly string[] = ["license", "license.md", "license.txt", "copying"];

/** Files that are never a license text, even when the entry names them. */
const NEVER_TEXT = /^(?:\.env.*|package\.json|manifest\.json|agent\.json)$/i;

export async function isRegularFile(file: string): Promise<boolean> {
  return fs.lstat(file).then((stat) => stat.isFile(), () => false);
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
  for (const name of (await fs.readdir(packageDir).catch(() => [] as string[])).sort()) {
    const wanted = name === ".spdx" || TEXT_FILES.includes(name.toLowerCase()) || (name === named && !NEVER_TEXT.test(name));
    if (wanted && (await isRegularFile(join(packageDir, name)))) found.push(name);
  }
  return found;
}

/** `listLicenseFiles` with the `license` entry of the folder's own package.json. */
export async function listPackageLicenseFiles(packageDir: string): Promise<string[]> {
  let entry: unknown;
  try {
    entry = (JSON.parse(await fs.readFile(join(packageDir, "package.json"), "utf8")) as { license?: unknown } | null)?.license;
  } catch {
    // No readable manifest: it names no file.
  }
  return listLicenseFiles(packageDir, entry);
}

/** One byte that is not blank, after a leading byte order mark. The text is not decoded. */
function holdsText(bytes: Uint8Array): boolean {
  const marks = [[0xef, 0xbb, 0xbf], [0xff, 0xfe], [0xfe, 0xff]];
  const mark = marks.find((candidate) => candidate.every((byte, at) => bytes[at] === byte));
  return bytes.subarray(mark?.length ?? 0).some((byte) => byte > 0x20);
}

/** Does the package hold the license text its entry points at: `file`, or any usual one when it is null? */
export async function holdsLicenseText(packageDir: string, licenseEntry: unknown, file: string | null): Promise<boolean> {
  for (const name of await listLicenseFiles(packageDir, licenseEntry)) {
    const counts = file === null ? TEXT_FILES.includes(name.toLowerCase()) : name === file;
    if (counts && holdsText(await fs.readFile(join(packageDir, name)))) return true;
  }
  return false;
}
