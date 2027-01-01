// What only the finished package shows (cinatra#7704): the files as they are submitted, after
// the build. A repository holds the sources, so its check does not call these rules. An
// installation refuses the same with functions of its own, named at each rule; a path that is too
// long only where it packs the files itself, as for an upload or a repository.
//
// Read: `dependencies`, `exports`, `cinatra.serverEntry` and `cinatra.dependencyMode` of
// `package.json`, and the paths of the files. Not read: what a file of the package imports.
//
// A package with `cinatra.dependencyMode: "closure"` gets its declared libraries from a signed
// plan that is made when it is published. The files do not show that plan, so its declared
// libraries are not judged.

import { FINISHED_PACKAGE_RULES as RULES, HOST_PEER_PACKAGES, declaredServerEntry } from "./conformance-rules.mjs";

const found = (rule, file, detail, item) => ({ rule, file, detail, item });

/** The libraries that lie in `node_modules` at the root of the package, as an installation reads them (`readPresentNodeModules`, src/lib/extension-package-store.ts). One in a deeper `node_modules` does not count there. */
function librariesOf(paths) {
  const names = paths.map((path) => path.split("/")).filter(([folder, name, inScope]) => folder === "node_modules" && name !== undefined && !name.startsWith(".") && (inScope !== undefined || !name.startsWith("@")));
  return new Set(names.map(([, name, inScope]) => (name.startsWith("@") ? `${name}/${inScope}` : name)));
}

/** Each declared library lies in the package (`validateBundledDependencies`, src/lib/extension-package-store-core.ts). A package that the application provides has a rule of its own. */
function libraryFindings(pkg, paths) {
  const { dependencies } = pkg;
  if (dependencies === null || typeof dependencies !== "object" || pkg.cinatra?.dependencyMode === "closure") return [];
  const present = librariesOf(paths);
  return Object.keys(dependencies)
    .filter((name) => !HOST_PEER_PACKAGES.includes(name) && !present.has(name))
    .map((name) => found(RULES.libraryMissing, "package.json", `dependencies names ${name}, and node_modules at the root of the package does not hold it. An installation does not fetch it: build it into the start file, or ship it in node_modules/${name}.`, name));
}

/** The start file is one that Node loads as it is, judged by the path as it is written (`assertServerEntryIsBuiltArtifact`, src/lib/extension-package-store.ts). A start file that is not there has a rule of its own. */
function startFileFindings(pkg, paths) {
  const entry = pkg.cinatra !== null && typeof pkg.cinatra === "object" ? declaredServerEntry(pkg) : null;
  if (entry?.rel === undefined || !paths.includes(entry.rel) || /\.(?:mjs|cjs|js)$/.test(entry.written)) return [];
  return [found(RULES.startFileNotBuilt, "package.json", `cinatra.serverEntry leads to ${JSON.stringify(entry.written)}, which names no built file. An installation starts only a path that ends in .mjs, .cjs or .js.`)];
}

const NAME_BYTES = 100;
const FOLDER_BYTES = 155;

/** Whether the header of a package file has room for a path: its name, or its folder and its name apart (`splitUstarPath`, src/lib/supplied-package-tarball.ts). */
function fitsHeader(path) {
  const size = (text) => new TextEncoder().encode(text).length;
  return size(path) <= NAME_BYTES ||
    [...path].some((sign, at, all) => sign === "/" && at < all.length - 1 && size(all.slice(0, at).join("")) <= FOLDER_BYTES && size(all.slice(at + 1).join("")) <= NAME_BYTES);
}

/** Every file has a path that a package file can hold, below its folder `package/`. */
const pathFindings = (paths) =>
  paths
    .filter((path) => !fitsHeader(`package/${path}`))
    .map((path) => found(RULES.pathTooLong, path, `The path is too long for a package file: it has to split at a slash into a folder of at most ${FOLDER_BYTES - "package/".length} bytes and a rest of at most ${NAME_BYTES}.`));

/** The findings of these rules for a finished package. `paths` are its files. */
export const finishedPackageFindings = (pkg, paths) => [...startFileFindings(pkg, paths), ...libraryFindings(pkg, paths), ...pathFindings(paths)];
