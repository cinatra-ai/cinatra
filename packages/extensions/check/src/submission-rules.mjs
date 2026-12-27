// The checks for a package that is submitted (cinatra#7703). No install or
// upload reads this module, and `index.mjs` does not import it.
//
// What is read, of the file list the caller gives:
// - keys: every file whose bytes are text (UTF-8 without a NUL byte, or UTF-16
//   with a byte order mark), with the detector's recommended rules and the key
//   block rule below. A comment in a file switches nothing off. A private key
//   block is a key or no key by its encoded body alone, in every file. In a
//   README or a test file, any other value marked as an example is not
//   reported; in an address with a password, only the password can carry the
//   mark.
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json.
// - machine code: `binding.gyp` by its name, a compiled program by the leading
//   bytes of the file, whatever it is called.
// A test file is one by the recorded rule of this package: a code file named
// `*.test.*` or `*.spec.*`, or a file under `__tests__`.
// Not read yet: PGP private key blocks, and native build files other than
// `binding.gyp`.
// Nothing is unpacked, decoded further or run. A finding names the file, the
// line and the rule, never the value. What cannot be read throws: it is never
// a pass.

import { posix } from "node:path";
import { lintSource } from "@secretlint/core";
import { getBuiltinRule, recommendedRules } from "@secretlint/core/builtin";
import { loadTypeScriptParser, ScannerError, SUBMISSION_RULES, TEST_CODE_FILE_RE, TESTS_FOLDER_RE } from "./conformance-rules.mjs";

// A private key block is what its format says: a header line, what stands
// between, and an end line. This one pattern finds it and `isKey` alone says
// whether it holds a key, so the detector's own private key rule is left out.
// The pattern is linear.
const patternRule = getBuiltinRule("@secretlint/secretlint-rule-pattern");
const marker = (word) => String.raw`-{5}${word} (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED) )?PRIVATE KEY-{5}`;
const keyBlock = `${marker("BEGIN")}([^-]*(?:-{1,4}[^-]+)*)${marker("END")}`;

// The shortest private keys in use (Ed25519, X25519) have a body of 64.
const shortestKeyBody = 64;

// A line break or a slash written with one or two backslashes, as in a text
// inside another, is read as itself; a longer run is not read and stays as it is.
// The text is read once, part by part between backslashes, so a long run of them
// costs no more than any other text.
function written(text) {
  const [first, ...parts] = text.split("\\");
  const out = [first];
  let run = 0;
  for (const part of parts) {
    run++;
    if (!part) continue;
    if (run <= 2 && (part[0] === "r" || part[0] === "n")) out.push("\n", part.slice(1));
    else if (run <= 2 && part[0] === "/") out.push(part);
    else out.push("\\".repeat(run), part);
    run = 0;
  }
  out.push("\\".repeat(run));
  return out.join("");
}

// Header lines (`Name: value`) are cut off first. What is left, without its
// line breaks, written or escaped, has to be base64 as the platform writes it,
// of at least the length above. A block is read as it stands: nothing is put
// together from pieces.
function isKey(between) {
  const lines = written(between).split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  const start = lines.findIndex((line) => !line.includes(":"));
  const body = start === -1 ? "" : lines.slice(start).join("");
  return body.length >= shortestKeyBody && Buffer.from(body, "base64").toString("base64") === body;
}

const holdsKey = (text) => [...text.matchAll(new RegExp(keyBlock, "g"))].some(([, between]) => isKey(between));

// The rules whose report is about a key block: the pattern, and the one that
// reports a whole service account document for the block in it.
const keyRules = new Set([patternRule.meta.id, "@secretlint/secretlint-rule-gcp"]);

// The recommended set, without its comment filter (a comment in a submitted
// file must not be able to suppress a report) and without its private key rule.
const leftOut = new Set(["@secretlint/secretlint-rule-filter-comments", "@secretlint/secretlint-rule-privatekey"]);
const config = {
  rules: [
    ...recommendedRules
      .filter((rule) => !leftOut.has(rule.meta.id))
      .map((rule) => ({ id: rule.meta.id, rule })),
    {
      id: patternRule.meta.id,
      rule: patternRule,
      options: { patterns: [{ name: "private key block", pattern: `/${keyBlock}/`, keywords: ["PRIVATE KEY"] }] },
    },
  ],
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
  const password = /^(?:[a-z][a-z0-9+.-]*:)+\/\/[^\/\s:@]*:([^\/\s@]*)@/i.exec(match)?.[1];
  const value = password ?? match;
  return /example|dummy|fake|sample|placeholder|xxxx/i.test(value) || /(.)\1{7}/u.test(value);
}

async function secrets(file, content, findings) {
  // Only JSON needs an extension hint for text. The preset's .p12
  // handler would try to open a physical file.
  const { messages } = await lintSource({
    source: { content, filePath: file, contentType: "text", ext: file.endsWith(".json") ? ".json" : "" },
    options: { config, maskSecrets: true, noPhysicFilePath: true },
  });
  const examples = exampleFile(file);
  // Two rules can see one private key block: one finding per line and name.
  const seen = new Set();
  for (const { ruleId, range, loc } of messages) {
    const shortName = ruleId === patternRule.meta.id ? "privatekey" : ruleId.replace(/^@secretlint\/secretlint-rule-/, "");
    if (keyRules.has(ruleId)) {
      if (!holdsKey(content.slice(...range))) continue;
    } else if (examples && example(content, range)) continue;
    const at = `${loc.start.line} ${shortName}`;
    if (seen.has(at)) continue;
    seen.add(at);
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
  for (const entry of files) {
    const file = entry.path;
    try {
      const bytes = Buffer.from(entry.bytes);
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
      throw new ScannerError(`${file} (${errorNames.has(error?.name) ? error.name : "Error"})`);
    }
  }
  findings.sort((a, b) => compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compare(a.rule, b.rule));
  return { findings };
}
