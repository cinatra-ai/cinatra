// RULE manifest.file-name-case: a file or folder whose path equals a name the
// check looks up except for capitals, while the exact name is not there.
//
// The rules compare names letter by letter. A file system that ignores case
// answers `cinatra/OAS.json` for `cinatra/oas.json`, so a file no rule judged
// could be the one that is read. The rules keep their lookups; this one place
// lists the files once and reports such names, before any other rule runs.
//
// The names, each compared as a whole path, folders included:
//   - package.json; cinatra/oas.json (any kind); cinatra/config.json (an agent
//     or a connector); cinatra/agent.json and agent.json (an agent whose
//     published files hold no cinatra/oas.json: beside it the check ignores them);
//   - a setup page path (any kind but connector);
//   - README.md and the license file `license` names, where the caller judges them;
//   - what the manifest names: `cinatra.logo`, `cinatra.serverEntry` (through
//     `exports`), and the entry of an artifact renderer, a registry item or a chat
//     view with the endings the check tries;
//   - the folder of the files a rule reads by their folder: `cinatra/<name>.json`
//     (any kind), src/, skills/ and cinatra/ of an agent, src/components/ui/ of an
//     agent, a skill or a workflow. One finding per spelling of the folder.
//
// NOT A FINDING: a name beside the exact file (a folder of that name is not the
// file). For a folder that is asked of each file: `Skills/a.md` is none where
// `skills/` holds a file of that name, in whatever capitals, that the folder's
// rule judges the same way. `cinatra/flow.JSON` is read by no rule, so it does
// not stand for `Cinatra/flow.json`.
// LIMITS: not read are the names an import statement spells, the targets of a
// display's `exports` key, a flow file whose ending is not `.json`, and a name
// that differs in more than capitals.

import {
  AGENT_DEFINITION_PATHS,
  AGENT_HOST_READ_DIRS,
  DECLARATION_FILE_RE,
  FILE_NAME_RULES,
  FLOW_FILE_RE,
  isContent,
  OLD_AGENT_DEFINITIONS,
  PRIMITIVE_COPY_DIR,
  SETUP_PAGE_FILES,
  declaredServerEntry,
  isAgentPack,
  isRolePack,
  isTestFile,
  resolveDisplayEntry,
} from "./conformance-rules.mjs";
import { namedLicenseFile } from "./license-declaration.mjs";
import { packageTree } from "./package-files.mjs";

const lower = (name) => name.toLowerCase();

/** The files of one list and the folders above them, by name and by name without capitals. */
function listing(files) {
  const fileSet = new Set(files);
  const names = new Set(files);
  for (const file of files) {
    for (let at = file.lastIndexOf("/"); at > 0; at = file.lastIndexOf("/", at - 1)) {
      const folder = file.slice(0, at);
      if (names.has(folder)) break;
      names.add(folder);
    }
  }
  const spellings = new Map();
  for (const name of [...names].sort()) {
    const key = lower(name);
    if (spellings.has(key)) spellings.get(key).push(name);
    else spellings.set(key, [name]);
  }
  const lowerFiles = new Set(files.map(lower));
  return {
    files: [...fileSet].sort(),
    /**
     * The other spellings of the file `name` in the list; none when one of them is
     * a FILE that `isThere` takes for it (the exact name, unless the caller says
     * otherwise). A folder that bears the name of the file does not count as the file.
     */
    otherSpellings: (name, isThere = (spelled) => spelled === name) => {
      const all = spellings.get(lower(name)) ?? [];
      const there = all.some((spelled) => fileSet.has(spelled) && isThere(spelled));
      return there ? [] : all.filter((spelled) => spelled !== name);
    },
    exactTree: { isFile: (rel) => fileSet.has(rel), exists: (rel) => names.has(rel) },
    lowerTree: { isFile: (rel) => lowerFiles.has(rel), exists: (rel) => spellings.has(rel) },
  };
}

/**
 * The file a display entry stands for where case is ignored, spelled as the
 * manifest spells it; null when the check finds that same file, or none.
 */
function displayEntryName(list, entry) {
  if (typeof entry !== "string" || !entry.startsWith("./")) return null;
  const rel = entry.slice(2);
  const found = resolveDisplayEntry(list.lowerTree, lower(rel));
  const exact = resolveDisplayEntry(list.exactTree, rel);
  if (found === null || (exact !== null && lower(exact) === found)) return null;
  const stem = found.startsWith(lower(rel)) ? rel : rel.replace(/\.[^./]+$/, "");
  return stem + found.slice(stem.length);
}

