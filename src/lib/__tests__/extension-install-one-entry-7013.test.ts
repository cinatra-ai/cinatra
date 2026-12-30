// cinatra#7013: the install road calls the rules through one entry of the check
// package, and what does not refuse there stands in one list. That each refusal is
// the same as before is held by the tests beside this one.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import * as gate from "@/lib/extension-kind-role-install-gate";
import * as check from "../../../packages/extensions/check/src/index.mjs";

const { packageFindings = () => ["the entry is missing"], RULES_BY_PART = {} } = check as unknown as {
  packageFindings: (tree: unknown, pkg: unknown, options?: object) => Array<{ rule: string }>;
  RULES_BY_PART: Record<string, readonly string[]>;
};
const settings = (gate as { RULES_THAT_ONLY_WARN_AT_INSTALL?: typeof gate.RULES_THAT_ONLY_WARN_AT_INSTALL }).RULES_THAT_ONLY_WARN_AT_INSTALL ?? [];
const known = [...Object.values(check.RULE_DAYS).flat(), ...(RULES_BY_PART.license ?? []), "files.too-many-entries", "files.file-too-large", "files.total-too-large", "files.unsafe-path"];

const connector = { name: "@made-up/probe-connector", version: "1.0.0", cinatra: { kind: "connector", uiSurface: "bundled-react" } };
const treeOf = (files: Record<string, string>) => check.packageTree(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) })));

describe("the rules that refuse no install", () => {
  // red-first-expect: expected 0 to be greater than 0
  it("stand in one list, each once, each with a reason", () => {
    expect(settings.length).toBeGreaterThan(0);
    for (const { rules, reason } of settings) {
      expect(rules.length, reason).toBeGreaterThan(0);
      expect(reason.trim(), rules.join()).not.toBe("");
    }
    const all = settings.flatMap(({ rules }) => rules);
    expect(all.filter((rule, i) => all.indexOf(rule) !== i)).toEqual([]);
    expect(all.filter((rule) => !known.includes(rule))).toEqual([]);
  });
});

describe("the one entry", () => {
  // red-first-expect: to deeply equal [ 'packageFindings' ]
  it("is the only rule function of the check package that the install gate takes", () => {
    const source = readFileSync(new URL("../extension-kind-role-install-gate.ts", import.meta.url), "utf8");
    const [, taken] = /import \{([^}]*)\} from "[^"]*packages\/extensions\/check\/src\/index\.mjs"/.exec(source) ?? [];
    expect(taken).toBeDefined();
    expect(taken!.split(",").map((name) => name.trim()).filter((name) => /^check[A-Z]|Findings$/.test(name))).toEqual(["packageFindings"]);
  });

  // red-first-expect: expected [ 'the entry is missing' ] to deeply equal
  it("gives what checkExtensionFiles gives for the same files", () => {
    const files = { "package.json": JSON.stringify(connector), "src/a.ts": 'fetch("/api/chat");\n' };
    const listed = Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
    const all = check.checkExtensionFiles(listed).findings;
    expect(all.map((f: { rule: string }) => f.rule)).toContain("connector.calls-chat-route");
    expect(packageFindings(treeOf(files), connector)).toEqual(all);
  });

  // red-first-expect: expected [Function] to throw an error
  it("does not run a part whose rules are all left out, so a file only that part reads cannot stop it", () => {
    const tree = treeOf({ "package.json": JSON.stringify(connector), "src/a.ts": 'fetch("/api/chat"' });
    expect(() => packageFindings(tree, connector)).toThrow("src/a.ts does not parse");
    const without = packageFindings(tree, connector, { unusedRules: new Set(RULES_BY_PART.connectorWork) });
    expect(without.map((f) => f.rule)).not.toContain("connector.calls-chat-route");
    expect(without.map((f) => f.rule)).toContain("manifest.connector-missing-access-config");
  });

  // red-first-expect: expected [] to deeply equal [ 'manifest.package-identity'
  it("drops the findings of a single rule that is left out, and keeps the others of its part", () => {
    const pkg = { ...connector, version: undefined, cinatra: { ...connector.cinatra, visibility: "admin" } };
    const values = (unusedRules: Set<string>) => packageFindings(treeOf({ "package.json": JSON.stringify(pkg) }), pkg, { unusedRules }).map((f) => f.rule).filter((rule) => RULES_BY_PART.manifestValues?.includes(rule));
    expect(values(new Set())).toEqual(["manifest.package-identity", "manifest.connector-visibility"]);
    expect(values(new Set(["manifest.package-identity"]))).toEqual(["manifest.connector-visibility"]);
  });
});
