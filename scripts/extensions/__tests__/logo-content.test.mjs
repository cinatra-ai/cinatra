// The file of a declared logo is judged by the check of a package, on every road (cinatra#8023).
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { builtInRules, checkExtensionFiles, checkManifest, packageTree } from "../../../packages/extensions/check/src/index.mjs";
import { EXTENSION_KINDS } from "../../../packages/extensions/src/canonical-types";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";
import { runConformanceGate } from "../conformance-gate.mjs";
import { folderTree } from "../lib/conformance-rules.mjs";
import { resolveDeclaredLogoInPackage } from "../lib/declared-logo.mjs";

const RULE = "manifest.logo-content-refused";
const TIMEOUT = 60_000;
const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const svg = (inner = "", attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"${attrs}>${inner}</svg>`;
const GOOD = svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#123456"/></linearGradient></defs><path d="M0 0h8v8z" fill="url(#g)"/>');

const REFUSED = [
  ["is no SVG document", "PNG"],
  ["is empty", ""],
  ["is larger than 16 KiB", svg(`<title>${"a".repeat(16 * 1024)}</title>`)],
  ["holds a script", svg("<script>made()</script>")],
  ["holds a style element", svg("<style>path{fill:red}</style>")],
  ["holds an embedded picture", svg('<image width="8" height="8"/>')],
  ["holds an element with a prefix", svg("<made:path/>")],
  ["holds an event handler", svg("", ' onload="made()"')],
  ["holds a link attribute", svg('<path href="#a"/>')],
  ["names an outside address", svg('<path fill="url(https://logo.example/a)"/>')],
  ["names an outside address in quotes", svg("<path fill=\"url( 'https://logo.example/a')\"/>")],
  ["names an outside address after an inner one", svg('<path fill="url(#g) url(other.svg#a)"/>')],
  ["holds a document type", `<!DOCTYPE svg>${svg()}`],
  ["holds a character reference", svg("<title>&#65;</title>")],
  ["holds a backslash", svg('<path fill="u\\72l(#g)"/>')],
];

// References to a gradient of the logo itself, in each written form.
const INNER = [`"url('#g')"`, `"url( #g )"`, `"url( '#g' )"`, `'url("#g")'`].map((value) => GOOD.replace('"url(#g)"', value));

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});
const packageOf = (logo, { kind = "artifact", declared = "./assets/logo.svg" } = {}) => ({
  "package.json": JSON.stringify({ name: `@example-org/sample-${kind}`, version: "0.1.0", license: "MIT", files: ["src", "assets"], cinatra: { kind, apiVersion: "cinatra.ai/v1", ...(declared ? { logo: declared } : {}) } }),
  "assets/logo.svg": logo,
});
function onDisk(files) {
  const root = mkdtempSync(join(tmpdir(), "logo-content-"));
  temps.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}
const ofRule = (findings) => findings.filter((f) => f.rule === RULE).map((f) => f.file);
const listed = (files) => checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings;

