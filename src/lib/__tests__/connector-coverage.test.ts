// Every pinned connector is recorded in scripts/audit/connector-behaviour.recorded.json, stands there under
// "nothing to save" with a reason, or stands in scripts/audit/connector-behaviour.exceptions.json with a reason.
// The exceptions only get fewer. The recorded file also holds, for each pinned connector, its declared access scope
// and the pinned extensions that declare they need it. This test runs no connector: it reads the two lock files and
// the generated map. connector-behaviour.integration.test.ts runs the recorded ones.
// The merge queue also runs this file with only the required extensions present. The generated map then has only those,
// so the two cases that compare every pinned connector with it are left out there; every other run has them.
//
// The cases below with made-up connectors are about this check itself, so they pass without the two files too:
// red-first-pin: takes made-up connectors that each stand in one part
// red-first-pin: says what is wrong with a connector that stands nowhere
// red-first-pin: says what is wrong with a new connector beside the named ones
// red-first-pin: says what is wrong with a connector that is recorded and an exception
// red-first-pin: says what is wrong with a connector in both parts of the exceptions
// red-first-pin: says what is wrong with an exception that is no longer pinned
// red-first-pin: says what is wrong with an exception that is no connector
// red-first-pin: says what is wrong with a recorded connector that is no longer pinned
// red-first-pin: says what is wrong with an empty reason
// red-first-pin: says what is wrong with a reason of one word
// red-first-pin: says what is wrong with a setup page of a connector with nothing to save
// red-first-pin: says what is wrong with a settings page of a connector with nothing to save
// red-first-pin: says what is wrong with a form of a connector with nothing to save
// red-first-pin: says what is wrong with a connection key of a connector with nothing to save
// red-first-pin: says what is wrong with a pinned extension that the generated map does not have
// red-first-pin: reports another access scope
// red-first-pin: reports a scope that is fixed instead of a default
// red-first-pin: reports a scope that is no longer declared
// red-first-pin: reports one more extension that needs it
// red-first-pin: reports one extension fewer that needs it
// red-first-pin: reports a need that became optional
// red-first-pin: reports a connector that is gone
// red-first-pin: reports a new connector
// red-first-pin: reports nothing for a change inside a connector
// red-first-pin: counts a new name as growth, and neither a removed one nor one that changes its part
// red-first-pin: refuses a file of exceptions without its two parts
// red-first-pin: fails against a base with fewer exceptions, and passes against one with the same or more
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, it } from "vitest"
import { makeFloorRepo } from "../../../scripts/audit/__tests__/floor-base-fixture.mjs"
import { compareFloorWithBase, introducesList } from "../../../scripts/audit/lib/floor-base-guard.mjs"
import { requiredOnlyTree } from "../../../scripts/ci/required-only-root-suite.mjs"
import { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS, STATIC_EXTENSION_MANIFEST } from "../generated/extensions.server"
import { compare } from "./support/connector-behaviour/comparison"
import {
  addedExceptions, coverageProblems, installedOf, parseExceptions, type Exceptions, type Pinned,
} from "./support/connector-behaviour/coverage"

const recordedFile = "scripts/audit/connector-behaviour.recorded.json"
const exceptionsFile = "scripts/audit/connector-behaviour.exceptions.json"
const recorded = JSON.parse(readFileSync(recordedFile, "utf8"))
const pinned: Pinned = {
  names: ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"].flatMap(lock =>
    JSON.parse(readFileSync(lock, "utf8")).packages.map((row: { packageName: string }) => row.packageName)),
  extensions: STATIC_EXTENSION_MANIFEST,
  connectionKeys: GENERATED_CONNECTOR_CONNECTION_DECLARATIONS,
}
const inFullTree = it.skipIf(requiredOnlyTree())
const differences = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  compare({ installed: before }, { installed: after }).map(({ line, before, after }) =>
    [line, ...[before, after].map(value => typeof value === "symbol" ? "absent" : value)])

it("has the two files, and connectors to read", () => {
  expect(existsSync(exceptionsFile), exceptionsFile).toBe(true)
  expect(Object.keys(installedOf(pinned)).length).toBeGreaterThan(0)
})

inFullTree("finds each pinned connector recorded, with nothing to save, or named as an exception", () => {
  expect(existsSync(exceptionsFile), exceptionsFile).toBe(true)
  const exceptions = parseExceptions(readFileSync(exceptionsFile, "utf8"))
  expect(coverageProblems(pinned, Object.keys(recorded.connectors), recorded["nothing to save"], exceptions)).toEqual([])
})

