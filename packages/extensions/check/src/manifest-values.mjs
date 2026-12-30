// What `package.json` and `cinatra/config.json` say alone, and an installation
// refuses (cinatra#7704). The installation judges the same with functions of its
// own, named at each rule; its kind rules do not call these.
//
// Read: `name`, `version`, `cinatra.agentDependencies`, `cinatra.dependencies`,
// `cinatra.migrationsDir` and `cinatra.migrations` of `package.json`, and of a
// connector the members of `cinatra/config.json`. Of an artifact the last two and
// the map are not judged here: an artifact may have no such key at all
// (manifest.artifact-extraneous-keys).

import {
  MANIFEST_VALUE_RULES as RULES,
  SCOPED_PACKAGE_NAME_RE,
  dependenciesFindings,
  normalizePackagePath,
} from "./conformance-rules.mjs";

const CONFIG = "cinatra/config.json";
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isFilledText = (value) => typeof value === "string" && value.trim() !== "";
const found = (rule, detail, file = "package.json") => ({ rule, file, detail });

/** The needed packages, as they can be compared: a list with a finding of its own is corrected first. */
const readList = (pkg) => {
  const { dependencies: list } = pkg.cinatra;
  return Array.isArray(list) && dependenciesFindings(pkg).every((f) => f.severity === "advisory") ? list : undefined;
};

/** A name and a version (`packages/extension-types/src/index.ts`); a connector and an artifact have a name of the form that their handlers in `packages/extensions/src/` state. */
function identityFindings(pkg) {
  const { kind } = pkg.cinatra;
  const findings = [];
  if (!isFilledText(pkg.name)) findings.push(found(RULES.identity, 'package.json has no "name". Write the name of the package.'));
  else if (["connector", "artifact"].includes(kind) && !SCOPED_PACKAGE_NAME_RE.test(pkg.name)) {
    findings.push(found(RULES.identity, `the name ${JSON.stringify(pkg.name)} of the ${kind} has another form than @<vendor>/<name>. Write both parts with small letters, digits and hyphens only.`));
  }
  if (!isFilledText(pkg.version)) findings.push(found(RULES.identity, 'package.json has no "version". Write one, such as "0.1.0".'));
  return findings;
}

/** The older map of needed packages: well formed, and nothing in it that the list says otherwise (`parseManifestDependencyEdges`, packages/extensions/src/manifest-dependencies.ts). */
function agentDependenciesFindings(pkg) {
  const { agentDependencies: map, kind } = pkg.cinatra;
  if (map === undefined || kind === "artifact") return [];
  const at = "cinatra.agentDependencies";
  if (!isObject(map)) return [found(RULES.agentDependencies, `${at} is ${JSON.stringify(map)}; write it as a map from the name of a package to a version range, or leave it out.`)];
  const problems = [];
  const list = readList(pkg);
  for (const [name, range] of Object.entries(map)) {
    if (name === "" || typeof range !== "string" || range === "") problems.push(`${JSON.stringify(name)} needs a name and a version range`);
    else if (name === pkg.name) problems.push("a package cannot depend on itself");
    else if (list) {
      const entry = list.find((dep) => dep.packageName === name);
      if (!entry) problems.push(`${name} is missing in cinatra.dependencies`);
      else if (entry.requirement !== "required" || entry.edgeType === "peer") problems.push(`${name} is needed here, but ${entry.edgeType} and ${entry.requirement} in cinatra.dependencies`);
    }
  }
  return problems.map((problem) => found(RULES.agentDependencies, `${at}: ${problem}. cinatra.dependencies is the list that counts; correct the map or leave it out.`));
}

