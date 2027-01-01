// One check of the service: the common check, then the import step beside it, which finds
// an import of a library or a file that the package does not contain (follow-imports.mjs).
//
// The step runs in a Node process of its own, with no variable of the environment, a heap
// limit and the time that the common check has left of the run. It writes into a new
// folder below the temporary folder, which only this user can read, and the folder is
// removed on every way out. The service needs a writable temporary folder: without one,
// or with a full one, the answer is "could-not-run", never a package without findings.
//
// Where the service is given a list of known-bad packages, the step also names what the
// package installs, and that is compared with the list here (known-bad.mjs).

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatFindings } from "../../packages/extensions/check/src/result.mjs";
import { RUN_TIME_LIMIT_MS, runExtensionCheck } from "../../packages/extensions/check/src/run-check.mjs";
import { knownBadFindings } from "./known-bad.mjs";

const STEP = fileURLToPath(new URL("./follow-imports.mjs", import.meta.url));
const HEAP_LIMIT_MB = 512;
// As the thread of the common check has: a file that it can walk, the step can walk too.
const STACK_KB = 3800;

// A service that ends while a step runs ends the step's process and takes its folder along.
const children = new Set();
const folders = new Set();
const remove = (folder) => {
  rmSync(folder, { recursive: true, force: true });
  folders.delete(folder);
};
process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  folders.forEach(remove);
});

const stopped = () => ({ state: "stopped-after-20-seconds", reason: `The check did not finish within ${RUN_TIME_LIMIT_MS / 1000} seconds.` });
const couldNotRun = (reason) => ({ state: "could-not-run", reason });

/** `{ state: "checked", findings, notRead?, notReadLeftOut? }` of the import step over a package tarball, in the form of the rules, or a state without findings. */
export function importFindings(bytes, { timeMs, temp = tmpdir(), node = process.execPath, installed = false }) {
  return new Promise((resolve) => {
    let folder;
    try {
      folder = mkdtempSync(join(temp, "extension-check-"));
    } catch {
      return resolve(couldNotRun("The import step has no temporary folder."));
    }
    folders.add(folder);
    let timer;
    let late = false;
    let answered = false;
    const answer = (result) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      try {
        remove(folder);
      } catch {
        return resolve(couldNotRun("The import step could not remove its temporary folder."));
      }
      resolve(result);
    };
    const failed = () => answer(couldNotRun("The import step failed."));
    try {
      const child = spawn(node, ["--experimental-import-meta-resolve", `--max-old-space-size=${HEAP_LIMIT_MB}`, `--stack-size=${STACK_KB}`, STEP, folder, ...(installed ? ["--installed"] : [])], {
        env: {},
        // What it says of a failure can quote the package.
        stdio: ["pipe", "pipe", "ignore"],
      });
      children.add(child);
      const out = [];
      timer = setTimeout(() => {
        late = true;
        child.kill("SIGKILL");
      }, Math.ceil(timeMs));
      child.on("error", failed);
      // A step that ends before it has read its input has its own answer.
      child.stdin.on("error", () => {});
      child.stdout.on("data", (part) => out.push(part));
      child.on("close", (code) => {
        children.delete(child);
        if (late) return answer(stopped());
        if (code !== 0) return failed();
        try {
          answer({ state: "checked", ...JSON.parse(Buffer.concat(out).toString("utf8")) });
        } catch {
          failed();
        }
      });
      child.stdin.end(bytes);
    } catch {
      failed();
    }
  });
}

// Where the common check cannot read the package, no search for keys has run over it, and where it found a key or a
// password, a name that the step would quote can repeat it: nothing more of the package is quoted.
export const quotesNoMore = ({ rule }) => rule === "check.package-unreadable" || rule === "secrets.key-in-package" || rule.startsWith("archive.");

/**
 * As `runExtensionCheck` for a tarball, with the findings of the import step beside those of the common check.
 * With a `list` (known-bad.mjs) also those of the list step, and `lists` says that it ran.
 */
export async function checkPackage({ bytes }, { run = runExtensionCheck, timeLimitMs = RUN_TIME_LIMIT_MS, temp, node, list } = {}) {
  const began = performance.now();
  const result = await run({ bytes });
  if (result.state !== "checked") return result;
  if (result.findings.some(quotesNoMore)) {
    // The step does not run: a file that the common check cannot parse is listed as not read. Where a key was found,
    // no finding but that of the key names a file, so nothing is listed.
    const notRead = result.findings.filter(({ rule, file }) => rule === "check.package-unreadable" && file).map(({ file, line = 1 }) => ({ file, line }));
    return notRead.length ? { ...result, notRead } : result;
  }
  const step = await importFindings(bytes, { timeMs: timeLimitMs - (performance.now() - began), temp, node, installed: list !== undefined });
  if (step.state !== "checked") return step;
  // Formatted once more, so that all stand in one order. One rule reads its file from `sourceFile`.
  const common = result.findings.map(({ message, ...finding }) => ({ ...finding, detail: message, sourceFile: finding.file }));
  // What the step read of the installed libraries is for the list step, not for the answer.
  const { installed, ...read } = step;
  if (list === undefined) return { ...read, findings: formatFindings([...common, ...step.findings]) };
  const known = await knownBadFindings(installed, list);
  return {
    ...read,
    lists: { state: "checked", day: list.day, notCompared: known.notCompared },
    // The list findings that were not built; all of them are errors.
    ...(known.leftOut ? { findingsLeftOut: known.leftOut } : {}),
    findings: formatFindings([...common, ...step.findings, ...known.findings]),
  };
}
