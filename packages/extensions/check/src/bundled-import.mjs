// Which file a relative import names, as the server entry bundler reads it
// (esbuild in scripts/extensions/build-server-entry.mjs, which sets no
// extensions of its own). The package may not load the bundler, so
// scripts/extensions/__tests__/bundled-import.test.mjs compares the two.

import { extname, posix } from "node:path";

const EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".css", ".json"];
// A JavaScript ending that names no file stands for the source it is built from.
const SOURCE_OF = { ".js": [".ts", ".tsx"], ".jsx": [".ts", ".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

function fileAt(tree, rel) {
  const ext = extname(rel);
  const stem = rel.slice(0, rel.length - ext.length);
  const names = [rel, ...EXTENSIONS.map((e) => rel + e), ...(SOURCE_OF[ext] ?? []).map((e) => stem + e)];
  return names.find((name) => tree.isFile(name));
}

const indexIn = (tree, folder) => EXTENSIONS.map((e) => posix.join(folder, `index${e}`)).find((name) => tree.isFile(name));

/** The file the `package.json` of a folder names, if it names one that is there. */
function mainOf(tree, folder) {
  const manifest = posix.join(folder, "package.json");
  if (!tree.isFile(manifest)) return undefined;
  let fields;
  try {
    fields = JSON.parse(tree.readText(manifest));
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
  for (const name of [fields?.main, fields?.module]) {
    if (typeof name !== "string" || !name) continue;
    const at = posix.join(folder, name);
    const found = fileAt(tree, at) ?? indexIn(tree, at);
    if (found) return found;
  }
  return undefined;
}

/**
 * The file that `specifier`, written in the file `from`, names, or null when the
 * bundler finds none. ".", ".." and a name ending in "/" name a folder only.
 */
export function bundledImport(tree, from, specifier) {
  const folderOnly = /(^|\/)\.{0,2}$/.test(specifier);
  const at = posix.join(posix.dirname(from), specifier).replace(/\/$/, "");
  return (folderOnly ? undefined : fileAt(tree, at)) ?? mainOf(tree, at) ?? indexIn(tree, at) ?? null;
}
