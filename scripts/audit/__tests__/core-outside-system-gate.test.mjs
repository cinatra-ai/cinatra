// Tests for the core outside-system check (cinatra#5059): core names no outside
// host and depends on no vendor SDK. Every rule runs over a fixture tree in a
// temporary directory; one test runs the check over the real tree.
//
// The base guard of the recorded list has its own suite:
// core-outside-system-gate-base.test.mjs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  ALLOW_REL,
  RECORDED_REL,
  REPO_ROOT,
  allowEntryFor,
  hostsInSource,
  hostsInText,
  listCoreSourceFiles,
  runCheck,
  scanDependencies,
} from "../core-outside-system-gate.mjs";
import { envWithoutBase } from "./floor-base-fixture.mjs";

const CATEGORIES = { own: "a service of core itself", lib: "a general library", local: "loopback" };

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

/** A fixture tree: `files` maps repo-relative paths to text (or a value written as JSON). */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "core-outside-system-"));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  }
  return root;
}

/** A minimal core tree with its two data files. */
function coreTree({ src = {}, rootDeps = {}, pkgs = {}, allowHosts = {}, allowDeps = {}, recordedHosts = [], recordedDeps = [] } = {}) {
  const files = {
    "package.json": { name: "core", dependencies: rootDeps },
    [ALLOW_REL]: { categories: CATEGORIES, hosts: allowHosts, dependencies: allowDeps },
    [RECORDED_REL]: { hosts: recordedHosts, dependencies: recordedDeps },
    ...src,
  };
  for (const [name, manifest] of Object.entries(pkgs)) files[`packages/${name}/package.json`] = manifest;
  return tree(files);
}

const check = (root) => runCheck({ repoRoot: root, env: envWithoutBase() });
const failText = (r) => r.lines.filter((l) => l.includes("FAIL") || /^\s+[+~!-] /.test(l)).join("\n");

describe("reading hosts with the TypeScript parser", () => {
  it("takes the host of every http, https, ws and wss URL in a literal text", () => {
    expect(hostsInText("see https://Svc.One.net/x and wss://two.net:8443/s, http://u:p@three.net.")).toEqual([
      "svc.one.net",
      "two.net",
      "three.net",
    ]);
    expect(hostsInText("ftp://a.net mailto:b@c.net //d.net/x e.net")).toEqual([]);
    expect(hostsInText("https://<host>/x https://{tenant}.f.net")).toEqual([]);
  });

  it("RED: reads a URL with a mixed-case scheme (fetch accepts it)", () => {
    expect(hostsInText('x HTTPS://Mixed.Net/a Wss://Two.net/ hTTp://Three.net')).toEqual(["mixed.net", "two.net", "three.net"]);
    expect(hostsInSource("f.ts", 'const u = "HTTPS://Outside.Net/v1";').map((h) => h.host)).toEqual(["outside.net"]);
  });

  it("RED: reads a host whose label is not ASCII, in the form the URL parser gives", () => {
    expect(hostsInText("https://bücher.example/x")).toEqual(["xn--bcher-kva.example"]);
    expect(hostsInText("https://ünï.net/x https://a.ünï.net/")).toEqual(["xn--n-nga1b.net", "a.xn--n-nga1b.net"]);
  });

  it("keeps the lower-cased text host for a candidate the URL parser rejects", () => {
    expect(hostsInText("https://Odd.Net:99999/x")).toEqual(["odd.net"]);
  });

  it("reads string literals, templates, JSX attributes and JSX text, and not comments or regular expressions", () => {
    const text = [
      'const a = "https://a.net/1";',
      "const b = `https://b.net/${p}`;",
      "const c = `${x} https://c.net`;",
      "// https://comment.net",
      "/* https://block.net */",
      "const r = /https:\\/\\/regex\\.net/;",
      'const el = <a href="https://attr.net">https://jsxtext.net</a>;',
    ].join("\n");
    expect(hostsInSource("f.tsx", text).map((h) => h.host)).toEqual(["a.net", "b.net", "c.net", "attr.net", "jsxtext.net"]);
  });

  it("does not read a host that is built at run time or runs into a substitution", () => {
    const text = "const a = `https://${host}/x`; const b = `https://api.${region}.d.net`; const c = `https://e.net${path}`;";
    expect(hostsInSource("f.ts", text)).toEqual([]);
  });

  it("leaves out tests, fixtures, generated trees and declaration files", () => {
    const root = coreTree({
      src: {
        "src/lib/a.ts": "",
        "src/lib/a.test.ts": "",
        "src/lib/__tests__/b.ts": "",
        "src/lib/__fixtures__/c.ts": "",
        "src/lib/generated/d.ts": "",
        "src/app/design-fixtures/e.tsx": "",
        "src/lib/f.d.ts": "",
        "packages/p/src/fixtures.ts": "",
        "packages/p/src/g.mjs": "",
        "packages/p/h.ts": "",
        "src/lib/readme.md": "",
      },
    });
    expect(listCoreSourceFiles(root).map((f) => f.slice(root.length + 1))).toEqual(["packages/p/src/g.mjs", "src/lib/a.ts"]);
  });
});

