// The license files of a package folder (cinatra#6986): the well-known ones at
// its root and the one a `SEE LICENSE IN <file>` declaration names.

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { packageLicenseFileNames } from "@cinatra-ai/extension-types";

/**
 * Package-relative names of the license files that exist in `packageDir`. A
 * name that resolves outside the folder (a symlink) is left out.
 * `packageJson` defaults to the folder's own package.json.
 */
export async function listPackageLicenseFiles(packageDir: string, packageJson?: unknown): Promise<string[]> {
  const manifest =
    packageJson ??
    (await readFile(join(packageDir, "package.json"), "utf8")
      .then((raw) => JSON.parse(raw) as unknown)
      .catch(() => null));
  const rootNames = await readdir(packageDir).catch(() => [] as string[]);
  const root = await realpath(packageDir).catch(() => packageDir);
  const found: string[] = [];
  for (const name of packageLicenseFileNames(rootNames, manifest)) {
    try {
      const real = await realpath(join(packageDir, name));
      if (real.startsWith(root + sep) && (await stat(real)).isFile()) found.push(name);
    } catch {
      // not present, skip
    }
  }
  return found;
}
