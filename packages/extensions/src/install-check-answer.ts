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
 * The answer for the result of the check of one package, whose files are in `storeDir`. Without
 * that folder no warning has a place.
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
 * `checks` can name a package more than once: the needed packages of an upload are installed one
 * after the other, and one can have brought the next, or another version of it. A list names a
 * package once. Both lists can name it: one version has warnings, and the check of the other
 * could not run or stopped. Only `not-checked` says nothing beside another entry, because the
 * package was there by then.
 */
export function installChecks(packageName: string, checks: readonly PackageCheck[]): InstallChecks {
  const dependencies = checks.filter((one) => one.packageName !== packageName);
  const names = (which: (check: InstallCheckAnswer) => boolean) =>
    new Set(dependencies.filter(({ check }) => which(check)).map((one) => one.packageName));
  const list = (of: Set<string>): PackageList => ({ total: of.size, packageNames: [...of].slice(0, MOST_LISTED) });
  const checked = names((check) => check.state !== "not-checked");
  const withoutResult = names((check) => check.state !== "checked" && check.state !== "not-checked");
  for (const name of names((check) => check.state === "not-checked")) if (!checked.has(name)) withoutResult.add(name);
  return {
    // The package itself is installed last, after all it needs.
    checkWarnings: checks.findLast((one) => one.packageName === packageName)?.check ?? installCheckAnswer(packageName),
    ...(dependencies.length > 0
      ? {
          dependencyCheckWarnings: {
            withWarnings: list(names((check) => check.state === "checked" && check.total > 0)),
            withoutResult: list(withoutResult),
          },
        }
      : {}),
  };
}

function isFileOfPackage(storeDir: string, file: string): boolean {
  // Without a folder the path would be looked up where the server runs.
  if (storeDir === "") return false;
  // The other signs of these classes do not show, or change how the text around them is shown.
  if (file.length > MOST_CHARACTERS || !isPlainPath(file) || /[\p{C}\p{Zl}\p{Zp}]/u.test(file)) return false;
  try {
    return lstatSync(path.join(storeDir, file)).isFile();
  } catch {
    return false;
  }
}
