// The form of `cinatra.declaredTables` (cinatra#7704): a copy of the reading that the installation
// runs, `parseDeclaredTables` of packages/sdk-extensions/src/manifest.ts, whose package the check
// cannot load. src/lib/__tests__/extension-installation-refusals-7704.test.ts holds the two in
// agreement on what they refuse; do not change one without the other. Whether the names fit the
// packages that an instance has already installed is not read.

const LOCAL_NAME = /^[a-z][a-z0-9_]*$/;
const NAME_BYTES = 63;
const TYPES = Object.freeze(["text", "uuid", "boolean", "integer", "bigint", "numeric", "jsonb", "timestamptz"]);
const DEFAULTS = Object.freeze(["now()", "gen_random_uuid()", "false", "true"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const bytes = (text) => new TextEncoder().encode(text).length;
/** A value as a sentence quotes it, cut after 80 signs. */
const quoted = (value) => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 80 ? `${text.slice(0, 80)}...` : text;
};
const nameForm = `must match ${LOCAL_NAME.source}`;

/** The start of the names that the host derives for a package, or null for a name with no scope. */
function prefixOf(packageName) {
  const parts = /^@([^/]+)\/([^/]+)$/.exec(packageName);
  if (!parts) return null;
  const segment = (text) => text.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return `ext_${segment(parts[1])}_${segment(parts[2])}_`;
}

function columnProblem(column, table) {
  if (!isObject(column)) return `${table}: each column must be an object`;
  const { name, type } = column;
  if (typeof name !== "string" || !LOCAL_NAME.test(name)) return `${table}: the column name ${quoted(name)} ${nameForm}`;
  if (bytes(name) > NAME_BYTES) return `${table}: the column name ${quoted(name)} is longer than ${NAME_BYTES} bytes`;
  if (!TYPES.includes(type)) return `${table}: the type of column ${quoted(name)} is ${quoted(type)}, and a column has one of ${TYPES.join(", ")}`;
  const given = column.default;
  if (given !== undefined && given !== null && !DEFAULTS.includes(given)) {
    return `${table}: the default of column ${quoted(name)} is ${quoted(given)}, and a default is one of ${DEFAULTS.join(", ")}`;
  }
  return null;
}

/** The columns that the host writes itself: each a column of its own, of type text and not null. */
function boundColumnProblem(entry, columns, table) {
  const organization = entry.organizationColumn;
  const bound = (name) => columns.get(name)?.type === "text" && columns.get(name)?.notNull === true;
  if (typeof organization !== "string" || !columns.has(organization)) return `${table}: organizationColumn ${quoted(organization)} must name one of the columns of the table`;
  if (!bound(organization)) return `${table}: the organisation column ${quoted(organization)} must have the type "text" and "notNull": true`;
  const taken = new Set([organization]);
  for (const field of ["runColumn", "scopeKindColumn", "scopeIdColumn"]) {
    const name = entry[field];
    if (name === undefined || name === null) continue;
    if (typeof name !== "string" || !columns.has(name)) return `${table}: ${field} ${quoted(name)} must name one of the columns of the table`;
    if (taken.has(name)) return `${table}: ${field} ${quoted(name)} names a column that the host writes another value into`;
    if (!bound(name)) return `${table}: the column ${quoted(name)} of ${field} must have the type "text" and "notNull": true`;
    taken.add(name);
  }
  const named = (field) => entry[field] !== undefined && entry[field] !== null;
  return named("scopeKindColumn") === named("scopeIdColumn") ? null : `${table}: scopeKindColumn and scopeIdColumn are declared together or not at all`;
}

function indexProblem(index, columns, table) {
  if (!isObject(index)) return `${table}: each index must be an object`;
  const { name } = index;
  if (typeof name !== "string" || !LOCAL_NAME.test(name)) return `${table}: the index name ${quoted(name)} ${nameForm}`;
  if (!Array.isArray(index.columns) || index.columns.length === 0) return `${table}: the index ${quoted(name)} must name at least one column`;
  const unknown = index.columns.find((column) => !columns.has(column));
  return unknown === undefined ? null : `${table}: the index ${quoted(name)} names ${quoted(unknown)}, which the table does not declare`;
}

/** The first reason for which the installation refuses the declaration of a package, or null. */
export function declaredTablesProblem(raw, packageName) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return "cinatra.declaredTables must be a list";
  const prefix = typeof packageName === "string" ? prefixOf(packageName) : null;
  if (prefix === null) return "a package with tables needs a name of the form @scope/name";
  const tooLong = (name) => bytes(name) > NAME_BYTES;
  if (tooLong(prefix.slice(0, -1))) return `the name of the package is too long for the database role that the host derives from it, which has at most ${NAME_BYTES} bytes`;

  const tables = new Set();
  const indexes = new Set();
  for (const entry of raw) {
    if (!isObject(entry)) return "each declared table must be an object";
    const { name } = entry;
    if (typeof name !== "string" || !LOCAL_NAME.test(name)) return `the table name ${quoted(name)} ${nameForm}`;
    if (tables.has(name)) return `the table ${quoted(name)} is declared twice`;
    tables.add(name);
    const table = `the table ${quoted(name)}`;
    if (!Array.isArray(entry.columns) || entry.columns.length === 0) return `${table} must declare at least one column`;
    const columns = new Map();
    for (const column of entry.columns) {
      const problem = columnProblem(column, table);
      if (problem) return problem;
      if (columns.has(column.name)) return `${table}: the column ${quoted(column.name)} is declared twice`;
      columns.set(column.name, column);
    }
    const bound = boundColumnProblem(entry, columns, table);
    if (bound) return bound;
    const listed = entry.indexes ?? [];
    if (!Array.isArray(listed)) return `${table}: indexes must be a list`;
    for (const index of listed) {
      const problem = indexProblem(index, columns, table);
      if (problem) return problem;
      if (indexes.has(index.name)) return `the index ${quoted(index.name)} is declared twice`;
      indexes.add(index.name);
    }
    const long = [name, ...listed.map((index) => index.name)].find((local) => tooLong(`${prefix}${local}`));
    if (long !== undefined) return `${table}: the name ${quoted(long)} is too long behind the prefix of the package; together they have at most ${NAME_BYTES} bytes`;
  }
  return null;
}