inFullTree("finds the declared access scope and the extensions that need it as recorded, for each pinned connector", () => {
  // A difference is a change of behaviour: change "installed" in the recorded file, with a maintainer's approval.
  expect(differences(recorded.installed ?? {}, installedOf(pinned)), `"installed" in ${recordedFile}`).toEqual([])
})

const guard = (repoRoot: string, headFloor: Exceptions, env = process.env) => compareFloorWithBase({
  gate: "connector-coverage", floorPath: exceptionsFile, headFloor, parse: parseExceptions, grown: addedExceptions, repoRoot, env,
})

it("adds no exception that the base does not have", () => {
  expect(existsSync(exceptionsFile), exceptionsFile).toBe(true)
  const result = guard(resolve(), parseExceptions(readFileSync(exceptionsFile, "utf8")))
  // The change that brings this test has neither file on its base.
  const first = result.status === "unreadable" && result.ref !== undefined && introducesList(resolve(), result.ref, {
    list: exceptionsFile, script: "src/lib/__tests__/connector-coverage.test.ts",
  })
  expect(result.ok || first, result.lines.join("\n")).toBe(true)
}, 200_000)

const reason = "This made-up connector stands here for a test."
const sample = () => ({
  pinned: {
    names: ["pen", "ink", "paper", "glue", "agent"],
    extensions: {
      pen: { kind: "connector", hasSetupPage: true, accessConfig: { access: { scope: { default: "admin" } } } },
      ink: { kind: "connector", hasSetupPage: false, hasSettingsPage: false, configSchema: null, accessConfig: { access: { scope: { default: "workspace" } } } },
      paper: { kind: "connector", configSchema: { fields: [] }, dependencies: [{ packageName: "ink", requirement: "required" }] },
      glue: { kind: "connector" },
      agent: { kind: "agent", dependencies: [{ packageName: "ink", requirement: "optional" }, { packageName: "pen", requirement: "required" }] },
    } as Pinned["extensions"],
    connectionKeys: { pen: { connectionKeys: ["pen"] }, ink: { connectionKeys: [] } } as Pinned["connectionKeys"],
  },
  recorded: ["pen"],
  nothingToSave: { ink: reason } as Record<string, string>,
  exceptions: { "not recorded yet": { paper: reason }, "needs a core page step": { glue: reason } } as Exceptions,
})
type Sample = ReturnType<typeof sample>
const problems = (change: (value: Sample) => unknown) => {
  const value = sample()
  change(value)
  return coverageProblems(value.pinned, value.recorded, value.nothingToSave, value.exceptions)
}

it("takes made-up connectors that each stand in one part", () => {
  expect(problems(() => {})).toEqual([])
})

it.each<[string, (value: Sample) => unknown, string[]]>([
  ["a connector that stands nowhere", value => { value.recorded = [] }, ["pen: neither recorded nor named as an exception"]],
  ["a new connector beside the named ones", value => {
    value.pinned.names.push("tape")
    value.pinned.extensions.tape = { kind: "connector" }
  }, ["tape: neither recorded nor named as an exception"]],
  ["a connector that is recorded and an exception", value => { value.exceptions["not recorded yet"].pen = reason },
    ["pen: named more than once: connectors, not recorded yet"]],
  ["a connector in both parts of the exceptions", value => { value.exceptions["not recorded yet"].glue = reason },
    ["glue: named more than once: not recorded yet, needs a core page step"]],
  ["an exception that is no longer pinned", value => { value.pinned.names = value.pinned.names.filter(name => name !== "paper") },
    ['paper: in "not recorded yet", but no pinned connector']],
  ["an exception that is no connector", value => { value.exceptions["needs a core page step"].agent = reason },
    ['agent: in "needs a core page step", but no pinned connector']],
  ["a recorded connector that is no longer pinned", value => { value.recorded.push("tape") }, ['tape: in "connectors", but no pinned connector']],
  ["an empty reason", value => { value.nothingToSave.ink = "" }, ['ink: in "nothing to save" without a reason in a sentence']],
  ["a reason of one word", value => { value.exceptions["not recorded yet"].paper = "Later." }, ['paper: in "not recorded yet" without a reason in a sentence']],
  ["a setup page of a connector with nothing to save", value => { value.pinned.extensions.ink.hasSetupPage = true },
    ['ink: in "nothing to save", but it declares a page']],
  ["a settings page of a connector with nothing to save", value => { value.pinned.extensions.ink.hasSettingsPage = true },
    ['ink: in "nothing to save", but it declares a page']],
  ["a form of a connector with nothing to save", value => { value.pinned.extensions.ink.configSchema = {} },
    ['ink: in "nothing to save", but it declares a form']],
  ["a connection key of a connector with nothing to save", value => { value.pinned.connectionKeys.ink = { connectionKeys: ["ink"] } },
    ['ink: in "nothing to save", but it declares a connection key']],
  ["a pinned extension that the generated map does not have", value => { value.pinned.names.push("tape") }, ["tape: pinned, but not in the generated map"]],
])("says what is wrong with %s", (_, change, expected) => {
  expect(problems(change)).toEqual(expected)
})

