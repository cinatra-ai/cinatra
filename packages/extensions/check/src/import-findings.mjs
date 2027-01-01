// The findings of the import step of the check service (docker/extension-check/imports.mjs):
// their rules, sentences and ways to correct them. The step itself writes files and starts
// a process, which this package does not.

export const IMPORT_STEP_RULES = Object.freeze({
  library: "imports.library-not-in-package",
  file: "imports.file-not-in-package",
  tooManyFiles: "imports.too-many-files",
});

export const IMPORT_STEP_FIXES = Object.freeze({
  [IMPORT_STEP_RULES.library]: "Build the library into the start file or ship it in node_modules of the package, and import only what its exports offer.",
  [IMPORT_STEP_RULES.file]: "Ship the named file in the package, or correct the name in the import.",
  [IMPORT_STEP_RULES.tooManyFiles]: "Build the start file into one file, for example ./register.mjs, so that it reaches at most 2,000 files of the package.",
});

/** How many files of a package the step follows from the start file, that one included. */
export const FOLLOWED_FILES_LIMIT = 2000;

const NAME_LENGTH = 200;
// A name is text of a file: cut, and without control characters.
const named = (name) => JSON.stringify(name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH)}...` : name).slice(1, -1);

export const libraryNotInPackage = (file, line, name) => ({
  rule: IMPORT_STEP_RULES.library,
  severity: "error",
  file,
  line,
  detail: `A library that the extension needs is not in the package. Library: ${named(name)}`,
});

export const fileNotInPackage = (file, line, name) => ({
  rule: IMPORT_STEP_RULES.file,
  severity: "error",
  file,
  line,
  detail: `A file named in the package is missing. File: ${named(name)}`,
});

export const tooManyFiles = (file) => ({
  rule: IMPORT_STEP_RULES.tooManyFiles,
  severity: "error",
  file,
  detail: `The check could not finish: the start file reaches more than ${FOLLOWED_FILES_LIMIT} files of the package.`,
});
