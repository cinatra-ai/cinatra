// The rule that a package brings no copy of the SDK the application provides
// (cinatra#7704). Every package is made up.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { EXTENSION_KINDS } from "../../../packages/extensions/src/canonical-types";
import { HOST_PROVIDED_PACKAGES, validateBundledDependencies } from "../../../src/lib/extension-package-store-core";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";

const RULE = "manifest.sdk-copy-in-package";
const TIMEOUT = 60_000;
const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const SDK = "@cinatra-ai/sdk-extensions";
const PROVIDED = [SDK, "@cinatra-ai/sdk-ui", "@cinatra-ai/mcp-client"];
const code = "export const made = 1;\n";

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const packageOf = (pkg = {}, files = {}, kind = "connector") => ({
  "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.1.0", license: "MIT", files: ["src", "cinatra"], cinatra: { kind, apiVersion: "cinatra.ai/v1" }, ...pkg }),
  "src/index.ts": code,
  ...files,
});

function onDisk(files) {
  const root = mkdtempSync(join(tmpdir(), "sdk-copy-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const ofRule = (findings) => findings.filter((f) => f.rule === RULE).map(({ file, item, severity }) => ({ file, item, ...(severity ? { severity } : {}) }));
const listed = (files) => checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings;
function gate(files) {
  const result = runConformanceGate({ packageDir: onDisk(files), sdkRoot, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking;
}

const refusal = (name, action) => `dependencies names ${name}, which the application provides. ${action}; an install refuses it here.`;

const CHECKS = [["file list", listed], ["repository check", gate]];

describe.each(CHECKS)("%s", (_, check) => {
  it.each(PROVIDED)("reports %s in dependencies", (name) => {
    const found = check(packageOf({ dependencies: { "made-up-library": "^1.0.0", [name]: "^2.0.0" } }));
    expect(ofRule(found)).toEqual([{ file: "package.json", item: name }]);
    const action = name === "@cinatra-ai/mcp-client" ? "Remove it" : 'Move it to "peerDependencies"';
    expect(found.find((f) => f.rule === RULE).detail).toBe(refusal(name, action));
  }, TIMEOUT);

  it("reports every one of them when a package lists all three", () => {
    const found = check(packageOf({ dependencies: Object.fromEntries(PROVIDED.map((name) => [name, "^2.0.0"])) }));
    expect(ofRule(found).map((f) => f.item).sort()).toEqual([...PROVIDED].sort());
  }, TIMEOUT);

  it("reports it for a package of every kind", () => {
    for (const kind of EXTENSION_KINDS) {
      expect(ofRule(check(packageOf({ dependencies: { [SDK]: "*" } }, {}, kind))), kind).toEqual([{ file: "package.json", item: SDK }]);
    }
  }, TIMEOUT);
});

describe("a manifest without a copy, in the file list and in the repository check", () => {
  // red-first-pin: the SDK as a peer or development dependency is no finding
  it("the SDK as a peer or development dependency is no finding", () => {
    for (const [where, check] of CHECKS) {
      for (const field of ["peerDependencies", "devDependencies"]) {
        expect(ofRule(check(packageOf({ [field]: { [SDK]: "^2.0.0" } }))), `${where} ${field}`).toEqual([]);
      }
    }
  }, TIMEOUT);

  // red-first-pin: another library and a longer name are no finding
  it("another library and a longer name are no finding", () => {
    for (const [where, check] of CHECKS) {
      expect(ofRule(check(packageOf({ dependencies: { "made-up-library": "^1.0.0", [`${SDK}-extra`]: "^1.0.0" } }))), where).toEqual([]);
    }
  }, TIMEOUT);
});

describe("a copy among the files of the package", () => {
  const manifest = JSON.stringify({ name: SDK, version: "2.0.0", main: "index.js" });

  it.each(PROVIDED)("is reported for the folder of %s", (name) => {
    const folder = `node_modules/${name}`;
    expect(ofRule(listed(packageOf({}, { [`${folder}/index.js`]: code })))).toEqual([{ file: `${folder}/index.js`, item: folder }]);
  });

  it("is one finding for each copy, beside the code or inside a library", () => {
    const inside = `node_modules/made-up-library/node_modules/${PROVIDED[1]}`;
    const files = { [`node_modules/${SDK}/package.json`]: manifest, [`node_modules/${SDK}/index.js`]: code, [`${inside}/index.js`]: code };
    const found = listed(packageOf({}, files));
    expect(ofRule(found)).toEqual([
      { file: `node_modules/${SDK}/index.js`, item: `node_modules/${SDK}` },
      { file: `${inside}/index.js`, item: inside },
    ]);
    expect(found.find((f) => f.rule === RULE).detail).toContain(`Leave the folder node_modules/${SDK} out`);
  });

  it("is one finding for each copy when one stands inside another", () => {
    const outer = `node_modules/${SDK}`;
    const inner = `${outer}/node_modules/${PROVIDED[1]}`;
    const deepest = `${inner}/lib/node_modules/${SDK}`;
    expect(ofRule(listed(packageOf({}, { [`${deepest}/index.js`]: code })))).toEqual(
      [outer, inner, deepest].map((item) => ({ file: `${deepest}/index.js`, item })),
    );
  });

  it("is reported by the repository check when the package publishes it", () => {
    const folder = `src/node_modules/${SDK}`;
    expect(ofRule(gate(packageOf({}, { [`${folder}/index.js`]: code })))).toEqual([{ file: `${folder}/index.js`, item: folder }]);
  }, TIMEOUT);

  // red-first-pin: a copy installed in the repository that is not published is no finding
  it("a copy installed in the repository that is not published is no finding", () => {
    const files = { [`node_modules/${SDK}/package.json`]: manifest, [`node_modules/${SDK}/index.js`]: code };
    expect(ofRule(gate(packageOf({ devDependencies: { [SDK]: "^2.0.0" } }, files)))).toEqual([]);
  }, TIMEOUT);

  // red-first-pin: another bundled library and a longer folder name are no finding
  it("another bundled library and a longer folder name are no finding", () => {
    expect(ofRule(listed(packageOf({}, { "node_modules/made-up-library/index.js": code, [`node_modules/${SDK}-extra/index.js`]: code })))).toEqual([]);
  });
});

describe("the installation", () => {
  it("refuses the same names in dependencies", () => {
    expect([...HOST_PROVIDED_PACKAGES].sort()).toEqual([...PROVIDED].sort());
    for (const field of ["dependencies", "peerDependencies", "devDependencies"]) {
      for (const names of [...PROVIDED.map((name) => [name]), PROVIDED, [`${SDK}-extra`]]) {
        const files = packageOf({ [field]: Object.fromEntries(names.map((name) => [name, "^2.0.0"])) });
        const verdict = validateBundledDependencies(JSON.parse(files["package.json"]), new Set());
        expect(ofRule(listed(files)).map((f) => f.item).sort(), `${field} ${names}`).toEqual(verdict.ok ? [] : [...verdict.hostProvidedInDeps].sort());
      }
    }
  });

  // red-first-pin: the install check refuses nothing new
  it("the install check refuses nothing new", async () => {
    const storeDir = onDisk(packageOf({ dependencies: { [SDK]: "*" } }, { [`node_modules/${SDK}/index.js`]: code }));
    expect(ofRule(await readKindRoleFindingsFromStore(storeDir, "connector"))).toEqual([]);
  }, TIMEOUT);
});

// The oas.json is in the tree and not published: it still makes the package one
// that draws no screen, so the SDK's UI cannot be moved to the peers.
describe("the repository check with a flow definition that is not published", () => {
  it.each(["connector", "artifact"])("says to remove the UI package from a %s, and without it no finding names it", (kind) => {
    const UI = "@cinatra-ai/sdk-ui";
    const of = (pkg) => packageOf({ files: ["src"], ...pkg }, { "cinatra/oas.json": "{}" }, kind);
    const named = (found) => found.filter((f) => f.item === UI || f.detail.includes(UI));
    const copies = gate(of({ dependencies: { [UI]: "^2.0.0" } })).filter((f) => f.rule === RULE);
    expect(copies.map((f) => f.detail)).toEqual([refusal(UI, "Remove it")]);
    expect(named(gate(of({})))).toEqual([]);
  }, TIMEOUT);
});
