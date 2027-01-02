// RULE manifest.file-name-case: a file whose path equals a path the check looks
// up except for capitals, while no file has the exact path; and a folder that
// equals, except for capitals, one a rule reads files by, while no file stands in
// the exact folder.
//
// The rules compare names letter by letter. A file system that ignores case
// answers `cinatra/OAS.json` for `cinatra/oas.json`, so a file no rule judged
// could be the one that is read. The rules keep their lookups; this one place
// reports such files, before the findings of the other rules.
//
// The paths, each compared as a whole, folders included:
//   - package.json; cinatra/oas.json (any kind); cinatra/config.json (an agent
//     or a connector); cinatra/agent.json and agent.json (an agent whose
//     published files hold no cinatra/oas.json: beside it the check ignores them);
//   - the three setup page files (any kind but connector);
//   - README.md and the license file `license` names, where the caller judges them;
//   - the files `cinatra.logo` and `cinatra.serverEntry` (through `exports`) name;
//   - SKILL.md in a folder skills/<name>/ of any package, <name> as it is spelled;
//   - the entry of an artifact renderer and of a registry item (an artifact) and
//     of a chat view (any kind), with the endings and the index files the check
//     tries for it, where none of them is there under its exact name;
//   - the file of the package that an import names, from the server entry on and
//     from code file to code file, a file with a finding included (what it imports is
//     looked up from the name it should have): `import` and re-export that are not type-only, and
//     `import()` with a plain string, by a relative path, read as an address, or by the
//     package's own name through what `exports` gives for it; where the
//     caller hands over `readText` and no file has a name that is tried for it. An
//     import that names the built file of a source in other capitals (`./x.JS` for
//     x.ts, built as x.js) is reported at the file that imports it.
//
// The folders, each from the package root, reported once for each spelling:
//   - cinatra/, src/ and skills/ (an agent, or a package that holds
//     cinatra/oas.json);
//   - src/components/ui/ (an agent, a skill or a workflow, or a package that
//     holds cinatra/oas.json), where a file other than a test file stands in it;
//   - skills/ of any other package, where a skill (<name>/SKILL.md) stands in it;
//   - a setup page path that is a folder (not a connector), where no file has the
//     exact path either.
// A file that has a finding of its own does not count for its folder.
//
// LIMITS: Capitals are the letters A to Z: a name that differs in the capital of
// another letter is not reported. For a display entry and for an import only the
// first file is reported that the check would take without regard to capitals. Not
// read: a name in other capitals beside an entry or an import that has a file, also
// where the check would try it before that file; `require()` in every form, with the
// static imports of a .cts file, and the files that are loaded only so (next stage);
// an import of a name that starts with "#" (next stage); the imports of a file without
// an ending; the imports of a file that the server entry does not import, and those of a
// file below node_modules; the targets of an exports key that no read import names; the
// folder src/ of a package that is no agent; a folder within a package below node_modules.

import {
  AGENT_DEFINITION_PATHS,
  AGENT_HOST_READ_DIRS,
  FILE_NAME_RULES,
  OLD_AGENT_DEFINITIONS,
  PRIMITIVE_COPY_DIR,
  SETUP_PAGE_FILES,
  declaredServerEntry,
  isAgentPack,
  isRolePack,
  importedFile,
  isTestFile,
  isUiEntryContained,
  normalizePackagePath,
  resolveDisplayEntry,
  serverEntryImports,
} from "./conformance-rules.mjs";
import { namedLicenseFile } from "./license-declaration.mjs";
import { LICENSE_HEADER_FILES } from "./license-entry.mjs";

/** The file of a skill as core looks it up, in any capitals. */
const SKILL_FILE_RE = /^skills\/[^/]+\/skill\.md$/i;
const lower = (name) => name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

