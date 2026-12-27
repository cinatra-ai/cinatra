// red-first-expect: capability-lookup-gate
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { declarations, lookups, runCheck } from "../capability-lookup-gate.mjs";
import { envWithoutBase, fixtureGit, makeFloorRepo, PULL_REQUEST_RUN } from "./floor-base-fixture.mjs";

const sdk = `
  export const SAMPLE_CAPABILITY_ID = "sample-id";
  export const SAMPLE_CAPABILITIES = { item: "item-id" } as const;
  export const SAMPLE_CAPABILITY_VERSION = 1;
`;
const constants = declarations([["sdk.ts", sdk]]);

describe("SDK constants", () => {
  it("reads scalar and object ids and leaves out versions and feature keys", () => {
    expect([...declarations([["sdk.ts", sdk + 'const LLM_CAPABILITIES = ["feature"] as const;']])]).toEqual([
      ["SAMPLE_CAPABILITY_ID", "sample-id"], ["SAMPLE_CAPABILITIES.item", "item-id"],
    ]);
  });

  it.each(["compute()", "{ ...other }", "{ id: other }", '["other"]'])("names an unreadable declaration %s", (value) => {
    expect(() => declarations([["sdk.ts", sdk + `const NEW_CAPABILITY = ${value};`]])).toThrow("NEW_CAPABILITY");
  });
});

describe("mentions in code", () => {
  const imports = 'import { SAMPLE_CAPABILITY_ID as id, SAMPLE_CAPABILITIES as group } from "@cinatra-ai/sdk-extensions";';
  const mentions = (code) => [...lookups(ts.createSourceFile("example.ts", imports + code, ts.ScriptTarget.Latest, true), constants)];

  // One test for each row of the table in capability-lookup-gate.md.
  it.each([
    ["the id as a text", 'local("sample-id")', "sample-id"],
    ["the constant by its name", "const x = SAMPLE_CAPABILITY_ID", "sample-id"],
    ["the constant under a named import alias", "local(id)", "sample-id"],
    ["GROUP.member", "local(SAMPLE_CAPABILITIES.item)", "item-id"],
    ["a text in brackets", 'local(SAMPLE_CAPABILITIES["item" as const]); local(SAMPLE_CAPABILITIES[("item")]!)', "item-id"],
    ["a member of an aliased group", "const svc = group; local(svc.item); local(group.item)", "item-id"],
    ["a member through a namespace", 'local(sdk.SAMPLE_CAPABILITIES.item); local(sdk["SAMPLE_CAPABILITIES"]["item"])', "item-id"],
    ["in a list or a comparison", "const all = [SAMPLE_CAPABILITY_ID]; other === id", "sample-id"],
    ["inside an object passed to a register call", "objectTypeRegistry.register({ capability: id })", "sample-id"],
    ["another argument of a registration", 'ctx.registerProvider("other", { value: id })', "sample-id"],
  ])("counts %s", (_, code, expected) => expect(mentions(code)).toEqual([expected]));

  it.each([
    ["the id argument of a registration with a dot", 'ctx.capabilities.registerProvider("sample-id", {})'],
    ["the id argument of a registration with a text in brackets", 'ctx.capabilities["registerProvider"](SAMPLE_CAPABILITY_ID, {})'],
    ["the id argument of a registration by its bare name", "registerCapabilityProvider(id, {})"],
    ["the id argument of an aliased registration", 'import { registerProvider as publish } from "./registry"; publish(id, {})'],
    ["the id argument of the bare register helper", "const svc = group; register(svc.item, {})"],
    ["a module named by import or export from", 'import "sample-id"; export * from "item-id"; export { a } from "sample-id"'],
    ["a module named by import() or require()", 'await import("sample-id"); require("item-id"); import x = require("sample-id")'],
    ["a declared module", 'declare module "sample-id" {}'],
    ["an export name", "export { id, SAMPLE_CAPABILITY_ID }"],
    ["a default export", "export default SAMPLE_CAPABILITY_ID"],
    ["an export assignment", "export = id"],
    ["a type position", 'type Choice = "sample-id" | typeof group.item; const v: typeof id = other as "item-id"'],
    ["a comment", '// "item-id" SAMPLE_CAPABILITY_ID'],
    ["a longer text", 'local("prefix-sample-id")'],
  ])("does not count %s", (_, code) => expect(mentions(code)).toEqual([]));
});

const LIST = "scripts/audit/capability-lookup-gate.recorded.json";
const GATE = "scripts/audit/capability-lookup-gate.mjs";
const PACK = "@example/pack";
const entry = { id: "sample-id", issue: "cinatra#1" };
const list = (entries = [], stage = 1) => ({ stage, entries });
const lookup = 'read("sample-id")';

