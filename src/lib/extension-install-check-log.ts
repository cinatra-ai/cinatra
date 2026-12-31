import "server-only";

// What the extension check found at an installation, in the server log (cinatra#7013).
// Every install road comes here through `installCheckWarnings`, and writes only when its last
// refusal is behind it, so that a package that is not installed has no line. Only the limits
// of the file list are logged earlier, by the reading that refuses, for a refused package too. A line holds the name and the version
// of the package, the id of the rule and the path of a file of the package with its line. The sentence of a rule can quote a file, so no line holds it: it is in the result
// of the installation. The other text of a package is written only in the form of what it
// stands for, so that a package cannot write a line of its own.

const LONGEST = 214; // The longest name that npm takes.
const PACKAGE_NAME = /^(?:@[a-z0-9~][\w.~-]*\/)?[a-z0-9~][\w.~-]*$/i;
const PACKAGE_VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const RULE_ID = /^[a-z0-9-]+\.[a-z0-9-]+$/;

/** The package a line is about. `files` are the paths of its files, as far as they are known. */
export type CheckedPackage = { name: unknown; version: unknown; files: ReadonlySet<string> };
type Place = { file?: unknown; line?: unknown };

const inForm = (value: unknown, form: RegExp, otherwise: string) => (typeof value === "string" && value.length <= LONGEST && form.test(value) ? value : otherwise);

/** The path and the line where the path is one of a file of the package, with each control character written out; else nothing. */
function placeIn(files: ReadonlySet<string>, { file, line }: Place): string {
  if (typeof file !== "string" || !files.has(file)) return "";
  const shown = file.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
  return Number.isSafeInteger(line) ? `${shown}:${line}` : shown;
}

function write({ name, version }: CheckedPackage, text: string): void {
  try {
    console.warn(`[extension-check] ${inForm(name, PACKAGE_NAME, "unknown package")}@${inForm(version, PACKAGE_VERSION, "unknown version")}: ${text}`);
  } catch {
    /* A log that fails stops no installation, and there is no other place to say it. */
  }
}

/** One line for one warning. Two warnings that give the same line are two lines. */
export function logCheckWarning(checked: CheckedPackage, warning: Place & { rule: string }): void {
  const place = placeIn(checked.files, warning);
  write(checked, `warning [${inForm(warning.rule, RULE_ID, "unknown rule")}]${place && ` ${place}`}`);
}

/** The line for a look for warnings that was not finished. `failure` is what it threw, which can be anything. */
export function logCheckNotRun(checked: CheckedPackage, failure: unknown): void {
  let place = "";
  try {
    place = placeIn(checked.files, failure as Place);
  } catch {
    /* Nothing can be read of it: the line stands without a place. */
  }
  write(checked, `could not run${place && ` at ${place}`}; this is no clean result`);
}
