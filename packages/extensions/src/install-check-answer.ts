import { lstatSync } from "node:fs";
import path from "node:path";
import type { InstallCheckWarnings } from "@/lib/extension-kind-role-install-gate";
import { isPlainPath } from "../check/src/list-limits.mjs";

/** The most warnings, and the most packages, one list holds; its `total` says how many there are. */
export const MOST_LISTED = 20;
/** The most characters of one sentence and of one path. A longer path is left out. */
export const MOST_CHARACTERS = 500;

/** One warning in an answer. `sentence` is the fixed one of the rule, which says what to do. */
export type ListedCheckWarning = { rule: string; file?: string; line?: number; sentence: string };

/**
 * What the answer of an install says of the extension check (cinatra#7014). Only `checked`
 * says what the check found; each other state says that nothing is known of warnings.
 */
export type InstallCheckAnswer =
  | { state: "checked"; total: number; warnings: ListedCheckWarning[]; note?: string }
  | { state: "could-not-run" | "stopped-after-20-seconds" | "not-checked"; sentence: string };

/** The check of one package that an install brought. */
export type PackageCheck = { packageName: string; check: InstallCheckAnswer };

type PackageList = { total: number; packageNames: string[] };

/** The part of an answer about the check: the package that was asked for, and the ones installed with it. */
export type InstallChecks = {
  checkWarnings: InstallCheckAnswer;
  /** Absent when nothing was installed with the package. `withoutResult`: nothing is known of their warnings. */
  dependencyCheckWarnings?: { withWarnings: PackageList; withoutResult: PackageList };
};

// Many of the fixed sentences speak of "the message". The log has no message either (cinatra#7013).
const NOTE =
  "A sentence can refer to the message of the check. That message can quote the package, so neither this answer nor the server log has it. The server log has a line for every warning, with its rule.";

const NO_RESULT = {
  "could-not-run": "could not run",
  "stopped-after-20-seconds": "stopped after 20 seconds",
  "not-checked": "was not run by this install",
} as const;

/**
 * The answer for the result of the check of one package, whose files are in `storeDir`.
 * Without a result the check did not run, as for a package that was installed already.
 *
 * The check's own message of a warning can quote a file of the package, so it stays out,
 * and so does a path that is not one of a file of the package. This never throws: the
 * package is installed by then.
 */
export function installCheckAnswer(packageName: string, checked?: InstallCheckWarnings, storeDir = ""): InstallCheckAnswer {
  if (checked?.state !== "checked") {
    const state = checked?.state ?? "not-checked";
    return { state, sentence: `The extension check of ${packageName} ${NO_RESULT[state]}. This does not mean that the package has no warnings.` };
  }
  return {
    state: "checked",
    total: checked.warnings.length,
    warnings: checked.warnings.slice(0, MOST_LISTED).map(({ rule, file, line, fix }) => ({
      rule,
      ...(file !== undefined && isFileOfPackage(storeDir, file) ? { file, ...(line !== undefined ? { line } : {}) } : {}),
      sentence: fix.slice(0, MOST_CHARACTERS),
    })),
    ...(checked.warnings.length > 0 ? { note: NOTE } : {}),
  };
}

/**
 * What an install answers about the check of `packageName` and of the packages installed with it.
 *
 * `checks` is in the order of the installs and can name a package more than once: the needed
 * packages of an upload are installed one after the other, and one can have brought the next.
 * Each package counts once; a result stands over none, and warnings over a clean result.
 */
export function installChecks(packageName: string, checks: readonly PackageCheck[]): InstallChecks {
  const known = (check: InstallCheckAnswer) => (check.state !== "checked" ? 0 : check.total > 0 ? 2 : 1);
  const dependencies = new Map<string, InstallCheckAnswer>();
  let asked: InstallCheckAnswer | undefined;
  for (const { packageName: name, check } of checks) {
    const before = dependencies.get(name);
    if (name === packageName) asked = check;
    else if (!before || known(check) > known(before)) dependencies.set(name, check);
  }
  const list = (which: (check: InstallCheckAnswer) => boolean): PackageList => {
    const names = [...dependencies].filter(([, check]) => which(check)).map(([name]) => name);
    return { total: names.length, packageNames: names.slice(0, MOST_LISTED) };
  };
  return {
    checkWarnings: asked ?? installCheckAnswer(packageName),
    ...(dependencies.size > 0
      ? {
          dependencyCheckWarnings: {
            withWarnings: list((check) => known(check) === 2),
            withoutResult: list((check) => known(check) === 0),
          },
        }
      : {}),
  };
}

function isFileOfPackage(storeDir: string, file: string): boolean {
  // The other signs of these classes do not show, or change how the text around them is shown.
  if (file.length > MOST_CHARACTERS || !isPlainPath(file) || /[\p{C}\p{Zl}\p{Zp}]/u.test(file)) return false;
  try {
    return lstatSync(path.join(storeDir, file)).isFile();
  } catch {
    return false;
  }
}
