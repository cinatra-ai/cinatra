#!/usr/bin/env node
// Starts the development services the cloned connectors declare (cinatra#5374).
//
// A connector names one compose file in `cinatra.devServices`. The demo setup
// (`scripts/setup.sh`, after the clone and the install) runs this script, which
//   1. reads the field from every extension of `cinatra.devExtensions`,
//   2. checks each file (`composeIssues` below) and refuses an unsafe one,
//   3. runs `docker compose up -d --wait` for each accepted file, so the file's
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
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseDocument } from "yaml";

import { destDirForExtension, readDevExtensionsConfig } from "../packages/cli/src/cinatra-dev-extensions.mjs";
import { parseDevServices } from "../packages/sdk-extensions/src/dev-services.ts";

/** How long one file's services may take to become healthy, after their images are there. */
export const WAIT_TIMEOUT_SECONDS = 600;

const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
/** A list, or a single value as a list of one; nothing as an empty list. */
const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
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

function volumeIssue(folder, entry) {
  if (typeof entry === "string") {
    if (/^[A-Za-z]:[\\/]/.test(entry)) return hostPathIssue(folder, entry);
    // `source:target[:mode]`; one part alone is an anonymous volume.
    const [source, target] = entry.split(":");
    if (hasVariable(source)) return `takes its source from a variable (${entry}); write the source`;
    return target !== undefined && /^[.~]|[\\/]/.test(source) ? hostPathIssue(folder, source) : null;
  }
  if (!isObj(entry)) return "is neither a string nor a mapping";
  if (hasVariable(entry.type)) return "takes its type from a variable";
  if (entry.type === "npipe") return "mounts a named pipe of the host";
  if (entry.type === "bind" || (typeof entry.source === "string" && /^[.~]|[\\/$]/.test(entry.source))) {
    return hostPathIssue(folder, entry.source);
  }
  return null;
}

function portIssue(entry) {
  const loopback = isObj(entry)
    ? entry.host_ip === "127.0.0.1" || entry.host_ip === "::1"
    : typeof entry === "string" && /^(127\.0\.0\.1|\[::1\]):/.test(entry);
  if (loopback) return null;
  const shown = isObj(entry) ? JSON.stringify(entry) : String(entry);
  return `publishes the port ${shown} beyond this machine; write it as "127.0.0.1:<host port>:<container port>"`;
}

function buildIssues(folder, build) {
  const spec = typeof build === "string" ? { context: build } : build;
  if (!isObj(spec)) return ["has a build section that is neither a string nor a mapping"];
  const issues = [];
  const isRemote = (v) => typeof v === "string" && (/^[a-z][a-z0-9+.-]+:/i.test(v) || v.startsWith("git@"));
  const context = spec.context ?? ".";
  const extra = isObj(spec.additional_contexts)
    ? Object.values(spec.additional_contexts)
    : asList(spec.additional_contexts).map((e) => String(e).slice(String(e).indexOf("=") + 1));
  for (const source of [context, ...extra]) {
    const issue = isRemote(source) ? null : hostPathIssue(folder, source);
    if (issue) issues.push(`has a build context that ${issue}`);
  }
  if (spec.dockerfile !== undefined && !isRemote(context) && issues.length === 0) {
    const issue = hostPathIssue(folder, spec.dockerfile, path.resolve(folder, context));
    if (issue) issues.push(`has a Dockerfile path that ${issue}`);
  }
  if (spec.network === "host") issues.push("builds on the network of the host");
  return issues;
}

/**
 * An env file may be chosen by a variable, so that a developer can point it
 * elsewhere, but its default must lie inside the folder: an entry such as
 * `../../.env.local` would hand the application's own secrets to the service.
 */
function envFileIssue(folder, entry) {
  const raw = isObj(entry) ? entry.path : entry;
  const chosen = typeof raw === "string" ? /^\$\{[A-Za-z_]\w*:?-([^${}]*)\}$/.exec(raw) : null;
  const issue = hostPathIssue(folder, chosen ? chosen[1] : raw);
  return issue ? `has an env file that ${issue}` : null;
}

/** `privileged` anywhere in a service: the service itself, its build, its hooks. */
function asksPrivileged(node) {
  if (Array.isArray(node)) return node.some(asksPrivileged);
  if (!isObj(node)) return false;
  return Object.entries(node).some(([key, value]) =>
    key === "privileged" ? value !== false : key !== "environment" && key !== "labels" && asksPrivileged(value),
  );
}

