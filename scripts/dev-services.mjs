#!/usr/bin/env node
// Starts the development services the cloned connectors declare (cinatra#5374).
//
// A connector names one compose file in `cinatra.devServices`. The demo setup
// (`scripts/setup.sh`, after the clones and the install) runs this script, which
//   1. reads the field from every extension of `cinatra.devExtensions`,
//   2. checks each file (`composeIssues` below) against a fixed list of permitted
//      keys and refuses a file with any other key or an unsafe value,
//   3. puts the clone of a development app (`cinatra.devApps`) in the place of
//      each mount that means one (`appMounts` below),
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
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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

/**
 * Whether `target` (absolute, or relative to `from`) stays inside `folder`,
 * also when a part of it is a symbolic link. The part that does not exist yet
 * is judged by its spelling.
 */
export function staysInside(folder, target, from = folder) {
  const contained = (base, p) => {
    const rel = path.relative(base, p);
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  let probe = path.resolve(from, target);
  if (!contained(folder, probe)) return false;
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
    return contained(realpathSync(folder), realpathSync(probe));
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

/** Whether a folder has nothing in it but a git folder. Throws when it is no folder. */
const isBare = (dir) => readdirSync(dir).every((name) => name === ".git");

/** The place in the clone of a development app that a mount means: `{ source }`, or `{ problem }`. */
function placeInClone([app, { path: clone }], below, repoRoot) {
  let base;
  try {
    base = realpathSync(path.resolve(repoRoot, clone));
    if (isBare(base)) throw new Error("no files");
  } catch {
    return { problem: `the clone of ${app} is missing at ${clone}; run \`pnpm setup:dev\` first` };
  }
  const wanted = below.join("/");
  let source;
  try {
    source = realpathSync(path.join(base, ...below));
  } catch {
    return { problem: `${app} has no ${wanted} in its clone at ${clone}` };
  }
  if (!staysInside(base, source)) return { problem: `${wanted} leads out of the clone of ${app} at ${clone}` };
  if (statSync(source).isDirectory() && isBare(source)) return { problem: `${wanted} is empty in the clone of ${app} at ${clone}` };
  return { source };
}

/**
 * The mounts of an accepted compose file that mean a development app. A mount
 * means one when its folder beside the compose file has the app's package name
 * without the scope: `./acme-plugin` means `@acme/acme-plugin` of
 * `cinatra.devApps`, `./acme-plugin/src` the folder `src` in it. That folder
 * need not exist, and nothing is copied into it: `override` is a second compose
 * file that mounts the clone at the same target, and Compose lets the later of
 * two mounts with one target win. It is null when no mount means an app.
 */
function appMounts(text, folder, repoRoot) {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const apps = Object.entries(manifest.cinatra?.devApps ?? {});
  const services = {};
  const notes = new Set();
  const problems = new Set();
  for (const [service, { volumes }] of Object.entries(parseCompose(text).services)) {
    for (const mount of asList(volumes ?? [])) {
      const [written, target, mode] = mount.split(":");
      if (!isPath(written)) continue;
      const [name, ...below] = path.relative(folder, path.resolve(folder, written)).split(path.sep);
      const meant = apps.filter(([app]) => app.split("/").pop() === name);
      if (meant.length === 0) continue;
      if (meant.length > 1) {
        problems.add(`the mount ${written} can mean ${meant.map(([app]) => app).join(" or ")}`);
        continue;
      }
      const { source, problem } = placeInClone(meant[0], below, repoRoot);
      if (problem) {
        problems.add(`the mount ${written} cannot be served: ${problem}`);
        continue;
      }
      notes.add(`${written} is ${source}, from the clone of ${meant[0][0]}`);
      services[service] ??= { volumes: [] };
      services[service].volumes.push({
        type: "bind",
        source: source.replaceAll("$", () => "$$"), // Compose reads a single `$` as a variable
        target: path.posix.resolve(target), // without a last `/`, or Compose sees two mounts and stops
        read_only: mode === "ro",
        bind: { create_host_path: false },
      });
    }
  }
  return {
    override: notes.size > 0 ? JSON.stringify({ services }) : null,
    notes: [...notes],
    problems: [...problems],
  };
}

/**
 * Read the declarations of every cloned extension: `{ packageName, file,
 * project, override, notes }` for a file that may start (the last two are from
 * `appMounts`), `{ packageName, problems }` for one that is refused. An
 * extension that declares nothing is not listed.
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
    const { override, notes, problems } = appMounts(text, path.dirname(file), repoRoot);
    if (problems.length > 0) {
      refuse(...problems.map((problem) => `${declared}: ${problem}`));
      continue;
    }
    projects.set(name, packageName);
    out.push({ packageName, file, project: name, override, notes });
  }
  return out;
}

/** The `docker` arguments that start one file and wait for its health checks. `-f -` reads the override from the input. */
export function upArgs({ project, file, override }) {
  const files = ["-f", file, ...(override ? ["-f", "-"] : [])];
  return ["compose", "-p", project, ...files, "up", "-d", "--wait", "--wait-timeout", String(WAIT_TIMEOUT_SECONDS)];
}

/** Start every accepted file, one after the other. Returns the exit code. */
export function startDeclaredDevServices({
  repoRoot,
  env = process.env,
  // In the file's own folder, so that Compose never reads the application's `.env`.
  run = (args, cwd, override) =>
    spawnSync("docker", args, {
      cwd,
      ...(override ? { input: override, stdio: ["pipe", "inherit", "inherit"] } : { stdio: "inherit" }),
    }).status,
  log = console.log,
  logError = console.error,
}) {
  const declared = readDeclaredDevServices(repoRoot, env);
  if (declared.length === 0) {
    log("[dev-services] No connector declares development services.");
    return 0;
  }
  let code = 0;
  for (const { packageName, problems, project, file, override, notes } of declared) {
    if (problems) {
      code = 1;
      logError(`[dev-services] REFUSED ${packageName}: nothing of it was started.`);
      for (const problem of problems) logError(`[dev-services]   - ${problem}`);
      continue;
    }
    const byHand = `docker compose -p ${project} -f ${file}`;
    log(`[dev-services] Starting the development services of ${packageName} (compose project ${project})...`);
    for (const note of notes) log(`[dev-services]   ${note}`);
    if (run(upArgs({ project, file, override }), path.dirname(file), override) === 0) {
      log(`[dev-services] ${packageName}: ready. To stop its services: ${byHand} down`);
    } else {
      code = 1;
      logError(`[dev-services] ${packageName}: did not start or did not become healthy. See: ${byHand} ps -a`);
    }
  }
  return code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = startDeclaredDevServices({
    repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  });
}
