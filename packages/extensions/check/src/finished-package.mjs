// What only the finished package shows (cinatra#7704): the files as they are submitted, after
// the build. A repository holds the sources, so its check does not call these rules. An
// installation refuses the same with functions of its own, named at each rule; the two about
// imports only for a package with a signed plan. For any other package it is the start of the
// connector that fails.
//
// Read: `dependencies` and `cinatra.dependencyMode` of `package.json`, the start file, and the
// static `import` and `export … from` of the start file and of each file of the package that
// it reaches through them, each file as Node resolves it (./node-resolve.mjs). Not read:
// `import()` and `require()`, which a bundle can hold in a part that never runs; a relative path
// that leads to no file; a specifier that starts with `#` or is an address (`node:fs`); what a
// library that is in the package lets an import reach.
//
// A package with `cinatra.dependencyMode: "closure"` gets its declared libraries from a signed
// plan that is made when it is published. The files do not show that plan, so its declared
// libraries are not judged; a library that it imports and does not declare is.

import {
  CODE_FILE_RE,
  FINISHED_PACKAGE_RULES as RULES,
  HOST_PEER_PACKAGES,
  declaredServerEntry,
  staticModuleSpecifiers,
} from "./conformance-rules.mjs";
import { importedFile } from "./node-resolve.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const found = (rule, file, detail, item) => ({ rule, file, detail, item });

/** What an import can name of the modules that come with Node, without `node:`. A test compares the list with Node. */
export const NODE_MODULES = Object.freeze([
  "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing", "_http_server", "_stream_duplex", "_stream_passthrough", "_stream_readable",
  "_stream_transform", "_stream_wrap", "_stream_writable", "_tls_common", "_tls_wrap", "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster",
  "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http", "http2", "https", "inspector",
  "inspector/promises", "module", "net", "os", "path", "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises",
  "repl", "stream", "stream/consumers", "stream/promises", "stream/web", "string_decoder", "sys", "timers", "timers/promises", "tls", "trace_events", "tty", "url",
  "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib",
]);

/** The package that a specifier names; null for a path, an address (`node:fs`) and a `#` name. */
function packageOf(spec) {
  if (spec === "" || /^[./#]/.test(spec) || spec.includes(":")) return null;
  const [first, second] = spec.split("/");
  return first.startsWith("@") ? (second ? `${first}/${second}` : null) : first;
}

/** Each library that runs with the package lies in its `node_modules` (`validateBundledDependencies`, src/lib/extension-package-store-core.ts; `assertServerEntryBareSpecifierCoverage`, src/lib/extension-package-store.ts). A package that the application provides has rules of its own. */
function libraryFindings(pkg, paths, reached) {
  const inPackage = (name) => paths.some((path) => path.startsWith(`node_modules/${name}/`));
  const judged = (name) => !HOST_PEER_PACKAGES.includes(name) && !inPackage(name);
  const declared = isObject(pkg.dependencies) ? Object.keys(pkg.dependencies) : [];
  const missing = pkg.cinatra?.dependencyMode === "closure" ? [] : declared.filter(judged);
  return [
    ...missing.map((name) => found(RULES.libraryMissing, "package.json", `dependencies names ${name}, and the package does not hold it. An installation does not fetch it: build it into the start file, or ship it in node_modules/${name}.`, name)),
    ...reached.flatMap(({ file, spec }) => {
      const name = packageOf(spec);
      if (name === null || name === pkg.name || NODE_MODULES.includes(spec) || declared.includes(name) || !judged(name)) return [];
      return [found(RULES.importedLibraryMissing, file, `${file} imports ${spec}, and the package holds no ${name}. The start file cannot be loaded without it.`, spec)];
    }),
  ];
}

/** The start file is one that Node loads as it is (`assertServerEntryIsBuiltArtifact`, src/lib/extension-package-store.ts). A start file that is not there has a rule of its own. */
function startFileFindings(rel) {
  return /\.(?:mjs|cjs|js)$/.test(rel)
    ? []
    : [found(RULES.startFileNotBuilt, "package.json", `cinatra.serverEntry leads to ${rel}, which is no built file. An installation starts only a file that ends in .mjs, .cjs or .js.`)];
}

/** An import of the package's own name leads through `exports` to a file of it. */
const ownNameFindings = (pkg, reached) =>
  reached
    .filter(({ spec, next }) => next === null && packageOf(spec) === pkg.name)
    .map(({ file, spec }) => found(RULES.ownNameUnresolved, file, `${file} imports ${spec}, and "exports" of package.json leads there to no file of the package.`, spec));

/** Each static import of the start file and of the files behind it: `{ file, spec, next }`, `next` the file of the package it loads or null. */
function importsFrom(pkg, start, paths, readText) {
  const files = new Set(paths.filter((path) => !path.split("/").includes("node_modules")));
  const queue = [start];
  const reached = [];
  for (const file of queue) {
    if (!CODE_FILE_RE.test(file)) continue;
    for (const spec of staticModuleSpecifiers(file, readText(file))) {
      const next = importedFile(pkg, files, file, spec);
      reached.push({ file, spec, next });
      if (next !== null && !queue.includes(next)) queue.push(next);
    }
  }
  return reached;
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
    .map((path) => found(RULES.pathTooLong, path, `The path is too long for a package file: behind "package/" it has to split at a slash into a folder of at most ${FOLDER_BYTES} bytes and a rest of at most ${NAME_BYTES}.`));

/** The findings of these rules for a finished package. `paths` are its files, `readText` reads one. */
export function finishedPackageFindings(pkg, paths, readText) {
  const start = isObject(pkg.cinatra) ? declaredServerEntry(pkg)?.rel : undefined;
  const startFile = start !== undefined && paths.includes(start) ? startFileFindings(start) : [];
  const runs = start !== undefined && paths.includes(start) && startFile.length === 0;
  const reached = runs ? importsFrom(pkg, start, paths, readText) : [];
  return [...startFile, ...libraryFindings(pkg, paths, reached), ...ownNameFindings(pkg, reached), ...pathFindings(paths)];
}
