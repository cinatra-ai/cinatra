// Where the path in `cinatra.logo` lies (cinatra#8247): in a list of files, as the package entry and an installation
// read a package, and in a folder, as the check of a repository reads it.

import { posix, relative, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkDeclaredLogo } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { packageTree, plainPath } from "../../../packages/extensions/check/src/package-files.mjs";
import { folderTree } from "../lib/conformance-rules.mjs";

/** What the path library is asked: `[function, its last argument]` of each call. */
const asked = vi.hoisted(() => []);
vi.mock("node:path", async (original) => {
  const path = await original();
  const recorded = (from) => Object.fromEntries(["normalize", "join", "resolve"].map((name) => [name, (...parts) => {
    asked.push([name, parts.at(-1)]);
    return from[name](...parts);
  }]));
  return { ...path, ...recorded(path), posix: { ...path.posix, ...recorded(path.posix) } };
});

const svg = { path: "assets/logo.svg", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') };
const list = packageTree([svg]);
const FOLDER = "/packages/one";

/** The answers without the function: posix.normalize for a list, resolve for a folder. */
function inList(path) {
  const at = posix.normalize(path);
  return { inside: !posix.isAbsolute(at) && at !== ".." && !at.startsWith("../"), rel: at === "." || at === "./" ? "" : at.replace(/\/$/, "") };
}
function inFolder(path) {
  const at = resolve(FOLDER, path);
  return { inside: at === FOLDER || at.startsWith(`${FOLDER}/`), rel: relative(FOLDER, at) };
}
/** Every path of up to `length` of these parts, joined with "/". */
function pathsOf(parts, length) {
  let paths = [""];
  const all = [];
  for (let i = 0; i < length; i += 1) {
    paths = paths.flatMap((path) => parts.map((part) => (i === 0 ? part : `${path}/${part}`)));
    all.push(...paths);
  }
  return all;
}
const PATHS = pathsOf(["", ".", "..", "packages", "one", "b.svg", "..."], 5);
const others = (locate, expected) => PATHS.filter((path) => JSON.stringify(locate(path)) !== JSON.stringify(expected(path)));

describe("the place of a path", () => {
  it("is the same in a list of files as posix.normalize gives it", () => {
    expect(PATHS.length).toBeGreaterThan(19_000);
    expect(others(list.locate, inList)).toEqual([]);
  });

  it("is the same in a folder as resolve gives it", () => {
    expect(others(folderTree(FOLDER).locate, inFolder)).toEqual([]);
  });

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
        answer = plainPath(path);
      } finally {
        Object.assign(Array.prototype, { push, pop });
      }
      expect(answer).toBe(plain);
      expect(steps).toEqual({ push: put, pop: taken });
    });

  it("is found without the path as written being given to the path library", () => {
    const written = "a/../assets/./logo.svg";
    asked.length = 0;
    expect(list.locate(written).rel).toBe("assets/logo.svg");
    expect(asked).toEqual([]);
    expect(folderTree(FOLDER).locate(written).rel).toBe("assets/logo.svg");
    expect(asked).toEqual([["resolve", FOLDER], ["resolve", "assets/logo.svg"]]);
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
