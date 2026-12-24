#!/usr/bin/env node
// Starts the development services the cloned connectors declare (cinatra#5374).
//
// A connector names one compose file in `cinatra.devServices`. The demo setup
// (`scripts/setup.sh`, after the clones and the install) runs this script, which
//   1. reads the field from every extension of `cinatra.devExtensions`,
//   2. checks each file (`composeIssues` below) against a fixed list of permitted
//      keys and refuses a file with any other key or an unsafe value,
//   3. copies the clone of each development app that an accepted file mounts
//      into the mounted folder, once (`placeApps` below); a folder that exists is
//      never written to and refuses the file,
//   4. runs `docker compose up -d --wait` for each accepted file, so the file's
//      own health checks decide when its services are ready.
// Core names no connector and no outside system here.
//
// The compose project is the file's own `name:`. It is passed with `-p` because
// the setup exports COMPOSE_PROJECT_NAME for core's stack, and that variable
// would otherwise win over `name:`: the services would join core's project, and
// a developer who runs the file by hand would get a second copy of the data.
//
// Development only: nothing but the demo setup calls this script.
//
// Exit code: 0 when every declared file was started (or none is declared),
// 1 when one was refused or did not become healthy. The others still start.

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseDocument } from "yaml";

import { destDirForExtension, readDevExtensionsConfig } from "../packages/cli/src/cinatra-dev-extensions.mjs";
import { parseDevServices } from "../packages/sdk-extensions/src/dev-services.ts";
import {
  COMPOSE_PROJECT_ENV_VAR,
  composeDefaultProjectName,
  readEnvFileValue,
} from "./lib/dev-preflight.mjs";

/** How long one file's services may take to become healthy, after their images are there. */
export const WAIT_TIMEOUT_SECONDS = 600;

/** A plain mapping. What a YAML tag makes of a value (bytes, a set, an ordered map) is none. */
const isObj = (v) => typeof v === "object" && v !== null && Object.getPrototypeOf(v) === Object.prototype;
const isScalar = (v) => ["string", "number", "boolean"].includes(typeof v);
const isSet = (v) => v !== undefined && v !== null;
/** A list, or a single value as a list of one. */
const asList = (v) => (Array.isArray(v) ? v : [v]);
const shown = (v) => (isScalar(v) ? String(v) : JSON.stringify(v));
/**
 * Whether a value holds a variable of Compose. The checked fields take none, not
 * even one with a safe default: the environment decides what Docker reads.
 */
const hasVariable = (v) => typeof v === "string" && v.includes("$");