describe("a declared logo", () => {
  it.each(REFUSED)("that %s is reported", (_, text) => {
    const files = packageOf(text);
    expect(ofRule(listed(files))).toEqual(["assets/logo.svg"]);
    // The reader of the host refuses the same file.
    expect(resolveDeclaredLogoInPackage(onDisk(files), "./assets/logo.svg")).toMatchObject({ dataUri: null, error: expect.stringContaining("REJECTED") });
  });

  it("is reported for a package of every kind, with how to correct it", () => {
    for (const kind of EXTENSION_KINDS) {
      const found = listed(packageOf("PNG", { kind })).filter((f) => f.rule === RULE);
      expect(found, kind).toHaveLength(1);
      expect(found[0].detail).toContain("Export the logo again as a plain SVG");
    }
  });

  it("is reported by the check of a repository", () => {
    expect(ofRule(runConformanceGate({ packageDir: onDisk(packageOf("PNG")), sdkRoot, baseline: {} }).blocking)).toEqual(["assets/logo.svg"]);
  }, TIMEOUT);

  it("stops the installation", async () => {
    expect(ofRule(await readKindRoleFindingsFromStore(onDisk(packageOf("PNG")), "artifact"))).toEqual(["assets/logo.svg"]);
  }, TIMEOUT);

  // red-first-pin: with shapes and an inner gradient is accepted on every road
  it("with shapes and an inner gradient is accepted on every road", async () => {
    for (const text of [GOOD, `<?xml version="1.0"?>\n${GOOD}`]) {
      const files = packageOf(text);
      const root = onDisk(files);
      expect(ofRule(listed(files))).toEqual([]);
      expect(ofRule(runConformanceGate({ packageDir: root, sdkRoot, baseline: {} }).blocking)).toEqual([]);
      expect(ofRule(await readKindRoleFindingsFromStore(root, "artifact"))).toEqual([]);
      expect(resolveDeclaredLogoInPackage(root, "./assets/logo.svg").error).toBeNull();
    }
  }, TIMEOUT);

  // red-first-pin: with a quoted or spaced reference to an inner gradient is accepted by the check
  it("with a quoted or spaced reference to an inner gradient is accepted by the check", () => {
    for (const text of INNER) expect(ofRule(listed(packageOf(text))), text).toEqual([]);
  });

  it("with a quoted or spaced reference to an inner gradient is shown by the host", () => {
    for (const text of INNER) expect(resolveDeclaredLogoInPackage(onDisk(packageOf(text)), "./assets/logo.svg").error, text).toBeNull();
  });
});

/** The findings of the manifest rules over `tree`, and the files that were read for them. */
function readBy(tree, files) {
  const read = [];
  const watched = { ...tree, readText: (rel) => (read.push(rel), tree.readText(rel)), readBytes: (rel) => (read.push(rel), tree.readBytes(rel)) };
  return { found: ofRule(checkManifest(watched, JSON.parse(files["package.json"]), builtInRules())), read };
}
const TREES = [
  ["a list of files", (files, read) => packageTree(Object.entries(files).map(([path, text]) => ({ path, size: text.length, get bytes() { read.push(path); return Buffer.from(text); } })))],
  ["a folder", (files) => folderTree(onDisk(files))],
];

const runOver = (treeOf, files) => {
  const bytes = [];
  const { found, read } = readBy(treeOf(files, bytes), files);
  return { found, read: [...read, ...bytes].includes("assets/logo.svg") };
};

describe.each(TREES)("over %s", (_, treeOf) => {
  it("a declared logo is read", () => expect(runOver(treeOf, packageOf("PNG"))).toEqual({ found: ["assets/logo.svg"], read: true }), TIMEOUT);

  it("a logo beyond the size is reported and never read", () => {
    expect(runOver(treeOf, packageOf(svg(`<title>${"a".repeat(16 * 1024)}</title>`)))).toEqual({ found: ["assets/logo.svg"], read: false });
  }, TIMEOUT);
});

// red-first-pin: a picture that no manifest names is never read
it("a picture that no manifest names is never read", () => {
  for (const [name, treeOf] of TREES) expect(runOver(treeOf, packageOf("PNG", { declared: null })), name).toEqual({ found: [], read: false });
}, TIMEOUT);

describe("the installation", () => {
  // A file of three gigabytes without content: reading it whole is an error of the runtime.
  const huge = (options) => {
    const root = onDisk(packageOf("", options));
    truncateSync(join(root, "assets/logo.svg"), 3 * 1024 ** 3);
    return root;
  };
  it("refuses a logo beyond the size without reading it", async () => {
    expect(ofRule(await readKindRoleFindingsFromStore(huge(), "artifact"))).toEqual(["assets/logo.svg"]);
  }, TIMEOUT);

  // red-first-pin: a huge picture that no manifest names is not read
  it("a huge picture that no manifest names is not read", async () => {
    expect(ofRule(await readKindRoleFindingsFromStore(huge({ declared: null }), "artifact"))).toEqual([]);
  }, TIMEOUT);
});
