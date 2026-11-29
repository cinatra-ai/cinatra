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
  UNREADABLE_PREFIX,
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

  it("RED: the parser, not a character class, decides where the host ends (underscore, trailing dot, escapes)", () => {
    expect(hostsInText("https://my_host.example/x")).toEqual(["my_host.example"]);
    expect(hostsInText("https://a1-b_2.example/x https://1_2.example")).toEqual(["a1-b_2.example", "1_2.example"]);
    // a trailing dot is the same host as without it
    expect(hostsInText("https://a.net./x https://b.net.")).toEqual(["a.net", "b.net"]);
    // the parser decodes percent-escapes in the host, so an escaped spelling is the plain host
    expect(hostsInText("https://a%5fb.net/ https://ex%61mple.net/ https://a%2eb.net/")).toEqual(["a_b.net", "example.net", "a.b.net"]);
    // other characters the parser accepts in a host are kept, not cut
    expect(hostsInText("https://a,b.net/x https://a!b.net/x https://*.wild.net/")).toEqual(["a,b.net", "a!b.net", "*.wild.net"]);
    expect(hostsInText("https://[::1]:8080/x https://127.1/")).toEqual(["[::1]", "127.0.0.1"]);
  });

  it("the candidate ends at whitespace, the next URL start, or the end of the text; the parser separates the host", () => {
    expect(hostsInText("https://a.net,https://b.net;http://c.net/x?u=https://d.net/y")).toEqual(["a.net", "b.net", "c.net", "d.net"]);
    expect(hostsInText("https://a.net/p/../q?x=1#h https://b.net?q https://c.net#f https://d.net:8080")).toEqual([
      "a.net",
      "b.net",
      "c.net",
      "d.net",
    ]);
    // a backslash is a path separator for these schemes, as the parser reads it
    expect(hostsInText("https://e.net\\f")).toEqual(["e.net"]);
  });

  it("RED: a character inside the candidate is never cut, so it stays part of the host the parser gives", () => {
    // an apostrophe, a quote, a brace or a bar directly after the host name is part of
    // the host: the URL does not name `own.net`
    expect(hostsInText("https://own.net'.outside.net/x")).toEqual(["own.net'.outside.net"]);
    expect(hostsInText('https://own.net".outside.net/x https://own.net{x}.outside.net/')).toEqual([
      'own.net".outside.net',
      "own.net{x}.outside.net",
    ]);
  });

  it("RED: an apostrophe or other punctuation AFTER the host does not change the host", () => {
    expect(hostsInText("https://a.net/it's https://b.net/x\"y https://c.net/a'b\"c`d https://d.net?q='x' https://e.net#it's")).toEqual([
      "a.net",
      "b.net",
      "c.net",
      "d.net",
      "e.net",
    ]);
    expect(hostsInSource("f.ts", 'const u = "https://own.net/docs/it\'s/x";').map((h) => h.host)).toEqual(["own.net"]);
    expect(hostsInSource("f.tsx", "const el = <p>Read https://own.net/a'b, then https://two.net/c'd.</p>;").map((h) => h.host)).toEqual([
      "own.net",
      "two.net",
    ]);
  });

  it("RED: prose punctuation at the END of a candidate is cut (the parser keeps `,;!'\")}` in a host and rejects `]` `>`)", () => {
    expect(hostsInText("(see https://a.net). Also https://b.net; and [https://c.net]! Or https://d.net? Or https://e.net,")).toEqual([
      "a.net",
      "b.net",
      "c.net",
      "d.net",
      "e.net",
    ]);
    expect(hostsInText("'https://f.net' \"https://g.net\" `https://h.net` <https://i.net> {https://j.net} https://k.net!")).toEqual([
      "f.net",
      "g.net",
      "h.net",
      "i.net",
      "j.net",
      "k.net",
    ]);
    expect(hostsInText("ends with https://l.net. and (https://m.net/x).")).toEqual(["l.net", "m.net"]);
    expect(hostsInText("https://en.net/wiki/X_(Y). https://[::1]/")).toEqual(["en.net", "[::1]"]);
  });

  it("RED: never cuts a character the URL needs: a closing bracket is cut only without its opener", () => {
    expect(hostsInText("http://[::1]")).toEqual(["[::1]"]);
    expect(hostsInText("see http://[::1].")).toEqual(["[::1]"]);
    expect(hostsInText("(http://[::1])")).toEqual(["[::1]"]);
    expect(hostsInText("[http://[::1]]")).toEqual(["[::1]"]);
    expect(hostsInText("([http://[::1]]).")).toEqual(["[::1]"]);
    expect(hostsInText("[see https://en.net/wiki/X_(Y)]")).toEqual(["en.net"]);
    expect(hostsInText("http://[::1]:8080")).toEqual(["[::1]"]);
    expect(hostsInText("(https://host.net)")).toEqual(["host.net"]);
    expect(hostsInText("https://host.net)")).toEqual(["host.net"]);
    expect(hostsInText("https://host.net].")).toEqual(["host.net"]);
    expect(hostsInText("{https://host.net} <https://other.net>")).toEqual(["host.net", "other.net"]);
  });

  it("RED: a candidate the parser rejects is its own finding, cut to 80 characters, never skipped or guessed", () => {
    expect(hostsInText("https://Odd.Net:99999/x")).toEqual([`${UNREADABLE_PREFIX}https://Odd.Net:99999/x`]);
    expect(hostsInText("https://a%2Fb.net/x")).toEqual([`${UNREADABLE_PREFIX}https://a%2Fb.net/x`]);
    expect(hostsInText("https://a.net:x/y")).toEqual([`${UNREADABLE_PREFIX}https://a.net:x/y`]);
    const long = `https://host.net:99999/${"p".repeat(200)}`;
    expect(hostsInText(long)).toEqual([`${UNREADABLE_PREFIX}${long.slice(0, 80)}`]);
    expect(hostsInSource("f.ts", 'const u = "https://odd.net:99999/x";')).toEqual([
      { host: `${UNREADABLE_PREFIX}https://odd.net:99999/x`, line: 1 },
    ]);
  });

  it("does not read a literal that ends after `://`, holds only prose punctuation after it, or starts the host with a placeholder", () => {
    expect(hostsInText('s.startsWith("https://") or e.g. https://... or "https://".')).toEqual([]);
    expect(hostsInText("https://<host>/x https://{tenant}.f.net/y")).toEqual([]);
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

  it("reads a host that is complete before a port substitution, and not one cut by a substitution", () => {
    const text = "const a = `http://127.0.0.1:${port}/x`; const b = `https://l.net:${p}`; const c = `https://${h}:443/x`; const d = `https://e.net:80${p}`;";
    expect(hostsInSource("f.ts", text).map((h) => h.host)).toEqual(["127.0.0.1", "l.net", "e.net"]);
  });

  it("RED: a user part cut by a substitution is not a host; the host after the last `@` is judged", () => {
    const hosts = (code) => hostsInSource("f.ts", code).map((h) => h.host);
    // the password is a substitution
    expect(hosts("const a = `https://user:${pw}@h.net/x`;")).toEqual(["h.net"]);
    expect(hosts("const a = `https://user:${pw}@h.net`;")).toEqual(["h.net"]);
    expect(hosts("const a = `https://user:${pw}@h.net:8443/x`;")).toEqual(["h.net"]);
    expect(hosts("const a = `https://user:${pw}@outside.example/x`;")).toEqual(["outside.example"]);
    // user and password are both substitutions
    expect(hosts("const a = `https://${u}:${p}@h.net`;")).toEqual(["h.net"]);
    expect(hosts("const a = `https://${u}:${p}@h.net/x`;")).toEqual(["h.net"]);
    expect(hosts("const a = `https://${cred}@h.net/x`;")).toEqual(["h.net"]);
    // an `@` inside the user part: the LAST one starts the host
    expect(hosts("const a = `https://a@b:${pw}@h.net/x`;")).toEqual(["h.net"]);
    // a port substitution still reads the host before it, and an `@` after a `/` is not user information
    expect(hosts("const a = `http://127.0.0.1:${port}/x`;")).toEqual(["127.0.0.1"]);
    expect(hosts("const a = `http://127.0.0.1:${port}/u@other.net`;")).toEqual(["127.0.0.1"]);
    expect(hosts("const a = `https://l.net:${p}`;")).toEqual(["l.net"]);
    // a port written after the host that follows user information
    expect(hosts("const a = `https://${u}@h.net:${port}/x`;")).toEqual(["h.net"]);
    // a host cut by a substitution after the `@` stays the stated limit: not read
    expect(hosts("const a = `https://${u}@api.${region}.net/x`;")).toEqual([]);
    // no `@` in the next stretch: unchanged (a host built at run time is not read)
    expect(hosts("const a = `https://${host}/x@y.net`;")).toEqual([]);
  });

  it("RED: the host after a template user part is judged against the allow list and named", () => {
    const src = "export const a = `https://user:${pw}@outside.example/x`;\n";
    const failing = check(coreTree({ src: { "src/a.ts": src }, allowHosts: { "own.net": "own" } }));
    expect(failing.ok).toBe(false);
    expect(failText(failing)).toContain("outside.example @ src/a.ts (line 1)");
    expect(failText(failing)).not.toContain("user @ ");
    const own = "export const a = `https://user:${pw}@own.net/x`;\n";
    const passing = check(coreTree({ src: { "src/a.ts": own }, allowHosts: { "own.net": "own" } }));
    expect(passing.ok, failText(passing)).toBe(true);
    const both = "export const a = `https://${u}:${p}@own.net`;\n";
    const passingBoth = check(coreTree({ src: { "src/a.ts": both }, allowHosts: { "own.net": "own" } }));
    expect(passingBoth.ok, failText(passingBoth)).toBe(true);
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

  it("RED: a host with an underscore is judged whole: allowed in full it passes, and its prefix alone does not admit it", () => {
    const full = coreTree({ src: { "src/a.ts": 'export const u = "https://own_svc.net/api";' }, allowHosts: { "own_svc.net": "own" } });
    const r = check(full);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts).toMatchObject({ hostsRead: 1, hostsAllowed: 1 });
    // only the prefix `own` is allowed: the host `own_evil.net` is not
    const prefixOnly = coreTree({
      src: { "src/a.ts": 'export const u = "https://own_evil.net/api"; export const v = "https://own/x";' },
      allowHosts: { own: "own" },
    });
    const p = check(prefixOnly);
    expect(p.ok).toBe(false);
    expect(failText(p)).toContain("+ own_evil.net @ src/a.ts (line 1)");
  });

  it("RED: a URL the parser cannot read fails as its own finding, and passes only when its exact text is recorded", () => {
    const src = { "src/a.ts": 'export const u = "https://odd.net:99999/x";' };
    const r = check(coreTree({ src }));
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("core holds a URL that the parser cannot read");
    expect(failText(r)).toContain(`+ ${UNREADABLE_PREFIX}https://odd.net:99999/x @ src/a.ts (line 1)`);
    // an allow-list key cannot admit it
    const allowed = check(coreTree({ src, allowHosts: { "odd.net": "own" } }));
    expect(failText(allowed)).toContain("core holds a URL that the parser cannot read");
    const recorded = coreTree({
      src,
      recordedHosts: [{ host: `${UNREADABLE_PREFIX}https://odd.net:99999/x`, file: "src/a.ts", count: 1, issue: "cinatra#5059" }],
    });
    const ok = check(recorded);
    expect(ok.ok, failText(ok)).toBe(true);
  });

  it("RED: a host is allowed only as a whole host: the path of the URL decides nothing", () => {
    const root = coreTree({
      src: { "src/a.ts": 'const a = "https://code.net/our-org/x"; const b = "https://sub.code.net/our-org/y";' },
      allowHosts: { "code.net": "own" },
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("+ sub.code.net @ src/a.ts (line 1)");
    expect(r.counts).toMatchObject({ hostsRead: 2, hostsAllowed: 1 });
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

  it("RED: an allow-list key that holds a `/` (a path prefix or a scheme) makes the list malformed", () => {
    for (const key of ["code.net/our-org", "https://code.net"]) {
      const root = coreTree({ src: { "src/a.ts": 'const a = "https://code.net/our-org/x";' }, allowHosts: { [key]: "own" } });
      const r = check(root);
      expect(r.ok).toBe(false);
      expect(r.counts).toBe(null);
      expect(failText(r)).toContain("the data files are not well formed");
      expect(failText(r)).toContain(`host "${key}" holds a "/"`);
    }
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
