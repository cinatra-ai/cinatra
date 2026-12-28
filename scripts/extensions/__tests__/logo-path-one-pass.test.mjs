// Where the path in `cinatra.logo` lies (cinatra#8247): in a list of files, as the package entry and an installation
// read a package, and in a folder, as the check of a repository reads it.

import defaultPath, * as host from "node:path";
import { normalize as named } from "node:path";
import posixPath from "node:path/posix";
import { describe, expect, it, vi } from "vitest";
import { checkDeclaredLogo } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { packageTree, plainPath } from "../../../packages/extensions/check/src/package-files.mjs";
import { checkDeclaredLogo as checkDeclaredLogoOfFolder, folderTree, placeInFolder } from "../lib/conformance-rules.mjs";

/** What the path library is asked: the arguments of each call that works out a path. The functions are replaced in the
 * module itself, before the modules under test load, so a caller is seen whichever way it imports them. */
const asked = vi.hoisted(() => {
  const calls = [];
  const path = process.getBuiltinModule("node:path");
  for (const system of [path.posix, path.win32]) {
    for (const name of ["normalize", "join", "resolve", "relative"]) {
      const own = system[name];
      system[name] = (...parts) => {
        calls[calls.length] = parts;
        return own(...parts);
      };
    }
  }
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
  return calls;
});
/** The calls that `run` makes with a path that still has "a/.." in it, as one argument or in pieces. */
function askedWithDots(run) {
  asked.length = 0;
  run();
  return asked.filter((parts) => parts.join("/").includes("a/.."));
}

const svg = { path: "assets/logo.svg", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') };
const list = packageTree([svg]);
const { posix, win32 } = host;
const FOLDER = host.resolve("/packages/one");
const WINDOWS_FOLDER = "C:\\packages\\one";

/** The answers without the function: posix.normalize for a list, the resolve of a system for a folder. */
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
    expect(others(folderTree(FOLDER).locate, inFolder(FOLDER, host))).toEqual([]);
  });

  it.each([["Windows", win32, WINDOWS_FOLDER], ["the other systems", posix, "/packages/one"]])("is the same in a folder as resolve gives it on %s", (_, system, folder) => {
    const paths = pathsOf(["", ".", "..", "one", "b.svg", "C:", "D:", "c:b.svg", "?"], 4, ["/", "\\"]);
    expect(paths.length).toBeGreaterThan(55_000);
    expect(others((path) => placeInFolder(folder, path, system), inFolder(folder, system), paths)).toEqual([]);
  });

  it.each(["//?/C://../b.svg", "//./C:/../../b.svg", "\\\\one\\b.svg\\\\..\\..\\b.svg"])("is the same as resolve gives it on Windows for the device or share path %s", (path) => {
    expect(placeInFolder(WINDOWS_FOLDER, path, win32)).toEqual(inFolder(WINDOWS_FOLDER, win32)(path));
  });

  it.each([
    ["assets\\icons/../logo.svg", true, "assets/logo.svg", "logo.svg"],
    ["assets\\logo.svg", true, "assets/logo.svg", "assets\\logo.svg"],
    ["..\\logo.svg", false, "../logo.svg", "..\\logo.svg"],
    ["C:\\packages\\one\\logo.svg", true, "logo.svg", "C:\\packages\\one\\logo.svg"],
  ])("%s: a backslash separates folders on Windows only", (path, inside, onWindows, elsewhere) => {
    expect(placeInFolder(WINDOWS_FOLDER, path, win32)).toEqual({ inside, rel: onWindows });
    expect(placeInFolder("/packages/one", path, posix)).toEqual({ inside: true, rel: elsewhere });
    expect(list.locate(path)).toEqual({ inside: true, rel: elsewhere });
  });

  describe.each([
    ["plainPath", plainPath],
    ["a list", (path) => list.locate(path).rel],
    ["a folder", (path) => placeInFolder("/packages/one", path, posix).rel],
  ])("the steps of %s", (_, find) => {
    it.each([["a/a/a/../logo.svg", 4, 1, "a/a/logo.svg"], ["a/a/../../../../logo.svg", 3, 4, "../../logo.svg"], ["./a//logo.svg", 2, 0, "a/logo.svg"]])(
      "%s: each name is put on the list once, and the end of the list is looked at once for each part that goes up", (path, put, taken, plain) => {
        const { push, pop } = Array.prototype;
        const steps = { push: 0, pop: 0 };
        let answer;
        try {
          for (const [name, own] of [["push", push], ["pop", pop]]) {
            Array.prototype[name] = function counted(...items) {
              steps[name] += 1;
              return own.apply(this, items);
            };
          }
          answer = find(path);
        } finally {
          Object.assign(Array.prototype, { push, pop });
        }
        expect(answer).toBe(plain);
        expect(steps).toEqual({ push: put, pop: taken });
      });
  });

  it.each([
    ["the default import", (path) => defaultPath.posix.normalize(path)],
    ["a named import", (path) => named(path)],
    ["the namespace", (path) => host.posix.join("/", path)],
    ["the module of one system", (path) => posixPath.resolve(path)],
    ["Windows", (path) => defaultPath.win32.relative("C:\\", path)],
  ])("a call of the path library is seen through %s", (_, call) => {
    expect(askedWithDots(() => call("a/../b.svg"))).not.toEqual([]);
  });

  const written = "a/../assets/./logo.svg";
  it.each([
    ["a list", () => list.locate(written)],
    ["a folder", () => folderTree(FOLDER).locate(written)],
    ["a folder on Windows", () => placeInFolder(WINDOWS_FOLDER, written, win32)],
    ["a folder on the other systems", () => placeInFolder("/packages/one", written, posix)],
    ["the rule for a list", () => checkDeclaredLogo(list, { cinatra: { logo: written } })],
    ["the rule for a folder", () => checkDeclaredLogoOfFolder(FOLDER, { cinatra: { logo: written } })],
  ])("is found in %s without the path library working out the path as written", (_, find) => {
    expect(askedWithDots(find)).toEqual([]);
  });

  it("is found from a path with parts that go up", () => {
    expect(list.locate(written)).toEqual({ inside: true, rel: "assets/logo.svg" });
    expect(folderTree(FOLDER).locate(written)).toEqual({ inside: true, rel: "assets/logo.svg" });
  });
});

describe("the rule about cinatra.logo", () => {
  it.each([
    ["./assets/logo.svg", []],
    ["assets/icons/../logo.svg", []],
    ["/assets/logo.svg", ["manifest.logo-escapes-package"]],
    ["../assets/logo.svg", ["manifest.logo-escapes-package"]],
    ["assets/../../assets/logo.svg", ["manifest.logo-escapes-package"]],
    ["./logo.svg", ["manifest.logo-unresolved"]],
  ])("%s", (logo, rules) => {
    expect(checkDeclaredLogo(list, { cinatra: { logo } }).map((f) => f.rule)).toEqual(rules);
  });
});
