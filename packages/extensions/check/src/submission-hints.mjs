// Hints for the person who approves a submitted extension. They stand beside the findings of the
// check, never among them: no rule, state or verdict depends on a hint. Only the check service
// runs them (docker/extension-check), never an installation or the check of a kind.
//
// Rights: the host ports that the package asks for, and those of them under `unused`. A right is
// listed under `unused` when its name stands as a whole word in none of the package's own code
// files, so the reader can take it as written: its name stands in none of its code files.
// `logger` and `runtime` are always given and are not reported. Nothing is parsed or run. The code
// files are those with a code ending, without declaration files, test files and node_modules.
//
// Limits: a name in a comment or an unrelated word of the same spelling counts as present. A right
// that is used only through a name put together while running, or read from the manifest, is listed
// although it is used.

import { CODE_FILE_RE, DECLARATION_FILE_RE, isTestFile } from "./conformance-rules.mjs";
import { builtInRules } from "./constants.mjs";
import { isObject } from "./index.mjs";

const ALWAYS_GIVEN = new Set(["logger", "runtime"]);

const isOwnCode = (path) => {
  const parts = path.split("/");
  return CODE_FILE_RE.test(path) && !DECLARATION_FILE_RE.test(path) && !isTestFile(path) && !parts.includes("node_modules") && !parts.includes("__tests__");
};

/** The names of `asked` that stand as a whole word in none of the code files of `files`. A port name is letters only. */
function namedNowhere(files, asked) {
  const texts = [...files].filter(([path]) => isOwnCode(path)).map(([, bytes]) => Buffer.from(bytes).toString("utf8"));
  return asked.filter((port) => {
    const word = new RegExp(`(?<![\\p{ID_Continue}$])${port}(?![\\p{ID_Continue}$])`, "u");
    return !texts.some((text) => word.test(text));
  });
}

/** The hints over the files of a package, as `{ path, bytes }`. Every text in them is a name that this check knows. */
export function submissionHints(entries) {
  const files = new Map(entries.map(({ path, bytes }) => [path, bytes]));
  // As strict as the check's own reading: a manifest that is no UTF-8 is not read.
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(files.get("package.json")));
  if (!isObject(manifest)) throw new Error("package.json is not a JSON object");
  const declared = manifest.cinatra?.requestedHostPorts;
  // Each known port once, in the order of the SDK's list, not in that of the manifest.
  const asked = Array.isArray(declared) ? [...builtInRules().hostPortNames].filter((port) => !ALWAYS_GIVEN.has(port) && declared.includes(port)) : [];
  return asked.length > 0 ? [{ code: "rights", asked, unused: namedNowhere(files, asked) }] : [];
}
