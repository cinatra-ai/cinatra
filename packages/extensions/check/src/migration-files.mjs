// How a folder of migrations is named and what its files are called: the reading of the
// runner, of the installation and of the extension check. It reads no disk.
//
// Two copies, byte for byte the same: packages/migrations/src/ and
// packages/extensions/check/src/. Neither package may load the other: the runner ships in
// the image without the check, and the check stands alone. A test compares them
// (scripts/extensions/__tests__/manifest-values.test.mjs). Change both.

/** Per-source ledger namespace for core migrations (#115). */
export const CORE_MIGRATION_NAMESPACE = "core__";

/** Fixed prefix every EXTENSION migration namespace carries (#115/#118). */
export const EXT_MIGRATION_NAMESPACE_PREFIX = "ext_";

/**
 * Hard cap for a ledger name (the migration filename without `.mjs`):
 * node-pg-migrate's `pgmigrations.name` column is varchar(255).
 */
export const MIGRATION_NAME_MAX_LENGTH = 255;

/** Package-name segment contract (npm scope / name, kebab-case). */
const NAME_SEGMENT_RE = /^[a-z0-9][a-z0-9-]*$/;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Human label for a namespace in error messages (`core`, `ext_<scope>_<pkg>`). */
export function namespaceLabel(namespace) {
  return namespace === CORE_MIGRATION_NAMESPACE ? "core" : namespace.replace(/__$/, "");
}

/**
 * Full ledger-partition shape: `core__` or `ext_<scope>_<pkg>__`.
 * Fencing is `startsWith`-based, so a TRUNCATED namespace (e.g.
 * `ext_cinatra-ai_note`) would silently match a DIFFERENT package's rows —
 * every public entry point must reject a namespace that is not a complete
 * partition key before any preflight or fence runs.
 */
const NAMESPACE_SHAPE_RE = /^(?:core__|ext_[a-z0-9][a-z0-9-]*_[a-z0-9][a-z0-9-]*__)$/;

/**
 * Assert `namespace` is a complete per-source ledger partition key.
 * @param {string} namespace
 */
export function assertValidNamespace(namespace) {
  if (typeof namespace !== "string" || !NAMESPACE_SHAPE_RE.test(namespace)) {
    throw new Error(
      `[migrations] invalid namespace "${namespace}" — expected the full partition key ` +
        `"core__" or "ext_<scope>_<pkg>__" (lowercase kebab-case segments, trailing double underscore included). ` +
        `A partial namespace must never reach prefix-based fencing.`,
    );
  }
}

/**
 * Derive the per-source ledger namespace for an extension package (#115/#118):
 * `@<scope>/<name>` -> `ext_<scope>_<name>__`. Fail closed on anything else:
 * the namespace must be unambiguous under `startsWith` fencing, so both
 * segments are restricted to `[a-z0-9-]` (no `_`, no `.`/`~`) and a scope is
 * REQUIRED (every first-party extension is `@cinatra-ai/...`-scoped).
 *
 * @param {string} packageName
 * @returns {string} the namespace, including the trailing `__`
 */
export function extensionMigrationNamespace(packageName) {
  const m = /^@([^/]+)\/([^/]+)$/.exec(String(packageName ?? ""));
  if (!m || !NAME_SEGMENT_RE.test(m[1]) || !NAME_SEGMENT_RE.test(m[2])) {
    throw new Error(
      `[migrations] cannot derive a migration namespace for package "${packageName}" — ` +
        `extension migrations require a scoped package name (@scope/name) whose scope and name ` +
        `are lowercase kebab-case ([a-z0-9-], no underscores or dots)`,
    );
  }
  return `${EXT_MIGRATION_NAMESPACE_PREFIX}${m[1]}_${m[2]}__`;
}

/**
 * Filename contract for one namespace: `<namespace>NNNN_short-description.mjs`.
 * @param {string} namespace
 */
export function migrationFileReForNamespace(namespace) {
  return new RegExp(`^${escapeRegExp(namespace)}(\\d{4})_([a-z0-9][a-z0-9-]*)\\.mjs$`);
}

/**
 * The folder that `cinatra.migrationsDir` names, relative to the package: `{ folder }`, or
 * `{ problem }` when it is no path below the package. The path is written with forward slashes
 * on every system.
 */
export function migrationsFolderOf(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { problem: "cinatra.migrationsDir must be a non-empty package-relative path" };
  }
  if (raw.includes("\\")) {
    return { problem: `cinatra.migrationsDir "${raw}" has a backslash; write the path with forward slashes` };
  }
  const folder = raw.replace(/^\.\//, "");
  if (folder.startsWith("/") || folder.split("/").some((seg) => seg === "..")) {
    return { problem: `unsafe migrationsDir "${raw}"` };
  }
  return { folder };
}

/**
 * The migrations of a folder, by the entries in it: `{ name, isFile, isLink }`. Every visible
 * entry must match the filename contract, seqs must be unique, and ledger names must fit the
 * ledger column. Throws at the first entry that does not.
 *
 * @param {{ name: string, isFile: boolean, isLink: boolean }[]} entries
 * @param {{ namespace: string, allowSymlinks?: boolean }} opts
 * @returns {string[]} the matched filenames, sorted
 */
export function migrationFilesOf(entries, { namespace, allowSymlinks = false }) {
  assertValidNamespace(namespace);
  const label = namespaceLabel(namespace);
  const fileRe = migrationFileReForNamespace(namespace);
  const visible = entries
    .filter((e) => !e.name.startsWith("."))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const files = [];
  const seqs = new Set();
  for (const e of visible) {
    if (e.isLink && !allowSymlinks) {
      throw new Error(
        `[${label}-migrations] ${e.name} is a symlink — migration modules must be regular files inside the migrations directory`,
      );
    }
    const name = e.name;
    const m = name.match(fileRe);
    if (!m || (!e.isFile && !e.isLink)) {
      throw new Error(
        `[${label}-migrations] ${name} does not match the ${label} migration filename contract ${namespace}NNNN_short-description.mjs (see migrations/README.md)`,
      );
    }
    if (name.length - ".mjs".length > MIGRATION_NAME_MAX_LENGTH) {
      throw new Error(
        `[${label}-migrations] ${name} exceeds the ledger name limit (${MIGRATION_NAME_MAX_LENGTH} chars without extension)`,
      );
    }
    if (seqs.has(m[1])) {
      throw new Error(`[${label}-migrations] duplicate ${label} migration sequence number ${m[1]} (${name})`);
    }
    seqs.add(m[1]);
    files.push(name);
  }
  return files;
}
