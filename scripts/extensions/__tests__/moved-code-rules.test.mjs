import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { ruleNamesInCode } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { bindingMatches, localReexports } from "../../../packages/extensions/check/src/source-rules.mjs";
import { firstRoadIndex } from "../../../packages/extensions/check/src/connector-border.mjs";
import { isEnvFile } from "../../../packages/extensions/check/src/publication-rules.mjs";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

it("leaves no rule in the gate and reads all moved names from the checkout", () => {
  const file = "scripts/extensions/conformance-gate.mjs";
  expect([...ruleNamesInCode(file, readFileSync(join(repoRoot, file), "utf8"))]).toEqual([]);
  const result = readSharedRules({ repoRoot, sha: "HEAD" });
  expect(result.ok, result.reason).toBe(true);
  expect([...result.names]).toEqual(expect.arrayContaining([
    "imports.core-internal",
    "imports.deep-dist",
    "imports.undeclared-sdk-subpath",
    "imports.non-sdk-first-party",
    "ctx-ports.undocumented-access",
    "packlist.pack-dry-run-failed",
    "packlist.forbidden-file",
    "packlist.no-files-allowlist",
    "hygiene.private-repo-reference",
    "hygiene.internal-hostname-reference",
    "fs-ban.direct-filesystem-access",
    "env-ban.direct-process-env-access",
    "border.connector-creates-artifact",
    "border.connector-floor-stale",
    "border.connector-writes-object",
    "floor.connector-known-finding-cured",
    "floor.connector-known-finding-stale",
    "baseline.recorded-finding-gone",
  ]));
});

it("keeps the packaged lexer byte-identical to the standalone audit lexer", () => {
  const original = readFileSync(join(repoRoot, "scripts/audit/lib/strip-comments.mjs"));
  expect(readFileSync(join(repoRoot, "packages/extensions/check/src/strip-comments.mjs")).equals(original)).toBe(true);
});

// The previous expressions are oracles for short strings only.
const imports = /\bimport\s+(?:type\s+)?[\w*\s{},]+\s+from\s+["']([^"']+)["']/g;
const exportsWithBindings = /\bexport\s+(?:type\s+)?[\w*\s{},]*\s*from\s+["']([^"']+)["']/g;
const local = /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["'](\.\.?\/[^"']+)["']/g;
const env = /(^|\/)\.env(\..+)?$|\.env$/;
const road = /(?<![A-Za-z0-9_\-:/@])@a\/b:c\.d(?![A-Za-z0-9_\-:/@])/;
const overlap = /(?<![A-Za-z0-9_\-:/@])\.\.(?![A-Za-z0-9_\-:/@])/;

function compare(text) {
  const matches = (re) => Array.from(text.matchAll(re), (m) => ({ index: m.index, specifier: m[1] }));
  expect([...bindingMatches(text, "import")], text).toEqual(matches(imports));
  expect([...bindingMatches(text, "export")], text).toEqual(matches(exportsWithBindings));
  expect([...localReexports(text)], text).toEqual(matches(local));
  expect(isEnvFile(text), text).toBe(env.test(text));
  expect(firstRoadIndex(text, "@a/b:c.d"), text).toBe(road.exec(text)?.index ?? -1);
  expect(firstRoadIndex(text, ".."), text).toBe(overlap.exec(text)?.index ?? -1);
}

it.each([
  "", "import from 'x'", "import  from 'x'", "import   from 'x'", "import type from 'x'",
  "import a from import x from 'y' import b from \"z'", "import å from 'x'", "éimport\uFEFFa\u2028from\u00a0'x'",
  "export *from 'x'", "export from 'x'", "export type {x}from 'y'", "export fromfrom 'a'export * from 'b'",
  "xexport * from './x'", "export {export * from './x'} from '../y'", "export {export * from './x'} bad",
  "export {export {x} from './x' export * from './y'", "export { export * from '../ok' export * from './'",
  "export * from './x\" export * from '../z'", "export * from './unterminated",
  ".env", "other.env", ".env.", ".env.a/b", "/.env.", ".env.a/.env.", ".env.\n", ".env.\rfoo",
  ".env.a\u2028x/.env.b", ".env.a\u2029b", ".env.a\n.env", "x.env.a", "x/.env..",
  "a... ", "@a/b:c.d", "-@a/b:c.d @a/b:c.d/ (@a/b:c.d)", "@a/b:cXd", "é@a/b:c.dé",
  "_@a/b:c.d :@a/b:c.d /@a/b:c.d @@a/b:c.d @a/b:c.d0 @a/b:c.d.",
])("matches the former readers on %j", compare);

it("matches the former readers on bounded mixtures of tokens", () => {
  let seed = 7012;
  const tokens = ["import ", "export ", "export {", "export *", "type ", "from ", " from './x'", "from 'y'",
    " ", "\t", "\uFEFF", "\n", "\r", "\u2028", "\u2029", "é", "a", "_", "*", ",", "{", "}", "'", '"',
    "./", "../", ".env", "/.env.", "@a/b:c.d", "...", ":", "-", "@", "/"];
  for (let i = 0; i < 500; i++) {
    let text = "";
    for (let j = 0; j < 16; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      text += tokens[seed % tokens.length];
    }
    compare(text);
  }
});

it("finishes long failed runs without retrying each suffix", () => {
  const run = "import export { from ".repeat(50000);
  expect([...bindingMatches(run, "import")]).toEqual([]);
  expect([...bindingMatches(run, "export")]).toEqual([]);
  expect([...localReexports(run)]).toEqual([]);
  expect(isEnvFile("/.env.a".repeat(50000) + "\n")).toBe(false);
  expect(firstRoadIndex("@a/b:c.d/".repeat(50000), "@a/b:c.d")).toBe(-1);
}, 5000);
