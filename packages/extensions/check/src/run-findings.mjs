// What one run of the extension check finds (run-check.mjs). Not exported by the
// package; the worker of a run calls it.

import { loadTypeScriptParser, ScannerError, SUBMISSION_RULES } from "./conformance-rules.mjs";
import { checkExtensionFiles } from "./index.mjs";
import { fileListFindings } from "./list-limits.mjs";
import { lastOfEachPath } from "./package-files.mjs";
import { readPackageTarball } from "./read-tarball.mjs";
import { readEntry } from "./run-supervisor.mjs";
import { checkSubmissionFiles, FAILED_AT, FOUND_BEFORE, SearchError } from "./submission-rules.mjs";
import { TarballError } from "./tarball-error.mjs";

// What V8 says of a stack that has run out; other range errors say other things.
const STACK_OUT = "Maximum call stack size exceeded";

const oneError = (rule, detail) => ({ rule, severity: "error", detail });

// A key or a password that was found can stand again in whatever another rule says of the package: its name, a path, a
// part of a text. So, where one was found, each other finding keeps its rule and its severity only.
const DETAILS_LEFT_OUT = "Details are left out because the package holds a key or a password. Correct that first and run the check again.";
const isKeyFinding = ({ rule }) => rule === SUBMISSION_RULES.secret;
const KEPT = ["rule", "severity"];
const withoutDetails = (finding) =>
  isKeyFinding(finding) ? finding : { ...Object.fromEntries(KEPT.map((key) => [key, finding[key]])), detail: DETAILS_LEFT_OUT };

// A run's findings are stored and shown, and no search for secrets has run over a
// file that cannot be read: a parser's message, which quotes the file, stays out.
const NO_JSON = "not valid JSON: ";
const atLine = (line) => (line ? ` at line ${line}` : "");
const jsonLine = (message) => /\(line (\d+) column \d+\)(?=\)?$| \(the product reads)/.exec(message)?.[1];

// A file name can hold control characters.
const printable = (name) => JSON.stringify(name).slice(1, -1);

/** A sentence of ours for a ScannerError: the file and, where known, the line. */
function unreadableSentence(message) {
  if (message === "the file list holds no package.json" || message === "package.json is not a JSON object") return message;
  if (message.startsWith("package.json does not parse (")) return `package.json does not parse as JSON${atLine(jsonLine(message))}.`;
  const code = /^(.*?) does not parse \(.* at (\d+):\d+\); the check fails closed$/s.exec(message);
  if (code) return `${printable(code[1])} does not parse${atLine(code[2])}.`;
  const json = /^(.*) is no valid JSON; the check fails closed\.$/s.exec(message);
  if (json) return `${printable(json[1])} is no valid JSON.`;
  return "A file of the package cannot be read.";
}

/** The file and line of what does not parse, as far as known. */
function placeOf(error) {
  if (FAILED_AT.has(error)) return FAILED_AT.get(error);
  const { message, file, line } = error;
  if (message.startsWith("package.json does not parse (")) {
    const at = jsonLine(message);
    return { file: "package.json", ...(at ? { line: Number(at) } : {}) };
  }
  return file === undefined ? {} : { file, ...(line === undefined ? {} : { line }) };
}

const withoutQuotedText = (finding) =>
  finding.detail.startsWith(NO_JSON) ? { ...finding, detail: `not valid JSON${atLine(jsonLine(finding.detail))}.` } : finding;

// A run judges a submission, and there a model need that package.json does not
// state as the flow does refuses the package. The install and CI keep these as
// advice (cinatra#3828). So does an assistant with no flow file: nothing is
// published that cannot be installed. So does a flow that every installation
// refuses; CI keeps those as advice too (cinatra#7704).
const REFUSED_IN_A_RUN = new Set([
  "manifest.agent-llm-requirements-missing",
  "manifest.agent-llm-requirements-differs",
  "manifest.agent-llm-requirements-malformed",
  "manifest.agent-assistant-without-oas",
  // `scanOasForInstallFindings` and `compileOasAgentJson` refuse these.
  "flow.compile-refused",
  "flow.visible-input-not-asked",
  "flow.review-targets-not-supplied",
  "flow.model-step-not-read",
  "flow.environment-placeholder",
  "flow.catch-node-or-reserved-name",
]);
const asInARun = (finding) => (REFUSED_IN_A_RUN.has(finding.rule) ? { ...finding, severity: "error" } : finding);

/** A list in another form is a fault of the caller, and is not read as other bytes. */
function requireFileList(files) {
  if (!Array.isArray(files)) throw new TypeError("The files must be given as a list.");
  for (const file of files) {
    const { path, taken } = readEntry(file);
    if (taken) continue;
    if (path === null) throw new TypeError("A path in the file list is no text.");
    throw new TypeError(`The content of ${path} is no Uint8Array.`);
  }
  return files;
}

/**
 * The findings of one run, in the form of the rules and without text quoted from
 * a file that does not parse. `checks` stands in for the
 * three functions of the check in a test: a fault of one of them is thrown on.
 */
export async function findingsOf(input, checks) {
  return (await ruleFindings(input, checks)).map(withoutQuotedText).map(asInARun);
}

async function ruleFindings({ bytes, files }, checks = {}) {
  const { loadParser = loadTypeScriptParser, checkFiles = checkExtensionFiles, checkSubmission = checkSubmissionFiles } = checks;
  if ((bytes === undefined) === (files === undefined)) throw new TypeError("Give the bytes of a tarball or a list of files.");
  let data = files;
  if (files === undefined) {
    try {
      data = await readPackageTarball(bytes);
    } catch (error) {
      if (!(error instanceof TarballError)) throw error;
      return [oneError(`archive.${error.code}`, error.message)];
    }
  }
  // One list for the whole run: every check judges the same entries.
  data = [...lastOfEachPath(requireFileList(data)).values()];
  // Loaded by itself, so that what fails here is no fault of the package.
  loadParser();
  try {
    // The run is of a submitted package, not of a repository.
    const { findings, endedEarly } = checkFiles(data, { finished: true });
    // No rule about the package ran, so none for a submission runs either.
    if (endedEarly) return findings;
    const submitted = (await checkSubmission(data)).findings;
    const all = [...findings, ...submitted];
    return submitted.some(isKeyFinding) ? all.map(withoutDetails) : all;
  } catch (error) {
    // A finding made from a package that cannot be read can quote the text of a file
    // (a byte that is no UTF-8 does not stop the check): only those about the limits
    // of the list, which name paths, stay.
    const listed = () => fileListFindings(data.map(({ path, bytes }) => ({ path, size: bytes.length })));
    const unreadable = (message, at) => {
      const all = [...listed(), { ...oneError("check.package-unreadable", message), ...at }];
      return FOUND_BEFORE.has(error) ? all.map(withoutDetails) : all;
    };
    if (error instanceof RangeError && error.message === STACK_OUT) return unreadable("A file is nested too deeply to be checked.");
    // A search for tokens and keys that failed says nothing about the package.
    if (error instanceof ScannerError && !(error instanceof SearchError)) return unreadable(unreadableSentence(error.message), placeOf(error));
    throw error;
  }
}
