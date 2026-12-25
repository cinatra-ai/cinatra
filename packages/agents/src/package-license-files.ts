// The license files of a package folder (cinatra#6986): the well-known ones at
// its root and the one a `SEE LICENSE IN <file>` declaration names.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { packageLicenseFileNames } from "@cinatra-ai/extension-types";

/**
 * Names of the license files at the root of `packageDir`: regular files only,
 * as detection counts them and the publisher ships them.
 * `packageJson` defaults to the folder's own package.json.
 */
export async function listPackageLicenseFiles(packageDir: string, packageJson?: unknown): Promise<string[]> {
  const manifest =
    packageJson ??
    (await fs.readFile(join(packageDir, "package.json"), "utf8")
      .then((raw) => JSON.parse(raw) as unknown)
      .catch(() => null));
  const found: string[] = [];
  for (const name of packageLicenseFileNames(await fs.readdir(packageDir).catch(() => [] as string[]), manifest)) {
    if ((await fs.lstat(join(packageDir, name))).isFile()) found.push(name);
  }
  return found;
}
