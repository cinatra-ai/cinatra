import { isDeepStrictEqual } from "node:util"

type Row = Record<string, unknown>
export type Rows = Record<string, Row>
type Difference = { connector: string; line: string; before: unknown; after: unknown }

const object = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value)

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
      if (object(before) && object(after)) {
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
          visit(line ? line + ": " + key : key, before[key], after[key])
        }
      } else if (!isDeepStrictEqual(before, after)) {
        differences.push({
          connector, line,
          before: before === undefined ? "absent" : before,
          after: after === undefined ? "absent" : after,
        })
      }
    }
    visit("", row, observed[connector])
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
