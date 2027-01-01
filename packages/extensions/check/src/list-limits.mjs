// The limits of a package's file list, the same for every caller. A list beyond
// them is reported; whether that refuses is the setting of the caller.

export const FILE_LIST_LIMITS = Object.freeze({
  entries: 20_000,
  fileBytes: 64 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
});

// The parts of one path, for the reader that remembers each parent of a path
// (read-tarball.mjs): far more than a package needs.
export const PATH_PARTS_LIMIT = 64;

/** The rules about the limits, by their ids. */
export const FILE_LIST_RULES = Object.freeze(["files.too-many-entries", "files.file-too-large", "files.total-too-large", "files.unsafe-path"]);

export function isPlainPath(path) {
  return typeof path === "string" &&
    !/^[A-Za-z]:/.test(path) &&
    !/[\\\p{Cc}]/u.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** The findings about `entries` (`[{ path, size }]`) against the limits, at most one per rule. */
export function fileListFindings(entries) {
  const findings = [];
  const add = (rule, file, detail) => findings.push({ rule, file, detail });
  if (entries.length > FILE_LIST_LIMITS.entries) {
    add("files.too-many-entries", "package.json", `The package holds ${entries.length} files; the limit is ${FILE_LIST_LIMITS.entries}.`);
  }
  const large = entries.find((entry) => entry.size > FILE_LIST_LIMITS.fileBytes);
  if (large) add("files.file-too-large", large.path, "The file is larger than 64 MiB.");
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  if (total > FILE_LIST_LIMITS.totalBytes) add("files.total-too-large", "package.json", "The files of the package are larger than 128 MiB together.");
  const named = entries.find((entry) => !isPlainPath(entry.path));
  if (named) add("files.unsafe-path", named.path, 'Use a relative path with nonempty parts separated by forward slashes, no "." or ".." parts, no leading drive letter, and no backslashes or control characters.');
  return findings;
}
