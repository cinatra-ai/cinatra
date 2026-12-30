// Where the path in `cinatra.logo` lies (cinatra#8247): in a list of files, as the package entry and an installation
// read a package, and in a folder, as the check of a repository reads it. Only the answers are judged.
// `placeInFolder` is read through the module namespace, so this file loads without it too.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as host from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkExtensionFiles, packageTree } from "../../../packages/extensions/check/src/index.mjs";
import { readKindRoleFindingsFromStore } from "../../../src/lib/extension-kind-role-install-gate";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as folderRules from "../lib/conformance-rules.mjs";

const { posix, win32 } = host;
const FOLDER = host.resolve("/packages/one");
const list = packageTree([{ path: "assets/logo.svg", bytes: Buffer.from("<svg/>") }]);

/** The answers as the path library gives them: posix.normalize for a list, the resolve of a system for a folder.
 * One is its own: the package folder with a slash at the end is "" in a list too, as each other spelling of it. */
function inList(path) {
  const at = posix.normalize(path);
  return { inside: !posix.isAbsolute(at) && at !== ".." && !at.startsWith("../"), rel: at === "." || at === "./" ? "" : at.replace(/\/$/, "") };
}
const inFolder = (folder, system) => (path) => {
  const at = system.resolve(folder, path);
  return { inside: at === folder || at.startsWith(`${folder}${system.sep}`), rel: system.relative(folder, at).replaceAll(system.sep, "/") };
};
/** Every path of up to `length` of these parts, joined with each of the separators. */
function pathsOf(parts, length, separators = ["/"]) {
  let paths = [""];
  const all = [];
  for (let i = 0; i < length; i += 1) {
    paths = paths.flatMap((path) => (i === 0 ? parts : separators.flatMap((separator) => parts.map((part) => `${path}${separator}${part}`))));
    all.push(...paths);
  }
  return all;
}
const PATHS = pathsOf(["", ".", "..", "packages", "one", "b.svg", "..."], 5);
const others = (locate, expected, paths = PATHS) => paths.filter((path) => JSON.stringify(locate(path)) !== JSON.stringify(expected(path)));

describe("the place of a path", () => {
  it("is the same in a list of files as posix.normalize gives it", () => {
    expect(PATHS.length).toBeGreaterThan(19_000);
    expect(others(list.locate, inList)).toEqual([]);
  });

  it("is the same in a folder as resolve gives it", () => {
    expect(others(folderRules.folderTree(FOLDER).locate, inFolder(FOLDER, host))).toEqual([]);
  });

  it.each([["Windows", win32, "C:\\packages\\one"], ["the other systems", posix, "/packages/one"]])("follows in a folder the resolve of %s", (_, system, folder) => {
    const paths = pathsOf(["", ".", "..", "one", "b.svg", "C:", "D:", "c:b.svg", "?"], 4, ["/", "\\"]);
    expect(paths.length).toBeGreaterThan(55_000);
    const devices = ["//?/C://../b.svg", "//./C:/../../b.svg", "\\\\one\\b.svg\\\\..\\..\\b.svg"];
    expect(others((path) => folderRules.placeInFolder(folder, path, system), inFolder(folder, system), [...paths, ...devices])).toEqual([]);
  });

  it.each([
    ["assets\\icons/../logo.svg", true, "assets/logo.svg", "logo.svg"],
    ["assets\\logo.svg", true, "assets/logo.svg", "assets\\logo.svg"],
    ["..\\logo.svg", false, "../logo.svg", "..\\logo.svg"],
    ["C:\\packages\\one\\logo.svg", true, "logo.svg", "C:\\packages\\one\\logo.svg"],
  ])("%s: a backslash separates folders on Windows only", (path, inside, onWindows, elsewhere) => {
    expect(folderRules.placeInFolder("C:\\packages\\one", path, win32)).toEqual({ inside, rel: onWindows });
    expect(folderRules.placeInFolder("/packages/one", path, posix)).toEqual({ inside: true, rel: elsewhere });
    expect(list.locate(path)).toEqual({ inside: true, rel: elsewhere });
    expect(folderRules.folderTree(FOLDER).locate(path)).toEqual(inFolder(FOLDER, host)(path));
  });

  it.each([
    ["a/a/a/../logo.svg", true, "a/a/logo.svg"],
    ["a/a/a/../../logo.svg", true, "a/logo.svg"],
    ["a/../assets/./logo.svg", true, "assets/logo.svg"],
    ["./a//logo.svg", true, "a/logo.svg"],
    [".../logo.svg", true, ".../logo.svg"],
    ["a/a/../../../../logo.svg", false, "../../logo.svg"],
    ["../a/../logo.svg", false, "../logo.svg"],
  ])("both readers give the written answer for %s", (path, inside, rel) => {
    expect(list.locate(path)).toEqual({ inside, rel });
    expect(folderRules.folderTree(FOLDER).locate(path)).toEqual({ inside, rel });
  });
});

describe("the finding about cinatra.logo", () => {
  const sdkRoot = fileURLToPath(new URL("../../../", import.meta.url));
  /** A package in which nothing is found, with `logo` as the declared path. Its one picture is assets/logo.svg. */
  const packageWith = (logo) => ({
    "README.md": "# Made-up connector\n\nThis package lets a workspace store a short report and open it again later. Each report includes a title and a summary of the latest changes.\n\n## Capabilities\n\n- Save a report with a title and a summary for the team.\n- Open a saved report and review the changes since the last update.\n",
    "package.json": JSON.stringify({
      name: "@example-org/made-up-connector", version: "0.1.0", license: "MIT", files: ["src", "cinatra", "assets"],
      cinatra: { apiVersion: "cinatra.ai/v1", kind: "connector", sdkAbiRange: "^2", serverEntry: "./src/index.ts", logo },
    }),
    "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
    "src/index.ts": "export const made = 1;\n",
    "assets/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8z"/></svg>',
  });
  const ESCAPES = ["manifest.logo-escapes-package"];
  const NO_FILE = ["manifest.logo-unresolved"];
  let root;
  beforeAll(() => { root = mkdtempSync(host.join(tmpdir(), "logo-path-")); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["./assets/logo.svg", []],
    ["assets/a/a/../../logo.svg", []],
    ["a/../assets/./logo.svg", []],
    ["assets//logo.svg", []],
    ["assets/a/a/../logo.svg", NO_FILE],
    ["assets/../logo.svg", NO_FILE],
    ["../assets/logo.svg", ESCAPES],
    ["assets/../../assets/logo.svg", ESCAPES],
    ["/assets/logo.svg", ESCAPES],
  ])("is the same from the package entry, the repository check and the installation for %s", async (logo, expected) => {
    const files = packageWith(logo);
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(host.dirname(host.join(root, rel)), { recursive: true });
      writeFileSync(host.join(root, rel), text);
    }
    const rules = (findings) => findings.map((finding) => finding.rule);
    expect(rules(checkExtensionFiles(Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) }))).findings)).toEqual(expected);
    const { blocking, advisory } = runConformanceGate({ packageDir: root, sdkRoot, baseline: {} });
    expect(rules([...blocking, ...advisory])).toEqual(expected);
    expect(rules(await readKindRoleFindingsFromStore(root, "connector"))).toEqual(expected);
  }, 60_000);
});
