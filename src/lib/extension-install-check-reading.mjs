// The second reading of a package at an installation (cinatra#7013): every rule of the
// check over the files of its store folder. It runs in a thread of its own
// (extension-install-check-worker.mjs), so that a time limit can end it.

import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { agentFilesShippedFromTree, loadTypeScriptParser, packageFindings, packageTree } from "../../packages/extensions/check/src/index.mjs";
import { formatFindings } from "../../packages/extensions/check/src/result.mjs";
import { OAS_RUNTIME_014_EXEMPTIONS } from "../../scripts/extensions/platform-supplied-flow-inputs.mjs";

// This reading parses what the refusing one only searches, so very large files could use up
// the time and the memory. It opens files of at most this size together.
// Measured: 4 s for 4.4 MB of dense code; the largest of the 120 pinned packages has 1.6 MB.
const MOST_BYTES_OPENED = 4 * 1024 * 1024;

/**
 * The findings, formatted, or `{ failedAt }` with the file and the line of the failure where it
 * says them. `files` are `{ path, size }`, `judged` is the manifest as the product treats it.
 *
 * `open` is the one place that opens a file for the rules, so it counts what they read: each
 * file once, by its size and before it is read (package.json, which is read already, first).
 * A rule can take a failure for a file it cannot read, so the first file that went beyond the
 * limit decides, whatever the rules made of it.
 */
export function readInstalledPackage({ storeDir, files, judged, code, shippedFromTree, rules, finished }) {
  let tooLarge;
  try {
    const sizes = new Map(files.map(({ path: rel, size }) => [rel, size]));
    const opened = new Set();
    let bytesOpened = 0;
    const count = (rel) => {
      if (!opened.has(rel)) bytesOpened += sizes.get(rel) ?? 0;
      opened.add(rel);
      if (bytesOpened > MOST_BYTES_OPENED) throw (tooLarge ??= Object.assign(new Error("the files of the package are too large for this reading"), { file: rel }));
    };
    count("package.json");
    const open = (rel) => {
      count(rel);
      try {
        return readFileSync(path.join(storeDir, rel));
      } catch (err) {
        // The file system says the path in the store.
        throw Object.assign(err, { file: rel });
      }
    };
    const tree = packageTree(
      files.map(({ path: rel, size }) => ({
        path: rel,
        size,
        get bytes() {
          return open(rel);
        },
      })),
    );
    loadTypeScriptParser(() => ts);
    const paths = files.map((file) => file.path);
    const shipped = () => (shippedFromTree ? agentFilesShippedFromTree(judged, paths, (rel) => tree.readText(rel)) : paths);
    // Only the refusing reading runs the step rule, with the walk of the compiler. A package that comes to
    // this one has no finding of it, and the walk that the rule has without a compiler finds others.
    const stepReading = { isFlowFile: () => false };
    const found = packageFindings(tree, judged, { rules: { ...rules, hiddenInputsFilledByCallers: OAS_RUNTIME_014_EXEMPTIONS }, finished, code, shipped, stepReading });
    // The entry answers at once. A promise is no answer: it is not waited for, and its failure is taken.
    void Promise.resolve(found).catch(() => {});
    if (tooLarge) throw tooLarge;
    return formatFindings(found);
  } catch (thrown) {
    return { failedAt: placeOf(tooLarge ?? thrown) };
  }
}

/** What a failure says of its place. Anything can be thrown, also what cannot be read. */
function placeOf(failure) {
  try {
    const { file, line } = failure;
    return { file: typeof file === "string" ? file : undefined, line: typeof line === "number" ? line : undefined };
  } catch {
    return {};
  }
}
