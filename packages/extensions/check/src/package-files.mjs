// The files of one package as the rules read them, built from a list. The
// paths are relative to the package folder, with "/" as the separator. A list
// holds no links and no empty folders.

import { posix } from "node:path";

/** `rel` below the package folder, "" for the folder itself, null outside it. */
function inPackage(rel) {
  const at = posix.join("/package", String(rel));
  if (at === "/package" || at === "/package/") return "";
  return at.startsWith("/package/") ? at.slice("/package/".length) : null;
}

/**
 * `files` is `[{ path, bytes }]`. `publishedPaths` are the files that the
 * published package holds; without it, every file of the list ships.
 */
export function packageTree(files, { publishedPaths } = {}) {
  const content = new Map();
  for (const { path, bytes } of files) content.set(path, bytes);
  const folders = new Set([""]);
  for (const path of content.keys()) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
  }
  const published = publishedPaths === undefined ? [...content.keys()].sort() : [...publishedPaths];
  const shipped = new Set(published);

  const isFile = (rel) => {
    const at = inPackage(rel);
    return at !== null && content.has(at);
  };
  const readBytes = (rel) => {
    const at = inPackage(rel);
    if (at === null || !content.has(at)) throw Object.assign(new Error(`the package holds no file "${rel}"`), { code: "ENOENT" });
    return content.get(at);
  };
  return {
    readBytes,
    shippedBy: "the file list of the package",
    paths: [...content.keys()].sort(),
    isFile,
    exists(rel) {
      const at = inPackage(rel);
      return at !== null && (content.has(at) || folders.has(at.replace(/\/$/, "")));
    },
    readText: (rel) => Buffer.from(readBytes(rel)).toString("utf8"),
    locate(raw) {
      const at = posix.normalize(String(raw));
      const inside = !posix.isAbsolute(at) && at !== ".." && !at.startsWith("../");
      return { inside, rel: at === "." ? "" : at.replace(/\/$/, "") };
    },
    leavesThroughLink: () => false,
    packedFiles: () => ({ files: published }),
    // Whether the publication list holds the file `rel`, or for `rel/` a file under
    // that folder. A tree that has this method is judged by that list alone.
    publishes(rel) {
      const at = inPackage(rel);
      if (at === null) return false;
      return String(rel).endsWith("/") ? published.some((path) => path.startsWith(at)) : shipped.has(at);
    },
  };
}
