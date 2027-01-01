// The list step of the check service: the package and the libraries it brings, compared with
// a list of known-bad packages. The service is given the list as a file and fetches nothing.
//
// The list is in one form, which list-form.mjs states and checks when the list is loaded: a
// list that is not in it is refused as a whole. What compares here relies on the form.
//
// Compared is a library whose version is a plain exact version number, under the name npm
// recorded for it: its package.json (name and version), the package.json of each folder below
// node_modules, and each npm-shrinkwrap.json and package-lock.json with a `packages` section
// (versions 2 and 3), by folder. A lock without one is not read. Its `dependencies` and
// `optionalDependencies` that are pinned to a plain exact version are compared as well, always:
// who sends the package writes the lock, and an exact pin is what an installation takes.
//
// A library whose recorded name or folder name is not, exactly as written, a valid npm package
// name is counted, not compared. Libraries without a plain version are counted too: an address, a git source, a
// file, an alias or a range is never interpreted. Not read: pnpm and yarn locks,
// peerDependencies, overrides, and code copied into a file without a package.json of its own.
//
// The comparison runs in the service's own thread and has no time limit of its own, so it is
// bounded by what it does: at most COMPARED_LIMIT comparisons (a library counts one, and one
// more for each entry, listed version and bound of its name), beyond which the package has an error.
// The time then does not depend on the list: measured on the list of 2027-01-01, the worst cases
// take under half a second. A file or an entry that cannot be read is counted
// as "not compared" too.
//
// What a finding costs, the search of its texts for a token, is bounded as well: no more list
// findings are built than the answer can carry (BUILT_LIMIT). Further matches are counted
// without a search, and the answer says how many findings are left out, as an error.

import { readFileSync, statSync } from "node:fs";
import semver from "semver";
import { isPackageName, plain, readListForm } from "./list-form.mjs";
import { holdsToken } from "../../packages/extensions/check/src/submission-rules.mjs";
import { COMPARED_LIMIT, knownCriticalHole, knownHarmful, tooManyToCompare } from "../../packages/extensions/check/src/known-bad-findings.mjs";

const LOCKS = new Set(["npm-shrinkwrap.json", "package-lock.json"]);
// Any folder of a library, also one whose name is none: that one is counted, not passed over.
const LIBRARY_MANIFEST = /(?:^|\/)node_modules\/((?:[^/]*@[^/]*\/)?[^/]+)\/package\.json$/;
// A folder of a lock below node_modules; what follows the last one is the library's name.
const LOCKED_LIBRARY = /^(?:.*\/)?node_modules\/(.*)$/s;
// The answer lists 500 findings, the last of them the one that says how many are left out.
const BUILT_LIMIT = 499;
const FINDING = { harmful: knownHarmful, critical: knownCriticalHole };

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
// The name under which a library is compared: the one it records, the folder's name where it
// records none (an alias install stands in a folder of another name). Each of the two must be a
// valid npm package name exactly as written; else the library is not compared.
function nameOf(recorded, folder) {
  const names = [recorded, folder].filter((name) => name !== undefined);
  return names.every(isPackageName) ? names[0] : undefined;
}

// Bytes that are no UTF-8 are no text: a name is not read with other signs in their place.
// The decoder drops a byte order mark.
const json = (bytes) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

/**
 * `{ installed: [{ name, version, file }], unread, omitted }` of the package `files` (path to
 * bytes), each name and plain version once. `unread` counts the files and entries that cannot
 * be compared, `omitted` the libraries beyond COMPARED_LIMIT.
 */
export function installedPackages(files) {
  const installed = new Map();
  let unread = 0;
  const omitted = new Set();
  const take = (name, written, file) => {
    const version = plain(written);
    if (!name || version === null) {
      unread += 1;
      return;
    }
    const key = JSON.stringify([name, version]);
    if (installed.has(key)) return;
    if (installed.size === COMPARED_LIMIT) omitted.add(key);
    else installed.set(key, { name, version, file });
  };

  /** A part of a file that holds entries by name; one in another form is counted. */
  const section = (value) => {
    if (value === undefined || isObject(value)) return value ?? {};
    unread += 1;
    return {};
  };

  /** A lock is read where it lists `packages` by folder (versions 2 and 3). */
  const locked = (lock, file) => {
    if (!isObject(lock.packages)) {
      unread += 1;
      return;
    }
    for (const [folder, at] of Object.entries(lock.packages)) {
      const library = LOCKED_LIBRARY.exec(folder)?.[1];
      if (library === undefined) continue;
      if (!isObject(at)) unread += 1;
      else take(nameOf(at.name, library), at.version, file);
    }
  };

  let manifest = null;
  for (const [file, bytes] of files) {
    const own = file === "package.json";
    const library = LIBRARY_MANIFEST.exec(file)?.[1];
    const lock = LOCKS.has(file.slice(file.lastIndexOf("/") + 1));
    if (!own && !library && !lock) continue;
    let read;
    try {
      read = json(bytes);
    } catch {
      read = null;
    }
    if (!isObject(read)) {
      unread += 1;
    } else if (lock) {
      locked(read, file);
    } else {
      take(nameOf(read.name, library), read.version, file);
      if (own) manifest = read;
    }
  }
  if (manifest) {
    // As npm reads it, an optional dependency stands in the place of a dependency of its name.
    for (const [name, spec] of Object.entries({ ...section(manifest.dependencies), ...section(manifest.optionalDependencies) })) {
      take(nameOf(name), spec, "package.json");
    }
  }
  return { installed: [...installed.values()], unread, omitted: omitted.size };
}

