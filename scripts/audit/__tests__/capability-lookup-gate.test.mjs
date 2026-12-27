// red-first-expect: capability-lookup-gate
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { requiredOnlyTree } from "../../ci/required-only-root-suite.mjs";
import { declarations, lookupNames, lookups, runCheck } from "../capability-lookup-gate.mjs";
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

const registry = "function resolveOther() {}\nexport function resolveCapabilityProviders() {}\nexport function registerCapabilityProvider() {}";
const port = `export type HostCapabilitiesPort = {
  registerProvider(id: string): void;
  resolveProviders(id: string): unknown[];
  resolveChosenProvider?(id: string): unknown;
};`;

describe("the names of the lookups", () => {
  it("reads them from the registry and the port", () => {
    expect([...lookupNames(registry, port)]).toEqual(["resolveCapabilityProviders", "resolveProviders", "resolveChosenProvider"]);
  });

  it.each([
    ["an arrow function", "(capability) => []"],
    ["a function expression", "function (capability) { return []; }"],
  ])("reads an exported constant of the registry that holds %s", (_, value) => {
    expect([...lookupNames(`export const resolveOther = ${value};`, port)][0]).toBe("resolveOther");
    expect(() => lookupNames(`const resolveOther = ${value};`, port)).toThrow("No lookup");
    expect(() => lookupNames("export const resolveOther = 1;", port)).toThrow("No lookup");
  });

  it.each([["the registry", "export const x = 1;", port], ["the port", registry, "export type Other = {};"]])(
    "fails when %s declares none", (_, first, second) => {
      expect(() => lookupNames(first, second)).toThrow("No lookup");
    });
});

