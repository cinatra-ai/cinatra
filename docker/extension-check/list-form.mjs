// The form of the list of known-bad packages, checked once when the list is loaded. One entry
// that is not in the form refuses the whole list. Only semver and npm's name check are needed
// here, so that the program that writes the list can run the same check before it writes.
//
// The list: bytes in UTF-8, {"format":1,"day":"YYYY-MM-DD","packages":{name:[entry]}}, with at
// least one name and at least one entry for each; a name is a valid npm package name, as no
// other is compared. An entry:
// {"id"?,"kind":"harmful"|"critical","versions"?:[version],"ranges"?:[range]}, no other keys,
// with at least one version or range. A range is {"introduced"} (no end), with "fixed" (end
// excluded) or with "last_affected" (end included). "introduced" is "0" (from the first
// version) or a version. The order of the two bounds is not checked: a range that ends before
// it begins holds no version, and the source has such a range. A version is a plain exact version number.

import semver from "semver";
import validate from "validate-npm-package-name";

// npm reads a spec with the ending of an archive as a file, also one that looks like a version.
const ARCHIVE = /\.(?:tgz|tar\.gz|tar)$/i;

/**
 * The one place that says what a plain exact version number is: a text that semver accepts as
 * a version and gives back unchanged, and that has no archive ending. Anything else is null,
 * also a version with a number in its pre-release that semver keeps as a text: such a number
 * is too large to be compared exactly.
 */
export function plain(text) {
  if (typeof text !== "string" || ARCHIVE.test(text) || semver.valid(text) !== text) return null;
  return semver.parse(text).prerelease.some((part) => typeof part === "string" && /^\d+$/.test(part)) ? null : text;
}

/**
 * The one place that says what a name is that is compared: a valid npm package name, exactly
 * as written, also one that only an older package could have. Version 6 of npm's check is
 * taken on purpose: later ones refuse a leading hyphen, which published packages have.
 */
export function isPackageName(name) {
  try {
    return validate(name).validForOldPackages;
  } catch {
    // The check throws on half a character pair instead of answering.
    return false;
  }
}

/** A list that is not in the form. The message names the place and the rule, no text of the list. */
export class ListFormError extends Error {}

const KINDS = ["harmful", "critical"];
const ENTRY_KEYS = ["id", "kind", "versions", "ranges"];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isDay = (day) => typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().startsWith(day);

/** The rule that `range` breaks, or null. */
function rangeFault(range) {
  if (!isObject(range)) return "a range is an object";
  const { introduced, ...end } = range;
  const ends = Object.keys(end);
  if (ends.length > 1 || ends.some((key) => key !== "fixed" && key !== "last_affected")) return "a range has introduced and at most one end";
  if (introduced !== "0" && !plain(introduced)) return "introduced is 0 or a plain version";
  return ends.every((key) => plain(end[key])) ? null : "the end of a range is a plain version";
}

/** The rule that `entry` breaks, or null. */
function entryFault(entry) {
  if (!isObject(entry)) return "an entry is an object";
  if (Object.keys(entry).some((key) => !ENTRY_KEYS.includes(key))) return "an entry has no other keys";
  if (!KINDS.includes(entry.kind)) return "an entry has a kind that is known";
  const { versions = [], ranges = [] } = entry;
  if (!Array.isArray(versions) || !Array.isArray(ranges)) return "versions and ranges are lists";
  if (versions.length + ranges.length === 0) return "an entry names a version or a range";
  if (!versions.every(plain)) return "a listed version is a plain version";
  return ranges.map(rangeFault).find(Boolean) ?? null;
}

/** `{ day, packages }` of the bytes of a list, `packages` a Map by name. Throws where they are none. */
export function readListForm(bytes) {
  const read = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const refuse = (place, rule) => {
    throw new ListFormError(`${place}: ${rule}`);
  };
  if (!isObject(read) || read.format !== 1) refuse("the list", "it has format 1");
  if (!isDay(read.day)) refuse("the list", "it has a day");
  if (!isObject(read.packages)) refuse("the list", "its packages are an object");
  // A Map: package names are other people's text (__proto__, constructor).
  const packages = new Map(Object.entries(read.packages));
  if (packages.size === 0) refuse("the list", "it names a package");
  let at = 0;
  for (const [name, entries] of packages) {
    at += 1;
    if (!isPackageName(name)) refuse(`package ${at}`, "a name is a valid npm package name");
    if (!Array.isArray(entries) || entries.length === 0) refuse(`package ${at}`, "a name has a list of entries");
    entries.forEach((entry, index) => {
      const fault = entryFault(entry);
      if (fault) refuse(`package ${at}, entry ${index + 1}`, fault);
    });
  }
  return { day: read.day, packages };
}
