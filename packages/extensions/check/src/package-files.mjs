// The files of one package as the rules read them, built from a list. The
// paths are relative to the package folder, with "/" as the separator. A list
// holds no links and no empty folders.

import { parse, posix, relative, resolve, sep } from "node:path";

/** `raw` with each "." and ".." applied, in one pass over its parts, which `separator` divides. The answer has "/"
 * between the parts and none at the end; "" is the folder itself. */
export function plainPath(raw, separator = "/") {
  const path = String(raw);
  const parts = [];
  let above = 0;
  for (const part of path.split(separator)) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) above += 1;
  }
  if (path.startsWith("/")) return `/${parts.join("/")}`;
  return [...Array(above).fill(".."), ...parts].join("/");
}

/**
 * Where `raw` lies for the folder `pkgDir`: the same answer as the `resolve` of `system` gives.
 * `system` holds the path functions of a system, of this one unless a caller names another.
 */
export function placeInFolder(pkgDir, raw, system = { parse, relative, resolve, sep }) {
  const written = String(raw);
  const root = system.resolve(pkgDir);
  // Windows separates folders with a backslash too, and a path there can start with a drive or a share.
  const start = system.parse(written).root;
  const rest = plainPath(`./${written.slice(start.length)}`, system.sep === "/" ? "/" : /[\\/]/);
  const abs = system.resolve(root, start, `./${rest}`);
  // `sep`, not a hardcoded "/": a hardcoded separator rejects every valid
  // nested path on Windows.
  return { inside: abs === root || abs.startsWith(root + system.sep), rel: system.relative(root, abs).split(system.sep).join("/") };
}

/** `rel` below the package folder, "" for the folder itself, null outside it. */
function inPackage(rel) {
  const at = posix.join("/package", String(rel));
  if (at === "/package" || at === "/package/") return "";
  return at.startsWith("/package/") ? at.slice("/package/".length) : null;
}

/** The entries of a file list by path: of a path that stands twice, the last one. */
export function lastOfEachPath(files) {
  const byPath = new Map();
  for (const file of files) byPath.set(file.path, file);
  return byPath;
}

/**
 * Each shipped file has a path and bytes, and can have a size. A caller can supply a getter for
 * bytes because the tree reads them only when a rule reads the file.
 */
export function packageTree(files) {
  const content = lastOfEachPath(files);
  const folders = new Set([""]);
  for (const path of content.keys()) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
  }
  const paths = [...content.keys()].sort();

  const isFile = (rel) => {
    const at = inPackage(rel);
    return at !== null && content.has(at);
  };
  // A path as the list writes it comes first, so a list with an unsafe path ("./a") is reported and not thrown.
  const fileOf = (rel) => content.get(rel) ?? content.get(inPackage(rel));
  const readBytes = (rel) => {
    const file = fileOf(rel);
    if (file === undefined) throw Object.assign(new Error(`the package holds no file "${rel}"`), { code: "ENOENT" });
    return file.bytes;
  };
  return {
    readBytes,
    // The size a caller gives is used, so a rule can ask for it without a read.
    size(rel) {
      const file = fileOf(rel);
      return file.size ?? file.bytes.length;
    },
    shippedBy: "the file list of the package",
    shipsEveryFile: true,
    paths,
    isFile,
    exists(rel) {
      const at = inPackage(rel);
      return at !== null && (content.has(at) || folders.has(at.replace(/\/$/, "")));
    },
    readText: (rel) => Buffer.from(readBytes(rel)).toString("utf8"),
    locate(raw) {
      const at = plainPath(raw);
      const inside = !posix.isAbsolute(at) && at !== ".." && !at.startsWith("../");
      return { inside, rel: at === "/" ? "" : at };
    },
    leavesThroughLink: () => false,
    packedFiles: () => ({ files: paths }),
  };
}
