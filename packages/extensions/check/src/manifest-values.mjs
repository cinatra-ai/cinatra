// What `package.json` and `cinatra/config.json` say alone, and an installation
// refuses (cinatra#7704). The installation judges the same with functions of its
// own, named at each rule; its kind rules do not call these.
//
// Read: `name`, `version`, `cinatra.agentDependencies`, `cinatra.dependencies`,
// `cinatra.migrations` and `cinatra.migrationsDir` of `package.json`, of a connector also
// `cinatra.serverEntry`, `cinatra.uiSurface`, `cinatra.visibility` and the
// members of `cinatra/config.json`, and the paths of the shipped files. `agentDependencies`,
// `migrations` and `migrationsDir` of an artifact are not judged here: it may have no such key
// at all (manifest.artifact-extraneous-keys). `migrationsDir` of an agent is refused with any
// value (roles.migrations-dir-declared-in-agent).

import { agentManifestFindings } from "./agent-manifest.mjs";
import { MANIFEST_SHAPE_RULES, MANIFEST_VALUE_RULES as RULES, dependenciesFindings } from "./conformance-rules.mjs";
import { SCOPED_PACKAGE_NAME_RE } from "./context-slots.mjs";
import { extensionMigrationNamespace, migrationFilesOf, migrationsFolderOf } from "./migration-files.mjs";
import { plainPath } from "./package-files.mjs";
import { canHoldSkill, groupPackageBundles } from "./skill-folders.mjs";

const CONFIG = "cinatra/config.json";
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isFilledText = (value) => typeof value === "string" && value.trim() !== "";
const found = (rule, detail, file = "package.json") => ({ rule, file, detail });

