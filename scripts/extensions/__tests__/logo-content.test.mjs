// The file of a declared logo: its size can refuse a package, its content gives a hint (cinatra#8023).
// Each test compares everything a road reports: the package around the logo is a conforming one.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { builtInRules, checkExtensionFiles, checkManifest, packageTree } from "../../../packages/extensions/check/src/index.mjs";
import { EXTENSION_KINDS } from "../../../packages/extensions/src/canonical-types";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";
import { runConformanceGate } from "../conformance-gate.mjs";
import { folderTree } from "../lib/conformance-rules.mjs";
import { resolveDeclaredLogoInPackage } from "../lib/declared-logo.mjs";

/** The files that this process opened or read, by every synchronous and asynchronous road of node:fs. */
const { opened } = vi.hoisted(() => ({ opened: [] }));
const { watching } = vi.hoisted(() => ({
  watching: (real) => {
    const watched = { ...real };
    for (const name of ["readFileSync", "openSync", "readFile", "open", "createReadStream", "copyFileSync", "copyFile"]) {
      if (typeof real[name] === "function") watched[name] = (path, ...rest) => (opened.push(String(path).replaceAll("\\", "/")), real[name](path, ...rest));
    }
    return watched;
  },
}));
vi.mock("node:fs", async (original) => {
  const fs = await original();
  const watched = { ...watching(fs), promises: watching(fs.promises) };
  return { ...watched, default: watched };
});
vi.mock("node:fs/promises", async (original) => {
  const watched = watching(await original());
  return { ...watched, default: watched };
});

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
  ["holds an element with a prefix", svg("<made:path/>", ' xmlns:made="http://www.serif.com/"')],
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

const VALID_NOT_SHOWN = [
  ["a name outside ASCII", svg('<g étiquette="x"/>')],
  ["an element that is not in the list", svg("<switch/>")],
];
const SHOWN = [
  ["shapes and an inner gradient", GOOD],
  ["an XML line with a version", `<?xml version="1.0"?>\n${GOOD}`],
  ["spaces around the equals signs", GOOD.replace('viewBox="0 0 8 8"', 'viewBox = "0 0 8 8"').replace('id="g"', 'id =\n"g"')],
  ["a second namespace declaration", svg('<path d="M0 0h8v8z"/>', ' xmlns:made="http://www.serif.com/" xml:space="preserve"')],
  ["an XML line with an encoding", `<?xml version="1.0" encoding="UTF-8"?>\n${GOOD}`],
  ["a comment before the document", `<!-- made up -->\n${GOOD}`],
  ["values and titles outside ASCII", svg('<title>Étoile = star</title><g id="étoile"/>')],
];

