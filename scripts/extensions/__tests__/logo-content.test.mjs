// The file of a declared logo: its size can refuse a package, its content gives a hint (cinatra#8023).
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

const TOO_LARGE = "manifest.logo-too-large";
const HINT = "manifest.logo-not-shown";
const FILE = "assets/logo.svg";
const LIMIT = 16 * 1024;
const TIMEOUT = 60_000;
const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
const svg = (inner = "", attrs = "") => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"${attrs}>${inner}</svg>`;
const GOOD = svg('<defs><linearGradient id="g"><stop offset="0" stop-color="#123456"/></linearGradient></defs><path d="M0 0h8v8z" fill="url(#g)"/>');
/** A logo that the host shows, with exactly `bytes` bytes. */
const ofSize = (bytes) => svg(`<title>${"a".repeat(bytes - svg("<title></title>").length)}</title>`);

const NOT_SHOWN = [
  ["is no SVG document", "PNG"],
  ["is empty", ""],
  ["holds a script", svg("<script>made()</script>")],
  ["holds a style element", svg("<style>path{fill:red}</style>")],
  ["holds an embedded picture", svg('<image width="8" height="8"/>')],
  ["holds an element with a prefix", svg("<made:path/>")],
  ["holds an event handler", svg("", ' onload="made()"')],
  ["holds a link attribute", svg('<path href="#a"/>')],
  ["names an outside address", svg('<path fill="url(https://logo.example/a)"/>')],
  ["names an outside address without a function", svg('<path fill="https://logo.example/a"/>')],
  ["names another file", svg('<path fill="url(other.svg#a)"/>')],
  ["names another file in quotes", svg("<path fill=\"url( 'other.svg')\"/>")],
  ["names another file after an inner reference", svg('<path fill="url(#g) url(other.svg#a)"/>')],
  ...["image-set", "cross-fade", "image", "element", "paint", "src"].map((name) => [`names a picture by the function ${name}`, svg(`<path fill="${name}('other')"/>`)]),
  ["holds a function of one browser", svg('<path fill="-webkit-canvas(made)"/>')],
  ["holds a document type inside the document", svg("<!DOCTYPE svg>")],
  ["holds a document type before the document", `<!DOCTYPE svg>${svg()}`],
  ["declares a character reference", svg("<!ENTITY made 'a'>")],
  ["holds a part that is not read as markup", svg("<title><![CDATA[made]]></title>")],
  ["holds a numbered character reference", svg("<title>&#65;</title>")],
  ["holds a named character reference", svg("<title>&made;</title>")],
  ["holds a backslash", svg('<path fill="u\\72l(#g)"/>')],
];

// Valid files, or files with a name outside ASCII. The first two are not shown today.
const INSTALLED = [
  ["an XML line with an encoding", `<?xml version="1.0" encoding="UTF-8"?>\n${GOOD}`],
  ["a comment before the document", `<!-- made up -->\n${GOOD}`],
  ["an XML line with a version", `<?xml version="1.0"?>\n${GOOD}`],
  ["spaces around the equals signs", GOOD.replace('viewBox="0 0 8 8"', 'viewBox = "0 0 8 8"').replace('id="g"', 'id =\n"g"')],
  ["a second namespace declaration", svg('<path d="M0 0h8v8z"/>', ' xmlns:made="http://made.example/up" xml:space="preserve"')],
  ["names outside ASCII", svg('<g id="étoile"><étoile étiquette="x"/></g>')],
];