function serviceIssues(folder, service) {
  if (!isObj(service)) return ["is not a mapping"];
  const issues = [];
  if ("extends" in service) issues.push("uses `extends`; write the service out, or share values with a YAML anchor");
  if (asksPrivileged(service)) issues.push("asks for `privileged`");
  for (const key of ["network_mode", "pid", "ipc", "uts", "userns_mode", "cgroup"]) {
    if (service[key] === "host" || hasVariable(service[key])) issues.push(`uses \`${key}: ${service[key]}\``);
  }
  for (const key of ["cap_add", "devices"]) {
    if (asList(service[key]).length > 0) issues.push(`asks for host access with \`${key}\``);
  }
  if (service.use_api_socket !== undefined && service.use_api_socket !== false) {
    issues.push("uses the Docker socket (`use_api_socket`)");
  }
  if (service.provider !== undefined) issues.push("runs a program on the host (`provider`)");
  for (const entry of asList(service.ports)) issues.push(portIssue(entry));
  for (const entry of asList(service.volumes)) {
    const issue = volumeIssue(folder, entry);
    if (issue) issues.push(`has a mount that ${issue}`);
  }
  for (const entry of asList(service.env_file)) issues.push(envFileIssue(folder, entry));
  if (service.build !== undefined) issues.push(...buildIssues(folder, service.build));
  return issues.filter(Boolean);
}

/**
 * Read one compose file's text, with merge keys (`<<`) resolved, and list what
 * makes it unsafe to start. `folder` is the folder the file lies in. Anything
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
    const parsed = parseDocument(text, { merge: true });
    const problem = parsed.errors[0] ?? parsed.warnings[0];
    if (problem) throw problem;
    doc = parsed.toJS();
  } catch (err) {
    return { name: null, issues: [`cannot be read: ${String(err?.message ?? err).split("\n")[0]}`] };
  }
  if (!isObj(doc)) return { name: null, issues: ["is not a compose file"] };

  const issues = [];
  const entriesOf = (section) => Object.entries(isObj(doc[section]) ? doc[section] : {});
  const name = typeof doc.name === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(doc.name) ? doc.name : null;
  if (name === null) issues.push("needs a top-level `name:` of its own (lower case letters, digits, `-` and `_`)");
  if ("include" in doc) issues.push("uses `include`; put every service into this one file");
  if (entriesOf("services").length === 0) issues.push("declares no services");
  for (const [service, spec] of entriesOf("services")) {
    for (const issue of serviceIssues(folder, spec)) issues.push(`service "${service}" ${issue}`);
  }
  for (const [volume, spec] of entriesOf("volumes")) {
    if (isObj(spec?.driver_opts) && "device" in spec.driver_opts) {
      issues.push(`volume "${volume}" names a device or folder of the host (\`driver_opts.device\`)`);
    }
  }
  for (const [network, spec] of entriesOf("networks")) {
    if (spec?.driver === "host" || spec?.name === "host") issues.push(`network "${network}" is the network of the host`);
  }
  for (const section of ["secrets", "configs"]) {
    for (const [entry, spec] of entriesOf(section)) {
      const issue = spec?.file === undefined ? null : hostPathIssue(folder, spec.file);
      if (issue) issues.push(`the ${section} entry "${entry}" ${issue}`);
    }
  }
  return { name, issues };
}

/**
 * Read the declarations of every cloned extension: `{ packageName, file,
 * project }` for a file that may start, `{ packageName, problems }` for one
 * that is refused. An extension that declares nothing is not listed.
 */
export function readDeclaredDevServices(repoRoot, coreProject = "") {
  const config = readDevExtensionsConfig(repoRoot) ?? {};
  const projects = new Map(coreProject ? [[coreProject, "the application itself"]] : []);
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
    out.push({ packageName, file, project: name });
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
  coreProject = process.env.COMPOSE_PROJECT_NAME ?? "",
  // In the file's own folder, so that Compose never reads the application's `.env`.
  run = (args, cwd) => spawnSync("docker", args, { cwd, stdio: "inherit" }).status,
  log = console.log,
  logError = console.error,
}) {
  const declared = readDeclaredDevServices(repoRoot, coreProject);
  if (declared.length === 0) {
    log("[dev-services] No connector declares development services.");
    return 0;
  }
  let code = 0;
  for (const { packageName, problems, project, file } of declared) {
    if (problems) {
      code = 1;
      logError(`[dev-services] REFUSED ${packageName}: nothing of it was started.`);
      for (const problem of problems) logError(`[dev-services]   - ${problem}`);
      continue;
    }
    const byHand = `docker compose -p ${project} -f ${file}`;
    log(`[dev-services] Starting the development services of ${packageName} (compose project ${project})...`);
    if (run(upArgs({ project, file }), path.dirname(file)) === 0) {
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
