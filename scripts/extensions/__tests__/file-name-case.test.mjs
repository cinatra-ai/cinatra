// The rule manifest.file-name-case (cinatra#7010): a file or folder that differs
// from a name the check looks up only in capitals is reported, in a list of
// files, in a folder and in the published files. One test per row of the table.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkExtensionFiles } from "../../../packages/extensions/check/src/index.mjs";
import { runConformanceGate } from "../conformance-gate.mjs";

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
function inFolder(files, prepare = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "file-name-case-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  prepare(root);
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
  ["the entry of an artifact renderer", "artifact", { cinatra: display("./ui/detail.tsx") }, "ui/Detail.tsx", "ui/detail.tsx", code],
  ["the entry of an artifact renderer without its ending", "artifact", { cinatra: display("./ui/detail") }, "ui/Detail.tsx", "ui/detail.tsx", code],
  ["the index file of an artifact renderer", "artifact", { cinatra: display("./ui/detail") }, "ui/detail/Index.tsx", "ui/detail/index.tsx", code],
  ["the entry of a registry item", "artifact", { cinatra: item("./ui/card.tsx") }, "UI/card.tsx", "ui/card.tsx", code],
  ["the entry of a chat view", "connector", { cinatra: view("./src/view") }, "src/View.tsx", "src/view.tsx", code],
];

describe("a name that differs from an expected one only in capitals", () => {
  it.each(ROWS)("reports %s", (_, kind, options, spelled, exact, text) => {
    const files = packageOf(kind, options);
    expect(named(inList({ ...files, [spelled]: text }))).toEqual([[spelled, exact]]);
    expect(named(inList({ ...files, [exact]: text }))).toEqual([]);
    // Beside the exact name it is none, nor is one that differs in folder and file.
    expect(named(inList({ ...files, [exact]: text, [spelled]: text }))).toEqual([]);
    const every = exact.replace(/(^|\/)[a-z]/g, (start) => start.toUpperCase());
    expect(named(inList({ ...files, [exact]: text, [every]: text }))).toEqual([]);
  });

  it.each([
    ["a flow file, of any kind", "connector", { files: {} }, "Cinatra", "cinatra", "flow.json"],
    ["any file of cinatra/ of an agent", "agent", { files: {} }, "CINATRA", "cinatra", "notes.md"],
    ["the skills of an agent", "agent", {}, "Skills", "skills", "made-up/SKILL.md"],
    ["the source folder of an agent", "agent", {}, "Src", "src", "notes.md"],
    ["the copies of design primitives in a skill", "skill", {}, "src/Components/ui", "src/components/ui", "button.ts"],
  ])("reports the folder of %s once", (_, kind, options, spelled, exact, file) => {
    const files = packageOf(kind, options);
    expect(named(inList({ ...files, [`${spelled}/${file}`]: "{}", [`${spelled}/second-${file}`]: "{}" }))).toEqual([[spelled, exact]]);
    expect(named(inList({ ...files, [`${exact}/${file}`]: "{}" }))).toEqual([]);
    expect(named(inList({ ...files, [`${exact}/${file}`]: "{}", [`${spelled}/${file}`]: "{}" }))).toEqual([]);
  });

  it("reports the folder a setup page path names", () => {
    const files = packageOf("skill");
    expect(named(inList({ ...files, "src/Setup-Page.tsx/a.ts": code }))).toEqual([["src/Setup-Page.tsx", "src/setup-page.tsx"]]);
  });

  it("answers a package.json in other capitals with that finding alone", () => {
    const { "package.json": manifest, ...rest } = packageOf("connector");
    const misnamed = { ...rest, "Package.json": manifest, "src/Setup-page.tsx": code };
    expect(() => inList(misnamed)).not.toThrow();
    expect(inList(misnamed).map((f) => [f.rule, f.file, f.item])).toEqual([[RULE, "Package.json", "package.json"]]);
    expect(() => inList(rest)).toThrow("holds no package.json");
  });

  it("reports every spelling, and says which name is expected", () => {
    const files = packageOf("connector", { files: { "cinatra/config.json": null, "cinatra/CONFIG.json": ACCESS, "cinatra/Config.json": ACCESS } });
    const findings = inList(files);
    expect(named(findings)).toEqual([["cinatra/CONFIG.json", "cinatra/config.json"], ["cinatra/Config.json", "cinatra/config.json"]]);
    expect(findings.find((f) => f.rule === RULE).detail).toContain('"cinatra/CONFIG.json" differs only in capitals from "cinatra/config.json"');
  });

  it("reports a display file that is taken first where capitals are ignored", () => {
    const files = packageOf("artifact", { cinatra: display("./ui/detail"), files: { "ui/detail.tsx": code } });
    expect(named(inList({ ...files, "ui/Detail.ts": code }))).toEqual([["ui/Detail.ts", "ui/detail.ts"]]);
    expect(named(inList({ ...files, "ui/Detail.jsx": code }))).toEqual([]);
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
    ["Skills/made-up/SKILL.md", "Skills", "skills", ["agent"], ["connector", "artifact", "skill"]],
    ["Src/notes.md", "Src", "src", ["agent"], ["connector", "artifact", "skill"]],
    ["src/Components/ui/button.ts", "src/Components/ui", "src/components/ui", ["agent", "skill", "workflow"], ["connector", "artifact"]],
  ])("asks for the folder of %s only the kinds the check reads it from", (file, spelled, exact, read, unread) => {
    const of = (kind) => named(inList(packageOf(kind, { files: { [file]: "" } })));
    for (const kind of read) expect(of(kind), kind).toEqual([[spelled, exact]]);
    for (const kind of unread) expect(of(kind), kind).toEqual([]);
  });

  it.each([
    ["the logo", { logo: "./assets/logo.svg" }, "assets/Logo.svg", "assets/logo.svg"],
    ["the server entry", { serverEntry: "./lib/register.ts" }, "lib/Register.ts", "lib/register.ts"],
    ["the entry of a chat view", view("./lib/view.tsx"), "lib/View.tsx", "lib/view.tsx"],
    ["the agent definition", {}, "cinatra/OAS.json", "cinatra/oas.json"],
    ["the folder of a flow file", {}, "Cinatra/flow.json", "cinatra/flow.json"],
  ])("asks every kind for %s", (_, cinatra, spelled, exact) => {
    const expected = spelled === "Cinatra/flow.json" ? ["Cinatra", "cinatra"] : [spelled, exact];
    for (const kind of ["agent", "connector", "artifact", "skill", "workflow"]) {
      expect(named(inList(packageOf(kind, { cinatra, files: { [spelled]: "{}" } }))), kind).toEqual([expected]);
    }
  });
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

  it("reports a folder in other capitals where the exact one holds a folder of the file's name", () => {
    const of = (there) => named(inList(packageOf("agent", { files: { "Skills/a.md": "", [there]: "" } })));
    expect(of("skills/a.md/b.md")).toEqual([["Skills", "skills"]]);
    expect(of("skills/a.md")).toEqual([]);
  });
});

