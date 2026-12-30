// The rule manifest.file-name-case (cinatra#7010): a file whose path differs
// from a path the check looks up only in capitals is reported, in a list of
// files, in a folder and in the published files. One test per row of the table.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExtensionFiles, fileNameCaseFindings } from "../../../packages/extensions/check/src/index.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";
import { resolvePacklist } from "../lib/conformance-rules.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const RULE = "manifest.file-name-case";

const README = `# Example extension

This package lets a workspace store a short report and open it again later. Each report includes a title and a summary of the latest changes.

## Capabilities

- Save a report with a title and a summary for the team.
- Open a saved report and review the changes since the last update.
`;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const ACCESS = JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } });
const ASSISTANT = JSON.stringify({
  formatVersion: 1,
  assistant: { abiVersion: 1, displayName: "Made up", preferredTag: "made-up", persona: "Helps.", skillBundle: ["made-up"], launch: { kind: "local" }, delivery: { kind: "host-runtime" } },
});

/** The files of a package of `kind`; `more` adds manifest keys, `files` adds or replaces files (null removes one). */
function packageOf(kind, { cinatra = {}, manifest = {}, files = {} } = {}) {
  const all = {
    "package.json": JSON.stringify({ name: `@example-org/made-up-${kind}`, version: "0.1.0", license: "MIT", ...manifest, cinatra: { apiVersion: "cinatra.ai/v1", kind, ...(kind === "connector" ? { sdkAbiRange: "^2" } : {}), ...cinatra } }),
    "README.md": README,
    ...(kind === "connector" ? { "cinatra/config.json": ACCESS } : {}),
    ...(kind === "agent" ? { "cinatra/config.json": ASSISTANT } : {}),
    ...files,
  };
  return Object.fromEntries(Object.entries(all).filter(([, text]) => text !== null));
}

