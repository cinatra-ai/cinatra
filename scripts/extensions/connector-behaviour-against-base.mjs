// Does one connector behave at the head of its pull request as at its base? (cinatra#7378)
//
//   SUPABASE_DB_URL=<a scratch PostgreSQL server> \
//     node scripts/extensions/connector-behaviour-against-base.mjs --base <package folder> --head <package folder>
//
// It runs the connector twice as src/lib/__tests__/connector-behaviour.integration.test.ts does, first with the files of
// the base and then with those of the head, and prints the differences as text. It does not compare with the recorded
// file, so a change that was accepted earlier is not reported again. The first line names one of these outcomes:
//
//   No difference | Changed behaviour | No answer | Could not run | Not recorded yet | Nothing to save
//
// It ends with 0 for each of them: it reports, and the test in core blocks. It ends with 2 when it is called wrongly.
// While it runs, the files of the connector below extensions/, the generated maps and the import aliases in tsconfig.json
// are those of one side. All are put back at the end.
//
// What it does not see stands in scripts/audit/extension-coupling-gates.md, "A connector's own repository compares its
// head with its base".
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { absent, compare } from "../../src/lib/__tests__/support/connector-behaviour/comparison.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SUPPORT = "src/lib/__tests__/support/connector-behaviour";
const placeOfAnswer = (asked) => `${SUPPORT}/${asked.includes("//connection-service.invalid") ? "service.ts" : "outside-answers.ts"}`;
const SCOPE =
  "This run sees only what happens when a connection is saved, when a save is refused, and when it is disconnected. " +
  "It does not see what the connector does afterwards, such as its tools.";

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const text = (...parts) => parts.filter(Boolean).join("\n\n") + "\n";

/** Why a connector is not run, as text, or undefined for a recorded one. */
export function notRun(name, { connectors, nothingToSave, exceptions }) {
  if (Object.hasOwn(connectors, name)) return undefined;
  if (Object.hasOwn(nothingToSave, name)) return text(`Nothing to save: ${name} was not run.`, nothingToSave[name]);
  for (const rows of Object.values(exceptions)) {
    if (typeof rows === "object" && Object.hasOwn(rows, name)) {
      return text(`Not recorded yet: ${name} was not run, so a change of its behaviour is not seen here.`, rows[name]);
    }
  }
  return text(
    `Not recorded yet: ${name} was not run, so a change of its behaviour is not seen here.`,
    "Core does not know this connector at the commit that this run uses.",
  );
}

const SITUATIONS = {
  "administrator: first save": "An administrator saves the connection",
  "administrator: second save": "An administrator saves it again with another key",
  "administrator: refused save": "An administrator saves it and the save is refused",
  "administrator: disconnect": "An administrator disconnects it",
  "member: first save": "A member saves the connection",
  "nobody signed in: first save": "Someone who is not signed in saves the connection",
};
const PARTS = { answer: "the answer", requests: "request", database: "database change" };

/** "administrator: first save: requests: 1: headers: x" as the situation and "request 1, headers: x". */
function placeOf(line) {
  const [person, step, part, ...rest] = line.split(": ");
  const numbered = part !== "answer" && rest.length > 0;
  const what = [PARTS[part] ?? part, ...(numbered ? [rest.shift()] : [])].join(" ");
  return [SITUATIONS[`${person}: ${step}`] ?? `${person}, ${step}`, [what, rest.join(": ")].filter(Boolean).join(", ")];
}

const show = (value) => (value === absent ? "nothing" : JSON.stringify(value));

/** What the made-up services were asked and have no answer for, from the error of a run. */
const unansweredIn = (error) => [
  ...new Set([...error.matchAll(/\bNo answer for (\S+ \S+)|\bBlocked (\S+:\d+)/g)].map(([, request, address]) => request ?? address)),
];

/** The report on two runs of a recorded connector, each `{ observed }` or `{ error }`. */
export function reportOf(name, base, head) {
  const sides = base.error !== undefined && base.error === head.error ? { "base and at the head": base } : { head, base };
  const failed = Object.entries(sides).filter(([, side]) => side.observed === undefined);
  if (failed.length > 0) {
    const unanswered = failed.map(([side, { error }]) => [side, unansweredIn(error)]).filter(([, found]) => found.length > 0);
    const others = failed.filter(([, { error }]) => unansweredIn(error).length === 0);
    const reasons = others.map(([side, { error }]) => `At the ${side}:\n${error.split("\n").slice(0, 40).join("\n")}`);
    if (others.length > 0 || unanswered.length === 0) {
      return text(
        `Could not run: ${name} was not compared. This does not say that nothing changed.`,
        ...reasons,
        ...unanswered.map(([side, found]) => `At the ${side}, no answer for:\n${found.join("\n")}`),
      );
    }
    return text(
      `No answer for ${unanswered[0][1][0]}: ${name} was not compared. This does not say that nothing changed.`,
      ...unanswered.map(([side, found]) => `At the ${side} it asks what core's made-up services have no answer for:\n${found.join("\n")}`),
      `In core the answers stand in ${[...new Set(unanswered.flatMap(([, found]) => found.map(placeOfAnswer)))].join(" and ")}. Add one in the pull request there that moves the pin of this connector.`,
    );
  }
  const differences = compare({ [name]: base.observed }, { [name]: head.observed });
  if (differences.length === 0) return text(`No difference: ${name} behaves at the head as at the base.`, SCOPE);
  const groups = new Map();
  for (const { line, before, after } of differences) {
    const [situation, place] = placeOf(line);
    const rows = groups.get(situation) ?? [];
    rows.push(`  ${place}\n    before: ${show(before)}\n    after: ${show(after)}`);
    groups.set(situation, rows);
  }
  return text(
    `Changed behaviour: ${name}, ${differences.length} ${differences.length === 1 ? "difference" : "differences"} between the base and the head.`,
    ...[...groups].map(([situation, rows]) => [situation, ...rows].join("\n")),
    "If this is meant, the change can merge. The pull request in core that moves the pin of this connector is red until " +
      "scripts/audit/connector-behaviour.recorded.json has the new behaviour, which needs a maintainer's approval.",
    SCOPE,
  );
}

