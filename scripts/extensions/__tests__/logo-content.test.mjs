// The file of a declared logo is judged by the check of a package, on every road (cinatra#3828).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { EXTENSION_KINDS } from "../../../packages/extensions/src/canonical-types";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";
import { runConformanceGate } from "../conformance-gate.mjs";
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
  ["holds a document type", `<!DOCTYPE svg>${svg()}`],
  ["holds a character reference", svg("<title>&#65;</title>")],
  ["holds a backslash", svg('<path fill="u\\72l(#g)"/>')],
];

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

  // red-first-pin: that no manifest names is not read
  it("that no manifest names is not read", () => expect(ofRule(listed(packageOf("PNG", { declared: null })))).toEqual([]));
});
