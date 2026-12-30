// The checks for a package that is submitted (cinatra#7703). No install or
// upload reads this module, and `index.mjs` does not import it.
//
// What is read, of the file list the caller gives:
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json, at any depth;
// - machine code: `binding.gyp` and `*.node` by their names, and a compiled
//   program by the first bytes of the file, whatever it is called.
// Not read yet: passwords and keys, and native build files other than
// `binding.gyp`.
//
// The list is an array of `{ path, bytes }`: `path` is a plain path below the
// package folder (`isPlainPath`) and `bytes` a Uint8Array, as the tarball reader
// of this package gives them, or a Buffer. Nothing is unpacked or run. A list or
// an entry in another form and a package.json that is no JSON end the check with
// an error, never with a pass; the error quotes nothing of a file's content.

import { posix } from "node:path";
import { isUint8Array } from "node:util/types";
import { ScannerError, SUBMISSION_RULES } from "./conformance-rules.mjs";
import { isPlainPath } from "./list-limits.mjs";

const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

// The first four bytes of WebAssembly, ELF, Mach-O and Java class files.
const SIGNATURES = new Set([0x0061736d, 0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf]);

function isProgram(bytes) {
  if (bytes.length >= 4 && SIGNATURES.has(bytes.readUInt32BE(0))) return true;
  // A Windows program: "MZ", and at the place that byte 0x3c names, "PE\0\0".
  if (bytes.length < 64 || bytes.readUInt16BE(0) !== 0x4d5a) return false;
  const offset = bytes.readUInt32LE(0x3c);
  return offset <= bytes.length - 4 && bytes.readUInt32BE(offset) === 0x50450000;
}

function installScripts(path, bytes) {
  let scripts;
  try {
    scripts = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.scripts;
  } catch {
    // Bytes that are no UTF-8 end here too. The reason can quote the text, so it is left out.
    throw new ScannerError(`${path} is no valid JSON; the check fails closed.`);
  }
  return INSTALL_SCRIPTS.filter((name) => typeof scripts?.[name] === "string" && scripts[name].trim() !== "");
}

/** What is wrong with the form of one entry of a file list, or null. */
export function entryFault(path, bytes) {
  if (typeof path !== "string") return "a path in the file list is no text";
  return isUint8Array(bytes) ? null : `the content of ${path} is no Uint8Array`;
}

/** The bytes of an entry of that form, as a copy of their own. */
export const copyOfBytes = (bytes) => Buffer.from(new Uint8Array(bytes).buffer);

/** As `checkSubmissionFiles`, at once: for a caller that ends the check by a time limit. */
export function submissionFindings(files) {
  if (!Array.isArray(files)) throw new ScannerError("the file list is no list; the check fails closed.");
  const findings = [];
  for (const { path, bytes: given } of files) {
    const fault = entryFault(path, given);
    if (fault !== null) throw new ScannerError(`${fault}; the check fails closed.`);
    if (!isPlainPath(path)) throw new ScannerError(`${JSON.stringify(path)} is no plain path below the package folder; the check fails closed.`);
    // Copied once, and only the copy is read from here on.
    const bytes = copyOfBytes(given);
    const name = posix.basename(path);
    if (name === "binding.gyp" || name.endsWith(".node") || isProgram(bytes)) {
      findings.push({
        rule: SUBMISSION_RULES.machineCode, file: path, severity: "error",
        detail: "Remove native build files and compiled programs from the package.",
      });
    }
    if (name !== "package.json") continue;
    for (const script of installScripts(path, bytes)) {
      findings.push({
        rule: SUBMISSION_RULES.installScript, file: path, severity: "error",
        detail: `Remove scripts.${script}: a package runs nothing when it is installed.`,
      });
    }
  }
  findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return { findings };
}

/** The findings for a submitted package, in the order of its paths. */
export async function checkSubmissionFiles(files) {
  return submissionFindings(files);
}