const KEPT = new Set(["node_modules", ".git"]);
const copyPackage = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true, filter: (path) => path === from || !KEPT.has(basename(path)) });
function replacePackage(from, to) {
  for (const entry of readdirSync(to)) if (!KEPT.has(entry)) rmSync(join(to, entry), { recursive: true, force: true });
  copyPackage(from, to);
}

/** The folder below extensions/ that holds the package of this name. */
function folderOf(root, name) {
  const scopes = readdirSync(join(root, "extensions"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  return scopes
    .flatMap((scope) => readdirSync(join(root, "extensions", scope.name)).map((slug) => join(root, "extensions", scope.name, slug)))
    .find((folder) => existsSync(join(folder, "package.json")) && readJson(join(folder, "package.json")).name === name);
}

function problemOf(name, side, installed) {
  const file = join(side, "package.json");
  if (!existsSync(file)) return "It has no package.json.";
  const own = readJson(file);
  if (own.name !== name) return `Its name is ${own.name}.`;
  if (!isDeepStrictEqual(own.dependencies ?? {}, installed.dependencies ?? {})) {
    return 'Its "dependencies" in package.json are others than in the version that core pins, and only those are installed here.';
  }
  return undefined;
}

/**
 * Writes the generated maps and then, from them, the import aliases in tsconfig.json. The maps import a connector by its
 * name, and the alias says which file that is, so without the second step both sides load the file that core's pin names.
 */
export function generateIn(root) {
  node(root, ["scripts/extensions/generate-extension-manifest.mjs"]);
  node(root, ["scripts/config/generate-build-config.mjs"]);
}

/** Runs both sides in the checkout `root`. `generate` writes what `generateIn` does, `observe` runs the connector once. */
export function runBoth(name, { base, head }, { root, generate, observe }) {
  const folder = folderOf(root, name);
  if (!folder) {
    const error = "The connector is not in the extensions folder of this checkout of core.";
    return { base: { error }, head: { error } };
  }
  const installed = readJson(join(folder, "package.json"));
  const kept = mkdtempSync(join(tmpdir(), "connector-kept-"));
  copyPackage(folder, kept);
  // An alias that only one side lacks would come back at another line.
  const configs = ["tsconfig.json", "next.config.ts"].map((file) => join(root, file)).filter((file) => existsSync(file));
  const texts = configs.map((file) => readFileSync(file, "utf8"));
  function one(side) {
    try {
      const problem = problemOf(name, side, installed);
      if (problem) return { error: problem };
      replacePackage(side, folder);
      generate();
      return observe(name);
    } catch (error) {
      return { error: String(error.message ?? error) };
    }
  }
  try {
    return { base: one(base), head: one(head) };
  } finally {
    replacePackage(kept, folder);
    rmSync(kept, { recursive: true, force: true });
    configs.forEach((file, index) => writeFileSync(file, texts[index]));
    generate();
  }
}

/** Runs node in `root` and throws the end of what it said when it fails. */
function node(root, args, env = {}) {
  const { status, error, stdout, stderr } = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env },
  });
  if (status !== 0) throw new Error([`${args.find((arg) => /\.(mjs|ts)$/.test(arg))} failed`, error?.message, (stderr || stdout || "").slice(-4000)].filter(Boolean).join("\n"));
}

function observe(root, name) {
  const dir = mkdtempSync(join(tmpdir(), "connector-run-"));
  const out = join(dir, "run.json");
  try {
    // The settings of vitest/integration/7378.config.ts. Nothing in a run reaches Redis.
    node(root, ["--conditions=react-server", "--import", "tsx", "src/lib/__tests__/support/connector-behaviour/observe-one.ts", name, out], {
      TZ: "UTC", SUPABASE_SCHEMA: "cinatra", REDIS_URL: "redis://localhost:1",
      BETTER_AUTH_SECRET: randomBytes(32).toString("hex"), CINATRA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      BETTER_AUTH_URL: "http://localhost:3126", CINATRA_RUNTIME_MODE: "development",
    });
    return readJson(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function listsOf(root) {
  const read = (file) => readJson(join(root, "scripts/audit", `connector-behaviour.${file}.json`));
  return { connectors: read("connectors").connectors, nothingToSave: read("recorded")["nothing to save"], exceptions: read("exceptions") };
}

function main() {
  const { values } = parseArgs({ options: { base: { type: "string" }, head: { type: "string" } } });
  if (!values.base || !values.head) throw new Error("Both --base and --head are needed.");
  const [base, head] = [resolve(values.base), resolve(values.head)];
  let name;
  try {
    ({ name } = readJson(join(head, "package.json")));
    if (typeof name !== "string" || !name) throw new Error("it has no name");
  } catch (error) {
    return reportOf("the connector", { observed: {} }, { error: `Its package.json cannot be used: ${error.message}` });
  }
  const reason = notRun(name, listsOf(ROOT));
  if (reason) return reason;
  const sides = runBoth(name, { base, head }, {
    root: ROOT,
    generate: () => generateIn(ROOT),
    observe: (connector) => observe(ROOT, connector),
  });
  return reportOf(name, sides.base, sides.head);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(main());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