/** The paths the check looks up in a package with the files `present`, each with what it is. */
function expectedFiles(pkg, present, { isPublished, readme, license }) {
  const kind = pkg?.cinatra?.kind;
  const names = [["package.json", "the manifest"]];
  for (const name of AGENT_DEFINITION_PATHS) names.push([name, "the agent definition"]);
  if (kind === "agent" || kind === "connector") names.push(["cinatra/config.json", "the package configuration"]);
  if (kind === "agent" && isPublished && !AGENT_DEFINITION_PATHS.some((name) => present.has(name))) {
    for (const name of OLD_AGENT_DEFINITIONS) names.push([name, "an old agent definition"]);
  }
  if (kind !== "connector") for (const name of SETUP_PAGE_FILES) names.push([name, "a setup page"]);
  if (readme) names.push(["README.md", "the README"]);
  // The import of an agent file never reads the old field "licenses", so a file only it names is not looked up.
  const licenseFile = license ? namedLicenseFile(kind === "agent" ? { license: pkg.license } : pkg) : null;
  if (licenseFile !== null) names.push([licenseFile, "the license file"]);
  // Where package.json names no license, the import of an agent file opens these by their exact names:
  // a system that ignores capitals gives it a file written otherwise.
  if (license && kind === "agent" && [undefined, null, ""].includes(pkg.license)) {
    for (const name of LICENSE_HEADER_FILES) names.push([name, "a license file"]);
  }
  const logo = pkg?.cinatra?.logo;
  if (typeof logo === "string" && lower(logo.trim().slice(-4)) === ".svg") {
    // A path outside the package names none of its files.
    const path = logo.startsWith("/") ? null : normalizePackagePath(logo);
    if (path !== null) names.push([path, "cinatra.logo"]);
  }
  const server = pkg?.cinatra ? declaredServerEntry(pkg) : null;
  if (server?.rel) names.push([server.rel, "cinatra.serverEntry"]);
  return names;
}

/** The display entries of the manifest that the check looks up with endings, each without its "./" and with what it is. */
function displayEntries(pkg) {
  const values = (group) => (group !== null && typeof group === "object" ? Object.values(group) : []);
  const { kind, artifact, views } = pkg?.cinatra ?? {};
  const ui = kind === "artifact" ? artifact?.ui : null;
  return [
    ...values(ui?.renderers).map((one) => [one?.entry, "the entry of an artifact renderer"]),
    ...values(ui?.registryItems).map((one) => [one?.entry, "the entry of a registry item"]),
    ...values(views?.entries).map((one) => [one?.entry, "the entry of a chat view"]),
  ].flatMap(([entry, what]) => (isUiEntryContained(entry) ? [[entry.slice(2), what]] : []));
}

/** What the lookup of a display entry asks of a package with the files `names`: is there such a file, or such a folder. */
function lookupIn(names) {
  const folders = new Set();
  for (const name of names) for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) folders.add(name.slice(0, at));
  return { isFile: (rel) => names.has(rel), exists: (rel) => names.has(rel) || folders.has(rel) };
}

/** The paths that the display entries name in a package with the files `present` only when capitals are ignored. */
function misnamedEntries(pkg, present, sameFold) {
  const entries = displayEntries(pkg);
  if (entries.length === 0) return [];
  const exact = lookupIn(present);
  const folded = lookupIn(new Set(sameFold.keys()));
  const anyCapitals = { isFile: (rel) => folded.isFile(lower(rel)), exists: (rel) => folded.exists(lower(rel)) };
  return entries.flatMap(([rel, what]) => {
    const expected = resolveDisplayEntry(exact, rel) === null ? resolveDisplayEntry(anyCapitals, rel) : null;
    return expected === null ? [] : [[expected, what]];
  });
}

/**
 * What the imports below the server entry name in a package with the files `present` only when capitals are ignored:
 * the `paths`, and the `endings` of built files that no source is built into.
 */
function misnamedImports(pkg, present, sameFold, readText) {
  const entry = pkg?.cinatra ? declaredServerEntry(pkg)?.rel : null;
  const found = { paths: [], endings: [] };
  if (!entry) return found;
  const anyCapitals = { has: (rel) => sameFold.has(lower(rel)) };
  // The name that a path leads to: the exact one, or the one that is there in other capitals.
  const nameAt = (path) => importedFile(present, path) ?? importedFile(anyCapitals, path, { anyCapitals: true });
  const filesUnder = (as) => (present.has(as) ? [as] : (sameFold.get(lower(as)) ?? [])).map((rel) => ({ rel, as }));
  const filesAt = (path) => [nameAt(path)].filter((name) => name !== null).flatMap(filesUnder);
  // The entry is a name already, so no ending is tried for it. An import that leads to the same path is looked up as every other.
  for (const { rel, spec, path } of serverEntryImports(filesUnder(entry), filesAt, readText, { pkg, files: present })) {
    const expected = nameAt(path);
    if (expected === null || importedFile(present, path) !== null) continue;
    if (!present.has(expected)) found.paths.push([expected, `the module ${JSON.stringify(spec)} that ${rel} imports`]);
    // The file was found by the ending in small letters: its built name is not the imported one either.
    if (importedFile(anyCapitals, path) !== expected) found.endings.push({ rel, spec, expected, path });
  }
  return found;
}