it.each<[string, (extensions: Pinned["extensions"], value: Pinned) => unknown, unknown[]]>([
  ["reports another access scope", ({ ink }) => { ink.accessConfig = { access: { scope: { default: "user" } } } },
    [["ink: access scope: default", "workspace", "user"]]],
  ["reports a scope that is fixed instead of a default", ({ ink }) => { ink.accessConfig = { access: { scope: { only: "workspace" } } } },
    [["ink: access scope: default", "workspace", "absent"], ["ink: access scope: only", "absent", "workspace"]]],
  ["reports a scope that is no longer declared", ({ ink }) => { ink.accessConfig = null }, [["ink: access scope", { default: "workspace" }, null]]],
  ["reports one more extension that needs it", ({ glue }) => { glue.dependencies = [{ packageName: "ink", requirement: "required" }] },
    [["ink: needed by: glue", "absent", "required"]]],
  ["reports one extension fewer that needs it", ({ paper }) => { paper.dependencies = [] }, [["ink: needed by: paper", "required", "absent"]]],
  ["reports a need that became optional", ({ paper }) => { paper.dependencies = [{ packageName: "ink", requirement: "optional" }] },
    [["ink: needed by: paper", "required", "optional"]]],
  ["reports a connector that is gone", (_, value) => { value.names = value.names.filter(name => name !== "glue") },
    [["glue", { "access scope": null, "needed by": {} }, "absent"]]],
  ["reports a new connector", (extensions, value) => {
    extensions.tape = { kind: "connector" }
    value.names.push("tape")
  }, [["tape", "absent", { "access scope": null, "needed by": {} }]]],
  ["reports nothing for a change inside a connector", ({ ink }, value) => {
    Object.assign(ink, { version: "0.2.0", displayName: "Blue ink" })
    value.names.reverse()
  }, []],
])("%s", (_, change, expected) => {
  const { pinned: after } = sample()
  change(after.extensions, after)
  expect(differences(installedOf(sample().pinned), installedOf(after))).toEqual(expected)
})

it("counts a new name as growth, and neither a removed one nor one that changes its part", () => {
  const base = sample().exceptions
  const parts = (notYet: string[], corePage: string[]): Exceptions => ({
    "not recorded yet": Object.fromEntries(notYet.map(name => [name, reason])),
    "needs a core page step": Object.fromEntries(corePage.map(name => [name, reason])),
  })
  expect(addedExceptions(base, parts(["paper", "tape"], ["glue"]))).toEqual(["tape"])
  expect(addedExceptions(base, parts(["paper"], ["glue", "pen"]))).toEqual(["pen"])
  expect(addedExceptions(base, parts([], ["glue"]))).toEqual([])
  expect(addedExceptions(base, parts(["glue"], ["paper"]))).toEqual([])
})

it("refuses a file of exceptions without its two parts", () => {
  const whole = { note: "A note.", "not recorded yet": {}, "needs a core page step": {} }
  expect(parseExceptions(JSON.stringify(whole))).toEqual({ "not recorded yet": {}, "needs a core page step": {} })
  for (const change of [{ "not recorded yet": undefined }, { "needs a core page step": [] }, { "not recorded yet": null }, { note: undefined }, { "for later": {} }]) {
    expect(() => parseExceptions(JSON.stringify({ ...whole, ...change }))).toThrow("two parts")
  }
})

it("fails against a base with fewer exceptions, and passes against one with the same or more", () => {
  const text = (...names: string[]) => JSON.stringify({
    note: "A note.", "not recorded yet": Object.fromEntries(names.map(name => [name, reason])), "needs a core page step": {},
  })
  const { root, cleanup } = makeFloorRepo({ base: { [exceptionsFile]: text("ink", "pen") }, head: {} })
  try {
    const against = (...names: string[]) => guard(root, parseExceptions(text(...names)), {
      ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main",
    })
    expect(against("ink", "pen", "tape")).toMatchObject({ status: "grew", ok: false, growth: ["tape"] })
    expect(against("ink", "pen")).toMatchObject({ status: "held", ok: true })
    expect(against("ink")).toMatchObject({ status: "held", ok: true })
  } finally {
    cleanup()
  }
})
