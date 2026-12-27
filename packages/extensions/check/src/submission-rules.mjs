// The checks for a package that is submitted (cinatra#7703). No install or
// upload reads this module, and `index.mjs` does not import it.
//
// What is read, of the file list the caller gives:
// - keys: every file whose bytes are text (UTF-8 without a NUL byte, or UTF-16
//   with a byte order mark), with the detector's recommended rules and the
//   private key block patterns below. A comment in a file switches nothing off.
//   In a README or a test file, a value marked as an example is not reported;
//   in an address with a password, only the password can carry the mark.
// - install scripts: `scripts.preinstall`, `install`, `postinstall` and
//   `prepare` of every package.json.
// - machine code: the name and the leading bytes of every file.
// Nothing is unpacked, decoded further or run. A finding names the file, the
// line and the rule, never the value. What cannot be read throws: it is never
// a pass.

import { posix } from "node:path";
import { lintSource } from "@secretlint/core";
import { getBuiltinRule, recommendedRules } from "@secretlint/core/builtin";
import { loadTypeScriptParser, ScannerError, SUBMISSION_RULES } from "./conformance-rules.mjs";

// The detector's own private key rule knows long bodies with two beginnings
// only. A key block is what its format says: a header line, body lines and an
// end line, however long the body is and however it is wrapped. A second
// pattern keeps a block without its end line, from a first run of the body.
// Both may be written with escaped line breaks, and both are linear.
const patternRule = getBuiltinRule("@secretlint/secretlint-rule-pattern");
const header = String.raw`-{5}BEGIN (?:(?:RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED) )?PRIVATE KEY(?: BLOCK)?-{5}`;
const fields = String.raw`(?:\s|\\[rn])*(?:[A-Za-z-]+: [^\r\n\\]*(?:\r?\n|(?:\\r)?\\n)\s*(?:\\[rn]\s*)*)*`;
const body = String.raw`[A-Za-z0-9+\/][A-Za-z0-9+\/=\s]*(?:\\[rnt\/][A-Za-z0-9+\/=\s]*)*`;
const end = String.raw`-{5}END [A-Z ]*PRIVATE KEY(?: BLOCK)?-{5}`;
const privateKeys = [
  String.raw`/${header}(?=[ \t]*(?:[\r\n]|\\[rn]))${fields}${body}${end}/`,
  String.raw`/${header}${fields}[A-Za-z0-9+\/]{40}/`,
].map((pattern) => ({ name: "private key block", pattern, keywords: ["PRIVATE KEY"] }));

// The recommended set, without its comment filter: a comment in a submitted
// file must not be able to suppress a report.
const config = {
  rules: [
    ...recommendedRules
      .filter((rule) => rule.meta.id !== "@secretlint/secretlint-rule-filter-comments")
      .map((rule) => ({ id: rule.meta.id, rule })),
    {
      id: patternRule.meta.id,
      rule: patternRule,
      options: { patterns: privateKeys },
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
  if (name === "binding.gyp" || /\.node$/i.test(name)) return true;
  if (bytes.length >= 4 && magic.has(bytes.readUInt32BE(0))) return true;
  if (bytes.length < 64 || bytes.readUInt16BE(0) !== 0x4d5a) return false;
  const offset = bytes.readUInt32LE(0x3c);
  return offset <= bytes.length - 4 && bytes.readUInt32BE(offset) === 0x50450000;
}

function exampleFile(file) {
  const name = posix.basename(file);
  return /^readme(?:\.|$)/i.test(name) ||
    /(?:^|\/)(?:__tests__|tests?)\//.test(file) ||
    /.\.(?:test|spec)\..+/.test(name);
}

function example(content, [start, stop]) {
  const match = content.slice(start, stop);
  // A detector may report the whole JSON document containing a key.
  // Generic markers elsewhere in that document cannot exempt the key.
  const header = /-{5}BEGIN[A-Z ]*PRIVATE KEY(?: BLOCK)?-{5}/.exec(match);
  if (header) {
    // The block can end after the reported range.
    const from = start + header.index + header[0].length;
    const end = content.indexOf("-----END", from);
    if (end < 0) return false;
    const body = content.slice(from, end).replace(/\s|\\[rn]/g, "");
    // The shortest real private key (Ed25519, X25519) has a body of 64.
    return body.length < 64 || /\.\.\.|[<>]/.test(body);
  }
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
    if (examples && example(content, range)) continue;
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
      throw new ScannerError(`${file} (${error?.name ?? "Error"})`);
    }
  }
  findings.sort((a, b) => compare(a.file, b.file) || (a.line ?? 0) - (b.line ?? 0) || compare(a.rule, b.rule));
  return { findings };
}