describe("what counts as a lookup", () => {
  const names = lookupNames(registry, port);
  const imports = 'import { SAMPLE_CAPABILITY_ID, SAMPLE_CAPABILITY_ID as id, SAMPLE_CAPABILITIES, SAMPLE_CAPABILITIES as group } from "@cinatra-ai/sdk-extensions";\n' +
    'import * as sdk from "@cinatra-ai/sdk-extensions";\n' +
    'import { registerCapabilityProvider, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";\n';
  const found = (code, head = imports) => [...lookups(ts.createSourceFile("example.ts", head + code, ts.ScriptTarget.Latest, true), constants, names,
    new Map([["hostService", 2]]))];
  const get = "ctx.capabilities.resolveProviders";

  // One test for each row of the table in capability-lookup-gate.md. Here the second version is a near miss that must not count.
  it.each([
    ["a text in a lookup called with a dot", `${get}("sample-id")`, 'ctx.capabilities.registerProvider("sample-id")'],
    ["a lookup member named by a text in brackets", 'ctx.capabilities["resolveProviders"]("sample-id")', 'ctx.capabilities[resolveProviders]("sample-id")'],
    ["the lookup of the chosen provider", 'ctx.capabilities.resolveChosenProvider?.("sample-id")', 'ctx.capabilities.chosenProvider?.("sample-id")'],
    ["an imported lookup function called by its name", 'import { resolveCapabilityProviders } from "./registry"; resolveCapabilityProviders("sample-id")',
      'function resolveCapabilityProviders() {} resolveCapabilityProviders("sample-id")', "sample-id", ""],
    ["the imported constant", `const copy = SAMPLE_CAPABILITY_ID; ${get}(SAMPLE_CAPABILITY_ID)`, `const copy = SAMPLE_CAPABILITY_ID; ${get}(copy)`],
    ["the imported constant under an alias", `const copy = id; ${get}(id)`, `const copy = id; ${get}(copy)`],
    ["GROUP.member", `const { item } = group; ${get}(group.item)`, `const { item } = group; ${get}(item)`, "item-id"],
    ['GROUP["member"]', `${get}(SAMPLE_CAPABILITIES["item"])`, `${get}(SAMPLE_CAPABILITIES[item])`, "item-id"],
    ["a namespace import", `${get}(sdk.SAMPLE_CAPABILITIES.item)`, `${get}(other.SAMPLE_CAPABILITIES.item)`, "item-id"],
    ["a type assertion on the argument", `${get}(SAMPLE_CAPABILITY_ID as string)`, `${get}(String(SAMPLE_CAPABILITY_ID) as string)`],
    ["`satisfies` on the argument", `${get}(SAMPLE_CAPABILITY_ID satisfies string)`, `${get}(String(SAMPLE_CAPABILITY_ID) satisfies string)`],
    ["parentheses around the argument", `${get}((SAMPLE_CAPABILITY_ID))`, `${get}((other, SAMPLE_CAPABILITY_ID))`],
    ["a call of a recorded wrapper", "hostService(ctx, id)", "otherService(ctx, id)"],
  ])("counts %s", (_, code, wrong, expected = "sample-id", head = imports) => {
    expect(found(code, head)).toEqual([expected]);
    expect(found(wrong, head)).toEqual([]);
  });

  const passing = `function find(ctx, key) { return ${get}(key); }\n`;
  // Here the second version counts, and it differs only in the point the row names.
  it.each([
    ["a function that is not recorded", `${passing}find(ctx, id)`, `${passing}hostService(ctx, id)`],
    ["another argument of a recorded wrapper", "hostService(id, ctx)", "hostService(ctx, id)"],
    ["a recorded wrapper called as a member", "own.hostService(ctx, id)", "hostService(ctx, id)"],
    ["a local constant", `const copy = "sample-id"; ${get}(copy)`, `const copy = "sample-id"; ${get}("sample-id")`],
    ["a choice as the argument", `${get}(flag ? "sample-id" : "item-id")`, `${get}("sample-id")`],
    ["two texts added", `${get}("sample-" + "id")`, `${get}("sample-id")`],
    ["a template with a substitution", `${get}(\`\${SAMPLE_CAPABILITY_ID}\`)`, `${get}(\`sample-id\`)`],
    ["another argument of a lookup", `${get}(key, "sample-id")`, `${get}("sample-id", key)`],
    ["the argument of a registration", "registerCapabilityProvider(id, {})", "resolveCapabilityProviders(id, {})"],
    ["a comparison", `${get}(id === key)`, `${get}(id)`],
    ["a list", `${get}(["sample-id"])`, `${get}("sample-id")`],
    ["a lookup taken out of the port by destructuring", 'const { resolveProviders } = ctx.capabilities; resolveProviders("sample-id")',
      'const { resolveProviders } = ctx.capabilities; ctx.capabilities.resolveProviders("sample-id")'],
    ["an object key", `${get}({ "sample-id": 1 })`, `${get}("sample-id")`],
    ["a type position", `${get}<"sample-id">(key)`, `${get}<"sample-id">("sample-id")`],
    ["a comment", `// ${get}("sample-id")`, `${get}("sample-id")`],
    ["the name of a default import", `import SAMPLE_CAPABILITY_ID from "./ids"; ${get}(SAMPLE_CAPABILITY_ID)`,
      `import { SAMPLE_CAPABILITY_ID } from "./ids"; ${get}(SAMPLE_CAPABILITY_ID)`, ""],
    ["a lookup function taken from an awaited import", 'const { resolveCapabilityProviders } = await import("./registry"); resolveCapabilityProviders("sample-id")',
      'import { resolveCapabilityProviders } from "./registry"; resolveCapabilityProviders("sample-id")', ""],
  ])("does not count %s", (_, code, right, head) => {
    expect(found(code, head)).toEqual([]);
    expect(found(right, head)).toEqual(["sample-id"]);
  });
});

describe("the registry itself", () => {
  const found = (file, code) => [...lookups(ts.createSourceFile(file, registry + code, ts.ScriptTarget.Latest, true), constants, lookupNames(registry, port))];

  it("counts a call of the lookup that the registry declares, and no other file's own function of that name", () => {
    const call = '\nresolveCapabilityProviders("sample-id");';
    expect(found("src/lib/extension-capabilities-registry.ts", call)).toEqual(["sample-id"]);
    expect(found("src/lib/extension-capabilities-registry.ts", '\nregisterCapabilityProvider("sample-id");')).toEqual([]);
    expect(found("src/lib/other.ts", call)).toEqual([]);
  });
});

