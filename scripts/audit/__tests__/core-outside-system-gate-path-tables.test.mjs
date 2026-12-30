import { describe, expect, it } from "vitest";
import { ALLOW_REL, GATE_REL, RECORDED_REL, runCheck } from "../core-outside-system-gate.mjs";
import { envWithoutBase, makeFloorRepo } from "./floor-base-fixture.mjs";

const rule = "connected-address-path";

function check(files, paths = [], endpoints = {}) {
  const tree = {
    "package.json": { name: "core", dependencies: {} },
    [GATE_REL]: "// fixture",
    [ALLOW_REL]: {
      categories: { own: "core itself" }, dependencies: {}, "first-party-endpoint-files": endpoints,
      "project-tooling-calls": [], "install-scripts": [],
    },
    [RECORDED_REL]: {
      dependencies: [], "fixed-outside-host-in-call-stage": 3, "fixed-outside-host-in-call": [],
      [`${rule}-stage`]: 7, [rule]: paths,
      "fixed-outside-host-in-script": [], "fixed-outside-host-in-shell-script": [],
    },
    "src/app/api/flight/route.ts": "",
    "src/app/api/data/v1/[...path]/route.ts": "",
    ...files,
  };
  const fixture = makeFloorRepo({ base: tree, head: tree });
  try {
    return runCheck({ repoRoot: fixture.root, env: envWithoutBase() });
  } finally {
    fixture.cleanup();
  }
}

function expectFound(r, found) {
  const text = r.lines.join("\n");
  const reported = text.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("+ "));
  expect(reported.sort()).toEqual(found.map((line) => `+ ${line}`).sort());
  expect(r.counts.pathFindings, text).toBe(found.length);
  expect(r.ok, text).toBe(found.length === 0);
}

describe("path tables", () => {
  it.each([
    ["a table by system", 'const PAGES: Record<string, { path: string }> = { kite: { path: "/kites/view" }, yacht: { path: "/yachts/open" } };',
      ["PAGES /kites/view", "PAGES /yachts/open"]],
    ["any key", 'const PAGES = { "kite": "/kites/view", ["yacht"]: "/yachts/open", label: "Open" };',
      ["PAGES /kites/view", "PAGES /yachts/open"]],
    ["a table in a function", 'function open(id) { const pages = { open: `/kites/view` }; return pages[id]; }', ["pages /kites/view"]],
    ["type wrappers", 'const PAGES = ({ open: ("/kites/view" as const) } as const) satisfies object;', ["PAGES /kites/view"]],
    ["a frozen table", 'const PAGES = Object.freeze({ open: "/kites/view" });', ["PAGES /kites/view"]],
    ["a query and a dot segment", 'const PAGES = { open: "/kites/./view?id=1#top" };', ["PAGES /kites/view"]],
    ["a path that leaves an operating system folder", 'const PAGES = { open: "/tmp/../kites/view" };', ["PAGES /kites/view"]],
    ["a new path below core's own", 'const PAGES = { open: "/api/kites" };', ["PAGES /api/kites"]],
    ["a table held again under a second name above it, under its own name",
      'function open() { const again = PAGES; return again; } const PAGES = { open: "/kites/view" };', ["PAGES /kites/view"]],
    ["paths made from a constant", 'const BASE = "/kites"; const PAGES = { open: `${BASE}/view`, add: BASE + "/add", all: VIEW }; const VIEW = "/yachts/open";',
      ["PAGES /kites/view", "PAGES /kites/add", "PAGES /yachts/open"]],
    ["paths written in parts", 'const PAGES = { open: `/kites/${"view"}`, add: "/yachts" + "/open" };',
      ["PAGES /kites/view", "PAGES /yachts/open"]],
  ])("refuses %s", (_, source, found) => {
    expectFound(check({ "src/read.ts": source }), found.map((f) => `src/read.ts:1 ${f}`));
  });

  it.each([
    ["a served path", 'const PAGES = { open: "/api/flight" };'],
    ["a path in a sandbox container", 'const ROOT = "/workspace"; const ENV = { home: `${ROOT}/home` };'],
    ["the beginning of a route", 'const PAGES = { base: "/api/data" , next: "/api/data/v1" };'],
    ["one segment", 'const PAGES = { open: "/kites", home: "/" };'],
    ["a text that is no path", 'const TEXT = { help: "/clear or /open/new", host: "//kites.example/view", rel: "kites/view" };'],
    ["a file path", 'const FILES = { out: "/tmp/kites/view", lib: "/usr/lib/kites", up: "/kites/../tmp/view" };'],
    ["another declaration", `
      let a = { open: "/kites/view" }; var b = { open: "/kites/view" };
      const { open } = { open: "/kites/view" };
      async function f() { await using c = { path: "/kites/view", async [Symbol.asyncDispose]() {} }; }`],
    ["another place", `
      const list = ["/kites/view", { open: "/kites/view" }]; const map = new Map([["open", "/kites/view"]]);
      const made = make({ open: "/kites/view" }); const lent = other.freeze({ open: "/kites/view" }); const other = { ...{ open: "/kites/view" }, open() {}, open };
      function read() { return { open: "/kites/view" }; }`],
    ["a client file", '"use client"; const PAGES = { open: "/kites/view" };'],
  ])("accepts %s", (_, source) => {
    const red = { "src/red.ts": 'const RED = { open: "/kites/red" };' };
    expectFound(check({ "src/read.ts": source, ...red }), ["src/red.ts:1 RED /kites/red"]);
  });

  it("accepts a file path below every top folder of a file system", () => {
    const folders = [
      "bin", "boot", "dev", "etc", "home", "lib", "lib32", "lib64", "libx32", "media", "mnt", "opt", "proc", "root", "run", "sbin",
      "srv", "sys", "tmp", "usr", "var", "Applications", "Library", "Network", "System", "Users", "Volumes", "cores", "private",
      "app", "data",
    ];
    const files = folders.map((folder) => `"${folder}": "/${folder}/ext-root"`);
    expectFound(check({ "src/read.ts": `const FILES = { ${files} }; const RED = { open: "/kites/red" };` }), ["src/read.ts:1 RED /kites/red"]);
  });

  it("refuses a path that only resembles such a folder", () => {
    const paths = ["/mounts/view", "/library/view", "/users/view", "/kites/mnt/view", "/mnt-2/view"];
    const source = `const PAGES = { ${paths.map((path, i) => `p${i}: "${path}"`)} };`;
    expectFound(check({ "src/read.ts": source }), paths.map((path) => `src/read.ts:1 PAGES ${path}`));
  });

  it("does not read a first-party endpoint file", () => {
    const files = { "src/own.ts": 'const PAGES = { open: "/kites/view" };' };
    expectFound(check(files, [], { "src/own.ts": "core itself" }), []);
    expectFound(check(files), ["src/own.ts:1 PAGES /kites/view"]);
  });

  it("tolerates a recorded table path and refuses its entry once the path is gone", () => {
    const entry = { file: "src/read.ts", name: "PAGES", path: "/kites/view", issue: "cinatra#1" };
    const source = 'const PAGES = { open: "/kites/view" };';
    expect(check({ "src/read.ts": source }, [entry]).ok).toBe(true);
    const gone = check({ "src/read.ts": "const PAGES = {};" }, [entry]);
    expect(gone.ok).toBe(false);
    expect(gone.lines.join("\n")).toContain("a recorded finding is gone");
  });
});
