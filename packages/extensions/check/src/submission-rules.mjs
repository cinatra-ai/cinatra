// The checks for a package that is submitted (cinatra#7703). No install or
// upload reads this module, and `index.mjs` does not import it.
//
// What is read, of the file list the caller gives:
// - tokens and passwords: every file whose bytes are text (UTF-8 without a NUL
//   byte, or UTF-16 with a byte order mark), for the forms the detector's
//   recommended rules know. Two npm forms are read only in the files they
//   belong to (.npmrc, package.json, package-lock.json). A comment in a file
//   switches nothing off. In a README (any file named readme) or a test file, a value marked as an
//   example is not reported; in an address with a
//   password, only the password can carry the mark.
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json.
// - machine code: `binding.gyp` by its name, a compiled program by the leading
//   bytes of the file, whatever it is called.
// A test file is one by the recorded rule of this package: a code file named
// `*.test.*` or `*.spec.*`, or a file under `__tests__`.
// Not read yet: private keys (key blocks and service account documents), and
// native build files other than `binding.gyp`.
// An entry of the list is `{ path, bytes }`: `path` is a string, and `bytes` a
// Uint8Array, as the tarball reader of this package gives it, or a Buffer.
// Nothing is unpacked, decoded further or run. A finding names the file, the
// line and the rule, never the value. The path is the only text of the caller
// that leaves this module, and it leaves by `named` alone, after every file was
// read: a path that holds a value found in the list, or a value in a form the
// detector knows, is given as the place of the file in the list instead. All
// other texts are written here. A list, a path, bytes or a package.json
// that cannot be read throws, once the other files were read. The kinds named here as not read give no finding.
// The detector compares every report with every other, so one file with very
// many tokens takes long: the caller sets the time limit.

import { posix } from "node:path";
import { isUint8Array } from "node:util/types";
import { lintSource } from "@secretlint/core";
import { recommendedRules } from "@secretlint/core/builtin";
import { loadTypeScriptParser, ScannerError, SUBMISSION_RULES, TEST_CODE_FILE_RE, TESTS_FOLDER_RE } from "./conformance-rules.mjs";

// The recommended set, without its comment filter (a comment in a submitted
// file must not be able to suppress a report) and without its private key rules.
const leftOut = new Set(["filter-comments", "privatekey", "gcp"].map((name) => `@secretlint/secretlint-rule-${name}`));
const ruleNames = new Map(recommendedRules.map(({ meta }) => [meta.id, meta.id.replace(/^@secretlint\/secretlint-rule-/, "")]));
const config = {
  rules: recommendedRules
    .filter((rule) => !leftOut.has(rule.meta.id))
    .map((rule) => ({ id: rule.meta.id, rule })),
};

function decode(bytes) {
  const bom = bytes.length >= 2 && bytes.readUInt16BE(0);
  const encoding = bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8";
  if (encoding === "utf-8" && bytes.includes(0)) return null;
  // Not fatal: one stray byte must not leave the rest of a text unread.
  return new TextDecoder(encoding).decode(bytes);
}

// The first four bytes of ELF, Mach-O, Java class and WebAssembly files.
const magic = new Set([0x0061736d, 0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xcafebabf]);

function machineCode(name, bytes) {
  if (name === "binding.gyp") return true;
  if (bytes.length >= 4 && magic.has(bytes.readUInt32BE(0))) return true;
  if (bytes.length < 64 || bytes.readUInt16BE(0) !== 0x4d5a) return false;
  const offset = bytes.readUInt32LE(0x3c);
  return offset <= bytes.length - 4 && bytes.readUInt32BE(offset) === 0x50450000;
}

function exampleFile(file) {
  return /^readme(?:\.|$)/i.test(posix.basename(file)) || TEST_CODE_FILE_RE.test(file) || TESTS_FOLDER_RE.test(file);
}

function example(content, [start, stop]) {
  const match = content.slice(start, stop);
  // An address with a password: nothing but the password marks it.
  const password = /^(?:[a-z][a-z0-9+.-]*:)+\/\/[^\/\s:]*:([^\/\s@]*)@/i.exec(match)?.[1];
  const value = password ?? match;
  return /example|dummy|fake|sample|placeholder|xxxx/i.test(value) || /(.)\1{7}/u.test(value);
}

const detect = async (filePath, content) => (await lintSource({
  source: { content, filePath, contentType: "text", ext: "" },
  options: { config, maskSecrets: true, noPhysicFilePath: true },
})).messages;

// The secret parts of a reported text: all of it, or of the addresses in it the
// password and a long user name, by the borders the detector sets. A password
// is looked for as it is written and with its percent signs read.
function secretParts(match) {
  const logins = [...match.matchAll(/(?::\/\/([^:/\s]*)|,([^:/\s,]*)):([^@/\s]*)@/g)];
  if (logins.length === 0) return [match].filter(Boolean);
  return logins.flatMap(([, first, further, password]) => {
    const user = first ?? further;
    let read = password;
    try {
      read = decodeURIComponent(password);
    } catch {}
    return [password, read, ...(user.length < PIECE ? [] : [user])];
  }).filter(Boolean);
}

