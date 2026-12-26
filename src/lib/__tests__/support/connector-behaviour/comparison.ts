import { isDeepStrictEqual } from "node:util"

type Row = Record<string, unknown>
export type Recording = {
  note: string
  connectors: Record<string, Row>
  notCoveredYet: Record<string, string>
}
export type Observations = {
  pins: string[]
  devOnly: string[]
  installed: string[]
  connectorNames: string[]
  connectors: Recording["connectors"]
  newExceptions?: string[]
}
type Difference = { connector: string; line: string; before: unknown; after: unknown }

export const addedExceptions = (base: string[], head: string[]) =>
  head.filter(name => !base.includes(name)).sort()

const object = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function compare(recorded: Recording, observed: Observations, update = false): Difference[] {
  const differences: Difference[] = []
  const installed = (name: string) => observed.installed.includes(name)
  const requiredOnly = !update && observed.devOnly.length > 0 && !observed.devOnly.some(installed)
  const names = new Set([
    ...observed.connectorNames, ...Object.keys(recorded.connectors),
    ...Object.keys(recorded.notCoveredYet),
  ])
  for (const connector of [...names].sort()) {
    function add(line: string, before: unknown, after: unknown) {
      differences.push({ connector, line, before, after })
    }
    function visit(line: string, before: unknown, after: unknown) {
      if (requiredOnly && line === "needed by" && Array.isArray(before) && Array.isArray(after)) {
        before = before.filter(installed)
        after = after.filter(installed)
      }
      if (object(before) && object(after)) {
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          visit(line ? line + ": " + key : key, before[key], after[key])
        }
      } else if (!isDeepStrictEqual(before, after)) {
        add(line, before === undefined ? "absent" : before, after === undefined ? "absent" : after)
      }
    }
    const row = recorded.connectors[connector]
    const excepted = Object.hasOwn(recorded.notCoveredYet, connector)
    if (observed.newExceptions?.includes(connector)) add("exception", "none", "new exception")
    if (row && excepted) add("coverage", "one list only", "both recorded and excepted")
    if (!observed.pins.includes(connector)) {
      add("pinned", "yes", "no longer in either lock file")
    } else if (!row && !excepted) {
      add("coverage", "neither recorded nor excepted", "pinned connector")
    } else if (!installed(connector)) {
      if (!(requiredOnly && observed.devOnly.includes(connector))) add("installed", "yes", "no")
    } else if (row && !excepted) {
      visit("", row, observed.connectors[connector])
    }
  }
  return differences
}

export function explain(differences: Difference[]) {
  return [
    ...differences.map(({ connector, line, before, after }) =>
      `${connector} — ${line}\n  before: ${JSON.stringify(before)}\n  after: ${JSON.stringify(after)}`),
    "A change of scripts/audit/connector-behaviour.recorded.json is a change of behaviour and needs a maintainer's approval.",
    "UPDATE_CONNECTOR_BEHAVIOUR=1 corepack pnpm test:root src/lib/__tests__/connector-behaviour.test.ts",
  ].join("\n")
}
