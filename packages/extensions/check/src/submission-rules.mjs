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
// Buffer of fixed memory that can be read and that has the length it states, as
// the tarball reader of this package gives it. No other form is copied or
// converted: it fails, with the file's name.
// Nothing is unpacked, decoded further or run. A finding names the file, the
// line and the rule, never the value. A list, a path, bytes or a package.json
// that cannot be read throws. The kinds named here as not read give no finding.
// The detector compares every report with every other, so one file with very
// many tokens takes long: the caller sets the time limit.

import { posix } from "node:path";
import { lintSource } from "@secretlint/core";
import { recommendedRules } from "@secretlint/core/builtin";
import { loadTypeScriptParser, ScannerError, SUBMISSION_RULES, TEST_CODE_FILE_RE, TESTS_FOLDER_RE } from "./conformance-rules.mjs";

// The recommended set, without its comment filter (a comment in a submitted
// file must not be able to suppress a report) and without its private key rules.
const leftOut = new Set(["filter-comments", "privatekey", "gcp"].map((name) => `@secretlint/secretlint-rule-${name}`));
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

async function secrets(file, content, findings) {
  const { messages } = await lintSource({
    source: { content, filePath: file, contentType: "text", ext: "" },
    options: { config, maskSecrets: true, noPhysicFilePath: true },
  });
  const examples = exampleFile(file);
  for (const { ruleId, range, loc } of messages) {
    if (examples && example(content, range)) continue;
    const shortName = ruleId.replace(/^@secretlint\/secretlint-rule-/, "");
    findings.push({
      rule: SUBMISSION_RULES.secret, file, line: loc.start.line, severity: "error",
      detail: `Detected a secret (${shortName}). Remove it from the package and revoke it.`,
    });
  }
}

function lifecycle(file, content, findings) {
  if (content === null) throw new SyntaxError();
  const scripts = JSON.parse(content)?.scripts;
  if (!scripts || typeof scripts !== "object") return;
  // JSON.parse validates the document. Use the parser for key positions,
  // following the same last-key-wins semantics even for escaped keys.
  const ts = loadTypeScriptParser();
  const tree = ts.parseJsonText(file, content);
  const property = (object, key) => object.properties.findLast((p) => p.name.text === key);
  const object = property(tree.statements[0].expression, "scripts").initializer;
  for (const key of ["preinstall", "install", "postinstall", "prepare"]) {
    if (typeof scripts[key] !== "string" || !scripts[key].trim()) continue;
    const start = property(object, key).name.getStart(tree);
    findings.push({
      rule: SUBMISSION_RULES.lifecycle, file, severity: "error",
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
  for (const entry of entries) {
    // What an entry whose path cannot be read is called.
    let file = "(unreadable path)";
    try {
      // Every member of an entry is read in here, and the path once: what a
      // getter throws is not passed on, and only a string is a path.
      const path = entry.path;
      if (typeof path !== "string") throw new TypeError();
      file = path;
      const given = entry.bytes;
      if (!Buffer.isBuffer(given) || given.buffer.resizable) throw new TypeError();
      // A view of the same memory, no copy: it throws where the memory is gone.
      const bytes = Buffer.from(given.buffer, given.byteOffset, given.byteLength);
      if (bytes.length !== given.length) throw new TypeError();
      const name = posix.basename(file);
      if (machineCode(name, bytes)) {
        findings.push({
          rule: SUBMISSION_RULES.machine, file, severity: "error",
          detail: "Remove native build files and compiled programs from the package.",
        });
      }
      const content = decode(bytes);
      if (name === "package.json") lifecycle(file, content, findings);
      if (content !== null) await secrets(file, content, findings);
    } catch (error) {
      // Read once: the name is checked and used from the same reading, and a
      // name that cannot be read is no name.
      let kind = "Error";
      try {
        const thrown = error?.name;
        if (errorNames.has(thrown)) kind = thrown;
      } catch {}
      throw new ScannerError(`${file} (${kind})`);
    }
  }
  findings.sort((a, b) => compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compare(a.rule, b.rule));
  return { findings };
}