// [what is asked, kind, the file in the misspelled folder, a file of the exact
// folder the rule judges otherwise or not at all, one it judges the same way,
// the folder as spelled, the exact folder]
const BESIDE = [
  ["a flow file beside one whose ending is not read", "connector", "Cinatra/flow.json", "cinatra/flow.JSON", "cinatra/Flow.json", "Cinatra", "cinatra"],
  ["a copy of a design primitive beside a test file", "skill", "src/Components/ui/button.Test.ts", "src/components/ui/button.test.ts", "src/components/ui/Button.Test.ts", "src/Components/ui", "src/components/ui"],
  ["a program file of an agent beside a test file", "agent", "Src/tool.Test.ts", "src/tool.test.ts", "src/Tool.Test.ts", "Src", "src"],
];

describe("a folder in other capitals beside the exact one", () => {
  it.each(BESIDE)("reports %s", (_, kind, file, otherwise, same, spelled, exact) => {
    const of = (there) => named(inList(packageOf(kind, { files: { [file]: "{}", [there]: "{}" } })));
    expect(of(otherwise)).toEqual([[spelled, exact]]);
    expect(of(same)).toEqual([]);
  });
});

describe("the check of a folder", () => {
  it.each([
    ["cinatra/Config.json", "connector", { "cinatra/config.json": null }, "cinatra/config.json", ACCESS],
    ["Cinatra/config.json", "connector", { "cinatra/config.json": null }, "cinatra/config.json", ACCESS],
    ["cinatra/OAS.json", "agent", {}, "cinatra/oas.json", "{}"],
    ["cinatra/Agent.json", "agent", {}, "cinatra/agent.json", "{}"],
    ["Readme.md", "skill", { "README.md": null }, "README.md", README],
  ])("reports %s", (spelled, kind, files, exact, text) => {
    const manifest = { files: ["cinatra", "Cinatra"] };
    expect(named(inFolder(packageOf(kind, { manifest, files: { ...files, [spelled]: text } })))).toEqual([[spelled, exact]]);
    expect(named(inFolder(packageOf(kind, { manifest, files: { ...files, [exact]: text } })))).toEqual([]);
  }, 60_000);

  it.each(["src/Setup-page.tsx", "Src/setup-page.tsx"])("reports the setup page folder %s that holds only a link", (spelled) => {
    const of = (folder, link) =>
      named(
        inFolder(packageOf("skill", { files: { "real.tsx": code } }), (root) => {
          mkdirSync(join(root, folder), { recursive: true });
          if (link) symlinkSync(join(root, "real.tsx"), join(root, folder, "index.tsx"));
        }),
      );
    expect(of(spelled, true)).toEqual([[spelled, "src/setup-page.tsx"]]);
    expect(of(spelled, false)).toEqual([]);
    expect(of("src/setup-page.tsx", true)).toEqual([]);
  }, 60_000);

  // The findings on a page folder `page` in the package's folder `at`, or in a folder outside that `at` links to.
  const pageFolder = (at, page, linked) => {
    const outside = mkdtempSync(join(tmpdir(), "file-name-case-outside-"));
    roots.push(outside);
    return inFolder(packageOf("skill"), (root) => {
      const pages = linked ? outside : join(root, at);
      mkdirSync(join(pages, page), { recursive: true });
      writeFileSync(join(pages, page, "index.tsx"), code);
      if (linked) symlinkSync(outside, join(root, at));
    }).filter((f) => f.rule === RULE || f.rule === "roles.setup-page-file-outside-connector");
  };

  it.each([
    ["Src", "setup-page.tsx", RULE],
    ["Src", "Settings-page.tsx", RULE],
    ["src", "Setup-page.tsx", RULE],
    ["src", "setup-page.tsx", "roles.setup-page-file-outside-connector"],
  ])("reads no page folder behind the link %s to a folder that holds %s", (at, page, rule) => {
    expect(pageFolder(at, page, false).map((f) => f.rule)).toEqual([rule]);
    expect(pageFolder(at, page, true)).toEqual([]);
  }, 60_000);

  it("reads the package folder also through a link", () => {
    const outside = mkdtempSync(join(tmpdir(), "file-name-case-outside-"));
    roots.push(outside);
    let blocking;
    inFolder(packageOf("skill", { files: { "real.tsx": code } }), (root) => {
      mkdirSync(join(root, "src/Setup-page.tsx"), { recursive: true });
      symlinkSync(join(root, "real.tsx"), join(root, "src/Setup-page.tsx/index.tsx"));
      symlinkSync(root, join(outside, "package"));
      blocking = runConformanceGate({ packageDir: join(outside, "package"), sdkRoot: REPO_ROOT, baseline: {} }).blocking;
    });
    expect(named(blocking)).toEqual([["src/Setup-page.tsx", "src/setup-page.tsx"]]);
  }, 60_000);

  it("leaves an old agent definition alone that is not published", () => {
    const files = (published) => packageOf("agent", { manifest: { files: published }, files: { "tools.md": "", "Agent.json": "{}" } });
    expect(named(inFolder(files(["cinatra", "Agent.json"])))).toEqual([["Agent.json", "agent.json"]]);
    expect(named(inFolder(files(["cinatra"])))).toEqual([]);
  }, 60_000);

  // npm gives no list of a package that declares workspaces.
  it("counts every file as published where npm gives no list", () => {
    const files = packageOf("agent", { manifest: { files: ["cinatra"], workspaces: [] }, files: { "Agent.json": "{}" } });
    expect(named(inFolder(files))).toEqual([["Agent.json", "agent.json"]]);
  });
});
