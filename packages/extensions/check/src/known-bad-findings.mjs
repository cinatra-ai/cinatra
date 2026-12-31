// The findings of the list step of the check service (docker/extension-check/known-bad.mjs):
// their rules, sentences and ways to correct them. The step is of the service, which is given
// a list; the application runs the same common check without one and has no such finding.

export const KNOWN_BAD_RULES = Object.freeze({
  harmful: "packages.known-harmful",
  critical: "packages.known-critical-hole",
  tooMany: "packages.too-many-to-compare",
});

/** How many comparisons the list step makes: a library counts one, and one more for each entry, listed version and bound of its name. */
export const COMPARED_LIMIT = 50000;

export const KNOWN_BAD_FIXES = Object.freeze({
  [KNOWN_BAD_RULES.harmful]: "Remove the named version from the package and from every place that names it, then submit the package again.",
  [KNOWN_BAD_RULES.critical]: "Move to a version of the named library that has no listed critical hole, or remove the library, then submit the package again.",
  [KNOWN_BAD_RULES.tooMany]: "Ship fewer libraries, or leave the lock file out, so that the comparison stays within its limit.",
});

const NAME_LENGTH = 200;
// A name and a version are text of a file: cut, and without control characters.
const shown = (text) => JSON.stringify(text.length > NAME_LENGTH ? `${text.slice(0, NAME_LENGTH)}...` : text).slice(1, -1);

export const knownHarmful = (file, name, version) => ({
  rule: KNOWN_BAD_RULES.harmful,
  severity: "error",
  file,
  detail: `The package contains code that is known to be harmful. Package: ${shown(name)} ${shown(version)}`,
});

export const tooManyToCompare = () => ({
  rule: KNOWN_BAD_RULES.tooMany,
  severity: "error",
  file: "package.json",
  detail: `The check could not finish: the libraries of the package need more than ${COMPARED_LIMIT} comparisons.`,
});

export const knownCriticalHole = (file, name, version) => ({
  rule: KNOWN_BAD_RULES.critical,
  severity: "error",
  file,
  detail: `A library has a known critical security hole. Library: ${shown(name)} ${shown(version)}`,
});