/** The folders a rule reads files by in a package with the files `present`: name, what it is, and which files count. */
function expectedFolders(pkg, present) {
  const kind = pkg?.cinatra?.kind;
  const entries = [...present].map((rel) => ({ rel }));
  const folders = [];
  if (isAgentPack(kind, entries)) for (const dir of AGENT_HOST_READ_DIRS) folders.push([`${dir}/`, "a folder of an agent", () => true]);
  else folders.push(["skills/", "the folder of the skills", (rel) => SKILL_FILE_RE.test(rel)]);
  if (isRolePack(kind, entries)) folders.push([PRIMITIVE_COPY_DIR, "the folder of design primitive copies", (rel) => !isTestFile(rel)]);
  if (kind !== "connector") for (const page of SETUP_PAGE_FILES) if (!present.has(page)) folders.push([`${page}/`, "a setup page", () => true]);
  return folders;
}

/**
 * The findings of one package. `files` are its files; `published` are those the
 * published package holds, where the caller knows them (every file otherwise).
 * Both lists are judged: a published file can stand alone where the exact name
 * is not published. `readme` and `license` say that the caller also judges the
 * README and the license file. `readText` gives the text of a file; without it
 * no import is read. A code file that does not parse is an error, as in the
 * rules that read code.
 */
export function fileNameCaseFindings(pkg, files, { published = files, readme = false, license = false, readText = null } = {}) {
  const found = new Map();
  const report = (spelled, expected, what) =>
    found.set(JSON.stringify([spelled, expected]), {
      rule: FILE_NAME_RULES.fileNameCase,
      file: spelled,
      detail: `"${spelled}" differs only in capitals from "${expected}" (${what}). Write the name exactly so; a system that ignores capitals reads one for the other.`,
      item: expected,
    });
  const lists = (published === files ? [files] : [files, published]).map((names) => {
    // Each name is folded once, and an expected path only when a file is as long.
    const present = new Set(names);
    const sameFold = new Map();
    let longest = 0;
    for (const name of present) {
      const folded = lower(name);
      if (sameFold.has(folded)) sameFold.get(folded).push(name);
      else sameFold.set(folded, [name]);
      longest = Math.max(longest, name.length);
    }
    return { present, sameFold, longest, isPublished: names === published };
  });
  // The files of both lists come first: a file with a finding of its own counts for its folder in neither.
  const judged = new Set();
  for (const { present, sameFold, longest, isPublished } of lists) {
    const imports = readText ? misnamedImports(pkg, present, sameFold, readText) : { paths: [], endings: [] };
    for (const { rel, spec, expected, path } of imports.endings) {
      const item = path.replace(/[^.]+$/, lower);
      found.set(JSON.stringify([rel, item]), {
        rule: FILE_NAME_RULES.fileNameCase,
        file: rel,
        detail: `the module ${JSON.stringify(spec)} that "${rel}" imports leads to "${expected}" only where capitals are ignored. Write its ending in small letters ("${item}"); another system does not find the built file.`,
        item,
      });
    }
    const expectedPaths = [...expectedFiles(pkg, present, { isPublished, readme, license }), ...misnamedEntries(pkg, present, sameFold), ...imports.paths];
    for (const [expected, what] of expectedPaths) {
      if (present.has(expected) || expected.length > longest) continue;
      for (const spelled of [...(sameFold.get(lower(expected)) ?? [])].sort()) {
        judged.add(spelled);
        report(spelled, expected, what);
      }
    }
    // Not by the folded names: two skills whose names differ in capitals are two.
    for (const name of present) {
      if (!name.startsWith("skills/") || !SKILL_FILE_RE.test(name)) continue;
      const expected = name.replace(/[^/]+$/, "SKILL.md");
      if (present.has(expected)) continue;
      judged.add(name);
      report(name, expected, "the file of a skill");
    }
  }
  for (const { present, sameFold } of lists) {
    for (const [expected, what, counts] of expectedFolders(pkg, present)) {
      const inside = [...sameFold].filter(([folded]) => folded.startsWith(expected)).flatMap(([, spellings]) => spellings);
      if (inside.some((name) => name.startsWith(expected))) continue;
      const spelled = inside.filter((name) => !judged.has(name) && counts(name)).map((name) => name.slice(0, expected.length));
      for (const folder of [...new Set(spelled)].sort()) report(folder, expected, what);
    }
  }
  return [...found.values()];
}