const named = (findings) => findings.filter((f) => f.rule === RULE).map((f) => [f.file, f.item]);
const inList = (files) => checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).findings;

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** The findings on disk. `packed` says whether npm gives the list of published files: without one the check reads another list, and its own finding on that is filtered out here. */
function inFolder(files, { packed = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "file-name-case-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  expect(Array.isArray(resolvePacklist(root).files), "npm gives the list of published files").toBe(packed);
  const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking;
}

const display = (entry) => ({ artifact: { ui: { abiVersion: 1, sdkAbiRange: "^2.18.0", renderers: { detail: { entry, propsApiVersion: 1 } } } } });
const item = (entry) => ({ artifact: { ui: { abiVersion: 1, sdkAbiRange: "^2.18.0", registryItems: [{ name: "made-up", entry, type: "registry:ui", description: "Made up." }] } } });
const view = (entry) => ({ views: { abiVersion: 1, entries: [{ viewType: "made_up", entry, propsApiVersion: 1 }] } });
const code = "export default null;\n";

// [what the check looks up, package, the name as spelled, the exact name, text]
const ROWS = [
  ["the agent definition beside a valid assistant", "agent", {}, "cinatra/OAS.json", "cinatra/oas.json", "{}"],
  ["the agent definition, its folder", "agent", {}, "Cinatra/oas.json", "cinatra/oas.json", "{}"],
  ["the definition a connector must not declare from", "connector", {}, "cinatra/OAS.json", "cinatra/oas.json", "{}"],
  ["the definition that makes a skill an agent", "skill", {}, "cinatra/oas.JSON", "cinatra/oas.json", "{}"],
  ["the configuration of an agent", "agent", { files: { "cinatra/config.json": null, "cinatra/oas.json": "{}" } }, "cinatra/Config.json", "cinatra/config.json", ASSISTANT],
  ["the configuration of a connector", "connector", { files: { "cinatra/config.json": null } }, "cinatra/Config.json", "cinatra/config.json", ACCESS],
  ["the configuration of a connector, its folder", "connector", { files: { "cinatra/config.json": null } }, "Cinatra/config.json", "cinatra/config.json", ACCESS],
  ["an old agent definition in its folder, beside a valid assistant", "agent", {}, "cinatra/Agent.json", "cinatra/agent.json", "{}"],
  ["an old agent definition at the root", "agent", {}, "Agent.json", "agent.json", "{}"],
  ["a setup page", "skill", {}, "src/Setup-page.tsx", "src/setup-page.tsx", code],
  ["a settings page", "skill", {}, "src/Settings-page.tsx", "src/settings-page.tsx", code],
  ["a skills settings page", "skill", {}, "src/Skills-settings-page.tsx", "src/skills-settings-page.tsx", code],
  ["the README", "skill", { files: { "README.md": null } }, "Readme.md", "README.md", README],
  ["the license file the manifest names", "skill", { manifest: { license: "SEE LICENSE IN Terms.md" } }, "TERMS.md", "Terms.md", "Terms."],
  ["the logo", "skill", { cinatra: { logo: "./assets/logo.svg" } }, "assets/Logo.svg", "assets/logo.svg", SVG],
  ["the server entry", "connector", { cinatra: { serverEntry: "./src/register.ts" } }, "src/Register.ts", "src/register.ts", code],
  ["the server entry through exports", "connector", { cinatra: { serverEntry: "./register" }, manifest: { exports: { "./register": "./src/register.ts" } } }, "Src/register.ts", "src/register.ts", code],
];

describe("a file whose path differs from an expected one only in capitals", () => {
  it.each(ROWS)("reports %s", (_, kind, options, spelled, exact, text) => {
    const files = packageOf(kind, options);
    expect(named(inList({ ...files, [spelled]: text }))).toEqual([[spelled, exact]]);
    expect(named(inList({ ...files, [exact]: text }))).toEqual([]);
    // Beside the exact name it is none, nor is one that differs in folder and file.
    expect(named(inList({ ...files, [exact]: text, [spelled]: text }))).toEqual([]);
    const every = exact.replace(/(^|\/)[a-z]/g, (start) => start.toUpperCase());
    expect(named(inList({ ...files, [exact]: text, [every]: text }))).toEqual([]);
  });

  // Correct packages, and names that are not read yet. Each stands beside a file
  // that is reported, so a rule that reads nothing fails here. The package has no
  // README and no configuration of its own: an exact name would hide a finding.
  it.each([
    ["a folder no rule reads by its name", "agent", {}, ["Docs/notes.md", "Assets/logo.png", "docs/Skills/made-up/SKILL.md", "Skills.md", "Src-old/notes.md"]],
    ["the folders of an agent in another kind of package", "skill", {}, ["Src/notes.md", "Cinatra/flow.json"]],
    ["a folder Skills/ that holds no skill", "skill", {}, ["Skills/notes.md", "Skills/SKILL.md", "Skills/a/b/SKILL.md", "Skills/a/SKILL.md.txt"]],
    ["a file of another name or in another place than a skill's", "skill", {}, ["skills/Skill.md", "skills/a/b/Skill.md", "docs/skills/a/Skill.md", "skills/a/Skill.mdx"]],
    ["the folders of an agent in a connector", "connector", {}, ["Src/a.ts", "src/Components/ui/button.ts"]],
    ["a test file in the folder of primitive copies", "skill", {}, ["src/Components/ui/button.test.ts"]],
    ["an old agent definition in another kind of package", "skill", {}, ["Agent.json", "cinatra/Agent.json"]],
    ["a folder that bears the name of a file", "skill", {}, ["Readme.md/a.md", "cinatra/OAS.json/a.md"]],
    ["a setup page folder of a connector", "connector", {}, ["src/Setup-page.tsx/index.tsx"]],
    ["the renderer and the registry item of a package that is no artifact", "connector", { artifact: { ui: { renderers: { detail: { entry: "./ui/detail.tsx" } }, registryItems: [{ entry: "./ui/card.tsx" }] } } }, ["ui/Detail.tsx", "ui/Card.tsx"]],
    ["a display entry outside the package", "connector", view("../ui/view.tsx"), ["ui/View.tsx"]],
    ["a display entry not written from ./ on", "connector", view("ui/view.tsx"), ["ui/View.tsx"]],
    ["a file that no ending of a display entry names", "connector", view("./src/view"), ["src/View.css", "src/View.test.tsx", "src/View/notes.md", "View.tsx"]],
    ["the capital of a letter outside A to Z", "skill", { logo: "./assets/\u00e9t\u00e9.svg" }, ["assets/\u00c9t\u00e9.svg"]],
    ["a logo that is no svg file", "skill", { logo: "./assets/logo.png" }, ["assets/Logo.png"]],
    ["a folder below node_modules of an agent", "agent", {}, ["node_modules/helper/Cinatra/flow.json"]],
    ["a file of another package below node_modules", "agent", {}, ["node_modules/helper/cinatra/OAS.json", "node_modules/helper/Package.json", "node_modules/helper/Readme.md"]],
    ["another name", "skill", { logo: "./assets/logo.svg" }, ["assets/Logo-dark.svg", "Logo.svg", "docs/README.MD", "License.md"]],
    ["a logo outside the package", "skill", { logo: "../assets/logo.svg" }, ["assets/Logo.svg"]],
  ])("passes %s", (_, kind, cinatra, paths) => {
    for (const some of [paths, ...paths.map((path) => [path])]) {
      const files = packageOf(kind, { cinatra, files: { "README.md": null, "cinatra/config.json": null, ...Object.fromEntries(some.map((path) => [path, "{}"])) } });
      expect(named(inList(files)), some.join()).toEqual([]);
      expect(named(inList({ ...files, "cinatra/OAS.json": "{}" })), some.join()).toEqual([["cinatra/OAS.json", "cinatra/oas.json"]]);
    }
  });

  it("passes a file that an import or an export of the package names in other capitals", () => {
    const files = packageOf("artifact", {
      cinatra: display("./ui/detail"),
      manifest: { exports: { "./ui/detail": "./lib/detail.tsx" } },
      files: { "ui/detail.tsx": code, "lib/Detail.tsx": code, "src/a.ts": 'import "./helper";\n', "src/Helper.ts": code },
    });
    expect(named(inList(files))).toEqual([]);
    expect(named(inList({ ...files, "cinatra/OAS.json": "{}" }))).toEqual([["cinatra/OAS.json", "cinatra/oas.json"]]);
  });

  it("compares a path that has a letter outside A to Z in its other letters", () => {
    const files = packageOf("connector", { cinatra: { serverEntry: "./src/\u0130stanbul/register.ts" }, files: { "src/\u0130stanbul/Register.ts": code } });
    expect(named(inList(files))).toEqual([["src/\u0130stanbul/Register.ts", "src/\u0130stanbul/register.ts"]]);
  });

  it("answers a package.json in other capitals with that finding alone", () => {
    const { "package.json": manifest, ...rest } = packageOf("connector");
    const misnamed = { ...rest, "Package.json": manifest, "cinatra/OAS.json": "{}" };
    expect(() => inList(misnamed)).not.toThrow();
    expect(inList(misnamed).map((f) => [f.rule, f.file, f.item])).toEqual([[RULE, "Package.json", "package.json"]]);
    expect(checkExtensionFiles(Object.entries(misnamed).map(([path, text]) => ({ path, bytes: Buffer.from(text) }))).endedEarly).toBe(true);
    expect(() => inList(rest)).toThrow("holds no package.json");
    // With the manifest under its name the other file is the finding.
    expect(named(inList({ ...misnamed, "package.json": manifest }))).toEqual([["cinatra/OAS.json", "cinatra/oas.json"]]);
  });

  it("reports every spelling, and says which name is expected", () => {
    const files = packageOf("connector", { files: { "cinatra/config.json": null, "cinatra/CONFIG.json": ACCESS, "cinatra/Config.json": ACCESS } });
    const findings = inList(files);
    expect(named(findings)).toEqual([["cinatra/CONFIG.json", "cinatra/config.json"], ["cinatra/Config.json", "cinatra/config.json"]]);
    expect(findings.find((f) => f.rule === RULE).detail).toContain('"cinatra/CONFIG.json" differs only in capitals from "cinatra/config.json"');
  });

  it("asks for an old agent definition only where the check judges it", () => {
    const withDefinition = packageOf("agent", { files: { "cinatra/config.json": null, "cinatra/oas.json": "{}" } });
    expect(named(inList({ ...withDefinition, "Agent.json": "{}", "cinatra/Agent.json": "{}", "cinatra/Config.json": ASSISTANT }))).toEqual([["cinatra/Config.json", "cinatra/config.json"]]);
  });

  it("asks a connector for no setup page and a skill for no configuration", () => {
    expect(named(inList(packageOf("connector", { files: { "src/Setup-page.tsx": code, "cinatra/OAS.json": "{}" } })))).toEqual([["cinatra/OAS.json", "cinatra/oas.json"]]);
    expect(named(inList(packageOf("skill", { files: { "src/Setup-page.tsx": code, "cinatra/Config.json": "{}" } })))).toEqual([["src/Setup-page.tsx", "src/setup-page.tsx"]]);
  });

  it.each([
    ["the logo", { logo: "./assets/logo.svg" }, "assets/Logo.svg", "assets/logo.svg"],
    ["the server entry", { serverEntry: "./lib/register.ts" }, "lib/Register.ts", "lib/register.ts"],
    ["the agent definition", {}, "cinatra/OAS.json", "cinatra/oas.json"],
  ])("asks every kind for %s", (_, cinatra, spelled, exact) => {
    for (const kind of ["agent", "connector", "artifact", "skill", "workflow"]) {
      expect(named(inList(packageOf(kind, { cinatra, files: { [spelled]: "{}" } }))), kind).toEqual([[spelled, exact]]);
    }
  });
});

describe("the file of a display entry", () => {
  const KINDS = ["agent", "connector", "artifact", "skill", "workflow"];
  // [the entry, the file as spelled, the exact name]
  const ENTRIES = [
    ["./ui/detail.tsx", "ui/Detail.tsx", "ui/detail.tsx"],
    ["./ui/detail.tsx", "UI/detail.tsx", "ui/detail.tsx"],
    ["./ui/Detail.tsx", "ui/detail.tsx", "ui/Detail.tsx"],
    ["./ui/detail", "ui/Detail.tsx", "ui/detail.tsx"],
    ["./ui/detail", "ui/detail.TS", "ui/detail.ts"],
    ["./ui/detail.v2", "ui/Detail.v2.tsx", "ui/detail.v2.tsx"],
    ["./ui/detail.js", "ui/Detail.ts", "ui/detail.ts"],
    ["./ui/detail", "ui/Detail/index.tsx", "ui/detail/index.tsx"],
    ["./ui/detail", "ui/detail/Index.ts", "ui/detail/index.ts"],
  ];
  it.each(ENTRIES)("%s is reported as %s, for a renderer, a registry item and a chat view", (entry, spelled, exact) => {
    for (const [kind, cinatra] of [["artifact", display(entry)], ["artifact", item(entry)], ...KINDS.map((each) => [each, view(entry)])]) {
      const files = (paths) => packageOf(kind, { cinatra, files: { "README.md": null, "cinatra/config.json": null, ...Object.fromEntries(paths.map((path) => [path, code])) } });
      const findings = inList(files([spelled]));
      expect(named(findings), kind).toEqual([[spelled, exact]]);
      // Beside the finding that the entry has no file.
      expect(findings.filter((f) => f.rule.endsWith("entry-unresolved")), kind).toHaveLength(1);
      expect(named(inList(files([exact]))), kind).toEqual([]);
      expect(named(inList(files([exact, spelled]))), kind).toEqual([]);
    }
  });

  it("is reported once for each spelling, and only the first that the check would take", () => {
    const files = { "ui/Detail.tsx": code, "ui/DETAIL.tsx": code, "ui/Detail.jsx": code, "ui/Detail/index.ts": code };
    // The folder counts first, and beside it a file with an ending comes before its index file.
    expect(named(inList(packageOf("artifact", { cinatra: display("./ui/detail"), files })))).toEqual([["ui/DETAIL.tsx", "ui/detail.tsx"], ["ui/Detail.tsx", "ui/detail.tsx"]]);
  });

  it("is no finding beside an entry that has a file under another ending", () => {
    expect(named(inList(packageOf("connector", { cinatra: view("./src/view"), files: { "src/view/index.tsx": code, "src/View.tsx": code } })))).toEqual([]);
    expect(named(inList(packageOf("connector", { cinatra: view("./src/view"), files: { "src/View.tsx": code } })))).toEqual([["src/View.tsx", "src/view.tsx"]]);
  });

  it("is judged for each of several entries, and says what it is", () => {
    const both = { ...display("./ui/detail"), ...view("./src/view") };
    both.artifact.ui.registryItems = item("./ui/card").artifact.ui.registryItems;
    const findings = inList(packageOf("artifact", { cinatra: both, files: { "ui/Detail.tsx": code, "ui/Card.tsx": code, "src/View.tsx": code } })).filter((f) => f.rule === RULE);
    expect(findings.map((f) => f.detail.match(/"[^"]+" \(([^)]+)\)/)[1])).toEqual(["the entry of an artifact renderer", "the entry of a registry item", "the entry of a chat view"]);
  });

  it("passes a manifest whose display entries have another form", () => {
    for (const cinatra of [{ views: null }, { views: "a" }, { views: { entries: "a" } }, { views: { entries: [null, "a", {}, { entry: 1 }] } }, { artifact: { ui: null } }, { artifact: { ui: { renderers: null, registryItems: { a: null } } } }]) {
      expect(named(inList(packageOf("artifact", { cinatra, files: { "a.tsx": code } }))), JSON.stringify(cinatra)).toEqual([]);
    }
  });

  it("is reported on disk, published or not", () => {
    for (const published of [["ui"], ["docs"]]) {
      const of = (path) => named(inFolder(packageOf("artifact", { cinatra: display("./ui/detail"), manifest: { files: published }, files: { [path]: code } })));
      expect(of("ui/Detail.tsx")).toEqual([["ui/Detail.tsx", "ui/detail.tsx"]]);
      expect(of("ui/detail.tsx")).toEqual([]);
    }
  }, 60_000);

  it("is reported where only the other spelling is published", () => {
    const all = ["package.json", "src/view.tsx", "src/View.tsx"];
    const of = (published) => named(fileNameCaseFindings({ cinatra: { kind: "connector", ...view("./src/view") } }, all, { published }));
    expect(of(["package.json", "src/View.tsx"])).toEqual([["src/View.tsx", "src/view.tsx"]]);
    expect(of([...all])).toEqual([]);
  });
});

describe("the file that an import below the server entry names", () => {
  /** A connector whose server entry has the text `entry`. */
  const loading = (entry, files = {}, manifest = {}) =>
    packageOf("connector", { cinatra: { serverEntry: "./src/register.ts" }, manifest, files: { "src/register.ts": `${entry}\nexport default null;\n`, ...files } });

  const without = (files, name) => Object.fromEntries(Object.entries(files).filter(([one]) => one !== name));

  // [form, text of the server entry, the name as spelled, the exact name, the name the import should have where its ending is wrong too]
  it.each([
    ["an import without an ending", 'import "./lib/helper";', "src/lib/Helper.ts", "src/lib/helper.ts"],
    ["an import, the folder in other capitals", 'import { a } from "./lib/helper";', "src/Lib/helper.ts", "src/lib/helper.ts"],
    ["an import that has the capitals itself", 'import a from "./Helper";', "src/helper.mjs", "src/Helper.mjs"],
    ["an import of the built name of a source", 'import "./helper.js";', "src/Helper.tsx", "src/helper.tsx"],
    ["an import with the file's own ending", 'import "../lib/helper.mjs";', "lib/HELPER.mjs", "lib/helper.mjs"],
    ["an import of a folder", 'import "./lib";', "src/Lib/index.ts", "src/lib/index.ts"],
    ["a re-export", 'export * from "./helper";', "src/Helper.ts", "src/helper.ts"],
    ["an import() call", 'export const a = () => import("./helper");', "src/Helper.ts", "src/helper.ts"],
    ["an import of a name and a type", 'import { type A } from "./helper";', "src/Helper.ts", "src/helper.ts"],
    ["an import() call with a plain template", "export const a = () => import(`./helper`);", "src/Helper.ts", "src/helper.ts"],
    ["an import() call, the name in brackets", 'export const a = () => import(("./helper"));', "src/Helper.ts", "src/helper.ts"],
    ["an import() call, the name with a type", 'export const a = () => import("./helper" as const);', "src/Helper.ts", "src/helper.ts"],
    ["an import() call, the name with another type", 'export const a = () => import(("./helper" satisfies string));', "src/Helper.ts", "src/helper.ts"],
    ["an import() call, the name with a mark", 'export const a = () => import("./helper"!);', "src/Helper.ts", "src/helper.ts"],
    ["an import of the built name, its ending in capitals", 'import "./helper.JS";', "src/Helper.ts", "src/helper.ts", "src/helper.js"],
    ["an import of the built name of a view, its ending in capitals", 'import "./helper.JS";', "src/Helper.tsx", "src/helper.tsx", "src/helper.js"],
    ["an import of the built name with .Mjs", 'import "./helper.Mjs";', "src/Helper.mts", "src/helper.mts", "src/helper.mjs"],
    ["an import of the built name with .CJS", 'import "./helper.CJS";', "src/Helper.cts", "src/helper.cts", "src/helper.cjs"],
    ["an import of the built name with .JSX", 'import "./helper.JSX";', "src/Helper.tsx", "src/helper.tsx", "src/helper.jsx"],
    ["an import of a file whose own ending is in capitals", 'import "./helper.JS";', "src/helper.js", "src/helper.JS"],
    ["an import of the built name of a source with an ending in capitals", 'import "./helper.js";', "src/helper.TS", "src/helper.ts"],
    ["an import without an ending of a file with one in capitals", 'import "./helper";', "src/helper.MJS", "src/helper.mjs"],
    ["an import of a folder whose index file has an ending in capitals", 'import "./lib";', "src/lib/index.TSX", "src/lib/index.tsx"],
    ["an import of a folder with an index file in JSX", 'import "./lib";', "src/lib/Index.tsx", "src/lib/index.tsx"],
  ])("is reported for %s", (_, entry, spelled, exact, built) => {
    const ending = built ? [["src/register.ts", built]] : [];
    // The file that is found imports another one, whose name is wrong too: it is read, with a finding of its own or without.
    const files = (...names) => loading(entry, Object.fromEntries(names.flatMap((name) => [[name, 'export const child = () => import("./child");\n'], [posix.join(posix.dirname(name), "Child.ts"), code]])));
    const child = (name) => [posix.join(posix.dirname(name), "Child.ts"), posix.join(posix.dirname(exact), "child.ts")];
    expect(named(inList(files(spelled)))).toEqual([...ending, [spelled, exact], child(spelled)]);
    expect(named(inList(files(exact)))).toEqual([...ending, child(exact)]);
    expect(named(inList(files(exact, spelled)))).toEqual([...ending, ...[...new Set([exact, spelled].map((name) => posix.dirname(name)))].map((folder) => child(posix.join(folder, "x"))).sort()]);
  });

  it("an ending in capitals is reported at each file that imports so, and only where a source is built into the name", () => {
    const findings = (files) => inList(files).filter((f) => f.rule === "manifest.file-name-case");
    const two = loading('import "./helper.JS?v=1";\nimport "./other";', { "src/helper.ts": code, "src/other.ts": 'export const a = () => import("./helper.Js");\n' });
    const finding = (file, spec) => ({
      rule: "manifest.file-name-case", file, item: "src/helper.js",
      detail: `the module "${spec}" that "${file}" imports leads to "src/helper.ts" only where capitals are ignored. Write its ending in small letters ("src/helper.js"); another system does not find the built file.`,
    });
    expect(findings(two)).toMatchObject([finding("src/register.ts", "./helper.JS?v=1"), finding("src/other.ts", "./helper.Js")]);
    for (const file of ["src/helper.JS", "src/helper.JS.ts", "src/helper.JS/index.ts"]) {
      expect(findings(loading('import "./helper.JS";', { [file]: code })), file).toEqual([]);
      expect(findings(loading('import "./helper.JS";', { [file]: code, "src/helper.ts": code })), file).toEqual([]);
    }
    expect(findings(loading('import "./helper.js";', { "src/helper.ts": code }))).toEqual([]);
  });

  const FORMS = { import: (spec) => `import "${spec}";`, "import()": (spec) => `export const a = () => import("${spec}");` };

  // [name, the folder it names, seen from src/sub/loads.ts]
  it.each([
    [".", "src/sub/"],
    ["..", "src/"],
    ["./", "src/sub/"],
    ["../..", ""],
  ])("is reported for the index file of the folder that %j names, in each form", (spec, folder) => {
    for (const [form, load] of Object.entries(FORMS)) {
      const files = (index) => loading('import "./sub/loads";', { "src/sub/loads.ts": load(spec), ...(index && { [`${folder}${index}`]: code }) });
      expect(named(inList(files("Index.js"))), form).toEqual([[`${folder}Index.js`, `${folder}index.js`]]);
      expect(named(inList(files("index.js"))), form).toEqual([]);
    }
  });

  it("a name that ends as a folder leads to no file beside the folder", () => {
    for (const load of Object.values(FORMS)) {
      expect(named(inList(loading(load("./lib/"), { "src/Lib.ts": code })))).toEqual([]);
      expect(named(inList(loading(load("./lib/"), { "src/lib.ts": code, "src/lib/Index.ts": code })))).toEqual([["src/lib/Index.ts", "src/lib/index.ts"]]);
      for (const spec of ["..", "../.", "../sub/.."]) {
        const beside = (name) => named(inList(loading('import "./sub/loads";', { "src/sub/loads.ts": load(spec), [name]: code })));
        expect(beside("Src.ts"), spec).toEqual([]);
        expect(beside("src/Index.ts"), spec).toEqual([["src/Index.ts", "src/index.ts"]]);
      }
    }
  });

  // [the name as written, the file it names, a file it does not name]
  it.each([
    ["./helper.mjs?v=1", "src/helper.mjs", "src/helper.mjs?v=1"],
    ["./helper.mjs#part", "src/helper.mjs", "src/helper.mjs#part"],
    ["./my%20helper.mjs", "src/my helper.mjs", "src/my%20helper.mjs"],
    ["./lib/?v=1", "src/lib/index.mjs", "src/lib/?v=1.mjs"],
    ["./lib//helper.mjs", "src/lib/helper.mjs", "src/helper.mjs"],
    ["./lib//../helper.mjs", "src/lib/helper.mjs", "src/helper.mjs"],
    ["..//helper.mjs", "helper.mjs", "src/helper.mjs"],
    ["./lib/%2E%2E/helper.mjs", "src/helper.mjs", "src/lib/helper.mjs"],
    ["./lib\\\\helper.mjs", "src/lib/helper.mjs", "src/helper.mjs"],
  ])("the name %s is read as an address", (spec, exact, other) => {
    const capital = (name) => name.replace(/[a-z](?=[^/]*$)/, (letter) => letter.toUpperCase());
    for (const load of Object.values(FORMS)) {
      const files = (name) => loading(load(spec), { [name]: code });
      expect(named(inList(files(capital(exact))))).toEqual([[capital(exact), exact]]);
      expect(named(inList(files(exact)))).toEqual([]);
      expect(named(inList(files(capital(other))))).toEqual([]);
    }
  });

  it("is looked up beside a file whose folder has a code in its name", () => {
    const files = (name) => loading('import "./a%2520b/c";', { "src/a%20b/c.ts": 'import "./helper";\n', [name]: code });
    expect(named(inList(files("src/a%20b/Helper.ts")))).toEqual([["src/a%20b/Helper.ts", "src/a%20b/helper.ts"]]);
    expect(named(inList(files("src/a b/Helper.ts")))).toEqual([]);
    const sharp = (name) => loading('import "./a%23b/c";', { "src/a#b/c.ts": 'import "./helper";\n', [name]: code });
    expect(named(inList(sharp("src/a#b/Helper.ts")))).toEqual([["src/a#b/Helper.ts", "src/a#b/helper.ts"]]);
  });

  it("an address that Node refuses names no file, nor does one outside the package", () => {
    const of = (spec, name) => named(inList(loading(`import "${spec}";`, { [name]: code })));
    expect(of("./lib/h%65lper.mjs", "src/lib/Helper.mjs")).toEqual([["src/lib/Helper.mjs", "src/lib/helper.mjs"]]);
    expect(of("./lib%2Fhelper.mjs", "src/lib/Helper.mjs")).toEqual([]);
    expect(of("./lib%2fhelper.mjs", "src/lib/Helper.mjs")).toEqual([]);
    expect(of(".helper.mjs", "src/.Helper.mjs")).toEqual([]);
    expect(of("./%helper.mjs", "src/%Helper.mjs")).toEqual([]);
    expect(of("../../lib/helper.mjs", "lib/Helper.mjs")).toEqual([]);
    expect(of("../../lib/helper.mjs", "Index.mjs")).toEqual([]);
    // The same files, by a name that Node reads and that stays in the package.
    expect(of("./lib/helper.mjs", "src/lib/Helper.mjs")).toEqual([["src/lib/Helper.mjs", "src/lib/helper.mjs"]]);
    expect(of("./.helper.mjs", "src/.Helper.mjs")).toEqual([["src/.Helper.mjs", "src/.helper.mjs"]]);
    expect(of("./%25helper.mjs", "src/%Helper.mjs")).toEqual([["src/%Helper.mjs", "src/%helper.mjs"]]);
    expect(of("../lib/helper.mjs", "lib/Helper.mjs")).toEqual([["lib/Helper.mjs", "lib/helper.mjs"]]);
    expect(of("..", "Index.mjs")).toEqual([["Index.mjs", "index.mjs"]]);
  });

  it("no require() is read, nor a static import of a .cts file, which is built into one", () => {
    const files = (text) => loading('import "./a.cjs";\nimport "./b";', { "src/a.cjs": text("./helper"), "src/b.cts": 'import "./helper";\nexport * from "./helper";\nimport c = require("./helper");\n', "src/Helper.ts": code });
    expect(named(inList(files((spec) => `require("${spec}");\nmodule.require("${spec}");\n`)))).toEqual([]);
    expect(named(inList(files((spec) => `import("${spec}");\n`)))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    const modules = loading('import "./b";', { "src/b.mts": 'import "./helper";\n', "src/Helper.ts": code });
    expect(named(inList(modules))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    const dynamic = loading('import "./b";', { "src/b.cts": 'export const d = () => import("./helper");\n', "src/Helper.ts": code });
    expect(named(inList(dynamic))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
  });

  it("is reported for a file that the entry loads through another, and says which import names it", () => {
    const files = loading('import "./a";', { "src/a.ts": 'import "./b";\n', "src/B.ts": 'import "./c";\n', "src/C.ts": code });
    const findings = inList(files);
    expect(named(findings)).toEqual([["src/B.ts", "src/b.ts"], ["src/C.ts", "src/c.ts"]]);
    expect(findings.find((f) => f.rule === RULE).detail).toContain('(the module "./b" that src/a.ts imports)');
  });

  it("is no finding where nothing of the package is loaded by that name", () => {
    const quiet = loading(
      'import type { A } from "./types";\nexport type { B } from "./types";\n// import "./comment";\nconst text = \'import "./text"\';\nimport "helper";\nimport "./absent";\nimport "./two";',
      { "src/Types.ts": code, "src/Comment.ts": code, "src/Text.ts": code, "src/Helper.ts": code, "src/two.mjs": code, "src/Two.ts": code, "src/alone.ts": 'import "./other";\n', "src/Other.ts": code },
    );
    expect(named(inList(quiet))).toEqual([]);
    expect(named(inList({ ...quiet, "src/Absent.ts": code }))).toEqual([["src/Absent.ts", "src/absent.ts"]]);
    // Each of the files is reported once something is loaded by its name.
    for (const [name, text] of [["Types", 'import { A } from "./types";'], ["Types", 'export { B } from "./types";'], ["Comment", 'import "./comment";'], ["Text", 'import "./text";'], ["Helper", 'import "./helper";'], ["Other", 'import "./alone";']]) {
      const loud = { ...quiet, "src/register.ts": `${quiet["src/register.ts"]}${text}\n` };
      expect(named(inList(loud)), text).toEqual([[`src/${name}.ts`, `src/${name.toLowerCase()}.ts`]]);
    }
    expect(named(inList(without(quiet, "src/two.mjs")))).toEqual([["src/Two.ts", "src/two.ts"]]);
  });

  it("is reported below a server entry whose own name is wrong", () => {
    const files = { ...loading("", { "src/Helper.ts": code }), "src/register.ts": null, "src/Register.ts": 'import "./helper";\n' };
    expect(named(inList(Object.fromEntries(Object.entries(files).filter(([, text]) => text !== null))))).toEqual([["src/Register.ts", "src/register.ts"], ["src/Helper.ts", "src/helper.ts"]]);
  });

  it("an import that leads to the name of a misnamed server entry is looked up as every other", () => {
    const back = 'import "./register.js";\n';
    const entries = [back, `import "./other";\n${back}`, `${back}import "./other";\n`, 'import "./other";\n'];
    for (const entry of entries) {
      const files = { "src/Register.js": entry, "src/register.ts": 'import "./helper";\n', "src/other.ts": back, "src/Helper.ts": code };
      for (const order of [Object.entries(files), Object.entries(files).reverse()]) {
        const all = packageOf("connector", { cinatra: { serverEntry: "./src/register.js" }, files: Object.fromEntries(order) });
        expect(named(inList(all)), entry).toEqual([["src/Register.js", "src/register.js"], ["src/Helper.ts", "src/helper.ts"]]);
        // The entry itself is a name already: without its file no other one is read for it.
        expect(named(inList(without(all, "src/Register.js"))), entry).toEqual([]);
      }
    }
  });

  it("is reported below each file that differs only in capitals from the name, and once below files that import each other", () => {
    const both = loading('import "./helper";', { "src/HELPER.ts": 'import "./one";\n', "src/Helper.ts": 'import "./two";\nimport "./helper";\n', "src/One.ts": code, "src/Two.ts": code });
    expect(named(inList(both))).toEqual([["src/HELPER.ts", "src/helper.ts"], ["src/Helper.ts", "src/helper.ts"], ["src/One.ts", "src/one.ts"], ["src/Two.ts", "src/two.ts"]]);
  });

  it("is looked up beside the name that the importing file should have", () => {
    const files = loading('import "./lib/a";', { "src/Lib/a.ts": 'import "./b";\n', "src/Lib/b.ts": code });
    expect(named(inList(files))).toEqual([["src/Lib/a.ts", "src/lib/a.ts"], ["src/Lib/b.ts", "src/lib/b.ts"]]);
  });

  it("is reported below two files that import each other, and below a file in JSX", () => {
    const circle = loading('import "./a";', { "src/a.ts": 'import "./b";\n', "src/b.ts": 'import "./a";\nimport "./helper";\n', "src/Helper.ts": code });
    expect(named(inList(circle))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    for (const ending of ["tsx", "jsx"]) {
      const view = loading('import "./view";', { [`src/view.${ending}`]: 'import "./helper";\nexport const View = () => <p />;\n', "src/Helper.ts": code });
      expect(named(inList(view)), ending).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    }
  });

  it("is reported in a package of another kind", () => {
    const files = (name) => packageOf("artifact", { cinatra: { serverEntry: "./src/register.ts" }, files: { "src/register.ts": 'import "./helper";\n', [name]: code } });
    expect(named(inList(files("src/Helper.ts")))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    expect(named(inList(files("src/helper.ts")))).toEqual([]);
  });

  it("where two files could be meant, the one is reported that is tried first", () => {
    expect(named(inList(loading('import "./a.js";', { "src/A.js": code, "src/A.ts": code })))).toEqual([["src/A.js", "src/a.js"]]);
    expect(named(inList(loading('import "./lib";', { "src/Lib.ts": code, "src/lib/Index.ts": code })))).toEqual([["src/Lib.ts", "src/lib.ts"]]);
  });

  it("an import of a file below node_modules is met by its exact name, and no import in it is read", () => {
    const files = (name) => loading('import "../node_modules/z/a";', { [name]: 'import "./b";\n', "node_modules/z/A.ts": code, "node_modules/z/B.mjs": code });
    expect(named(inList(files("node_modules/z/a.mjs")))).toEqual([]);
    expect(named(inList(without(files("node_modules/z/a.mjs"), "node_modules/z/a.mjs")))).toEqual([["node_modules/z/A.ts", "node_modules/z/a.ts"]]);
  });

  it("stands before the other findings of the check of a folder", () => {
    const findings = inFolder(loading('import "./helper";', { "src/Helper.ts": code, "README.md": null }));
    expect(findings.length).toBeGreaterThan(1);
    expect(findings.map((f) => f.rule).indexOf(RULE)).toBe(0);
  });

  it("is reported on disk, published or not", () => {
    for (const published of [["src"], ["src/register.ts"]]) {
      expect(named(inFolder(loading('import "./helper";', { "src/Helper.ts": code }, { files: published })))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    }
  });

  it("is reported where only the other spelling is published, and read only where the caller hands over the texts", () => {
    const files = loading('import "./helper";', { "src/helper.ts": code, "src/Helper.ts": code });
    const all = Object.keys(files);
    const published = all.filter((name) => name !== "src/helper.ts");
    const of = (more) => named(fileNameCaseFindings(JSON.parse(files["package.json"]), all, { published, ...more }));
    expect(of({ readText: (name) => files[name] })).toEqual([["src/Helper.ts", "src/helper.ts"]]);
    expect(of({})).toEqual([]);
  });

  it("a file that is imported and is no code is not read: with another ending, or without one", () => {
    const files = loading('import "./a.css";\nimport "./a.json";\nimport "./LICENSE?raw";\nimport "./helper";', { "src/a.css": "a { color: red }\n", "src/a.json": '{ "a": 1 }\n', "src/LICENSE": "Permission is hereby granted, free of charge.\n", "src/Helper.ts": code });
    expect(named(inList(files))).toEqual([["src/Helper.ts", "src/helper.ts"]]);
  });

  it("a loaded file that does not parse is an error of the check of a folder, also one that no other rule reads", () => {
    const root = mkdtempSync(join(tmpdir(), "file-name-case-"));
    roots.push(root);
    // The other rules do not read the name as an address, so they do not come to this file.
    for (const [rel, text] of Object.entries(loading('import "./my%20a.ts";', { "src/my a.ts": "export const = ;\n" }))) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    expect(runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} })).toMatchObject({ infra: true, message: expect.stringContaining("src/my a.ts") });
  });
});

describe("a folder that differs only in capitals from one a rule reads files by", () => {
  const bare = { "README.md": null, "cinatra/config.json": null };
  it.each([
    ["the skills of an agent", "agent", "Skills/made-up/SKILL.md", "Skills/", "skills/"],
    ["the code of an agent", "agent", "Src/notes.md", "Src/", "src/"],
    ["the flow files of an agent", "agent", "Cinatra/flow.json", "Cinatra/", "cinatra/"],
    ["the node_modules in a folder of an agent", "agent", "SKILLS/node_modules/helper/index.js", "SKILLS/", "skills/"],
    ["the primitive copies of an agent", "agent", "src/Components/ui/button.ts", "src/Components/ui/", "src/components/ui/"],
    ["the primitive copies of a skill", "skill", "src/Components/ui/button.ts", "src/Components/ui/", "src/components/ui/"],
    ["the primitive copies of a skill, every part", "skill", "Src/Components/UI/button.ts", "Src/Components/UI/", "src/components/ui/"],
  ])("reports %s once, and none beside the exact folder", (_, kind, path, spelled, exact) => {
    const alone = { ...bare, [path]: "{}" };
    const files = { ...alone, [`${spelled}another.md`]: "" };
    for (const some of [alone, files]) {
      expect(named(inList(packageOf(kind, { files: some })))).toEqual([[spelled, exact]]);
      expect(named(inFolder(packageOf(kind, { manifest: { files: ["docs"] }, files: some })))).toEqual([[spelled, exact]]);
    }
    const right = path.replace(spelled, exact);
    expect(named(inList(packageOf(kind, { files: { ...bare, [right]: "{}" } })))).toEqual([]);
    expect(named(inList(packageOf(kind, { files: { ...files, [right]: "{}" } })))).toEqual([]);
  }, 60_000);

  it("reports the folder of an agent beside a file that bears its name", () => {
    expect(named(inList(packageOf("agent", { files: { ...bare, skills: "", "Skills/a/SKILL.md": "" } })))).toEqual([["Skills/", "skills/"]]);
  });

  it("reports each spelling and each folder", () => {
    const files = { ...bare, "Skills/a/SKILL.md": "", "SKILLS/b/SKILL.md": "", "Src/Components/ui/button.ts": code };
    expect(named(inList(packageOf("agent", { files })))).toEqual([["Src/", "src/"], ["SKILLS/", "skills/"], ["Skills/", "skills/"], ["Src/Components/ui/", "src/components/ui/"]]);
  });

  it("reports a file the check looks up by its own finding, and the folder for the other files", () => {
    const files = { ...bare, "Cinatra/oas.json": "{}" };
    expect(named(inList(packageOf("agent", { files })))).toEqual([["Cinatra/oas.json", "cinatra/oas.json"]]);
    expect(named(inList(packageOf("agent", { files: { ...files, "Cinatra/flow.json": "{}" } })))).toEqual([["Cinatra/oas.json", "cinatra/oas.json"], ["Cinatra/", "cinatra/"]]);
  });

  it("leaves out what an install puts beside package.json", () => {
    // The manifest names a file in there, so a reading that walks the folder gives a finding.
    const spelled = "node_modules/helper/Logo.svg";
    const files = packageOf("agent", { cinatra: { logo: "./node_modules/helper/logo.svg" }, manifest: { files: ["docs"] }, files: { ...bare, [spelled]: SVG } });
    expect(named(inList(files))).toEqual([[spelled, "node_modules/helper/logo.svg"]]);
    expect(named(inFolder(files))).toEqual([]);
  }, 60_000);

  // Agent.json is not published, Skills/ is not published, and Cinatra/Agent.json is: each list gives a part.
  const own = [["Cinatra/Agent.json", "cinatra/agent.json"], ["Skills/", "skills/"]];
  it("reports a published old agent definition by its own finding only, on disk", () => {
    const files = { ...bare, "Agent.json": "{}", "Cinatra/Agent.json": "{}", "Skills/a.md": "" };
    expect(named(inFolder(packageOf("agent", { manifest: { files: ["Cinatra"] }, files })))).toEqual(own);
  }, 60_000);

  it("reports a published old agent definition by its own finding only, as two lists", () => {
    const all = ["package.json", "Agent.json", "Cinatra/Agent.json", "Skills/a.md"];
    const published = ["package.json", "Cinatra/Agent.json"];
    expect(named(fileNameCaseFindings({ cinatra: { kind: "agent" } }, all, { published }))).toEqual(own);
  });

  it("asks a package that holds an agent definition for the folders of an agent", () => {
    const skill = (more) => packageOf("skill", { files: { "Skills/notes.md": "", ...more } });
    expect(named(inList(skill({ "cinatra/oas.json": "{}" })))).toEqual([["Skills/", "skills/"]]);
    expect(named(inList(skill({})))).toEqual([]);
  });

  it("says which name is expected", () => {
    const [finding] = inList(packageOf("agent", { files: { ...bare, "Skills/made-up/SKILL.md": "" } })).filter((f) => f.rule === RULE);
    expect(String(finding?.detail)).toContain('"Skills/" differs only in capitals from "skills/"');
  });
});

describe("the place of a skill, skills/<name>/SKILL.md", () => {
  const KINDS = ["agent", "connector", "artifact", "skill", "workflow"];
  const bare = { "README.md": null, "cinatra/config.json": null };
  it.each(KINDS)("reports the folder in other capitals once, in a package of kind %s", (kind) => {
    const files = { ...bare, "Skills/a/SKILL.md": "", "Skills/b/Skill.md": "" };
    expect(named(inList(packageOf(kind, { files })))).toEqual([["Skills/", "skills/"]]);
    // Beside a file in the exact folder it is none.
    expect(named(inList(packageOf(kind, { files: { ...files, "skills/c/SKILL.md": "" } })))).toEqual([]);
  });

  it.each(KINDS)("reports each file in other capitals, in a package of kind %s", (kind) => {
    const files = { ...bare, "skills/a/Skill.md": "", "skills/b/skill.MD": "", "skills/c/SKILL.md": "" };
    expect(named(inList(packageOf(kind, { files })))).toEqual([["skills/a/Skill.md", "skills/a/SKILL.md"], ["skills/b/skill.MD", "skills/b/SKILL.md"]]);
    expect(named(inList(packageOf(kind, { files: { ...files, "skills/a/SKILL.md": "", "skills/b/SKILL.md": "" } })))).toEqual([]);
  });

  it("keeps two skills apart whose names differ only in capitals", () => {
    const files = { ...bare, "skills/A/Skill.md": "", "skills/a/SKILL.md": "" };
    expect(named(inList(packageOf("skill", { files })))).toEqual([["skills/A/Skill.md", "skills/A/SKILL.md"]]);
  });

  it.each([
    ["Skills/a/SKILL.md", "Skills/", "skills/"],
    ["skills/a/Skill.md", "skills/a/Skill.md", "skills/a/SKILL.md"],
  ])("reports %s on disk, published or not", (path, spelled, exact) => {
    for (const files of [["docs"], [path.split("/")[0]]]) {
      expect(named(inFolder(packageOf("skill", { manifest: { files }, files: { ...bare, [path]: "" } })))).toEqual([[spelled, exact]]);
      expect(named(inFolder(packageOf("skill", { manifest: { files }, files: { ...bare, "skills/a/SKILL.md": "" } })))).toEqual([]);
    }
  }, 60_000);

  it("reports a skill that is published only in other capitals", () => {
    const all = ["package.json", "skills/a/SKILL.md", "skills/a/Skill.md"];
    const of = (published) => named(fileNameCaseFindings({ cinatra: { kind: "skill" } }, all, { published }));
    expect(of(["package.json", "skills/a/Skill.md"])).toEqual([["skills/a/Skill.md", "skills/a/SKILL.md"]]);
    expect(of([...all])).toEqual([]);
  });
});

describe("a setup page path that is a folder", () => {
  const bare = { "README.md": null, "cinatra/config.json": null };
  it.each([
    ["src/Setup-page.tsx/", "src/setup-page.tsx/"],
    ["src/Settings-page.tsx/", "src/settings-page.tsx/"],
    ["Src/skills-settings-page.tsx/", "src/skills-settings-page.tsx/"],
  ])("is reported as %s, once", (spelled, exact) => {
    for (const kind of ["skill", "artifact", "workflow"]) {
      const files = { ...bare, [`${spelled}index.tsx`]: code, [`${spelled}parts/a.ts`]: code };
      expect(named(inList(packageOf(kind, { files }))), kind).toEqual([[spelled, exact]]);
      // Beside the exact path, a folder or a file, it is none.
      expect(named(inList(packageOf(kind, { files: { ...files, [`${exact}index.tsx`]: code } }))), kind).toEqual([]);
      expect(named(inList(packageOf(kind, { files: { ...files, [exact.slice(0, -1)]: code } }))), kind).toEqual([]);
    }
  });

  it("is reported on disk", () => {
    const of = (path) => named(inFolder(packageOf("skill", { files: { ...bare, [path]: code } })));
    expect(of("src/Setup-page.tsx/index.tsx")).toEqual([["src/Setup-page.tsx/", "src/setup-page.tsx/"]]);
    expect(of("src/setup-page.tsx/index.tsx")).toEqual([]);
  }, 60_000);
});

// Two names that differ only in capitals cannot stand in one folder on every
// file system, so the package's files and its published files are given as lists.
// Without the rule there is no such module, and so no finding.
describe("the files of a package and its published files", () => {
  const files = ["package.json", "cinatra/config.json", "cinatra/OAS.json"];
  const exact = "cinatra/oas.json";
  const of = async (all, published) => {
    const { fileNameCaseFindings = () => [] } = await import("../../../packages/extensions/check/src/file-name-case.mjs").catch(() => ({}));
    return named(fileNameCaseFindings({ cinatra: { kind: "agent" } }, all, { published }));
  };

  it("reports a published name where the exact one is not published", async () => {
    expect(await of([...files, exact], files)).toEqual([["cinatra/OAS.json", exact]]);
    expect(await of([...files, exact], [...files, exact])).toEqual([]);
  });

  it("asks for an old agent definition where the definition is not published", async () => {
    const old = ["package.json", "cinatra/config.json", "Agent.json"];
    expect(await of([...old, exact], old)).toEqual([["Agent.json", "agent.json"]]);
    expect(await of([...old, exact], [...old, exact])).toEqual([]);
  });

  it("reports a name that is not published", async () => {
    expect(await of(files, ["package.json", "cinatra/config.json"])).toEqual([["cinatra/OAS.json", exact]]);
  });
});

describe("a folder that bears the name of a file is not that file", () => {
  it.each([
    ["Agent.json", "agent.json", "agent", "cinatra/oas.json"],
    ["cinatra/Agent.json", "cinatra/agent.json", "agent", "cinatra/oas.json"],
    ["cinatra/OAS.json", "cinatra/oas.json", "skill", "cinatra/oas.json"],
    ["cinatra/Config.json", "cinatra/config.json", "connector", "cinatra/config.json"],
  ])("reports %s", (spelled, exact, kind, name) => {
    const of = (there) => named(inList(packageOf(kind, { files: { ...(kind === "connector" ? { "cinatra/config.json": null } : {}), [spelled]: "{}", [there]: "{}" } })));
    expect(of(`${name}/notes.md`)).toEqual([[spelled, exact]]);
    expect(of(name)).toEqual([]);
  });
});

describe("the check of a folder", () => {
  it.each([
    ["cinatra/Config.json", "connector", { "cinatra/config.json": null }, "cinatra/config.json", ACCESS],
    ["Cinatra/config.json", "connector", { "cinatra/config.json": null }, "cinatra/config.json", ACCESS],
    ["cinatra/OAS.json", "agent", {}, "cinatra/oas.json", "{}"],
    ["cinatra/Agent.json", "agent", {}, "cinatra/agent.json", "{}"],
    ["Readme.md", "skill", { "README.md": null }, "README.md", README],
    ["src/Setup-page.tsx", "skill", {}, "src/setup-page.tsx", code],
  ])("reports %s", (spelled, kind, files, exact, text) => {
    const manifest = { files: ["cinatra", "Cinatra"] };
    expect(named(inFolder(packageOf(kind, { manifest, files: { ...files, [spelled]: text } })))).toEqual([[spelled, exact]]);
    expect(named(inFolder(packageOf(kind, { manifest, files: { ...files, [exact]: text } })))).toEqual([]);
  }, 60_000);

  it("judges no license file, which this check does not judge", () => {
    const files = packageOf("skill", { manifest: { license: "SEE LICENSE IN Terms.md" }, files: { "TERMS.md": "Terms." } });
    expect(named(inFolder(files))).toEqual([]);
    expect(named(inFolder({ ...files, "cinatra/OAS.json": "{}" }))).toEqual([["cinatra/OAS.json", "cinatra/oas.json"]]);
  }, 60_000);

  it("leaves an old agent definition alone that is not published", () => {
    const files = (published) => packageOf("agent", { manifest: { files: published }, files: { "tools.md": "", "Agent.json": "{}" } });
    expect(named(inFolder(files(["cinatra", "Agent.json"])))).toEqual([["Agent.json", "agent.json"]]);
    expect(named(inFolder(files(["cinatra"])))).toEqual([]);
  }, 60_000);

  // npm gives no list of a package that declares workspaces.
  it("counts every file as published where npm gives no list", () => {
    const files = packageOf("agent", { manifest: { files: ["cinatra"], workspaces: [] }, files: { "Agent.json": "{}" } });
    expect(named(inFolder(files, { packed: false }))).toEqual([["Agent.json", "agent.json"]]);
  });
});

describe("the path cinatra.logo names", () => {
  const judged = (logo, files) => fileNameCaseFindings({ cinatra: { kind: "agent", logo } }, files).map((f) => [f.file, f.item]);
  it("is read with the parts that go up", () => {
    expect(judged("./assets/a/../x.svg", ["Assets/x.svg", "package.json"])).toEqual([["Assets/x.svg", "assets/x.svg"]]);
  });
  it("may end in capitals", () => {
    expect(judged("./assets/x.SVG", ["assets/x.svg", "package.json"])).toEqual([["assets/x.svg", "assets/x.SVG"]]);
  });
  it.each(["/assets/x.svg", "../assets/x.svg", "assets/../../assets/x.svg"])("names no file when it leaves the package: %s", (logo) => {
    expect(judged(logo, ["Assets/x.svg", "package.json"])).toEqual([]);
  });
  it.each([
    ["first", (long) => [long, "package.json"]],
    ["last", (long) => ["package.json", long]],
  ])("is compared with the longest name, which stands %s", (_, files) => {
    expect(judged("assets/logo-of-the-package.svg", files("Assets/logo-of-the-package.svg"))).toEqual([["Assets/logo-of-the-package.svg", "assets/logo-of-the-package.svg"]]);
  });
});

describe("the names the check folds", () => {
  it.each([
    ["one list", (files) => files, 1],
    ["two lists", (files) => [...files], 2],
  ])("once for each list, and a path longer than every file never: %s", (_, published, lists) => {
    const files = ["package.json", "Readme.md", ...Array.from({ length: 1000 }, (_, i) => `Docs/${i}.md`)];
    const logo = `assets/${"A".repeat(50)}.svg`;
    const replace = vi.spyOn(String.prototype, "replace");
    let folded;
    try {
      fileNameCaseFindings({ cinatra: { kind: "agent", logo } }, files, { published: published(files) });
      folded = replace.mock.contexts.map(String).filter((_, i) => String(replace.mock.calls[i][0]) === "/[A-Z]+/g");
    } finally {
      replace.mockRestore();
    }
    const count = new Map(files.map((name) => [name, 0]));
    for (const text of folded) count.set(text, (count.get(text) ?? 0) + 1);
    expect(files.filter((name) => count.get(name) !== lists)).toEqual([]);
    // The other texts are the paths the rule looks up.
    expect([...count].filter(([, n]) => n > lists)).toEqual([]);
    expect(folded.filter((text) => text.length > 12)).toEqual([]);
  });
});
