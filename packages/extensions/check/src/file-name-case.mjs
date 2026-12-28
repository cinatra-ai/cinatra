// RULE manifest.file-name-case: a file whose path equals a path the check looks
// up except for capitals, while no file has the exact path.
//
// The rules compare names letter by letter. A file system that ignores case
// answers `cinatra/OAS.json` for `cinatra/oas.json`, so a file no rule judged
// could be the one that is read. The rules keep their lookups; this one place
// reports such files, first in the result.
//
// The paths, each compared as a whole, folders included:
//   - package.json; cinatra/oas.json (any kind); cinatra/config.json (an agent
//     or a connector); cinatra/agent.json and agent.json (an agent whose
//     published files hold no cinatra/oas.json: beside it the check ignores them);
//   - the three setup page files (any kind but connector);
//   - README.md and the license file `license` names, where the caller judges them;
//   - the files `cinatra.logo` and `cinatra.serverEntry` (through `exports`) name.
//
// LIMITS: only files, never a folder. Capitals are the letters A to Z: a name
// that differs in the capital of another letter is not reported. Not read: the
// entries for which the check tries endings (an artifact renderer, a registry
// item, a chat view), the names an import statement spells, and the files a rule
// reads by their folder.

import {
  AGENT_DEFINITION_PATHS,
  FILE_NAME_RULES,
  OLD_AGENT_DEFINITIONS,
  SETUP_PAGE_FILES,
  declaredServerEntry,
  normalizePackagePath,
} from "./conformance-rules.mjs";
import { namedLicenseFile } from "./license-declaration.mjs";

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
  const licenseFile = license ? namedLicenseFile(pkg) : null;
  if (licenseFile !== null) names.push([licenseFile, "the license file"]);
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

/**
 * The findings of one package. `files` are its files; `published` are those the
 * published package holds, where the caller knows them (every file otherwise).
 * Both lists are judged: a published file can stand alone where the exact name
 * is not published. `readme` and `license` say that the caller also judges the
 * README and the license file.
 */
export function fileNameCaseFindings(pkg, files, { published = files, readme = false, license = false } = {}) {
  const found = new Map();
  for (const names of published === files ? [files] : [files, published]) {
    // Each name is folded once, and an expected path only when a file is as long:
    // a manifest can name a very long path, and a package can hold many files.
    const present = new Set(names);
    const sameFold = new Map();
    let longest = 0;
    for (const name of present) {
      const folded = lower(name);
      if (sameFold.has(folded)) sameFold.get(folded).push(name);
      else sameFold.set(folded, [name]);
      longest = Math.max(longest, name.length);
    }
    for (const [expected, what] of expectedFiles(pkg, present, { isPublished: names === published, readme, license })) {
      if (present.has(expected) || expected.length > longest) continue;
      for (const spelled of [...(sameFold.get(lower(expected)) ?? [])].sort()) {
        found.set(JSON.stringify([spelled, expected]), {
          rule: FILE_NAME_RULES.fileNameCase,
          file: spelled,
          detail: `"${spelled}" differs only in capitals from "${expected}" (${what}). Write the name exactly so; a system that ignores capitals reads one for the other.`,
          item: expected,
        });
      }
    }
  }
  return [...found.values()];
}
