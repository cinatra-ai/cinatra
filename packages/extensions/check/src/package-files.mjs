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
 * Each shipped file has a path and bytes. A caller can supply a getter for
 * bytes because the tree reads them only when a rule reads the file.
 */
export function packageTree(files) {
  const content = new Map();
  for (const file of files) content.set(file.path, file);
  const folders = new Set([""]);
  for (const path of content.keys()) {
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) folders.add(path.slice(0, at));
  }
  const paths = [...content.keys()].sort();
  const names = new Map();
  for (const path of paths) {
    let at = "";
    for (const name of path.split("/")) {
      if (!names.has(at)) names.set(at, new Set());
      names.get(at).add(name);
      at = at ? `${at}/${name}` : name;
    }
  }

  const isFile = (rel) => {
    const at = inPackage(rel);
    return at !== null && content.has(at);
  };
  const readBytes = (rel) => {
    const at = inPackage(rel);
    if (at === null || !content.has(at)) throw Object.assign(new Error(`the package holds no file "${rel}"`), { code: "ENOENT" });
    return content.get(at).bytes;
  };
  return {
    readBytes,
    shippedBy: "the file list of the package",
    shipsEveryFile: true,
    paths,
    entries: (rel) => [...(names.get(rel) ?? [])],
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
    packedFiles: () => ({ files: paths }),
  };
}
