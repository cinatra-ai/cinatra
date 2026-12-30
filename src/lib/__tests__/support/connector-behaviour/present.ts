import type { Rows } from "./comparison"

/** The listed connectors that a run observes: all, or with only the required extensions present those that the required lock names. */
export function observedOf(listed: string[], required: string[], requiredOnly: boolean) {
  const observed = requiredOnly ? listed.filter(name => required.includes(name)) : listed
  if (!observed.length) throw new Error("No listed connector is present in this run")
  return observed
}

type Recorded = { requests?: { method: string; address: string }[]; database?: { table: string; row?: Record<string, unknown> }[] }
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/** The runs of one recorded connector, at any depth: a run has its requests beside its database changes. */
const runsOf = (value: unknown): Recorded[] => !isObject(value) ? []
  : Array.isArray(value.requests) && Array.isArray(value.database) ? [value as Recorded] : Object.values(value).flatMap(runsOf)

/**
 * The unused entries that no listed connector explains which this run leaves out. An answer is explained by a recorded
 * request to its address, an entry for a column by a recorded row with a value in this column. A connector that is
 * recorded and no longer listed explains nothing, so with all listed ones observed that is every unused entry.
 */
export function unexplained(unused: string[], recorded: Rows, listed: string[], observed: string[]) {
  const leftOut = listed.filter(name => !observed.includes(name))
  const explained = new Set(leftOut.map(name => recorded[name]).flatMap(runsOf).flatMap(({ requests, database }) => [
    ...requests!.map(({ method, address }) => method + " " + address.split("?")[0]),
    ...database!.flatMap(({ table, row }) => Object.entries(row ?? {}).filter(([, value]) => value !== null).map(([column]) => table + "." + column)),
  ]))
  // The part of an entry before ": " or " of " is its column.
  return unused.filter(entry => !explained.has(entry) && !explained.has(entry.split(/: | of /)[0]))
}