function declaredNames(pkg, list) {
  const cinatra = pkg?.cinatra;
  const names = [];
  const logo = cinatra?.logo;
  if (typeof logo === "string" && lower(logo.trim()).endsWith(".svg")) {
    const { inside, rel } = packageTree([]).locate(logo);
    if (inside) names.push([rel, "cinatra.logo"]);
  }
  const server = cinatra ? declaredServerEntry(pkg) : null;
  if (server?.rel) names.push([server.rel, "cinatra.serverEntry"]);
  const ui = cinatra?.kind === "artifact" ? cinatra.artifact?.ui : undefined;
  const entriesOf = (value) => (value !== null && typeof value === "object" ? Object.values(value) : []);
  for (const [entries, what] of [
    [entriesOf(ui?.renderers), "cinatra.artifact.ui.renderers"],
    [entriesOf(ui?.registryItems), "cinatra.artifact.ui.registryItems"],
    [entriesOf(cinatra?.views?.entries), "cinatra.views"],
  ]) {
    for (const item of entries) {
      const name = displayEntryName(list, item?.entry);
      if (name !== null) names.push([name, what]);
    }
  }
  return names;
}

function expectedNames(pkg, list, { isPublished, readme, license }) {
  const kind = pkg?.cinatra?.kind;
  const names = [["package.json", "the manifest"]];
  for (const name of AGENT_DEFINITION_PATHS) names.push([name, "the agent definition"]);
  if (kind === "agent" || kind === "connector") names.push(["cinatra/config.json", "the package configuration"]);
  if (kind === "agent" && isPublished && !AGENT_DEFINITION_PATHS.some(list.exactTree.isFile)) {
    for (const name of OLD_AGENT_DEFINITIONS) names.push([name, "an old agent definition"]);
  }
  if (kind !== "connector") for (const name of SETUP_PAGE_FILES) names.push([name, "a setup page"]);
  if (readme) names.push(["README.md", "the README"]);
  const licenseFile = license ? namedLicenseFile(pkg) : null;
  if (licenseFile !== null) names.push([licenseFile, "the license file"]);
  for (const declared of declaredNames(pkg, list)) names.push(declared);
  return names;
}

/**
 * The folders a rule reads files by, as `[folder, judged(rel)]`: how the rule
 * judges the file `rel` of that folder, false where it does not read it.
 */
function expectedFolders(pkg, list) {
  const kind = pkg?.cinatra?.kind;
  const entries = list.files.map((rel) => ({ rel }));
  const folders = [["cinatra", (rel) => FLOW_FILE_RE.test(rel)]];
  if (isAgentPack(kind, entries)) for (const folder of AGENT_HOST_READ_DIRS) folders.push([folder, (rel) => (isContent(rel) || DECLARATION_FILE_RE.test(rel) || isTestFile(rel) ? "content" : "program")]);
  if (isRolePack(kind, entries)) folders.push([PRIMITIVE_COPY_DIR.slice(0, -1), (rel) => !isTestFile(rel)]);
  return folders;
}

/**
 * The findings of one package. `files` are its files; `published` are those the
 * published package holds, where the caller knows them (every file otherwise).
 * Both lists are judged: a published file can stand alone where the exact name
 * is not published. `readme` and `license` say that the caller also judges the
 * README and the license file.
 */
export function fileNameCaseFindings(pkg, files, { published = files, readme = false, license = false } = {}) {
  const found = new Map();
  const add = (spelled, expected, what) => {
    const key = JSON.stringify([spelled, expected]);
    if (found.has(key)) return;
    found.set(key, {
      rule: FILE_NAME_RULES.fileNameCase,
      file: spelled,
      detail: `"${spelled}" differs only in capitals from "${expected}" (${what}). Write the name exactly so; a system that ignores capitals reads one for the other.`,
      item: expected,
    });
  };
  for (const names of published === files ? [files] : [files, published]) {
    const list = listing(names);
    const reported = new Set();
    for (const [expected, what] of expectedNames(pkg, list, { isPublished: names === published, readme, license })) {
      for (const spelled of list.otherSpellings(expected)) {
        reported.add(spelled);
        add(spelled, expected, what);
      }
    }
    for (const [folder, judged] of expectedFolders(pkg, list)) {
      for (const rel of list.files) {
        const spelled = rel.slice(0, folder.length);
        if (spelled === folder || rel[folder.length] !== "/" || lower(spelled) !== folder || reported.has(rel)) continue;
        const right = folder + rel.slice(folder.length);
        // Only a file of the folder that the rule judges the same way stands for this one.
        const isThere = (other) => other.startsWith(`${folder}/`) && judged(other) === judged(right);
        if (judged(right) && list.otherSpellings(right, isThere).length > 0) add(spelled, folder, "a folder the check reads");
      }
    }
  }
  return [...found.values()];
}
