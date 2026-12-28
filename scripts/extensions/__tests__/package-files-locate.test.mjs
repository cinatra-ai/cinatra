// `locate` of the file list (cinatra#7010): where a path a manifest names lies.
// It answers as posix.normalize does, without a "/" at the end; the package folder itself is "".

import { afterEach, describe, expect, it, vi } from "vitest";
import { posix } from "node:path";
import { checkDeclaredLogo } from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { packageTree } from "../../../packages/extensions/check/src/package-files.mjs";

const svg = { path: "assets/logo.svg", bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') };
const tree = packageTree([svg]);

/** The same answer, from posix.normalize. */
function byNormalize(path) {
  const at = posix.normalize(path).replace(/^\.\/$/, ".");
  return { inside: !posix.isAbsolute(at) && at !== ".." && !at.startsWith("../"), rel: at === "." ? "" : at.replace(/\/$/, "") };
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

describe("locate", () => {
  afterEach(() => vi.restoreAllMocks());

  it("answers as posix.normalize does", () => {
    const paths = pathsOf(["", ".", "..", "a", "b.svg", "...", " "], 5);
    expect(paths.length).toBeGreaterThan(19_000);
    const other = paths.filter((path) => JSON.stringify(tree.locate(path)) !== JSON.stringify(byNormalize(path)));
    expect(other).toEqual([]);
  });

  it("puts each name on the list once and takes one off for each part that goes up", () => {
    for (const [path, put, taken] of [["a/a/a/../logo.svg", 4, 1], ["a/a/../../../../logo.svg", 3, 4], ["./a//logo.svg", 2, 0]]) {
      const normalize = vi.spyOn(posix, "normalize");
      const join = vi.spyOn(posix, "join");
      const { push, pop } = Array.prototype;
      const steps = { push: 0, pop: 0 };
      try {
        for (const [name, own] of [["push", push], ["pop", pop]]) {
          Array.prototype[name] = function counted(...items) {
            steps[name] += 1;
            return own.apply(this, items);
          };
        }
        tree.locate(path);
      } finally {
        Object.assign(Array.prototype, { push, pop });
      }
      expect(steps).toEqual({ push: put, pop: taken });
      expect([normalize.mock.calls.length, join.mock.calls.length]).toEqual([0, 0]);
      vi.restoreAllMocks();
    }
  });
});

describe("the rule about cinatra.logo reads the path with it", () => {
  it.each([
    ["./assets/logo.svg", []],
    ["assets/icons/../logo.svg", []],
    ["/assets/logo.svg", ["manifest.logo-escapes-package"]],
    ["../assets/logo.svg", ["manifest.logo-escapes-package"]],
    ["assets/../../assets/logo.svg", ["manifest.logo-escapes-package"]],
    ["./logo.svg", ["manifest.logo-unresolved"]],
  ])("%s", (logo, rules) => {
    expect(checkDeclaredLogo(tree, { cinatra: { logo } }).map((f) => f.rule)).toEqual(rules);
  });
});