/** Whether the plain `version` is in `range`. */
function inRange(version, { introduced, fixed, last_affected: last }) {
  // "0" is the list's own form for "from the beginning".
  if (introduced !== "0" && semver.compare(version, introduced) < 0) return false;
  if (fixed !== undefined) return semver.compare(version, fixed) < 0;
  return last === undefined || semver.compare(version, last) <= 0;
}

// The listed versions of an entry, made once: one record can be asked about many installed
// versions.
const listedForms = new WeakMap();
function affects(entry, version) {
  let listed = listedForms.get(entry);
  if (!listed) listedForms.set(entry, (listed = new Set(entry.versions)));
  return listed.has(version) || (entry.ranges ?? []).some((range) => inRange(version, range));
}

/**
 * What comparing one library with the entries of its name costs, in the unit of COMPARED_LIMIT:
 * one, and one for each entry, listed version and bound.
 */
// Counted once for the entries of a name, however many libraries and requests ask.
const costs = new WeakMap();
function cost(entries) {
  if (!entries) return 1;
  let counted = costs.get(entries);
  if (counted === undefined) {
    counted = entries.reduce(
      (sum, { versions = [], ranges = [] }) => sum + 1 + versions.length + ranges.reduce((bounds, range) => bounds + Object.keys(range).length, 0),
      1,
    );
    costs.set(entries, counted);
  }
  return counted;
}

// What a finding says in the place of a part of the package that holds a token.
const HELD_BACK = {
  file: "(a file whose path holds a token)",
  name: "(a name that holds a token)",
  version: "(a version that holds a token)",
};

/**
 * The one place where a list finding is put together: the path, the name and the version come
 * from the package, and none of them is repeated where it holds a token. `seen` keeps the
 * answers of one comparison.
 */
async function listFinding(kind, parts, seen, holds) {
  const told = { ...parts };
  for (const [part, text] of Object.entries(parts)) {
    if (!seen.has(text)) seen.set(text, await holds(text));
    if (seen.get(text)) told[part] = HELD_BACK[part];
  }
  return FINDING[kind](told.file, told.name, told.version);
}

/** `{ findings, notCompared }`: what of `installed` the `list` names, and how much could not be compared. */
export async function knownBadFindings({ installed, unread, omitted }, list, { holds = holdsToken } = {}) {
  const findings = [];
  // The kind, name and version of each match: one of them is one finding.
  const matches = new Set();
  const seen = new Map();
  let notCompared = unread + omitted;
  let spent = 0;
  let compared = 0;
  for (const { name, version, file } of installed) {
    const entries = list.packages.get(name);
    spent += cost(entries);
    if (spent > COMPARED_LIMIT) break;
    compared += 1;
    for (const entry of entries ?? []) {
      if (!affects(entry, version)) continue;
      const key = JSON.stringify([entry.kind, name, version]);
      if (matches.has(key)) continue;
      matches.add(key);
      if (findings.length < BUILT_LIMIT) findings.push(await listFinding(entry.kind, { file, name, version }, seen, holds));
    }
  }
  notCompared += installed.length - compared;
  const leftOut = matches.size - findings.length;
  // First, so that the limit of the answer never leaves it out.
  if (omitted > 0 || compared < installed.length) findings.unshift(tooManyToCompare());
  return { findings, notCompared, ...(leftOut ? { leftOut } : {}) };
}

const loaded = new Map();

/** The list in the file `path`, `{ day, packages }`; read again only when the file changes. Throws where it is none. */
export function knownList(path) {
  // The change time as well: a file can be written over and keep its modification time.
  const { mtimeMs, ctimeMs, size, ino } = statSync(path);
  const stamp = `${mtimeMs} ${ctimeMs} ${size} ${ino}`;
  const kept = loaded.get(path);
  if (kept?.stamp === stamp) return kept.list;
  loaded.delete(path);
  const list = readListForm(readFileSync(path));
  loaded.set(path, { stamp, list });
  return list;
}