// References to a gradient of the logo itself, in each written form.
const INNER = [`"url('#g')"`, `"url( #g )"`, `"url( '#g' )"`, `'url("#g")'`].map((value) => GOOD.replace('"url(#g)"', value));

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});
const README = `# Made-up connector

This package lets a workspace store a short report and open it again later. Each report includes a title and a summary of the latest changes.

## Capabilities

- Save a report with a title and a summary for the team.
- Open a saved report and review the changes since the last update.
`;
/** What a conforming package of each kind holds beside its README, its logo and the common fields. */
const OF_KIND = {
  agent: { files: { "cinatra/oas.json": '{ "component_type": "Flow" }' } },
  connector: {
    files: { "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }), "src/index.ts": "export const made = 1;\n" },
  },
  artifact: { cinatra: { artifact: { accepts: { dashboard: true } } }, files: {} },
  skill: { files: { "skills/made-up/SKILL.md": "---\nname: made-up\ndescription: Writes a short report about the latest changes.\n---\n\n# Made up\n\nWrite a short report.\n" } },
  workflow: { files: {} },
};
/** A package of `kind` in which no road finds anything, with `logo` as the file of its logo. */
const packageOf = (logo, { kind = "connector", declared = `./${FILE}`, published = true } = {}) => ({
  "README.md": README,
  "package.json": JSON.stringify({
    name: `@example-org/made-up-${kind}`, version: "0.1.0", license: "MIT", files: ["src", "cinatra", "skills", ...(published ? ["assets"] : [])],
    cinatra: { apiVersion: "cinatra.ai/v1", kind, ...(kind === "artifact" ? {} : { sdkAbiRange: "^2" }), ...OF_KIND[kind].cinatra, ...(declared ? { logo: declared } : {}) },
  }),
  ...OF_KIND[kind].files,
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
/** Every finding, in short. Nothing is left out. */
const brief = (findings) => findings.map((f) => [f.rule, f.file, f.severity]);
const REFUSED = [[TOO_LARGE, FILE, undefined]];
const HINTED = [[HINT, FILE, "advisory"]];

const entry = (files) => checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings;
const repository = (root) => runConformanceGate({ packageDir: root, sdkRoot, baseline: {} });
const installation = (root, kind = "connector") => readKindRoleFindingsFromStore(root, kind);
const host = (root) => resolveDeclaredLogoInPackage(root, `./${FILE}`);

/** Each road reports exactly `expected` about the package: a refusal on all three, a hint on the two that give hints. */
async function expectReport(files, expected, name) {
  const root = onDisk(files);
  const refusals = expected.filter(([, , severity]) => severity !== "advisory");
  const hints = expected.filter(([, , severity]) => severity === "advisory");
  expect(brief(entry(files)), name).toEqual(expected);
  const { blocking, advisory } = repository(root);
  expect({ blocking: brief(blocking), advisory: brief(advisory) }, name).toEqual({ blocking: refusals, advisory: hints });
  expect(brief(await installation(root, JSON.parse(files["package.json"]).cinatra.kind)), name).toEqual(refusals);
}
/** Whether the host gives a picture of the logo: the file itself, as an SVG data address and without an error. */
function isShown(files) {
  const { dataUri, error } = host(onDisk(files));
  if (dataUri === null) return false;
  expect({ dataUri, error }).toEqual({ dataUri: `data:image/svg+xml;base64,${Buffer.from(files[FILE].trim()).toString("base64")}`, error: null });
  return true;
}
/** How often `run` opens each file of the folder `root`, by its path in the folder. */
async function opensOf(root, run) {
  const from = opened.length;
  await run(root);
  const folder = `${root.split("/").at(-1)}/`;
  const opens = {};
  for (const path of opened.slice(from).filter((p) => p.includes(folder))) {
    const rel = path.slice(path.indexOf(folder) + folder.length);
    opens[rel] = (opens[rel] ?? 0) + 1;
  }
  return opens;
}

describe("the package of these tests", () => {
  // red-first-pin: is a conforming one without a logo
  it("is a conforming one without a logo", () => expectReport(packageOf("", { declared: null }), []), TIMEOUT);
});

describe("a logo that the host does not show", () => {
  it.each(NOT_SHOWN)("gives a hint and refuses nothing when it %s", async (_, text) => {
    const files = packageOf(text);
    expect(host(onDisk(files))).toMatchObject({ dataUri: null, error: expect.stringContaining("REJECTED") });
    await expectReport(files, HINTED);
  }, TIMEOUT);

  it("gives the hint, and beyond the size the refusal, as the only finding for a conforming package of every kind", async () => {
    expect(Object.keys(OF_KIND).sort()).toEqual([...EXTENSION_KINDS].sort());
    for (const kind of EXTENSION_KINDS) {
      await expectReport(packageOf(GOOD, { kind }), [], kind);
      await expectReport(packageOf("PNG", { kind }), HINTED, kind);
      await expectReport(packageOf(ofSize(LIMIT + 1), { kind }), REFUSED, kind);
      const [hint] = entry(packageOf("PNG", { kind }));
      expect(hint.detail).toContain("This is a hint and refuses nothing");
      expect(hint.detail).toContain("export it again as a plain SVG");
    }
  }, TIMEOUT);
});

describe("a logo beyond the size", () => {
  it("is refused on every road, with how to correct it", async () => {
    const files = packageOf(ofSize(LIMIT + 1));
    expect(isShown(files)).toBe(false);
    await expectReport(files, REFUSED);
    expect(entry(files)[0].detail).toContain("Export the logo again as a smaller SVG");
  }, TIMEOUT);

  // red-first-pin: of exactly the size is accepted and shown
  it("of exactly the size is accepted and shown", async () => {
    const files = packageOf(ofSize(LIMIT));
    expect(Buffer.byteLength(files[FILE])).toBe(LIMIT);
    expect(isShown(files)).toBe(true);
    await expectReport(files, []);
  }, TIMEOUT);
});

describe("no logo is refused for its content", () => {
  it.each(VALID_NOT_SHOWN)("%s: gives a hint, although the file is valid", async (_, text) => {
    const files = packageOf(text);
    expect(isShown(files)).toBe(false);
    await expectReport(files, HINTED);
  }, TIMEOUT);

  // red-first-pin: a file that the host shows is accepted on every road
  it("a file that the host shows is accepted on every road", async () => {
    for (const [name, text] of SHOWN) {
      const files = packageOf(text);
      expect(isShown(files), name).toBe(true);
      await expectReport(files, [], name);
    }
  }, TIMEOUT);

  it("a quoted or spaced reference to an inner gradient is shown and accepted on every road", async () => {
    for (const text of INNER) {
      const files = packageOf(text);
      expect(isShown(files), text).toBe(true);
      await expectReport(files, [], text);
    }
  }, TIMEOUT);
});

/** Each road, over a package with `options` and a logo: how often the file is opened, and what is found. The third value: how often for the name rules, which read every published file; the other rules of that road take what they read. */
const ROADS = [
  ["the manifest rules over a folder", (root) => checkManifest(folderTree(root), manifestOf(root), builtInRules())],
  ["the repository check", (root) => Object.values(repository(root)).flat().filter((f) => f?.rule), 1],
  ["the installation", installation],
];
const manifestOf = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

async function overRoad(run, logo, options) {
  const root = onDisk(packageOf(logo, options));
  let found;
  const opens = await opensOf(root, async () => (found = brief(await run(root))));
  return { found, opens: opens[FILE] ?? 0 };
}

describe.each(ROADS)("%s", (_, run, forNames = 0) => {
  it("opens a declared logo within the size once", async () => expect(await overRoad(run, ofSize(LIMIT))).toEqual({ found: [], opens: 1 }), TIMEOUT);

  it("refuses a logo beyond the size; the repository check opens it once, the other roads never", async () => {
    expect(await overRoad(run, ofSize(LIMIT + 1))).toEqual({ found: REFUSED, opens: forNames });
  }, TIMEOUT);
});

it("a picture that no manifest names: the repository check opens it once, the other roads never", async () => {
  for (const [name, run, forNames = 0] of ROADS) expect(await overRoad(run, "PNG", { declared: null }), name).toEqual({ found: [], opens: forNames });
}, TIMEOUT);

// The name rules do not read an unpublished file, so here an open would be one of another rule.
it("the repository check never opens an unpublished picture that is beyond the size or that no manifest names", async () => {
  const [, run] = ROADS[1];
  const refused = [...REFUSED, ["manifest.logo-out-of-scope", "package.json", undefined]];
  expect(await overRoad(run, ofSize(LIMIT + 1), { published: false })).toEqual({ found: refused, opens: 0 });
  expect(await overRoad(run, "PNG", { published: false, declared: null })).toEqual({ found: [], opens: 0 });
}, TIMEOUT);

it("the repository check opens each published file of every kind once for all rules", async () => {
  for (const kind of EXTENSION_KINDS) {
    const files = packageOf(GOOD, { kind });
    const { "package.json": manifest, ...opens } = await opensOf(onDisk(files), repository);
    // The step before npm's run reads the manifest once more.
    expect(manifest, kind).toBe(2);
    expect(opens, kind).toEqual(Object.fromEntries(Object.keys(files).filter((rel) => rel !== "package.json").map((rel) => [rel, 1])));
  }
}, TIMEOUT);

describe("the rules over a list of files", () => {
  /** The findings, and whether the bytes of the logo were asked for. */
  function over(files) {
    const read = [];
    const list = Object.entries(files).map(([path, text]) => ({ path, size: text.length, get bytes() { read.push(path); return Buffer.from(text); } }));
    return { found: brief(checkManifest(packageTree(list), JSON.parse(files["package.json"]), builtInRules())), read: read.includes(FILE) };
  }
  it("read a declared logo within the size, and never one beyond it", () => {
    expect(over(packageOf("PNG"))).toEqual({ found: HINTED, read: true });
    expect(over(packageOf(ofSize(LIMIT + 1)))).toEqual({ found: REFUSED, read: false });
    expect(over(packageOf("PNG", { declared: null }))).toEqual({ found: [], read: false });
  });
});
