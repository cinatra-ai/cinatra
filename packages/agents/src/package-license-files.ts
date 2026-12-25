// The license files of a package folder (cinatra#6986): the well-known ones at
// its root and the one a `SEE LICENSE IN <file>` declaration names.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { assertPackageJsonSize, packageLicenseFileNames } from "@cinatra-ai/extension-types";

/**
 * Names of the license files at the root of `packageDir`: regular files only,
 * as detection counts them and the publisher ships them.
 * `packageJson` defaults to the folder's own package.json.
 */
export async function listPackageLicenseFiles(packageDir: string, packageJson?: unknown): Promise<string[]> {
  let manifest = packageJson;
  if (manifest === undefined) {
    const raw = await fs.readFile(join(packageDir, "package.json")).catch(() => null);
    assertPackageJsonSize(raw);
    try {
      manifest = JSON.parse(raw?.toString("utf8") ?? "null");
    } catch {
      // Not JSON: it declares nothing, and names no license file.
    }
  }
  const found: string[] = [];
  for (const name of packageLicenseFileNames(await fs.readdir(packageDir).catch(() => [] as string[]), manifest)) {
    if ((await fs.lstat(join(packageDir, name))).isFile()) found.push(name);
  }
  return found;
}
