// The version of the check (cinatra#7011): a number, and a digest of the rules.
//
// The number changes only when the form of the answer changes. The digest is
// computed from the package's own files, which the caller hands over, as the
// rules themselves get theirs: the package reads no disk, and no digest is
// written into it.
//
// The digest is SHA-256 over `package.json` (it names the parser at one exact
// version) and every file under `src/`, hidden files and `node_modules` left
// out, in the order of their paths by code unit, each as
// `<path> NUL <length> NUL <bytes>`. CR LF is read as LF, so a checkout with
// other line ends has the same digest.

import { createHash } from "node:crypto";
import { isUint8Array } from "node:util/types";
import { isPlainPath } from "./list-limits.mjs";

export const RULES_NUMBER = 1;

// A hand-over without one of these is not the package.
const NEEDED = ["package.json", "src/conformance-rules.mjs", "src/index.mjs"];

const counted = (path) =>
  path === "package.json" ||
  (path.startsWith("src/") && !path.split("/").some((part) => part.startsWith(".") || part === "node_modules"));

/**
 * `{ number, digest }` for the files of this package: a list of `{ path, bytes }`
 * with paths relative to the package folder, "/" between the parts and `bytes` a
 * Uint8Array. Files that are not counted can be in the list. The list must hold
 * package.json, src/conformance-rules.mjs and src/index.mjs; without one of
 * them, or in another form, it is an error, never a digest.
 */
export function rulesVersion(files) {
  if (!Array.isArray(files)) throw new Error("the file list is no list.");
  const content = new Map();
  for (const { path, bytes: given } of files) {
    // A lone surrogate is hashed as U+FFFD, so two such names would be one.
    if (!isPlainPath(path) || !path.isWellFormed()) throw new Error(`${JSON.stringify(path)} is no plain path below the package folder.`);
    if (!isUint8Array(given)) throw new Error(`the content of ${path} is no Uint8Array.`);
    // Copied once, as in submission-rules.mjs: only the copy is read from here on.
    const bytes = Buffer.from(new Uint8Array(given).buffer);
    if (!counted(path)) continue;
    if (content.has(path)) throw new Error(`${path} stands twice in the files of the check.`);
    content.set(path, bytes);
  }
  const missing = NEEDED.filter((path) => !content.has(path));
  if (missing.length > 0) throw new Error(`the files of the check lack ${missing.join(", ")}.`);
  const hash = createHash("sha256");
  for (const path of [...content.keys()].sort()) {
    // latin1 keeps every byte as it is.
    const text = content.get(path).toString("latin1").replaceAll("\r\n", "\n");
    hash.update(`${path}\0${text.length}\0`).update(text, "latin1");
  }
  return { number: RULES_NUMBER, digest: hash.digest("hex") };
}
