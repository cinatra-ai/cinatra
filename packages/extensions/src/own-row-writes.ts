import { AsyncLocalStorage } from "node:async_hooks";
import type { InstalledExtension } from "./canonical-types";

// WHAT ONE INSTALL ATTEMPT WROTE LAST ON THE ARCHIVED RECORDS IT TOOK OVER.
//
// The install lock holds inside one process. Another process can change the same
// record while an attempt runs, so the attempt may write the record, and undo its own
// work on it, only while the record still carries the attempt's own last write. The
// lifecycle primitive keeps that write here, for every caller inside the attempt: the
// dispatcher, the installer and the kind's handler.

export type OwnRowWrite = Pick<InstalledExtension, "packageName" | "status" | "version" | "source" | "updatedAt">;

const KEY = Symbol.for("cinatra.installed-extension-own-writes");
type OwnWrites = AsyncLocalStorage<Map<string, OwnRowWrite>>;
const shared = globalThis as typeof globalThis & { [KEY]?: OwnWrites };
// Separate copies of this module (one per bundle) share it.
const ownWrites = (): OwnWrites => (shared[KEY] ??= new AsyncLocalStorage());

/** Run one attempt; the record writes made inside it are its own. */
export function withOwnRowWrites<T>(attempt: () => Promise<T>): Promise<T> {
  return ownWrites().getStore() ? attempt() : ownWrites().run(new Map(), attempt);
}

/** The attempt took this record over with this write. */
export function noteRowTakenOver(row: InstalledExtension): void {
  const { packageName, status, version, source, updatedAt } = row;
  ownWrites().getStore()?.set(row.id, { packageName, status, version, source, updatedAt });
}

/**
 * The attempt wrote a record again. Nothing to note unless it took the record over.
 * `wrote` names the content the write set itself: whatever else the row holds by now
 * was not the attempt's doing, and must not pass for it.
 */
export function noteOwnRowWrite(row: InstalledExtension, wrote: Partial<OwnRowWrite>): void {
  const known = lastOwnRowWrite(row.id);
  if (known) ownWrites().getStore()?.set(row.id, { ...known, ...wrote, updatedAt: row.updatedAt });
}

/** The records of the package that this attempt took over. */
export function rowsTakenOver(packageName: string): string[] {
  return [...(ownWrites().getStore() ?? [])].flatMap(([id, own]) => (own.packageName === packageName ? [id] : []));
}

/** This attempt's last write on a record it took over; undefined for any other record. */
export function lastOwnRowWrite(id: string): OwnRowWrite | undefined {
  return ownWrites().getStore()?.get(id);
}