// References to a gradient of the logo itself, in each written form.
const INNER = [`"url('#g')"`, `"url( #g )"`, `"url( '#g' )"`, `'url("#g")'`].map((value) => GOOD.replace('"url(#g)"', value));

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});
const packageOf = (logo, { kind = "artifact", declared = `./${FILE}` } = {}) => ({
  "package.json": JSON.stringify({ name: `@example-org/sample-${kind}`, version: "0.1.0", license: "MIT", files: ["src", "assets"], cinatra: { kind, apiVersion: "cinatra.ai/v1", ...(declared ? { logo: declared } : {}) } }),
  [FILE]: logo,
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
const isLogo = (f) => f.rule === TOO_LARGE || f.rule === HINT;
const brief = (findings) => findings.filter(isLogo).map((f) => [f.rule, f.file, f.severity]);
const REFUSED = [[TOO_LARGE, FILE, undefined]];
const HINTED = [[HINT, FILE, "advisory"]];

const entry = (files) => checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings;
const repository = (root) => runConformanceGate({ packageDir: root, sdkRoot, baseline: {} });
const installation = (root, kind = "artifact") => readKindRoleFindingsFromStore(root, kind);
const host = (root) => resolveDeclaredLogoInPackage(root, `./${FILE}`);

describe("a logo that the host does not show", () => {
  it.each(NOT_SHOWN)("gives a hint and refuses nothing when it %s", async (_, text) => {
    const files = packageOf(text);
    const root = onDisk(files);
    expect(host(root)).toMatchObject({ dataUri: null, error: expect.stringContaining("REJECTED") });
    expect(brief(entry(files))).toEqual(HINTED);
    expect(brief(await installation(root))).toEqual([]);
  }, TIMEOUT);

  it("gives the hint in the check of a repository, and does not fail it", () => {
    const result = repository(onDisk(packageOf("PNG")));
    expect(brief(result.advisory)).toEqual(HINTED);
    expect(brief(result.blocking)).toEqual([]);
  }, TIMEOUT);

  it("gives the hint for a package of every kind, and says that nothing is refused", () => {
    for (const kind of EXTENSION_KINDS) {
      const found = entry(packageOf("PNG", { kind })).filter(isLogo);
      expect(brief(found), kind).toEqual(HINTED);
      expect(found[0].detail).toContain("This is a hint and refuses nothing");
      expect(found[0].detail).toContain("export it again as a plain SVG");
    }
  });
});

describe("a logo beyond the size", () => {
  it("is refused on every road, with how to correct it", async () => {
    const files = packageOf(ofSize(LIMIT + 1));
    const root = onDisk(files);
    expect(host(root).dataUri).toBeNull();
    expect(brief(entry(files))).toEqual(REFUSED);
    expect(brief(repository(root).blocking)).toEqual(REFUSED);
    expect(brief(await installation(root))).toEqual(REFUSED);
    expect(entry(files).find(isLogo).detail).toContain("Export the logo again as a smaller SVG");
  }, TIMEOUT);

  // red-first-pin: of exactly the size is accepted and shown
  it("of exactly the size is accepted and shown", async () => {
    const files = packageOf(ofSize(LIMIT));
    const root = onDisk(files);
    expect(Buffer.byteLength(files[FILE])).toBe(LIMIT);
    expect(host(root).error).toBeNull();
    expect(brief(entry(files))).toEqual([]);
    expect(brief(await installation(root))).toEqual([]);
  }, TIMEOUT);
});

describe("no logo is refused for its content", () => {
  // red-first-pin: a valid file or a name outside ASCII is installed
  it("a valid file or a name outside ASCII is installed", async () => {
    for (const [name, text] of INSTALLED) {
      const root = onDisk(packageOf(text));
      expect(brief(await installation(root)), name).toEqual([]);
      expect(brief(repository(root).blocking), name).toEqual([]);
      expect(entry(packageOf(text)).filter((f) => isLogo(f) && f.severity !== "advisory"), name).toEqual([]);
    }
  }, TIMEOUT);

  it("the hint stands exactly where the host does not show the file", () => {
    const shown = INSTALLED.map(([name, text]) => {
      const files = packageOf(text);
      const isShown = host(onDisk(files)).error === null;
      expect(brief(entry(files)), name).toEqual(isShown ? [] : HINTED);
      return isShown;
    });
    expect(shown).toEqual([false, false, true, true, true, true]);
  });

  // red-first-pin: shapes and an inner gradient give no finding
  it("shapes and an inner gradient give no finding", async () => {
    const files = packageOf(GOOD);
    const root = onDisk(files);
    expect(brief(entry(files))).toEqual([]);
    expect(brief(await installation(root))).toEqual([]);
    expect(host(root).error).toBeNull();
  }, TIMEOUT);

  it("a quoted or spaced reference to an inner gradient is shown and gives no hint", () => {
    for (const text of INNER) {
      expect(host(onDisk(packageOf(text))).error, text).toBeNull();
      expect(brief(entry(packageOf(text))), text).toEqual([]);
    }
  });
});

/** The findings of the manifest rules over `tree`, and whether the logo was read for them. */
const TREES = [
  ["a list of files", (files, read) => packageTree(Object.entries(files).map(([path, text]) => ({ path, size: text.length, get bytes() { read.push(path); return Buffer.from(text); } })))],
  ["a folder", (files) => folderTree(onDisk(files))],
];
function runOver(treeOf, files) {
  const read = [];
  const tree = treeOf(files, read);
  const watched = { ...tree, readText: (rel) => (read.push(rel), tree.readText(rel)), readBytes: (rel) => (read.push(rel), tree.readBytes(rel)) };
  return { found: brief(checkManifest(watched, JSON.parse(files["package.json"]), builtInRules())), read: read.includes(FILE) };
}

describe.each(TREES)("over %s", (_, treeOf) => {
  it("a declared logo is read", () => expect(runOver(treeOf, packageOf("PNG"))).toEqual({ found: HINTED, read: true }), TIMEOUT);

  it("a logo beyond the size is refused and never read", () => {
    expect(runOver(treeOf, packageOf(ofSize(LIMIT + 1)))).toEqual({ found: REFUSED, read: false });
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
    truncateSync(join(root, FILE), 3 * 1024 ** 3);
    return root;
  };
  it("refuses a logo beyond the size without reading it", async () => {
    expect(brief(await installation(huge()))).toEqual(REFUSED);
  }, TIMEOUT);

  // red-first-pin: a huge picture that no manifest names is not read
  it("a huge picture that no manifest names is not read", async () => {
    expect(brief(await installation(huge({ declared: null })))).toEqual([]);
  }, TIMEOUT);
});
