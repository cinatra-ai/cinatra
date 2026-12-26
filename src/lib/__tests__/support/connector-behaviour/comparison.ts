import { isDeepStrictEqual } from "node:util"

type Row = Record<string, unknown>
export type Rows = Record<string, Row>
export const absent = Symbol("absent")
const print = (value: unknown) => value === absent ? "absent" : JSON.stringify(value)
type Difference = { connector: string; line: string; before: unknown; after: unknown }

const object = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const entry = (row: Row, key: string) => Object.hasOwn(row, key) ? row[key] : absent

export function compare(recorded: Rows, observed: Rows, requiredOnly?: Set<string>): Difference[] {
  const differences: Difference[] = []
  for (const [connector, row] of Object.entries(recorded)) {
    if (!Object.hasOwn(observed, connector)) {
      if (!requiredOnly || requiredOnly.has(connector)) {
        differences.push({ connector, line: "installed", before: "yes", after: "no" })
      }
      continue
    }
    function visit(line: string, before: unknown, after: unknown) {
      if (Array.isArray(before) && Array.isArray(after)) {
        for (let i = 0; i < Math.max(before.length, after.length); i++) {
          visit(line + ": " + (i + 1), i < before.length ? before[i] : absent, i < after.length ? after[i] : absent)
        }
      } else if (object(before) && object(after)) {
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          visit(line ? line + ": " + key : key, entry(before, key), entry(after, key))
        }
      } else if (!isDeepStrictEqual(before, after)) {
        differences.push({ connector, line, before, after })
      }
    }
    visit("", row, observed[connector])
  }
  return differences
}

export function explain(differences: Difference[]) {
  return [
    ...differences.map(({ connector, line, before, after }) =>
      `${connector} — ${line}\n  before: ${print(before)}\n  after: ${print(after)}`),
    "A change of scripts/audit/connector-behaviour.recorded.json is a change of behaviour and needs a maintainer's approval.",
    "UPDATE_CONNECTOR_BEHAVIOUR=1 corepack pnpm test:root src/lib/__tests__/connector-behaviour.test.ts",
  ].join("\n")
}