// A path holds a value when it holds this many of its characters in a row, or
// all of a shorter one.
const PIECE = 8;
const pieces = (text) => text.length <= PIECE ? [text]
  : Array.from({ length: text.length - PIECE + 1 }, (_, at) => text.slice(at, at + PIECE));

/** The name a file goes by in everything that leaves this module. */
async function named({ path, place }, values) {
  if (path === undefined) return "(unreadable path)";
  const instead = `(file ${place} of the list)`;
  if ([...values.short].some((value) => path.includes(value)) || pieces(path).some((piece) => values.long.has(piece))) return instead;
  try {
    return (await detect("path", path)).length > 0 ? instead : path;
  } catch {
    // A path the detector could not read is not known to be free of a value.
    return instead;
  }
}

async function secrets(at, content, findings, values) {
  const file = at.path;
  const messages = await detect(file, content);
  const examples = exampleFile(file);
  for (const { ruleId, range, loc } of messages) {
    if (examples && example(content, range)) continue;
    for (const part of secretParts(content.slice(...range))) {
      if (part.length < PIECE) values.short.add(part);
      else for (const piece of pieces(part)) values.long.add(piece);
    }
    findings.push({
      rule: SUBMISSION_RULES.secret, file: at, line: loc.start.line, severity: "error",
      detail: `Detected a secret (${ruleNames.get(ruleId) ?? "unknown"}). Remove it from the package and revoke it.`,
    });
  }
}

function lifecycle(at, content, findings) {
  if (content === null) throw new SyntaxError();
  const scripts = JSON.parse(content)?.scripts;
  if (!scripts || typeof scripts !== "object") return;
  // JSON.parse validates the document. Use the parser for key positions,
  // following the same last-key-wins semantics even for escaped keys.
  const ts = loadTypeScriptParser();
  const tree = ts.parseJsonText("package.json", content);
  const property = (object, key) => object.properties.findLast((p) => p.name.text === key);
  const object = property(tree.statements[0].expression, "scripts").initializer;
  for (const key of ["preinstall", "install", "postinstall", "prepare"]) {
    if (typeof scripts[key] !== "string" || !scripts[key].trim()) continue;
    const start = property(object, key).name.getStart(tree);
    findings.push({
      rule: SUBMISSION_RULES.lifecycle, file: at, severity: "error",
      line: tree.getLineAndCharacterOfPosition(start).line + 1,
      detail: `Remove scripts.${key} from the package.`,
    });
  }
}

// An error names itself by one of these or as "Error": a name is text a
// detector could fill with what it read.
const errorNames = new Set(["Error", "SyntaxError", "TypeError", "RangeError"]);

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export async function checkSubmissionFiles(files) {
  const findings = [];
  // The list is taken apart first: what walking it throws is not passed on either.
  let entries;
  try {
    entries = [...files];
  } catch {
    throw new ScannerError("(unreadable file list)");
  }
  const values = { short: new Set(), long: new Set() };
  let failure;
  for (const [index, entry] of entries.entries()) {
    const at = { place: index + 1 };
    try {
      // Every member of an entry is read in here, and the path once: what a
      // getter throws is not passed on, and only a string is a path.
      const path = entry.path;
      if (typeof path !== "string") throw new TypeError();
      at.path = path;
      const given = entry.bytes;
      if (!isUint8Array(given)) throw new TypeError();
      // Copied once, and only the copy is read from here on.
      const bytes = Buffer.from(new Uint8Array(given).buffer);
      const name = posix.basename(path);
      if (machineCode(name, bytes)) {
        findings.push({
          rule: SUBMISSION_RULES.machine, file: at, severity: "error",
          detail: "Remove native build files and compiled programs from the package.",
        });
      }
      const content = decode(bytes);
      // Before the manifest: its values are known when it does not parse.
      if (content !== null) await secrets(at, content, findings, values);
      if (name === "package.json") lifecycle(at, content, findings);
    } catch (error) {
      // Read once: the name is checked and used from the same reading, and a
      // name that cannot be read is no name.
      let kind = "Error";
      try {
        const thrown = error?.name;
        if (errorNames.has(thrown)) kind = thrown;
      } catch {}
      // The first one is thrown below. The files after it are still read: one
      // of them can hold the value that stands in this path.
      failure ??= { at, kind };
    }
  }
  if (failure) throw new ScannerError(`${await named(failure.at, values)} (${failure.kind})`);
  const names = new Map();
  for (const finding of findings) {
    if (!names.has(finding.file)) names.set(finding.file, await named(finding.file, values));
    finding.file = names.get(finding.file);
  }
  findings.sort((a, b) => compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compare(a.rule, b.rule));
  return { findings };
}
