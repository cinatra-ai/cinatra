import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { judgeLicenseEntry } from "@cinatra-ai/extensions/license-detection";
import { LicenseFileUnreadableError } from "@cinatra-ai/extensions/license-files";
import { isSafePathSegment } from "@cinatra-ai/registries";

const TEMPLATE_LICENSE_REFUSAL =
  "This license cannot be published from a stored template yet. State an open-source SPDX identifier without copyleft terms, such as MIT.";

const TEMPLATE_LICENSE_IDS = new Set(
  ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense"].map((id) => id.toLowerCase()),
);

const MAX_BYTES = 1_048_576;

function missing(error: NodeJS.ErrnoException) {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
  throw error;
}

async function readManifestLicense(file: string, name: string) {
  const invalid = new Error(`The source folder of ${name} has no package.json with this package name.`);
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await fs.open(file, flags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP") throw invalid;
    throw new LicenseFileUnreadableError("package.json");
  });
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) throw invalid;
    const tooLarge = new Error(`The package.json of ${name} is larger than 1 MiB.`);
    if (opened.size > MAX_BYTES) throw tooLarge;

    // Check the canonical path and file identity after opening through the source folders.
    if ((await fs.realpath(file)) !== file) throw new Error(`The source folder of ${name} is a link. Put the files in the folder itself.`);
    const current = await fs.lstat(file, { bigint: true });
    if (current.dev !== opened.dev || current.ino !== opened.ino) throw invalid;

    // The stream end is inclusive. Read one extra byte to detect growth.
    const bytes = await buffer(handle.createReadStream({ autoClose: false, end: MAX_BYTES })).catch(() => {
      throw new LicenseFileUnreadableError("package.json");
    });
    if (bytes.length > MAX_BYTES) throw tooLarge;
    let manifest: { name?: unknown; license?: unknown } | null;
    try {
      manifest = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new LicenseFileUnreadableError("package.json");
    }
    if (manifest?.name !== name) throw invalid;
    return manifest.license;
  } finally {
    await handle.close();
  }
}

export async function templateLicense(name: string | null | undefined): Promise<string | undefined> {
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
  const license = await readManifestLicense(path.join(dir, "package.json"), name);
  if (license === undefined || license === null || license === "") return undefined;
  if (typeof license !== "string" || !/^[A-Za-z0-9.+ \t-\r()-]{1,255}$/.test(license)) {
    throw new Error(TEMPLATE_LICENSE_REFUSAL);
  }
  const verdict = judgeLicenseEntry(license);
  if (!verdict.ok || verdict.class !== "open-source") throw new Error(TEMPLATE_LICENSE_REFUSAL);
  for (const token of license.match(/[^ \t-\r()]+/g) ?? []) {
    if (token !== "AND" && token !== "OR" && !TEMPLATE_LICENSE_IDS.has(token.toLowerCase())) {
      throw new Error(TEMPLATE_LICENSE_REFUSAL);
    }
  }
  return license;
}