/** The needed packages, as they can be compared: a list with a finding of its own is corrected first. */
const readList = (pkg) => {
  const { dependencies: list } = pkg.cinatra;
  // An entry of a retired kind is well-formed: its own rule says that the kind is retired.
  return Array.isArray(list) && dependenciesFindings(pkg).every((f) => f.rule === MANIFEST_SHAPE_RULES.dependencyKindRetired) ? list : undefined;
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

/** `cinatra/config.json` of a connector as an object; null for another kind and for a file that holds none. */
function accessConfigOf(pkg, readText) {
  if (pkg.cinatra.kind !== "connector") return null;
  try {
    const config = JSON.parse(readText(CONFIG));
    return isObject(config) ? config : null;
  } catch {
    return null;
  }
}

/** The members of a connector's access declaration (`parseConnectorAccessConfig`, packages/sdk-extensions/src/access-config.ts). Its presence, its format version and that it has one of `default` and `only` have rules of their own. */
function accessConfigFindings(pkg, readText, scopes) {
  const config = accessConfigOf(pkg, readText);
  if (config === null) return [];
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

/** The name of a connector without its scope and its ending, as `connectorAccessSlugFromPackageName` (the SDK's access-config.ts) reads it. */
const slugOf = (name) => (name.startsWith("@") ? (name.split("/")[1] ?? name) : name).replace(/-connector$/, "");

/** The SDK fixes the scope of some connectors (`assertProtectedSlugRule`, packages/sdk-extensions/src/access-config.ts). A declaration without exactly one known scope has a finding of its own already. */
function fixedScopeFindings(pkg, readText, scopes, fixed) {
  const scope = accessConfigOf(pkg, readText)?.access?.scope;
  const slug = typeof pkg.name === "string" ? slugOf(pkg.name) : "";
  if (!isObject(scope) || !Object.hasOwn(fixed, slug)) return [];
  const [mode, ...more] = ["default", "only"].filter((key) => scope[key] !== undefined);
  if (mode === undefined || more.length > 0 || !scopes.includes(scope[mode])) return [];
  const must = fixed[slug];
  return mode === must.mode && scope[mode] === must.scope
    ? []
    : [found(RULES.fixedScope, `the scope of a connector named ${JSON.stringify(slug)} is fixed: access.scope must be ${JSON.stringify({ [must.mode]: must.scope })}, and it is ${JSON.stringify({ [mode]: scope[mode] })}.`, CONFIG)];
}

/**
 * A connector names its start file. One without it runs only from the image of the application, and
 * says so with the setup surface "bundled-react" (`resolveSuppliedPackageTree`,
 * packages/extension-types/src/index.ts; "no-server-entry", packages/sdk-extensions/src/activate.ts).
 * Whether a named file is there has a rule of its own (manifest.server-entry-unresolved).
 */
const startFileFindings = ({ cinatra: { kind, serverEntry, uiSurface } }) =>
  kind !== "connector" || (serverEntry !== undefined && serverEntry !== null) || uiSurface === "bundled-react"
    ? []
    : [found(RULES.startFile, 'the connector names no start file, so an installation has nothing to run. Name it in cinatra.serverEntry. Only a connector that comes with the image of the application goes without one; it declares cinatra.uiSurface "bundled-react".')];

/** The scope of a connector stands in `cinatra/config.json` alone (`validate`, packages/extensions/src/connector-handler.ts). */
const visibilityFindings = ({ cinatra }) =>
  cinatra.kind === "connector" && Object.hasOwn(cinatra, "visibility")
    ? [found(RULES.visibility, `cinatra.visibility is ${JSON.stringify(cinatra.visibility)}, and nothing reads it. The scope of a connector stands in ${CONFIG} alone. Take the field out.`)]
    : [];

/**
 * A package of kind skill ships exactly one skill, at `skills/<name>/SKILL.md`, and no other
 * SKILL.md ("not-exactly-one-bundle" and "stray-skill-md",
 * scripts/audit/_lib/skill-packaging-verdict.mjs). Where a skill stands is read with the function
 * of the installation. Only the paths are read; the content of the file is not judged.
 */
function skillFindings({ name, cinatra: { kind } }, shipped) {
  if (kind !== "skill") return [];
  const { bundles, strays } = groupPackageBundles(shipped.filter(canHoldSkill));
  const must = `${isFilledText(name) ? name : "the package"}: a kind:"skill" extension must ship exactly one skill bundle (found ${bundles.length}).`;
  return [
    ...(bundles.length === 0 ? [found(RULES.skill, `${must} No file of the package is skills/<name>/SKILL.md in a folder that an installation reads. Put the skill there, and publish the folder skills.`)] : []),
    ...(bundles.length > 1 ? [found(RULES.moreSkills, `${must} The package holds ${bundles.map(({ relDir }) => relDir).sort().join(", ")}. Keep one of them, and publish each other skill as an extension of its own.`)] : []),
    ...strays.map((path) => found(RULES.straySkillFile, `${path} is not at skills/<name>/SKILL.md, the one place of a skill, and an installation refuses the package. Take it out, or give it another name.`, path)),
  ];
}

/** The retired field for migrations (`src/lib/extension-migration-host.ts`). */
const retiredFindings = ({ cinatra: { kind, migrations } }) =>
  migrations === undefined || kind === "artifact" ? [] : [found(RULES.migrationsRetired, "cinatra.migrations is a retired field, and an installation refuses it with any value. Take it out.")];

/** The folder for migrations, by the paths of the shipped files: the reading of the installation (`preflightExtensionMigrationsFromStore`, src/lib/extension-migration-host.ts) and of the runner, which are in migration-files.mjs. */
function migrationsFolderFindings({ name, cinatra: { kind, migrationsDir } }, shipped) {
  // Without a name the names of the files have no prefix, and `manifest.package-identity` stands.
  if (migrationsDir === undefined || ["agent", "artifact"].includes(kind) || !isFilledText(name)) return [];
  const refuse = (problem) => [found(RULES.migrationsFolder, `${problem}. An installation refuses this. Name a folder of the package that holds migrations only, or leave cinatra.migrationsDir out.`)];
  const { folder, problem } = migrationsFolderOf(migrationsDir);
  if (folder === undefined) return refuse(problem);
  const at = plainPath(folder);
  if (shipped.includes(at)) return refuse(`cinatra.migrationsDir ${JSON.stringify(migrationsDir)} is not a directory`);
  const below = at === "" ? shipped : shipped.filter((path) => path.startsWith(`${at}/`)).map((path) => path.slice(at.length + 1));
  if (!below.length) return refuse(`no file of the package lies in cinatra.migrationsDir ${JSON.stringify(migrationsDir)}`);
  const entries = new Map(below.map((path) => [path.split("/")[0], !path.includes("/")]));
  try {
    migrationFilesOf([...entries].map(([entry, isFile]) => ({ name: entry, isFile, isLink: false })), { namespace: extensionMigrationNamespace(name) });
  } catch (err) {
    return refuse(err.message.replace(/^\[[^\]]*\] /, ""));
  }
  return [];
}

/**
 * The findings of these rules for one package. `readText` reads a file of it, `shipped` are
 * the paths of the files it ships, `connectorAccessScopes` are the scopes of the SDK and
 * `protectedConnectorSlugs` the connectors whose scope it fixes. This package names none of them:
 * the caller hands the list over, and without it that rule does not run. Without a `cinatra` block
 * `manifest.missing` stands alone.
 */
export function manifestValueFindings(pkg, readText, { connectorAccessScopes, protectedConnectorSlugs = {} }, shipped) {
  if (!isObject(pkg?.cinatra)) return [];
  return [
    ...identityFindings(pkg),
    ...agentManifestFindings(pkg),
    ...agentDependenciesFindings(pkg),
    ...gitReferenceFindings(pkg),
    ...accessConfigFindings(pkg, readText, connectorAccessScopes),
    ...fixedScopeFindings(pkg, readText, connectorAccessScopes, protectedConnectorSlugs),
    ...startFileFindings(pkg),
    ...visibilityFindings(pkg),
    ...skillFindings(pkg, shipped),
    ...retiredFindings(pkg),
    ...migrationsFolderFindings(pkg, shipped),
  ];
}
