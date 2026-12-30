import { AsyncLocalStorage } from "node:async_hooks";
import type { InstalledExtension } from "./canonical-types";

// WHAT ONE INSTALL ATTEMPT WROTE LAST ON THE ARCHIVED RECORDS IT TOOK OVER.
//
// The install lock holds inside one process. Another process can change the same
// record while an attempt runs, so the attempt may write the record, and undo its own
// work on it, only while the record still carries the attempt's own last write. The
// lifecycle primitive keeps that write here, for every caller inside the attempt: the
// dispatcher, the installer and the kind's handler.

/** What an install writes over, as the database holds it: the driver reads a stored JSON
 *  `null` and an empty column as the same value. */
export type StoredContent = Record<
  "source" | "accessDeclaration" | "widgetAuthTokenKeys" | "connectorConnectionDeclaration",
  string | null
>;

export type OwnRowWrite = Pick<InstalledExtension, "status" | "version" | "source" | "updatedAt"> & {
  /** The content before the attempt took the record over. */
  before: StoredContent;
};

const KEY = Symbol.for("cinatra.installed-extension-own-writes");
type OwnWrites = AsyncLocalStorage<{
  rows: Map<string, OwnRowWrite>;
  /** By package: the ids of its records when the attempt began to take them over. */
  records: Map<string, Set<string>>;
}>;
const shared = globalThis as typeof globalThis & { [KEY]?: OwnWrites };
// Separate copies of this module (one per bundle) share it.
const ownWrites = (): OwnWrites => (shared[KEY] ??= new AsyncLocalStorage());

/** Run one attempt; the record writes made inside it are its own. */
export function withOwnRowWrites<T>(attempt: () => Promise<T>): Promise<T> {
  return ownWrites().getStore() ? attempt() : ownWrites().run({ rows: new Map(), records: new Map() }, attempt);
}

/** The attempt takes archived records of the package over; these are all it may write. */
export function noteRecordsOfAttempt(packageName: string, ids: string[]): void {
  ownWrites().getStore()?.records.set(packageName, new Set(ids));
}

/** Another operation made this record of the package after the attempt took one over. */
export function isInstalledAnew(row: Pick<InstalledExtension, "id" | "packageName">): boolean {
  return ownWrites().getStore()?.records.get(row.packageName)?.has(row.id) === false;
}

/** The attempt took this record over with this write. */
export function noteRowTakenOver(row: InstalledExtension, before: StoredContent): void {
  const { status, version, source, updatedAt } = row;
  ownWrites().getStore()?.rows.set(row.id, { status, version, source, updatedAt, before });
}

/**
 * The attempt wrote a record again. Nothing to note unless it took the record over.
 * `wrote` names the content the write set itself: whatever else the row holds by now
 * was not the attempt's doing, and must not pass for it.
 */
export function noteOwnRowWrite(row: InstalledExtension, wrote: Partial<OwnRowWrite>): void {
  const known = lastOwnRowWrite(row.id);
  if (known) ownWrites().getStore()?.rows.set(row.id, { ...known, ...wrote, updatedAt: row.updatedAt });
}

/** This attempt's last write on a record it took over; undefined for any other record. */
export function lastOwnRowWrite(id: string): OwnRowWrite | undefined {
  return ownWrites().getStore()?.rows.get(id);
}
