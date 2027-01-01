import { isPermitReason, newKeys } from "../../../../../scripts/audit/lib/floor-base-guard.mjs"

/** What the generated map of the pinned extensions says about one of them, as far as this check reads it. */
export type Extension = {
  kind: string
  hasSetupPage?: boolean
  hasSettingsPage?: boolean
  configSchema?: unknown
  accessConfig?: Record<string, unknown> | null
  dependencies?: readonly { packageName: string; requirement: string }[] | null
}
type Reasons = Record<string, string>
export type Exceptions = { "not recorded yet": Reasons; "needs a core page step": Reasons }
export type Pinned = {
  names: string[]
  extensions: Record<string, Extension>
  connectionKeys: Record<string, { connectionKeys?: unknown }>
}

const sorted = <T>(rows: Record<string, T>) => Object.fromEntries(Object.entries(rows).sort(([a], [b]) => a < b ? -1 : 1))
const connectorsOf = ({ names, extensions }: Pinned) => names.filter(name => extensions[name]?.kind === "connector")

/** For each pinned connector its declared access scope, and the pinned extensions that declare they need it. */
export function installedOf(pinned: Pinned) {
  return sorted(Object.fromEntries(connectorsOf(pinned).map(name => [name, {
    "access scope": (pinned.extensions[name].accessConfig?.access as { scope?: unknown } | undefined)?.scope ?? null,
    "needed by": sorted(Object.fromEntries(pinned.names.flatMap(other =>
      (pinned.extensions[other]?.dependencies ?? [])
        .filter(({ packageName }) => packageName === name)
        .map(({ requirement }) => [other, requirement])))),
  }])))
}

/** The page, the form and the connection keys that a connector declares, by name. */
function declaredOf(name: string, { extensions, connectionKeys }: Pinned) {
  const { hasSetupPage, hasSettingsPage, configSchema } = extensions[name]
  const keys = connectionKeys[name]?.connectionKeys
  return [
    ...(hasSetupPage || hasSettingsPage ? ["a page"] : []),
    ...(configSchema ? ["a form"] : []),
    ...(keys && !(Array.isArray(keys) && !keys.length) ? ["a connection key"] : []),
  ]
}

/** One line for each pinned connector that does not stand in exactly one part, and for each entry that is wrong. */
export function coverageProblems(pinned: Pinned, recorded: string[], nothingToSave: Reasons, exceptions: Exceptions) {
  const connectors = connectorsOf(pinned)
  const reasons = { "nothing to save": nothingToSave, ...exceptions }
  const parts = Object.entries({ "connectors": recorded, ...Object.fromEntries(Object.entries(reasons).map(([part, rows]) => [part, Object.keys(rows)])) })
  return [
    ...pinned.names.filter(name => !Object.hasOwn(pinned.extensions, name)).map(name => name + ": pinned, but not in the generated map"),
    ...connectors.flatMap(name => {
      const found = parts.filter(([, names]) => names.includes(name)).map(([part]) => part)
      if (!found.length) return [name + ": neither recorded nor named as an exception"]
      return found.length > 1 ? [name + ": named more than once: " + found.join(", ")] : []
    }),
    ...parts.flatMap(([part, names]) => names.filter(name => !connectors.includes(name)).map(name => `${name}: in "${part}", but no pinned connector`)),
    ...Object.entries(reasons).flatMap(([part, rows]) =>
      Object.entries(rows).filter(([, reason]) => !isPermitReason(reason)).map(([name]) => `${name}: in "${part}" without a reason in a sentence`)),
    ...Object.keys(nothingToSave).filter(name => connectors.includes(name)).flatMap(name =>
      declaredOf(name, pinned).map(what => `${name}: in "nothing to save", but it declares ${what}`)),
  ]
}

const namesOf = (exceptions: Exceptions) => Object.values(exceptions).flatMap(rows => Object.keys(rows))

export function parseExceptions(text: string): Exceptions {
  const { "not recorded yet": notYet, "needs a core page step": corePage, note, ...others } = JSON.parse(text)
  const isPart = (rows: unknown) => typeof rows === "object" && rows !== null && !Array.isArray(rows)
  if (!isPart(notYet) || !isPart(corePage) || typeof note !== "string" || Object.keys(others).length) {
    throw new Error("The exceptions have a note and two parts, and nothing else")
  }
  return { "not recorded yet": notYet, "needs a core page step": corePage }
}

/** The exceptions that the base does not have. An exception may move from one part to the other. */
export const addedExceptions = (base: Exceptions, head: Exceptions): string[] => newKeys(namesOf(base), namesOf(head))
