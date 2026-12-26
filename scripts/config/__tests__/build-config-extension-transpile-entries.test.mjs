// The next.config.ts transpile list names a pinned extension package only when
// pnpm links that package into node_modules (cinatra#5367). A package that is
// reached through its tsconfig path alias compiles as source, so an entry for
// it is a name in core with no job. The rule is read from the package's real
// place in the build: the importers of pnpm-lock.yaml.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { renderNextArrayBody } from "../generate-build-config.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

/** The package names the two extension locks pin. */
function pinnedPackages(lockTexts) {
  return new Set(lockTexts.flatMap((t) => JSON.parse(t).packages.map((p) => p.packageName)));
}

/** The package names an importer of a pnpm lock links (`version: link:...`). */
function linkedPackages(pnpmLockText) {
  const linked = new Set();
  let inImporters = false;
  let current = null;
  for (const line of pnpmLockText.split("\n")) {
    if (/^\S/.test(line)) {
      inImporters = line.trim() === "importers:";
      continue;
    }
    if (!inImporters) continue;
    const key = /^ {6}'?([^':\s][^':]*)'?:\s*$/.exec(line);
    if (key) {
      current = key[1];
      continue;
    }
    if (current && /^ {8}version: link:/.test(line)) linked.add(current);
  }
  return linked;
}

/** The pinned extension packages that need a transpile entry: the linked ones, sorted. */
function neededExtensionTranspilePackages({ pinned, linked }) {
  return [...pinned].filter((name) => linked.has(name)).sort();
}

const manifest = JSON.parse(read("config/build-config.manifest.json"));
const pinned = pinnedPackages([
  read("cinatra-required-extensions.lock.json"),
  read("cinatra-dev-extensions.lock.json"),
]);

describe("the transpile entries of pinned extension packages", () => {
  it("are exactly the pinned packages that pnpm links into node_modules", () => {
    const entries = manifest.nextTranspilePackages
      .filter((item) => typeof item.package === "string" && pinned.has(item.package))
      .map((item) => item.package)
      .sort();
    const needed = neededExtensionTranspilePackages({ pinned, linked: linkedPackages(read("pnpm-lock.yaml")) });
    expect(entries).toEqual(needed);
  });

  it("give a made-up connector an entry when an importer links it, and none when not", () => {
    const name = "@example-org/made-up-connector";
    const lockWithLink = [
      "lockfileVersion: '9.0'",
      "importers:",
      "  .:",
      "    dependencies:",
      `      '${name}':`,
      "        specifier: workspace:*",
      "        version: link:extensions/example-org/made-up-connector",
      "packages:",
      "",
    ].join("\n");
    const lockWithoutLink = lockWithLink.replace(/      '@example-org[\s\S]*?made-up-connector\n/, "");
    const madeUpPinned = new Set([name]);
    const render = (lockText) =>
      renderNextArrayBody(
        neededExtensionTranspilePackages({ pinned: madeUpPinned, linked: linkedPackages(lockText) }).map((p) => ({ package: p })),
      );

    expect(render(lockWithLink)).toBe(`    "${name}",`);
    expect(render(lockWithoutLink)).toBe("");
  });
});
