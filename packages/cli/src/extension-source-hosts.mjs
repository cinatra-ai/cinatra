// Where extension source is fetched from (cinatra#5070).
//
// The two modules that fetch extension source (`prod-extension-acquisition.mjs`
// and `dev-repo-sync.mjs`) name no host. The host is data:
//
//   - the archive host of a locked package: the optional `archiveHost` field of
//     its lock entry (a bare DNS name, with an optional port; never a scheme, a
//     path or user info). A lock entry that carries none gets
//     `DEFAULT_ARCHIVE_HOST`, so a lock written before the field existed reads
//     exactly as it did. The archive is always requested over https at
//     `https://<host>/<owner>/<name>/tar.gz/<sha>`; the tree hash and the pinned
//     commit, not the host, pin the content;
//   - the git hosts the dev sync may clone from: `DEFAULT_GIT_HOSTS` plus the
//     comma-separated names in the environment variable `GIT_HOSTS_ENV`.
//
// This file is the one place the defaults are written down.

export const DEFAULT_ARCHIVE_HOST = "codeload.github.com";
export const DEFAULT_GIT_HOSTS = Object.freeze(["github.com"]);
export const GIT_HOSTS_ENV = "CINATRA_EXTENSION_GIT_HOSTS";

const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?$/;

/** Why a value is not a usable source host, or null. */
export function sourceHostDefect(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 255 || !HOST_RE.test(value)) {
    return "must be a lowercase host name, with an optional port (no scheme, path or user info)";
  }
  return null;
}

/** The archive host of a lock entry: its own `archiveHost`, else the default. */
export function archiveHostOf(entry) {
  if (entry?.archiveHost === undefined) return DEFAULT_ARCHIVE_HOST;
  const defect = sourceHostDefect(entry.archiveHost);
  if (defect) throw new Error(`archiveHost ${defect}`);
  return entry.archiveHost;
}

/** The address of a lock entry's archive at its pinned commit. */
export function archiveUrlFor(entry) {
  return `https://${archiveHostOf(entry)}/${entry.repo}/tar.gz/${entry.resolvedSha}`;
}

/** The hosts the dev sync accepts for a git remote: the defaults and the environment's. */
export function allowedGitHosts(env = process.env) {
  const extra = String(env?.[GIT_HOSTS_ENV] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && sourceHostDefect(s) === null);
  return [...new Set([...DEFAULT_GIT_HOSTS, ...extra])];
}

/** A host as it is written inside a regular expression. */
export function escapedHostPattern(hosts) {
  return hosts.map((h) => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
}