describe("a lookup that the registry holds in a constant", () => {
  const own = "export const resolveOther = (capability) => [];\n";
  const found = (file, code) => [...lookups(ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true), constants, lookupNames(own, port))];

  it("counts its call in the registry and through an import", () => {
    expect(found("src/lib/extension-capabilities-registry.ts", own + 'resolveOther("sample-id");')).toEqual(["sample-id"]);
    expect(found("src/lib/other.ts", 'import { resolveOther } from "./extension-capabilities-registry"; resolveOther("sample-id");')).toEqual(["sample-id"]);
    expect(found("src/lib/other.ts", own + 'resolveOther("sample-id");')).toEqual([]);
  });
});

const LIST = "scripts/audit/capability-lookup-gate.recorded.json";
const GATE = "scripts/audit/capability-lookup-gate.mjs";
const PACK = "@example/pack";
const entry = { id: "sample-id", issue: "cinatra#1", reason: "Nothing looks it up." };
const list = (entries = [], stage = 1, wrappers = [], testOnly = []) => ({ stage, entries, wrappers, testOnly });
const lookup = 'ctx.capabilities.resolveProviders("sample-id")';

function check({ base = { [LIST]: list([entry]) }, head = list(), core = "", pack = "", packFile = "src/index.ts", packLink, missing, dev = false, extra = {} } = {}) {
  const extension = makeFloorRepo({
    base: { "src/a.ts": "// λ", [packFile]: pack, "src/index.spec.ts": lookup, "fixtures/a.ts": lookup },
    head: { [packFile]: pack ? "" : lookup },
  });
  try {
    if (packLink) {
      fixtureGit(extension.root, ["checkout", "-q", "--detach", "origin/main"]);
      symlinkSync(packLink, join(extension.root, "src/link.ts"));
      fixtureGit(extension.root, ["add", "-A"]);
      fixtureGit(extension.root, ["commit", "-q", "-m", "link"]);
      fixtureGit(extension.root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    }
    const pin = { packageName: PACK, resolvedSha: fixtureGit(extension.root, ["rev-parse", "origin/main"]).trim() };
    const repo = makeFloorRepo({
      base,
      head: {
        [LIST]: head, [GATE]: "",
        "package.json": { cinatra: { devExtensions: { [PACK]: {} } } },
        "cinatra-required-extensions.lock.json": { packages: dev ? [] : [pin] },
        "cinatra-dev-extensions.lock.json": { packages: dev ? [pin] : [] },
        "packages/sdk-extensions/src/ids.ts": sdk + lookup,
        "packages/example/index.ts": 'ctx.capabilities.resolveProviders("item-id")',
        "src/lib/extension-capabilities-registry.ts": registry,
        "packages/sdk-extensions/src/host-context.ts": port,
        "src/index.ts": core,
        "src/app/page.tsx": "",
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

  it("reads a route file under src/app whatever its folder is called, and no other file of a test folder", () => {
    expect(check({ extra: { "src/app/access/test/route.ts": lookup } }).ok).toBe(true);
    for (const file of ["src/app/access/test/helper.ts", "src/app/access/test/__tests__/route.ts", "src/app/design-fixtures/page.tsx", "src/lib/test/route.ts"]) {
      refuses({ extra: { [file]: lookup } }, "No lookup for sample-id");
    }
  });

  it("reads a page file of a pack like any other file of it, so not in a fixtures or test folder", () => {
    expect(check({ pack: lookup, packFile: "src/app/access/page.tsx" }).ok).toBe(true);
    for (const folder of ["fixtures", "test", "design-fixtures"]) {
      refuses({ pack: lookup, packFile: `src/app/${folder}/page.tsx` }, "No lookup for sample-id");
    }
  });

  it("does not read a link in a pack", () => {
    // Git keeps the target of a link as the content of its blob, so this one would read as a lookup.
    refuses({ pack: "// no lookup", packLink: lookup }, "No lookup for sample-id");
    expect(check({ pack: lookup, packLink: lookup }).ok).toBe(true);
  });

  it("requires unique ids and numeric issue references", () => {
    refuses({ head: list([entry, entry]) }, "duplicate");
    refuses({ head: list([{ ...entry, issue: "cinatra#TBD" }]) }, "cinatra#<digits>");
    refuses({ head: list([{ ...entry, reason: " " }]) }, "needs a reason");
  });

  it("counts a recorded wrapper in a pack and drops it when no call carries an id", () => {
    const wrapper = { name: "hostService", argument: 2, reason: "It looks the id up." };
    const head = list([], 1, [wrapper]);
    expect(check({ base: { [LIST]: head }, head, pack: 'hostService(ctx, "sample-id")' }).ok).toBe(true);
    refuses({ base: { [LIST]: head }, head, core: lookup }, "Remove wrapper hostService");
  });

  it("refuses a new wrapper and a changed argument against the base", () => {
    const wrapper = { name: "hostService", argument: 2, reason: "It looks the id up." };
    const code = 'hostService(ctx, "sample-id")';
    refuses({ base: { [LIST]: list() }, head: list([], 1, [wrapper]), core: code }, "wrapper hostService argument 2");
    refuses({ base: { [LIST]: list([], 1, [{ ...wrapper, argument: 1 }]) }, head: list([], 1, [wrapper]), core: code },
      "wrapper hostService argument 2");
  });

  it.each([
    ["no argument", { name: "a", reason: "r" }, "needs the argument"],
    ["no reason", { name: "a", argument: 1 }, "needs a reason"],
    ["no name", { argument: 1, reason: "r" }, "Invalid or duplicate wrapper"],
  ])("refuses a wrapper with %s", (_, wrapper, reason) => {
    refuses({ head: list([], 1, [wrapper]), core: lookup }, reason);
  });

  describe("a file recorded as test-only", () => {
    const helper = "src/lib/helper.mjs";
    const head = (more = {}) => list([], 1, [], [{ file: helper, reason: "A test loads it.", ...more }]);
    const uses = 'import "./helper.mjs";';

    it("gives no evidence for a lookup, and the same file does when it is not recorded", () => {
      refuses({ head: head(), extra: { [helper]: lookup } }, "No lookup for sample-id");
      expect(check({ extra: { [helper]: lookup } }).ok).toBe(true);
    });

    it.each([
      ["an import", uses], ["a type import", 'import type { A } from "./helper.mjs";'], ["a re-export", 'export * from "./helper.mjs";'],
      ["a re-export under a name", 'export * as helper from "./helper.mjs";'], ["an import with `=`", 'import helper = require("./helper.mjs");'],
      ["the type of an import", 'type A = typeof import("./helper.mjs");'], ["an awaited import after a pattern with a backtick", 'const mark = /`/g;\nawait import("./helper.mjs");'],
      ["an awaited import", 'await import("./helper.mjs");'], ["a require", 'require("./helper.mjs");'],
    ])("fails when a product file loads it with %s, and passes when a test does", (_, code) => {
      const extra = { [helper]: "export const a = 1;" };
      refuses({ core: lookup, head: head(), extra: { ...extra, "src/lib/other.ts": code } }, `${helper} is recorded as test-only and src/lib/other.ts imports it`);
      expect(check({ core: lookup, head: head(), extra: { ...extra, "src/lib/other.test.ts": code } }).ok).toBe(true);
    });

    it("admits only the product files that its entry names, and drops one that no longer imports it", () => {
      const named = head({ importedBy: ["src/lib/other.ts"] });
      const extra = { [helper]: lookup, "src/lib/other.ts": uses };
      expect(check({ core: lookup, head: named, extra }).ok).toBe(true);
      refuses({ head: named, extra }, "No lookup for sample-id");
      refuses({ core: lookup, head: named, extra: { ...extra, "src/lib/third.ts": uses } }, "src/lib/third.ts imports it");
      refuses({ core: lookup, head: named, extra: { ...extra, "src/lib/other.ts": "" } }, "Remove src/lib/other.ts from testOnly");
    });

    it("admits an import by another file of the list", () => {
      const both = list([], 1, [], [{ file: helper, reason: "r" }, { file: "src/lib/other.ts", reason: "r" }]);
      expect(check({ core: lookup, head: both, extra: { [helper]: "", "src/lib/other.ts": uses } }).ok).toBe(true);
    });

    it("refuses a file that is gone, one named twice and one without a reason", () => {
      refuses({ core: lookup, head: head() }, `Remove ${helper} from testOnly`);
      const extra = { [helper]: "" };
      refuses({ core: lookup, head: head({ reason: " " }), extra }, "needs a reason");
      refuses({ core: lookup, head: list([], 1, [], [...head().testOnly, ...head().testOnly]), extra }, "duplicate test-only file");
    });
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