function check({ base = { [LIST]: list([entry]) }, head = list(), core = "", pack = "", missing, dev = false, extra = {} } = {}) {
  const extension = makeFloorRepo({
    base: { "src/a.ts": "// λ", "src/index.ts": pack, "src/index.spec.ts": lookup, "fixtures/a.ts": lookup },
    head: { "src/index.ts": pack ? "" : lookup },
  });
  try {
    const pin = { packageName: PACK, resolvedSha: fixtureGit(extension.root, ["rev-parse", "origin/main"]).trim() };
    const repo = makeFloorRepo({
      base,
      head: {
        [LIST]: head, [GATE]: "",
        "package.json": { cinatra: { devExtensions: { [PACK]: {} } } },
        "cinatra-required-extensions.lock.json": { packages: dev ? [] : [pin] },
        "cinatra-dev-extensions.lock.json": { packages: dev ? [pin] : [] },
        "packages/sdk-extensions/src/ids.ts": sdk + lookup,
        "packages/example/index.ts": 'read("item-id")',
        "src/index.ts": core,
        ...extra,
      },
    });
    try {
      if (!missing) {
        mkdirSync(join(repo.root, "extensions/example"), { recursive: true });
        renameSync(extension.root, join(repo.root, "extensions/example/pack"));
      }
      return runCheck({ repoRoot: repo.root, env: PULL_REQUEST_RUN });
    } finally {
      repo.cleanup();
    }
  } finally {
    extension.cleanup();
  }
}

function refuses(options, reason) {
  const result = check(options);
  expect(result.ok).toBe(false);
  expect(result.lines.join("\n")).toContain(reason);
}

describe("pinned code and recorded ids", () => {
  it.each([true, false])("reads the pinned commit for a pack (development only = %s)", (dev) => {
    expect(check({ dev, pack: lookup }).ok).toBe(true);
    refuses({ dev, extra: {
      "src/index.test.ts": lookup, "src/__tests__/a.ts": lookup, "src/test-support/a.ts": lookup,
      "src/mocks/a.ts": lookup, "packages/example/__fixtures__/a.ts": lookup,
    } }, "No lookup for sample-id");
  });

  it("reads core's generated folders and leaves out the design fixtures", () => {
    expect(check({ extra: { "src/lib/generated/map.ts": lookup } }).ok).toBe(true);
    expect(check({ extra: { "src/lib/authz/__generated__/map.ts": lookup } }).ok).toBe(true);
    refuses({ extra: { "src/app/design-fixtures/seed.ts": lookup } }, "No lookup for sample-id");
  });

  it("requires a checkout for a required pin", () => {
    refuses({ missing: true, core: lookup }, PACK);
  });

  it("names unread development packs and defers absence, while retaining positive evidence", () => {
    for (const head of [list(), list([entry])]) {
      const result = check({ dev: true, missing: true, head });
      expect(result.ok, result.lines.join("\n")).toBe(true);
      expect(result.notRead).toEqual([PACK]);
      expect(result.lines.join("\n")).toContain(PACK);
    }
    refuses({ dev: true, missing: true, head: list([entry]), core: lookup }, "lookup found");
  });

  it("keeps an unused entry until the id leaves the SDK or gains a lookup", () => {
    const head = list([entry]);
    expect(check({ head }).ok).toBe(true);
    refuses({ head, pack: lookup }, "lookup found");
    refuses({ head, extra: { "packages/sdk-extensions/src/ids.ts": sdk.replace("sample-id", "replacement") } }, "absent from SDK");
    expect(check({ core: lookup }).ok).toBe(true);
  });

  it("requires unique ids and numeric issue references", () => {
    refuses({ head: list([entry, entry]) }, "duplicate");
    refuses({ head: list([{ ...entry, issue: "cinatra#TBD" }]) }, "cinatra#<digits>");
  });

  it("admits introduction only when both files are absent", () => {
    expect(check({ base: { "other.ts": "" }, head: list([entry]) }).ok).toBe(true);
    refuses({ base: { [GATE]: "" }, head: list([entry]) }, LIST);
  });

  it("compares only equal stages and refuses later bases", () => {
    const head = list([entry]);
    expect(check({ base: { [LIST]: list([], 0) }, head }).ok).toBe(true);
    refuses({ base: { [LIST]: list() }, head }, entry.id);
    refuses({ base: { [LIST]: list([], 2) }, head }, "stage");
    refuses({ head: list([], 2) }, "stage");
  });
});

it("holds the recorded list on the repository tree", () => {
  const requiredOnly = requiredOnlyTree();
  const result = runCheck({ env: requiredOnly ? envWithoutBase() : process.env });
  const report = result.lines.join("\n");
  expect(result.ok, report).toBe(true);
  if (!requiredOnly) expect(result.notRead, report).toEqual([]);
}, 120_000);