/** A needed package is fetched by its version (`assertPinSatisfiesConstraint`, src/lib/extension-dependency-plan.ts). A peer and an optional package are not fetched (`isAutoInstallableEdge`). */
function gitReferenceFindings(pkg) {
  return (readList(pkg) ?? []).flatMap((dep, i) =>
    dep.versionConstraint?.kind === "git-ref" && dep.requirement === "required" && dep.edgeType !== "peer"
      ? [found(RULES.gitReference, `cinatra.dependencies[${i}] needs ${JSON.stringify(dep.packageName)} at a Git reference, and an installation fetches a needed package by its version only. Name a version or a range in versionConstraint.`)]
      : [],
  );
}

/** The members of a connector's access declaration (`parseConnectorAccessConfig`, packages/sdk-extensions/src/access-config.ts). Its presence, its format version and that it has one of `default` and `only` have rules of their own. */
function accessConfigFindings(pkg, readText, scopes) {
  if (pkg.cinatra.kind !== "connector") return [];
  let config;
  try {
    config = JSON.parse(readText(CONFIG));
  } catch {
    return [];
  }
  if (!isObject(config)) return [];
  const problems = [];
  const members = (value, at, known) => {
    if (!isObject(value)) return {};
    for (const key of Object.keys(value)) if (!known.includes(key)) problems.push(`${at}${key} is unknown; ${at ? `below ${at.slice(0, -1)}` : "at the top"} only ${known.join(", ")} can stand`);
    return value;
  };
  const { access, protected: isProtected } = members(config, "", ["formatVersion", "access", "protected"]);
  const scope = members(members(access, "access.", ["scope"]).scope, "access.scope.", ["default", "only"]);
  for (const key of ["default", "only"]) {
    if (scope[key] !== undefined && !scopes.includes(scope[key])) problems.push(`access.scope.${key} is ${JSON.stringify(scope[key])}; it must be one of ${scopes.join(", ")}`);
  }
  if (isProtected !== undefined && typeof isProtected !== "boolean") problems.push(`protected is ${JSON.stringify(isProtected)}; it must be true or false`);
  return problems.map((problem) => found(RULES.accessConfig, `${problem}.`, CONFIG));
}

/** The folder with migrations and the retired field (`src/lib/extension-migration-host.ts`). `files` are the shipped files. The folder of an agent has a rule of its own. */
function migrationsFindings(pkg, files) {
  const { kind, migrations, migrationsDir: dir } = pkg.cinatra;
  if (kind === "artifact") return [];
  const findings = [];
  if (migrations !== undefined) findings.push(found(RULES.migrationsRetired, "cinatra.migrations is a retired field. Write each migration as a module into a folder of the package and name the folder in cinatra.migrationsDir."));
  if (dir === undefined || kind === "agent") return findings;
  const wrong = (problem) => [...findings, found(RULES.migrationsDir, `cinatra.migrationsDir is ${JSON.stringify(dir)}: ${problem}. Name a folder inside the package, such as "cinatra/migrations".`)];
  if (!isFilledText(dir)) return wrong("it is no path");
  const path = dir.replace(/^\.\//, "");
  if (path.startsWith("/") || path.split("/").includes("..")) return wrong("it leaves the package");
  const folder = normalizePackagePath(path);
  if (folder === "") return wrong("it is the package itself");
  // The installation reads the entries of the folder itself, none below it.
  const isInside = (file) => file.startsWith(`${folder}/`) && !file.includes("/", folder.length + 1);
  return files.some(isInside) ? findings : wrong("the package holds no file directly in such a folder");
}

/**
 * The findings of these rules for one package. `files` are the paths of its
 * shipped files, `readText` reads one, `connectorAccessScopes` are the scopes
 * of the SDK. Without a `cinatra` block `manifest.missing` stands alone.
 */
export function manifestValueFindings(pkg, files, readText, { connectorAccessScopes }) {
  if (!isObject(pkg?.cinatra)) return [];
  return [
    ...identityFindings(pkg),
    ...agentDependenciesFindings(pkg),
    ...gitReferenceFindings(pkg),
    ...accessConfigFindings(pkg, readText, connectorAccessScopes),
    ...migrationsFindings(pkg, files),
  ];
}
