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
      [`${rule}-stage`]: 4, [rule]: paths,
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
  for (const line of found) expect(text).toContain(line);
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
  ])("refuses %s", (_, source, found) => {
    expectFound(check({ "src/read.ts": source }), found.map((f) => `src/read.ts:1 ${f}`));
  });

  it.each([
    ["a served path", 'const PAGES = { open: "/api/flight" };'],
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
      const made = make({ open: "/kites/view" }); const other = { ...{ open: "/kites/view" }, open() {}, open };
      function read() { return { open: "/kites/view" }; }`],
    ["a client file", '"use client"; const PAGES = { open: "/kites/view" };'],
  ])("accepts %s", (_, source) => {
    const red = { "src/red.ts": 'const RED = { open: "/kites/red" };' };
    expectFound(check({ "src/read.ts": source, ...red }), ["src/red.ts:1 RED /kites/red"]);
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

describe("address names from record types", () => {
  const join = 'export const open = (kite) => kite.kiteUrl + "/kites/view";';

  it.each([
    ["an object type with a connection", "type Kite = { nangoConnectionId?: string; kiteUrl: string };"],
    ["an interface with a key", 'interface Kite { "apiKey": string; "kiteUrl"?: string | null | undefined }'],
    ["a type in parentheses", "type Kite = { connectionId: string; kiteUrl?: (string | null) };"],
    ["a type inside a parameter", "function save(input: { connectionId: string; kiteUrl: string }) {}"],
  ])("reads %s", (_, type) => {
    expectFound(check({ "src/read.ts": `${type} ${join}` }), ["src/read.ts:1 open /kites/view"]);
  });

  it("reads the name in each file that imports from the file of the type", () => {
    const r = check({
      "src/kites/store.ts": "export type Kite = { connectionId: string; kiteUrl: string }; export function readKite() {}",
      "src/kites/near.ts": `import { readKite } from "./store"; ${join}`,
      "src/lib/far.ts": `import type { Kite } from "@/kites/store"; ${join}`,
      "src/lib/apart.ts": `import { near } from "@/kites/near"; ${join}`,
    });
    expectFound(r, ["src/kites/near.ts:1 open /kites/view", "src/lib/far.ts:1 open /kites/view"]);
  });

  // Both files exist. Each declares another name, so the finding shows which file was read.
  it.each([
    ["./store", "src/kites/air/store.ts", "src/kites/air/store/index.ts"],
    ["./store.js", "src/kites/air/store.ts", "src/kites/air/store/index.ts"],
    ["@/kites/air/store", "src/kites/air/store.ts", "src/kites/air/store/index.ts"],
    ["./store/", "src/kites/air/store/index.ts", "src/kites/air/store.ts"],
    ["@/kites/air/store/", "src/kites/air/store/index.ts", "src/kites/air/store.ts"],
    [".", "src/kites/air/index.ts", "src/kites/air.ts"],
    ["./", "src/kites/air/index.ts", "src/kites/air.ts"],
    ["..", "src/kites/index.ts", "src/kites.ts"],
    ["../", "src/kites/index.ts", "src/kites.ts"],
  ])("an import of %s names %s and not %s", (specifier, named, other) => {
    const r = check({
      [named]: "export type Kite = { connectionId: string; kiteUrl: string };",
      [other]: "export type Yacht = { connectionId: string; yachtUrl: string };",
      "src/kites/air/read.ts": `import type { Any } from "${specifier}"; ${join}
        export const sail = (yacht) => yacht.yachtUrl + "/yachts/open";`,
    });
    expectFound(r, ["src/kites/air/read.ts:1 open /kites/view"]);
  });

  it("an import without a slash names the folder's index when no such file exists", () => {
    const r = check({
      "src/kites/air/store/index.ts": "export type Kite = { connectionId: string; kiteUrl: string };",
      "src/kites/air/read.ts": `import type { Kite } from "./store"; ${join}`,
    });
    expectFound(r, ["src/kites/air/read.ts:1 open /kites/view"]);
  });

  it("takes no name from a first-party endpoint file", () => {
    const type = "export type Kite = { apiKey: string; kiteUrl: string };";
    const files = { "src/own.ts": type, "src/read.ts": `import type { Kite } from "./own"; ${join}` };
    expectFound(check(files, [], { "src/own.ts": "core itself" }), []);
    expectFound(check(files), ["src/read.ts:1 open /kites/view"]);
  });

  it.each([
    ["a type without a connection or a key", "type Kite = { id: string; kiteUrl: string };"],
    ["a property that is no text", "type Kite = { connectionId: string; kiteUrl: () => string };"],
    ["another property name", "type Kite = { connectionId: string; kiteUrlLabel: string };"],
  ])("does not read %s", (_, type) => {
    const red = { "src/red.ts": `type Kite = { apiKey: string; kiteUrl: string }; ${join}` };
    expectFound(check({ "src/read.ts": `${type} ${join}`, ...red }), ["src/red.ts:1 open /kites/view"]);
  });
});