describe("host rule", () => {
  it("passes a host that is on the allow list", () => {
    const root = coreTree({ src: { "src/a.ts": 'export const u = "https://own.net/api";' }, allowHosts: { "own.net": "own" } });
    const r = check(root);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts).toMatchObject({ hostsRead: 1, hostsAllowed: 1, hostsRecorded: 0 });
  });

  it("RED: fails a host that is not on the allow list and not recorded", () => {
    const root = coreTree({
      src: { "src/a.ts": 'export const u = "https://api.outside-system.net/v1";' },
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("core names an outside host that is not on the allow list");
    expect(failText(r)).toContain("api.outside-system.net @ src/a.ts (line 1)");
  });

  it("a path-prefix key admits only URLs under that path on that host", () => {
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/Our-Org/repo/releases")).toBe("code.net/our-org");
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-org")).toBe("code.net/our-org");
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-organisation")).toBe(null);
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/owner/repo")).toBe(null);
    // RED: the path the URL parser returns is compared, so `..` and `%2e%2e` cannot leave the prefix
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-org/../outside")).toBe(null);
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-org/%2e%2e/outside")).toBe(null);
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-org/./repo")).toBe("code.net/our-org");
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/other/../our-org/repo")).toBe("code.net/our-org");
    // a prefix ends at a path-segment border: a longer segment that starts with it does not match
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-org-evil/x")).toBe(null);
    expect(allowEntryFor({ "code.net/our-org": "own" }, "code.net", "/our-org.evil")).toBe(null);
    const root = coreTree({
      src: { "src/a.ts": 'const a = "https://code.net/our-org/x"; const b = "https://code.net/owner/repo";' },
      allowHosts: { "code.net/our-org": "own" },
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("code.net @ src/a.ts (line 1)");
  });

  it("passes a recorded host at its recorded count", () => {
    const root = coreTree({
      src: { "packages/p/src/a.ts": 'const a = "https://x.net/1"; const b = "https://x.net/2";' },
      recordedHosts: [{ host: "x.net", file: "packages/p/src/a.ts", count: 2, issue: "cinatra#1" }],
    });
    const r = check(root);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts).toMatchObject({ hostsRecorded: 2 });
  });

  it("RED: a recorded host that is gone must be removed from the recorded list", () => {
    const root = coreTree({
      src: { "src/a.ts": "export {};" },
      recordedHosts: [{ host: "x.net", file: "src/a.ts", count: 1, issue: "cinatra#1" }],
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a recorded host is gone");
    expect(failText(r)).toContain("- x.net @ src/a.ts");
  });

  it("RED: a recorded host whose count changed fails (lower count written down, higher count refused)", () => {
    const lower = coreTree({
      src: { "src/a.ts": 'const a = "https://x.net/1";' },
      recordedHosts: [{ host: "x.net", file: "src/a.ts", count: 2, issue: "cinatra#1" }],
    });
    expect(failText(check(lower))).toContain("x.net @ src/a.ts: recorded 2, found 1");
    const higher = coreTree({
      src: { "src/a.ts": 'const a = "https://x.net/1"; const b = "https://x.net/2";' },
      recordedHosts: [{ host: "x.net", file: "src/a.ts", count: 1, issue: "cinatra#1" }],
    });
    expect(failText(check(higher))).toContain("x.net @ src/a.ts: recorded 1, found 2");
  });

  it("RED: a recorded host in a new file fails (a record holds for its own file only)", () => {
    const root = coreTree({
      src: { "src/a.ts": 'const a = "https://x.net/1";', "src/b.ts": 'const b = "https://x.net/2";' },
      recordedHosts: [{ host: "x.net", file: "src/a.ts", count: 1, issue: "cinatra#1" }],
    });
    expect(failText(check(root))).toContain("+ x.net @ src/b.ts (line 1)");
  });

  it("RED: an allowed host that no file names any more fails", () => {
    const root = coreTree({ src: { "src/a.ts": "export {};" }, allowHosts: { "old.net": "own" } });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("an allowed host is named by no core file any more");
  });
});

describe("dependency rule", () => {
  it("reads `dependencies` of the root and every packages/<name>/package.json, not the dev dependencies", () => {
    const root = coreTree({
      rootDeps: { lib: "1" },
      pkgs: { p: { name: "p", dependencies: { other: "1" }, devDependencies: { tool: "1" }, peerDependencies: { peer: "1" } } },
    });
    expect(scanDependencies(root)).toEqual([
      { manifest: "package.json", name: "lib" },
      { manifest: "packages/p/package.json", name: "other" },
    ]);
  });

  it("passes a dependency that is on the allow list", () => {
    const root = coreTree({ rootDeps: { lib: "1" }, allowDeps: { lib: "lib" } });
    const r = check(root);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts).toMatchObject({ dependenciesRead: 1, dependenciesAllowed: 1, dependenciesRecorded: 0 });
  });

  it("RED: fails a dependency that is not on the allow list and not recorded", () => {
    const root = coreTree({ pkgs: { p: { name: "p", dependencies: { "outside-system-sdk": "1" } } } });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a core package depends on a package that is not on the allow list");
    expect(failText(r)).toContain("outside-system-sdk @ packages/p/package.json");
  });

  it("passes a recorded dependency in its own manifest, and fails it in another one", () => {
    const recordedDeps = [{ name: "outside-system-sdk", manifest: "packages/p/package.json", issue: "cinatra#1" }];
    const ok = coreTree({ pkgs: { p: { name: "p", dependencies: { "outside-system-sdk": "1" } } }, recordedDeps });
    expect(check(ok).ok, failText(check(ok))).toBe(true);
    const moved = coreTree({
      pkgs: { p: { name: "p", dependencies: { "outside-system-sdk": "1" } }, q: { name: "q", dependencies: { "outside-system-sdk": "1" } } },
      recordedDeps,
    });
    expect(failText(check(moved))).toContain("+ outside-system-sdk @ packages/q/package.json");
  });

  it("RED: a recorded dependency that is gone must be removed from the recorded list", () => {
    const root = coreTree({
      pkgs: { p: { name: "p", dependencies: {} } },
      recordedDeps: [{ name: "outside-system-sdk", manifest: "packages/p/package.json", issue: "cinatra#1" }],
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("a recorded dependency is gone");
  });

  it("RED: an allowed dependency that no manifest declares fails", () => {
    const root = coreTree({ allowDeps: { gone: "lib" } });
    expect(failText(check(root))).toContain("an allowed dependency is declared by no core package any more");
  });
});

describe("the data files", () => {
  it("RED: an entry without a named category, a recorded entry without an issue, or one on both lists fails", () => {
    const root = coreTree({
      src: { "src/a.ts": 'const a = "https://x.net/1";' },
      allowHosts: { "x.net": "nope" },
      recordedHosts: [
        { host: "x.net", file: "src/a.ts", count: 1, issue: "cinatra#1" },
        { host: "y.net", file: "src/a.ts", count: 1 },
      ],
    });
    const text = failText(check(root));
    expect(text).toContain('host "x.net" has no category named in "categories"');
    expect(text).toContain("needs host, file, count (>= 1) and issue");
    expect(text).toContain('host "x.net" is recorded and also on the allow list');
  });
});

describe("the real tree", () => {
  it(
    "passes over core as committed (and, on a pull request's run, holds the recorded list against the base)",
    () => {
      const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.hostsRead).toBeGreaterThan(0);
      expect(r.counts.dependenciesRead).toBeGreaterThan(0);
    },
    120_000,
  );
});
