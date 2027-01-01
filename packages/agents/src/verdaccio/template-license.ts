// The license of a publish from a stored template (cinatra#6986): the `license`
// entry of the package.json in the package's own source folder, or the one the
// publisher states, and the license files of that folder. The entry and the
// files are judged by the publisher, on the folder it packs, with the rule of
// the other publish roads.

import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { LicenseDetectionRejectedError, licenseEntryText } from "@cinatra-ai/extensions/license-detection";
import { LicenseFileUnreadableError, listLicenseFiles } from "@cinatra-ai/extensions/license-files";
import { isSafePathSegment } from "@cinatra-ai/registries";

const MAX_BYTES = 1_048_576;

const MISSING_LICENSE =
  'The license is missing: state the license that this agent is published under in the "license" input, ' +
  'as an SPDX name of your choice, or as "SEE LICENSE IN <file>" for your own license text in a file at the ' +
  "top level of the package's source folder.";

function missing(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
}

/**
 * The bytes of one file of the source folder, read without following a link.
 * `label` names it in a refusal; `invalid` is the refusal of anything but a file.
 */
async function readSourceFile(file: string, name: string, label: string, invalid: Error): Promise<Buffer> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await fs.open(file, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") throw invalid;
    throw new LicenseFileUnreadableError(label);
  });
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw invalid;
    const tooLarge = new Error(`The ${label} of ${name} is larger than 1 MiB.`);
    if (opened.size > MAX_BYTES) throw tooLarge;

    // Check the canonical path and file identity after opening through the source folders.
    if ((await fs.realpath(file)) !== file) throw new Error(`The source folder of ${name} is a link. Put the files in the folder itself.`);
    const current = await fs.lstat(file, { bigint: true });
    if (current.dev !== opened.dev || current.ino !== opened.ino) throw invalid;

    // The stream end is inclusive. Read one extra byte to detect growth.
    const bytes = await buffer(handle.createReadStream({ autoClose: false, end: MAX_BYTES })).catch(() => {
      throw new LicenseFileUnreadableError(label);
    });
    if (bytes.length > MAX_BYTES) throw tooLarge;
    return bytes;
  } finally {
    await handle.close();
  }
}

async function readManifestLicense(file: string, name: string): Promise<unknown> {
  const invalid = new Error(`The source folder of ${name} has no package.json with this package name.`);
  const bytes = await readSourceFile(file, name, "package.json", invalid);
  let manifest: { name?: unknown; license?: unknown } | null;
  try {
    manifest = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new LicenseFileUnreadableError("package.json");
  }
  if (manifest?.name !== name) throw invalid;
  return manifest.license;
}

export type TemplateLicense = {
  /** The declared or stated text, unchanged. */
  license: string;
  /** The license files of the source folder by name, byte for byte. */
  files: Record<string, Buffer>;
};

/** The source folder of `name`, or undefined when there is none. */
async function sourceFolder(name: string | null | undefined): Promise<string | undefined> {
  if (!name) return undefined;
  const [, vendor, slug] = /^@([^/]+)\/([^/]+)$/.exec(name) ?? [];
  if (!isSafePathSegment(vendor) || !isSafePathSegment(slug)) return undefined;
  const { resolveDevExtensionSourceRoot } = await import("../agent-runtime-mount");
  let dir = await fs.realpath(resolveDevExtensionSourceRoot()).catch(missing);
  if (!dir) return undefined;
  for (const part of [vendor, slug]) {
    dir = path.join(dir, part);
    const folder = await fs.lstat(dir).catch(missing);
    if (folder?.isSymbolicLink()) throw new Error(`The source folder of ${name} is a link. Put the files in the folder itself.`);
    if (!folder?.isDirectory()) return undefined;
  }
  return dir;
}

/** A license as a refusal names it. A refusal holds no literal key. */
async function named(license: string): Promise<string> {
  const { detectCredentialPattern } = await import("../validate-agent-json");
  return license.split("\n").some((line) => detectCredentialPattern(line) !== null)
    ? "a text that holds a literal key"
    : JSON.stringify(license);
}

/**
 * The entry of the source folder counts, and `stated` may only say the same.
 * Without an entry `stated` counts. Without both the publish is refused: there
 * is no default.
 */
export async function templateLicense(name: string | null | undefined, stated?: string): Promise<TemplateLicense> {
  const dir = await sourceFolder(name);
  const entry = dir ? await readManifestLicense(path.join(dir, "package.json"), name!) : undefined;
  const declared = entry === undefined || entry === null || entry === "" ? undefined : licenseEntryText(entry);
  if (declared === null) throw new LicenseDetectionRejectedError("no-name");
  // An input that shows nothing states nothing, by the rule of the entry.
  const given = licenseEntryText(stated) ?? undefined;
  if (declared !== undefined && given && given !== declared) {
    throw new LicenseDetectionRejectedError(
      "unclear",
      `The source folder of ${name} states the license ${await named(declared)}, but this publish states ${await named(given)}. ` +
        'State the same license in the "license" input or leave the input out.',
    );
  }
  const license = declared ?? given;
  if (!license) throw new LicenseDetectionRejectedError("missing", MISSING_LICENSE);

  const files: Array<[string, Buffer]> = [];
  for (const file of dir ? await listLicenseFiles(dir, license) : []) {
    const unreadable = new LicenseFileUnreadableError("a license file");
    files.push([file, await readSourceFile(path.join(dir!, file), name!, "license file", unreadable)]);
  }
  return { license, files: Object.fromEntries(files) };
}