/** Whether the path `p` is `base` or lies in it, by their spelling. */
function isWithin(base, p) {
  const rel = path.relative(base, p);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Whether `target` (absolute, or relative to `from`) stays inside `folder`,
 * also when a part of it is a symbolic link. The part that does not exist yet
 * is judged by its spelling.
 */
export function staysInside(folder, target, from = folder) {
  let probe = path.resolve(from, target);
  if (!isWithin(folder, probe)) return false;
  const exists = (p) => {
    try {
      lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  while (!exists(probe)) probe = path.dirname(probe);
  try {
    return isWithin(realpathSync(folder), realpathSync(probe));
  } catch {
    return false; // a dangling link: its target cannot be judged
  }
}

/** Why a path of the host that a service would use is refused, or null. */
function hostPathIssue(folder, source, from = folder) {
  if (typeof source !== "string" || source === "") return "names no readable host path";
  if (hasVariable(source)) return `takes its host path from a variable (${source}); write the path`;
  if (/docker\.sock$/.test(source)) return `uses the Docker socket (${source})`;
  if (
    source.startsWith("~") ||
    source.includes("\\") ||
    /^[A-Za-z]:\//.test(source) ||
    !staysInside(folder, source, from)
  ) {
    return `uses a host path outside the compose file's folder (${source})`;
  }
  return null;
}

// The permitted keys.
//
// This is an ALLOW list. Each table names the keys one level may use, each with
// the rule for its value; any other key refuses the file. So a Compose option
// that nobody judged here (many of them reach the host) is refused and not
// missed. The keys are the ones the connectors' files use. A table grows only by
// a reviewed change, together with the value rule, a test and the SDK's README.
//
// A rule gets the value, the file (`{ folder, networks, volumes }`) and the full
// name of the key, and returns what is wrong.

const single = (value, _file, key) => (isScalar(value) ? [] : [`needs one plain value in \`${key}\``]);
const texts = (value, _file, key) =>
  asList(value).every(isScalar) ? [] : [`needs a plain value or a list of plain values in \`${key}\``];
/** A name without a value would pass on the variable of this shell. */
const variables = (value, _file, key) =>
  isObj(value) && Object.values(value).every(isScalar)
    ? []
    : [`needs a mapping in \`${key}\` that gives every name a value`];

const notPermitted = (key) => `key \`${key}\` is not permitted in a connector's development services file`;

/** What is wrong with one mapping, judged by one table. `parent` is the key it is the value of. */
function mappingIssues(table, value, file, parent) {
  if (!isObj(value)) return [parent ? `needs a mapping in \`${parent}\`` : "is not a mapping"];
  return Object.entries(value).flatMap(([name, entry]) => {
    const key = parent ? `${parent}.${name}` : name;
    if (!Object.hasOwn(table, name)) return [notPermitted(key)];
    return isSet(entry) ? table[name](entry, file, key) : [];
  });
}
const mapping = (table) => (value, file, key) => mappingIssues(table, value, file, key);

/** A mapping whose keys are names of the file (services, networks) and whose entries follow `table`. */
const entriesOf = (table) => (value, file, key) =>
  isObj(value)
    ? Object.values(value).filter(isSet).flatMap((entry) => mappingIssues(table, entry, file, key))
    : [`needs a mapping in \`${key}\``];

/**
 * The address must be written out. A variable after it is safe: Compose refuses
 * a value that brings an address of its own ("invalid IP address").
 */
const ports = (value) =>
  asList(value)
    .filter((entry) => typeof entry !== "string" || !/^(127\.0\.0\.1|\[::1\]):/.test(entry))
    .map(
      (entry) =>
        `publishes the port ${shown(entry)} beyond this machine or in another form; ` +
        'write it as "127.0.0.1:<host port>:<container port>"',
    );

/** Whether the source of a mount is a path, and not the name of a volume. */
const isPath = (source) => /^[.~]|[\\/]/.test(source);

function mountIssue(entry, { folder, volumes }) {
  if (hasVariable(entry)) return `is written with a variable (${entry}); write it out`;
  const source = typeof entry === "string" ? /^([^:]+):\/[^:]*(:ro)?$/.exec(entry)?.[1] : undefined;
  if (source === undefined) return `is not written as "<source>:/<target>", with or without ":ro" (${shown(entry)})`;
  // The path first: Compose reads such a source as a folder, also when a volume has the same name.
  if (isPath(source)) return hostPathIssue(folder, source);
  return Object.hasOwn(volumes, source) ? null : `uses the volume "${source}", which this file does not declare`;
}
const mounts = (value, file) =>
  asList(value)
    .map((entry) => mountIssue(entry, file))
    .filter(Boolean)
    .map((issue) => `has a mount that ${issue}`);

/** `[name]`, or `name: { aliases }`; only networks this file declares. */
function memberships(value, file, key) {
  const names = isObj(value) ? Object.keys(value) : asList(value);
  const foreign = names.filter((name) => typeof name !== "string" || !Object.hasOwn(file.networks, name));
  return [
    ...foreign.map((name) => `joins the network ${shown(name)}, which this file does not declare`),
    ...(isObj(value) ? entriesOf({ aliases: texts })(value, file, key) : []),
  ];
}

function envFilePath(value, { folder }) {
  const issue = hostPathIssue(folder, value);
  return issue ? [`has an env file that ${issue}`] : [];
}
const envFiles = (value, file, key) =>
  asList(value).flatMap((entry) =>
    isObj(entry) ? mappingIssues({ path: envFilePath, required: single }, entry, file, key) : envFilePath(entry, file),
  );

/** A context Docker fetches itself: a URL, `git@host:path`, or its short form `github.com/owner/repo`. */
const isRemoteContext = (v) => typeof v === "string" && (/[:@]/.test(v) || v.startsWith("github.com/"));

function buildContext(value, { folder }) {
  const issue =
    isRemoteContext(value) && !hasVariable(value)
      ? `is not a folder beside the compose file (${value})`
      : hostPathIssue(folder, value);
  if (issue) return [`has a build context that ${issue}`];
  const dockerfile = hostPathIssue(folder, "Dockerfile", path.resolve(folder, value));
  return dockerfile ? [`has a Dockerfile that ${dockerfile}`] : [];
}

const BUILD_KEYS = { context: buildContext, args: variables };

const SERVICE_KEYS = {
  image: single,
  build: (value, file, key) =>
    typeof value === "string" ? buildContext(value, file) : mappingIssues(BUILD_KEYS, value, file, key),
  pull_policy: single,
  container_name: single,
  command: texts,
  entrypoint: texts,
  environment: variables,
  env_file: envFiles,
  volumes: mounts,
  ports,
  networks: memberships,
  extra_hosts: texts,
  depends_on: entriesOf({ condition: single }),
  healthcheck: mapping({ test: texts, interval: single, timeout: single, retries: single }),
  restart: single,
  profiles: texts,
};

const NETWORK_KEYS = {
  driver: (value) => (value === "bridge" ? [] : [`uses the driver ${shown(value)}; only \`bridge\``]),
};

/** None. A name, a driver or `external` can reach another project's data or a folder of the host. */
const VOLUME_KEYS = {};

const TOP_LEVEL_KEYS = ["name", "services", "volumes", "networks"];

/** The permitted keys of each level. */
export const PERMITTED_KEYS = {
  "top level": TOP_LEVEL_KEYS,
  service: Object.keys(SERVICE_KEYS),
  build: Object.keys(BUILD_KEYS),
  network: Object.keys(NETWORK_KEYS),
  volume: Object.keys(VOLUME_KEYS),
};

/** Network names with a meaning of their own in Docker. */
const RESERVED_NETWORKS = ["host", "none", "bridge", "default"];

/**
 * The form of a project, volume or network name. Docker joins them as
 * `<project>_<name>`; without `_` in either part, no other project's volume or
 * network can have that name. One letter before a colon is a Windows drive.
 */
const isOwnName = (name) => /^[a-z0-9][a-z0-9-]+$/.test(name);
const NAME_FORM = "two or more lower case letters, digits and `-`";

/** One compose file's text as data, with merge keys resolved. Throws on what this reading cannot judge. */
function parseCompose(text) {
  const parsed = parseDocument(text, { merge: true });
  const problem = parsed.errors[0] ?? parsed.warnings[0];
  if (problem) throw problem;
  return parsed.toJS();
}

/**
 * Read one compose file's text, with merge keys (`<<`) resolved, and list what
 * is not permitted in it. `folder` is the folder the file lies in. Anything
 * this reading cannot judge (a second YAML document, an unknown tag) is an
 * issue too, because Docker would act on it. The check catches what an ordinary
 * edit gets wrong. It is no sandbox: the pin of a connector is what makes its
 * code trusted.
 *
 * @returns {{ name: string | null, issues: string[] }}
 */
export function composeIssues(text, folder) {
  let doc;
  try {
    doc = parseCompose(text);
  } catch (err) {
    return { name: null, issues: [`cannot be read: ${String(err?.message ?? err).split("\n")[0]}`] };
  }
  if (!isObj(doc)) return { name: null, issues: ["is not a compose file"] };

  const issues = Object.keys(doc).filter((key) => !TOP_LEVEL_KEYS.includes(key)).map(notPermitted);
  const name = typeof doc.name === "string" && isOwnName(doc.name) ? doc.name : null;
  if (name === null) issues.push(`needs a top-level \`name:\` of its own (${NAME_FORM})`);

  const section = (key) => {
    if (!isSet(doc[key]) || isObj(doc[key])) return doc[key] ?? {};
    issues.push(`needs a mapping in \`${key}\``);
    return {};
  };
  const services = section("services");
  const file = { folder, networks: section("networks"), volumes: section("volumes") };
  if (Object.keys(services).length === 0) issues.push("declares no services");
  for (const [service, spec] of Object.entries(services)) {
    issues.push(...mappingIssues(SERVICE_KEYS, spec, file).map((issue) => `service "${service}" ${issue}`));
  }
  for (const [kind, entries, table] of [
    ["volume", file.volumes, VOLUME_KEYS],
    ["network", file.networks, NETWORK_KEYS],
  ]) {
    for (const [entry, spec] of Object.entries(entries)) {
      const found = isSet(spec) ? mappingIssues(table, spec, file) : [];
      if (!isOwnName(entry)) found.push(`needs another name (${NAME_FORM})`);
      if (kind === "network" && RESERVED_NETWORKS.includes(entry)) found.push("has a name with a special meaning in Docker");
      issues.push(...found.map((issue) => `${kind} "${entry}" ${issue}`));
    }
  }
  return { name, issues };
}

/**
 * Every project name the application's own stack can have, whether or not this
 * shell exports one: the variable, the two files it is written in, the name
 * Compose derives from the checkout's folder, and a `name:` in core's files.
 */
export function coreProjectNames(repoRoot, env = process.env) {
  const names = [
    env[COMPOSE_PROJECT_ENV_VAR],
    ...[".env.local", ".env"].map((file) => readEnvFileValue(path.join(repoRoot, file), COMPOSE_PROJECT_ENV_VAR)),
    composeDefaultProjectName(repoRoot),
    composeDefaultProjectName(realpathSync(repoRoot)),
  ];
  for (const file of readdirSync(repoRoot)) {
    if (!/^docker-compose.*\.ya?ml$/.test(file)) continue;
    names.push(/^name:\s*["']?([a-z0-9_-]+)/m.exec(readFileSync(path.join(repoRoot, file), "utf8"))?.[1]);
  }
  return new Set(names.filter(Boolean));
}

/**
 * The development apps an accepted compose file mounts, as `{ app, clone, to,
 * mounts }`. A mount means an app of `cinatra.devApps` when its folder beside
 * the compose file has the app's package name without the scope:
 * `./acme-plugin` means `@acme/acme-plugin`. `clone` is where the app is cloned
 * to, `mounts` are the mounted paths, `to` itself or a path in it.
 */
function mountedApps(text, folder, repoRoot) {
  const apps = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).cinatra?.devApps ?? {};
  const sources = Object.values(parseCompose(text).services)
    .flatMap((service) => asList(service?.volumes ?? []))
    .map((mount) => mount.split(":")[0])
    .filter(isPath)
    .map((source) => path.resolve(folder, source));
  return Object.entries(apps)
    .map(([app, { path: clone }]) => {
      const to = path.join(folder, app.split("/").pop());
      return { app, clone, to, mounts: sources.filter((source) => isWithin(to, source)) };
    })
    .filter(({ mounts }) => mounts.length > 0);
}

/** A path as one word of a shell command. */
const word = (p) => (/^[\w./@+-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`);
/** The start of every `docker compose` command that a person can run for one file. */
const byHand = ({ project, file }) => `docker compose -p ${project} -f ${word(file)}`;

/** What is copied of an app: all but its git folder, because nobody should commit in the copy. */
const copiedNames = (from) => readdirSync(from).filter((name) => name !== ".git");

/**
 * Whether a link names its target inside the app directly: no absolute path, no
 * step out of the app, no further link on the way. Then it leads to the same
 * place in the copy, and no path in the copy leads out of the mounted folder.
 */
function leadsInside(app, link) {
  const text = readlinkSync(link);
  if (path.isAbsolute(text)) return false;
  let at = path.dirname(link);
  return text.split("/").every((step) => {
    at = path.join(at, step);
    const found = isWithin(app, at) && lstatSync(at, { throwIfNoEntry: false });
    return found && !found.isSymbolicLink();
  });
}

/** The first entry of an app that cannot be copied as it is, or null. No link is followed. */
function uncopyable(app, folder = app) {
  for (const name of folder === app ? copiedNames(app) : readdirSync(folder)) {
    const entry = path.join(folder, name);
    const found = lstatSync(entry);
    if (found.isDirectory()) {
      const below = uncopyable(app, entry);
      if (below !== null) return below;
    } else if (found.isSymbolicLink() ? !leadsInside(app, entry) : !found.isFile()) {
      return path.relative(app, entry);
    }
  }
  return null;
}

/**
 * Why a mounted app cannot be put into its folder, or null. It only reads. The
 * folder must not exist yet: replacing what stands there could reach a file that
 * another folder shares, or leave a running container with the old one mounted.
 */
function appProblem({ app, clone, to, mounts }, entry, repoRoot) {
  const at = path.resolve(repoRoot, clone);
  if (!existsSync(at) || copiedNames(at).length === 0) {
    return `the clone of ${app} is missing at ${clone}; run \`pnpm setup:dev\` first`;
  }
  if (lstatSync(to, { throwIfNoEntry: false })) {
    return (
      `${to} already exists, and setup never replaces it. To start with it as it is: ${byHand(entry)} up -d --wait. ` +
      `For a new copy of ${clone}: ${byHand(entry)} down && rm -rf ${word(to)} && node scripts/dev-services.mjs`
    );
  }
  const from = realpathSync(at);
  if (isWithin(from, realpathSync(path.dirname(to)))) return `the clone of ${app} at ${clone} has the mounted folder in itself`;
  const refused = uncopyable(from);
  if (refused !== null) {
    return `${clone}/${refused} is neither a folder, a file, nor a link that directly names a target inside ${app}`;
  }
  const missing = mounts.find((mount) => !existsSync(path.join(from, path.relative(to, mount))));
  return missing ? `it mounts ${missing}, which ${app} does not have; Docker would mount an empty folder` : null;
}

/**
 * Copy the app into its folder; Docker would mount an empty folder in place of a
 * missing one. A copy and not a link, because a mount must not leave the compose
 * file's folder. `mkdirSync` fails when anything stands there.
 */
function copyApp({ clone, to }, repoRoot) {
  const from = realpathSync(path.resolve(repoRoot, clone));
  mkdirSync(to);
  for (const name of copiedNames(from)) {
    cpSync(path.join(from, name), path.join(to, name), {
      recursive: true,
      verbatimSymlinks: true,
      force: false,
      errorOnExist: true,
    });
  }
}

/**
 * What is wrong with the apps that an accepted file mounts. When nothing is, each
 * app has been copied. When something is, nothing was written, unless a copy
 * itself failed; then the message names what to remove.
 */
function placeApps(entry, repoRoot) {
  try {
    const problems = entry.apps.map((app) => appProblem(app, entry, repoRoot)).filter(Boolean);
    if (problems.length > 0) return problems;
  } catch (err) {
    return [`a development app cannot be read: ${err.message}`];
  }
  for (const app of entry.apps) {
    try {
      copyApp(app, repoRoot);
    } catch (err) {
      return [`${app.app} was not copied completely: ${err.message}. Remove the rest: rm -rf ${word(app.to)}`];
    }
  }
  return [];
}

/**
 * Read the declarations of every cloned extension: `{ packageName, file,
 * project, apps }` for a file that may start, `{ packageName, problems }` for
 * one that is refused. An extension that declares nothing is not listed.
 */
export function readDeclaredDevServices(repoRoot, env = process.env) {
  const config = readDevExtensionsConfig(repoRoot) ?? {};
  const projects = new Map([...coreProjectNames(repoRoot, env)].map((name) => [name, "the application itself"]));
  const out = [];
  for (const packageName of Object.keys(config).sort()) {
    const refuse = (...problems) => out.push({ packageName, problems });
    let packageDir;
    let manifest;
    let declared;
    try {
      packageDir = destDirForExtension(packageName, config[packageName], repoRoot);
      manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
      declared = parseDevServices(manifest?.cinatra?.devServices, packageName);
    } catch (err) {
      refuse(err instanceof Error ? err.message : String(err));
      continue;
    }
    if (declared === null) continue;
    if (manifest.cinatra.kind !== "connector") {
      refuse(`only a connector may declare cinatra.devServices (kind is ${JSON.stringify(manifest.cinatra.kind)})`);
      continue;
    }
    const file = path.resolve(packageDir, declared);
    if (!staysInside(packageDir, file)) {
      refuse(`${declared} leads out of the package`);
      continue;
    }
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      refuse(`${declared} does not exist or cannot be read`);
      continue;
    }
    const { name, issues } = composeIssues(text, path.dirname(file));
    if (projects.has(name)) issues.push(`its project name "${name}" is already used by ${projects.get(name)}`);
    if (issues.length > 0) {
      refuse(...issues.map((issue) => `${declared}: ${issue}`));
      continue;
    }
    projects.set(name, packageName);
    out.push({ packageName, file, project: name, apps: mountedApps(text, path.dirname(file), repoRoot) });
  }
  return out;
}

/** The `docker` arguments that start one file and wait for its health checks. */
export function upArgs({ project, file }) {
  return ["compose", "-p", project, "-f", file, "up", "-d", "--wait", "--wait-timeout", String(WAIT_TIMEOUT_SECONDS)];
}

/** Start every accepted file, one after the other. Returns the exit code. */
export function startDeclaredDevServices({
  repoRoot,
  env = process.env,
  // In the file's own folder, so that Compose never reads the application's `.env`.
  run = (args, cwd) => spawnSync("docker", args, { cwd, stdio: "inherit" }).status,
  log = console.log,
  logError = console.error,
}) {
  const declared = readDeclaredDevServices(repoRoot, env);
  if (declared.length === 0) {
    log("[dev-services] No connector declares development services.");
    return 0;
  }
  let code = 0;
  for (const { packageName } of declared) {
    // Here and not for all at once: what was copied for the ones before is on disk now.
    const entry = readDeclaredDevServices(repoRoot, env).find((found) => found.packageName === packageName);
    const problems = entry.problems ?? placeApps(entry, repoRoot);
    if (problems.length > 0) {
      code = 1;
      logError(`[dev-services] REFUSED ${packageName}: nothing of it was started.`);
      for (const problem of problems) logError(`[dev-services]   - ${problem}`);
      continue;
    }
    const { project, file } = entry;
    log(`[dev-services] Starting the development services of ${packageName} (compose project ${project})...`);
    if (run(upArgs({ project, file }), path.dirname(file)) === 0) {
      log(`[dev-services] ${packageName}: ready. To stop its services: ${byHand(entry)} down`);
    } else {
      code = 1;
      logError(`[dev-services] ${packageName}: did not start or did not become healthy. See: ${byHand(entry)} ps -a`);
    }
  }
  return code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = startDeclaredDevServices({
    repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  });
}
