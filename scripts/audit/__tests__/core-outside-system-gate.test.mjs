// Tests for the core outside-system check (cinatra#5059): core depends on no vendor
// SDK, and core writes no fixed outside URL into a network call (the host rule,
// `fixed-outside-host-in-call`). Every rule runs over a fixture tree in a temporary
// directory; one test runs the check over the real tree. The host rule's names are
// written out as strings here (the file loads on a tree from before the rule).
//
// The base guard of the recorded list has its own suite:
// core-outside-system-gate-base.test.mjs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ALLOW_REL, RECORDED_REL, REPO_ROOT, runCheck, scanDependencies } from "../core-outside-system-gate.mjs";
import { envWithoutBase } from "./floor-base-fixture.mjs";

const CATEGORIES = { own: "a service of core itself", lib: "a general library", workspace: "a package of this repository" };
const HOST_RULE = "fixed-outside-host-in-call";
const HOST_STAGE = "fixed-outside-host-in-call-stage";
const ENDPOINT_FILES = "first-party-endpoint-files";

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
function coreTree({ rootDeps = {}, pkgs = {}, allowDeps = {}, recordedDeps = [], code = {}, recordedHosts = [],
  endpointFiles = {}, hostStage = 3, recordedPaths = [] } = {}) {
  const files = {
    "package.json": { name: "core", dependencies: rootDeps },
    [ALLOW_REL]: { categories: CATEGORIES, dependencies: allowDeps, [ENDPOINT_FILES]: endpointFiles },
    [RECORDED_REL]: { dependencies: recordedDeps, [HOST_STAGE]: hostStage, [HOST_RULE]: recordedHosts, "connected-address-path": recordedPaths },
    "src/model.ts": "type KiteInstanceRow = { kiteUrl: string };",
    ...code,
  };
  for (const [name, manifest] of Object.entries(pkgs)) files[`packages/${name}/package.json`] = manifest;
  return tree(files);
}

const check = (root) => runCheck({ repoRoot: root, env: envWithoutBase() });
const failText = (r) => r.lines.filter((l) => l.includes("FAIL") || /^\s+[+~!-] /.test(l)).join("\n");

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

  it("judges a workspace package by its name, whatever the `workspace:*` value", () => {
    const pkgs = { p: { name: "p", dependencies: { "@scope/q": "workspace:*" } } };
    const failing = check(coreTree({ pkgs }));
    expect(failText(failing)).toContain("@scope/q @ packages/p/package.json");
    const passing = check(coreTree({ pkgs, allowDeps: { "@scope/q": "workspace" } }));
    expect(passing.ok, failText(passing)).toBe(true);
  });

  it("judges the key of an alias, not the package behind it (a stated limit)", () => {
    const pkgs = { p: { name: "p", dependencies: { "innocent-name": "npm:outside-system-sdk@1" } } };
    expect(failText(check(coreTree({ pkgs })))).toContain("innocent-name @ packages/p/package.json");
    const passing = check(coreTree({ pkgs, allowDeps: { "innocent-name": "lib" } }));
    expect(passing.ok, failText(passing)).toBe(true);
  });

  it("does not read optional and peer dependencies (a stated limit)", () => {
    const pkgs = { p: { name: "p", optionalDependencies: { "opt-sdk": "1" }, peerDependencies: { "peer-sdk": "1" } } };
    const r = check(coreTree({ pkgs }));
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.dependenciesRead).toBe(0);
  });
});

describe("the data files", () => {
  it("RED: an allowed dependency without a named category, a recorded entry without an issue, or one on both lists fails", () => {
    const root = coreTree({
      pkgs: { p: { name: "p", dependencies: { "a-sdk": "1", "b-sdk": "1" } } },
      allowDeps: { "a-sdk": "nope" },
      recordedDeps: [
        { name: "a-sdk", manifest: "packages/p/package.json", issue: "cinatra#1" },
        { name: "b-sdk", manifest: "packages/p/package.json" },
      ],
    });
    const r = check(root);
    expect(r.ok).toBe(false);
    expect(r.counts).toBe(null);
    const text = failText(r);
    expect(text).toContain("the data files are not well formed");
    expect(text).toContain('dependency "a-sdk" has no category named in "categories"');
    expect(text).toContain("needs name, manifest and issue");
    expect(text).toContain('dependency "a-sdk" is recorded and also on the allow list');
  });

  it("RED: a recorded dependency listed twice, or a list of the wrong type, fails", () => {
    const entry = { name: "a-sdk", manifest: "package.json", issue: "cinatra#1" };
    const twice = check(coreTree({ rootDeps: { "a-sdk": "1" }, recordedDeps: [entry, entry] }));
    expect(failText(twice)).toContain('dependency entry "a-sdk @ package.json" is recorded twice');
    const wrong = tree({
      "package.json": { name: "core", dependencies: {} },
      [ALLOW_REL]: { categories: CATEGORIES, dependencies: [] },
      [RECORDED_REL]: { dependencies: {} },
    });
    const text = failText(check(wrong));
    expect(text).toContain('"dependencies" must be an object of package -> category');
    expect(text).toContain('"dependencies" must be an array');
  });

  it("RED: a data file that does not parse, or a missing one, fails", () => {
    const broken = tree({ "package.json": { name: "core" }, [ALLOW_REL]: "{ not json", [RECORDED_REL]: { dependencies: [] } });
    expect(failText(check(broken))).toContain("a data file does not parse");
    const missing = tree({ "package.json": { name: "core" }, [ALLOW_REL]: { categories: CATEGORIES, dependencies: {} } });
    expect(failText(check(missing))).toContain("must both exist");
  });
});

// The host rule. Hosts are made up (the reserved `.example` / `.invalid` names).
describe("host rule: fixed-outside-host-in-call", () => {
  /** The check over one core file at `rel` (plus `more` files); returns the result. */
  const hostCheck = (source, { rel = "src/lib/a.ts", more = {}, ...opts } = {}) =>
    check(coreTree({ code: { [rel]: source, ...more }, ...opts }));
  const findingLines = (r) => r.lines.filter((l) => /^\s+\+ /.test(l)).join("\n");

  it("RED: a string literal in fetch is a finding", () => {
    const r = hostCheck(`export async function load() { return fetch("https://api.vendor-zed.example/v1/items"); }\n`);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain(`${HOST_RULE}: a core network call takes a fixed outside URL`);
    expect(findingLines(r)).toContain("src/lib/a.ts:1 load (host api.vendor-zed.example)");
  });

  it("RED: a template whose head holds the scheme and host is a finding", () => {
    const r = hostCheck("export async function load(id: string) { return fetch(`https://api.vendor-zed.example/v1/${id}`); }\n");
    expect(findingLines(r)).toContain("load (host api.vendor-zed.example)");
  });

  it("RED: a same-file const is a finding, named by the const", () => {
    const r = hostCheck(
      'const BASE = "https://api.vendor-zed.example";\nexport async function load(p: string) { return fetch(`${BASE}/v1/${p}`); }\n',
    );
    expect(findingLines(r)).toContain("src/lib/a.ts:2 BASE (host api.vendor-zed.example)");
  });

  it("RED: a const imported from another core file (one hop) is a finding", () => {
    const r = hostCheck('import { BASE } from "@/lib/hosts";\nexport const load = () => fetch(BASE);\n', {
      more: { "src/lib/hosts.ts": 'export const BASE = "https://api.vendor-zed.example/v1";\n' },
    });
    expect(findingLines(r)).toContain("src/lib/a.ts:2 BASE (host api.vendor-zed.example)");
  });

  it("RED: a parameter default (also a constructor parameter property) is a finding", () => {
    const r = hostCheck(
      'export async function load(base = "https://api.vendor-zed.example") { return fetch(`${base}/v1`); }\n' +
        'export class Client {\n  constructor(private readonly baseUrl: string = "https://svc.vendor-yod.example") {}\n' +
        "  list() { return fetch(`${this.baseUrl}/items`); }\n}\n",
    );
    expect(findingLines(r)).toContain("load (host api.vendor-zed.example)");
    expect(findingLines(r)).toContain("list (host svc.vendor-yod.example)");
  });

  it("RED: https.request, and new URL inside new StreamableHTTPClientTransport, are call positions", () => {
    const r = hostCheck(
      'import https from "node:https";\nexport function a() { return https.request("https://a.vendor-zed.example/x"); }\n' +
        'export function b() { return new StreamableHTTPClientTransport(new URL("https://b.vendor-zed.example/mcp")); }\n',
    );
    expect(findingLines(r)).toContain("a (host a.vendor-zed.example)");
    expect(findingLines(r)).toContain("b (host b.vendor-zed.example)");
  });

  it("RED: a call through a wrapper (one hop) and through a local fetch alias is a finding", () => {
    const r = hostCheck(
      'import { fetchWithLimit } from "@/lib/fetch-with-limit";\nconst doFetch = globalThis.customFetch ?? fetch;\n' +
        'export const a = () => fetchWithLimit("https://a.vendor-zed.example/x");\nexport const b = () => doFetch("https://b.vendor-zed.example/x");\n',
      { more: { "src/lib/fetch-with-limit.ts": "export async function fetchWithLimit(url: string, init?: RequestInit) { return fetch(url, init); }\n" } },
    );
    expect(findingLines(r)).toContain("src/lib/a.ts:3 a (host a.vendor-zed.example)");
    expect(findingLines(r)).toContain("src/lib/a.ts:4 b (host b.vendor-zed.example)");
  });

  it("RED: a call of globalThis.fetch is a finding (stage 2)", () => {
    const r = hostCheck('export async function load() { return globalThis.fetch("https://api.vendor-zed.example/v1/items"); }\n');
    expect(r.ok).toBe(false);
    expect(findingLines(r)).toContain("src/lib/a.ts:1 load (host api.vendor-zed.example)");
  });

  it("RED: a parameter or destructured field whose default is the global fetch is a fetch alias, and its function a wrapper (stage 2)", () => {
    const r = hostCheck(
      "export async function download(url: string, { fetchImpl = globalThis.fetch } = {}) { return fetchImpl(url, { redirect: \"follow\" }); }\n" +
        "export async function acquire(repo: string, sha: string) {\n  const url = `https://codeload.vendor-zed.example/${repo}/tar.gz/${sha}`;\n  return download(url);\n}\n" +
        'export function probe(fetcher: typeof fetch = fetch) { return fetcher("https://probe.vendor-yod.example/x"); }\n',
      { rel: "packages/cli/src/acquire.mjs" },
    );
    expect(r.ok).toBe(false);
    expect(findingLines(r)).toContain("packages/cli/src/acquire.mjs:4 url (host codeload.vendor-zed.example)");
    expect(findingLines(r)).toContain("packages/cli/src/acquire.mjs:6 probe (host probe.vendor-yod.example)");
  });

  it("passes the injected fetch as the product uses it: a URL from the caller, a relative URL, loopback (stage 2)", () => {
    const r = hostCheck(
      "export async function card(input: { url: string; fetchImpl?: typeof fetch }) {\n" +
        "  const baseFetch = input.fetchImpl ?? globalThis.fetch;\n  return baseFetch(input.url);\n}\n" +
        'export async function local({ fetchImpl = globalThis.fetch } = {}) { return fetchImpl("http://localhost:3000/health"); }\n' +
        'export const rel = () => globalThis.fetch("/api/items");\n' +
        "export const pass = (url: string, { fetchImpl = fetch } = {}) => fetchImpl(url);\n",
    );
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.hostFindings).toBe(0);
  });

  it("RED: a recorded stage 2 finding is tolerated, and its entry fails once the finding is gone", () => {
    const src =
      "async function download(url: string, { fetchImpl = globalThis.fetch } = {}) { return fetchImpl(url); }\n" +
      "export async function acquire(repo: string) {\n  const url = `https://codeload.vendor-zed.example/${repo}`;\n  return download(url);\n}\n";
    const entry = { file: "src/lib/a.ts", name: "url", issue: "cinatra#1" };
    const tolerated = hostCheck(src, { recordedHosts: [entry] });
    expect(tolerated.ok, failText(tolerated)).toBe(true);
    expect(tolerated.counts).toMatchObject({ hostFindings: 1, hostRecordedCalls: 1, hostRecordedEntries: 1 });
    const stale = hostCheck(src.replace("https://codeload.vendor-zed.example/", "/api/"), { recordedHosts: [entry] });
    expect(stale.ok).toBe(false);
    expect(failText(stale)).toContain("- url @ src/lib/a.ts");
  });

  it("passes a relative URL, loopback, a private address and a host without a dot (a service of the deployment)", () => {
    const r = hostCheck(
      'export const a = () => fetch("/api/items");\nexport const b = () => fetch("http://localhost:3000/x");\n' +
        'export const c = () => fetch("http://127.0.0.1:4873/x");\nexport const d = () => fetch("http://10.1.2.3/x");\n' +
        'export const e = () => fetch("http://192.168.0.9/x");\nexport const f = () => fetch("http://registry:4873/x");\n' +
        'export const g = () => fetch("http://[::1]:8080/x");\nexport const h = () => fetch("http://0.0.0.0:80/x");\n',
    );
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.hostFindings).toBe(0);
    expect(r.counts.hostFilesRead).toBe(2);
    expect(r.counts.pathFindings).toBe(0);
  });

  it("passes a URL returned by a function, a parameter without a default and a host built in a substitution (stated limits)", () => {
    const r = hostCheck(
      'function base() { return "https://api.vendor-zed.example"; }\nexport const a = () => fetch(base());\n' +
        "export const b = (url: string) => fetch(url);\nexport const c = (region: string) => fetch(`https://${region}.vendor-zed.example/x`);\n",
    );
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.hostFindings).toBe(0);
  });

  it('does not read a "use client" file, a test file or src/lib/generated', () => {
    const src = 'export const a = () => fetch("https://api.vendor-zed.example/x");\n';
    const r = hostCheck(`"use client";\n${src}`, {
      more: { "src/lib/a.test.ts": src, "src/lib/__tests__/b.ts": src, "src/lib/generated/c.ts": src, "packages/p/src/fixtures/d.ts": src },
    });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.hostFindings).toBe(0);
    expect(r.counts.hostFilesRead).toBe(1);
    expect(r.counts.pathFindings).toBe(0);
  });

  it("RED: reads a route or page file under src/app in a folder named test, and still leaves out the tests there (stage 3)", () => {
    const src = 'export const a = () => fetch("https://api.vendor-zed.example/x");\n';
    const r = hostCheck(src, {
      rel: "src/app/settings/probe/test/route.ts",
      more: {
        "src/app/settings/probe/test/page.tsx": src,
        "src/app/settings/probe/test/x.test.ts": src,
        "src/app/settings/probe/test/__tests__/route.ts": src,
        "src/app/settings/probe/test/helper.ts": src,
        "src/app/settings/probe/test/page.mts": src,
        "src/app/settings/probe/__stubs__/route.ts": src,
        "src/app/settings/probe/__fixtures__/route.ts": src,
        "src/app/settings/other/test/page.jsx": `export default function P() { return <div />; }\n${src}`,
      },
    });
    expect(r.ok).toBe(false);
    expect(findingLines(r)).toContain("src/app/settings/probe/test/route.ts:1 a (host api.vendor-zed.example)");
    expect(findingLines(r)).toContain("src/app/settings/probe/test/page.tsx:1 a (host api.vendor-zed.example)");
    expect(findingLines(r)).toContain("src/app/settings/other/test/page.jsx:2 a (host api.vendor-zed.example)");
    expect(r.counts.hostFilesRead).toBe(4);
    expect(r.counts.pathFindings).toBe(0);
  });

  it.each([
    ["dist", true],
    ["node_modules", false],
    [".next", false],
  ])("walks the folder src/app/%s for its entry files only (route read: %s)", (name, read) => {
    const src = 'export const a = () => fetch("https://api.vendor-zed.example/x");\n';
    const r = hostCheck(src, { rel: `src/app/${name}/route.ts`, more: { [`src/app/${name}/helper.ts`]: src } });
    expect(r.counts.hostFilesRead).toBe(read ? 2 : 1);
    expect(r.counts.pathFindings).toBe(0);
    if (read) expect(findingLines(r)).toContain(`src/app/${name}/route.ts:1 a (host api.vendor-zed.example)`);
  });

  it("passes a const declared in a first-party endpoint file on the allow list (exempt by file, not by host)", () => {
    const more = { "src/config/endpoints.ts": 'export const OWN_REGISTRY = "https://registry.product-own.example";\n' };
    const source = 'import { OWN_REGISTRY } from "@/config/endpoints";\nexport const a = () => fetch(`${OWN_REGISTRY}/api`);\n';
    const exempt = hostCheck(source, { more, endpointFiles: { "src/config/endpoints.ts": "the product's own registry endpoint" } });
    expect(exempt.ok, failText(exempt)).toBe(true);
    expect(exempt.counts.hostEndpointExempted).toBe(1);
    expect(findingLines(hostCheck(source, { more }))).toContain("OWN_REGISTRY (host registry.product-own.example)");
  });

  it("passes a URL that is in no call position (a link, a placeholder)", () => {
    const r = hostCheck(
      'export const DOCS = "https://docs.vendor-zed.example/guide";\nexport const placeholder = { url: "https://api.vendor-zed.example" };\n' +
        "export const label = () => String(DOCS);\n",
    );
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.hostFindings).toBe(0);
  });

  it("RED: tolerates a recorded finding, fails a new one and a stale entry", () => {
    const src = 'const BASE = "https://api.vendor-zed.example";\nexport const a = () => fetch(BASE);\n';
    const entry = { file: "src/lib/a.ts", name: "BASE", issue: "cinatra#1" };
    const tolerated = hostCheck(src, { recordedHosts: [entry] });
    expect(tolerated.ok, failText(tolerated)).toBe(true);
    expect(tolerated.counts).toMatchObject({ hostFindings: 1, hostRecordedCalls: 1, hostRecordedEntries: 1 });

    const grown = hostCheck(src + 'export const b = () => fetch("https://other.vendor-zed.example");\n', { recordedHosts: [entry] });
    expect(grown.ok).toBe(false);
    expect(findingLines(grown)).toContain("src/lib/a.ts:3 b (host other.vendor-zed.example)");

    const stale = hostCheck('export const a = () => fetch("/api");\n', { recordedHosts: [entry] });
    expect(stale.ok).toBe(false);
    expect(failText(stale)).toContain(`${HOST_RULE}: a recorded finding is gone`);
    expect(failText(stale)).toContain("- BASE @ src/lib/a.ts");
  });

  it("RED: the data files need the host rule keys, and a missing endpoint file fails", () => {
    const shapeless = tree({
      "package.json": { name: "core" },
      [ALLOW_REL]: { categories: CATEGORIES, dependencies: {} },
      [RECORDED_REL]: { dependencies: [], [HOST_RULE]: [{ file: "src/a.ts", name: "X" }] },
    });
    const text = failText(check(shapeless));
    expect(text).toContain(`"${ENDPOINT_FILES}" must be an object of file -> reason`);
    expect(text).toContain("needs file, name and issue");
    const missing = check(coreTree({ endpointFiles: { "src/gone.ts": "the product's own registry endpoint" } }));
    expect(failText(missing)).toContain("an endpoint file on the allow list does not exist");
  });

  it("RED: the recorded list must name the host rule stage this script reads", () => {
    const r = check(coreTree({ hostStage: 1 }));
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain(`"${HOST_STAGE}" must be 3`);
  });
});

describe("the real tree", () => {
  it(
    "passes over core as committed (and, on a pull request's run, holds the recorded list against the base)",
    () => {
      const r = runCheck({ repoRoot: REPO_ROOT, env: process.env });
      expect(r.ok, r.lines.join("\n")).toBe(true);
      expect(r.counts.dependenciesRead).toBeGreaterThan(0);
      expect(r.counts.dependenciesRecorded).toBe(1);
      expect(r.counts.hostRecordedEntries).toBe(3);
      expect(r.counts.pathRecordedEntries).toBe(2);
      expect(r.counts.pathFindings).toBe(2);
      expect(r.counts.hostFilesRead).toBeGreaterThan(0);
    },
    120_000,
  );
});

describe("connected-address-path", () => {
  const file = "src/read.ts";
  const entry = { file, name: "open", path: "/kites/view", issue: "cinatra#1" };
  const scan = (source, { more, ...options } = {}) => check(coreTree({ code: { [file]: source, ...more }, ...options }));
  function rejects(source, path = entry.path, options) {
    const r = scan(source, options);
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("connected-address-path");
    expect(failText(r)).toContain(path);
    expect(r.counts.pathFindings).toBe(1);
  }
  function passes(source, options) {
    const r = scan(source, options);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.pathFindings).toBe(0);
  }

  it("derives address fields from stored types across files", () => {
    const r = scan('interface KiteServerState { wingOrigin?: string | null; url: string; badUrl: number }');
    expect(r.lines.join("\n")).toContain("derived fields: kiteUrl, wingOrigin");
    expect(r.ok).toBe(true);
  });

  it("derives a text column from a connection table", () => {
    rejects('const t = pgTable("kite_connections", { wingUri: text("wing_uri").notNull() }); row.wingUri + "/kites/view"');
  });

  const local = { more: { "src/app/api/a2a/route.ts": "" } };
  it.each([
    ["Identifier", 'kiteUrl + "/kites/view"', 'root + "/kites/view"'],
    ["Property", 'row.kiteUrl + "/kites/view"', 'row.root + "/kites/view"'],
    ["Optional property", 'row?.kiteUrl + "/kites/view"', 'row?.root + "/kites/view"'],
    ["Element", 'row["kiteUrl"] + "/kites/view"', 'row["root"] + "/kites/view"'],
    ["replace", 'kiteUrl.replace("x", "") + "/kites/view"', 'root.replace("x", "") + "/kites/view"'],
    ["trim", 'row.kiteUrl.trim() + "/kites/view"', 'row.root.trim() + "/kites/view"'],
    ["Chained methods", 'kiteUrl.trimEnd().replaceAll("x", "") + "/kites/view"', 'root.trimEnd().replaceAll("x", "") + "/kites/view"'],
    ["Template", '`${kiteUrl}/kites/view?x=3`', '`${kiteUrl}/api/a2a`'],
    ["Addition", '((row.kiteUrl + "/kites") as string) + "/view#top"', 'row.kiteUrl + "/api/" + "a2a"'],
    ["URL with slash", 'new URL("/kites/view", row.kiteUrl)', 'new URL("/kites/view", root)'],
    ["Relative URL", 'new URL("kites/view", row.kiteUrl)', 'new URL("https://kite.example/kites/view", kiteUrl)'],
    ["Dot-relative URL", 'new URL(`./kites/view`, kiteUrl)', 'new URL("/api/./a2a", kiteUrl)'],
    ["Parent-relative URL", 'new URL("../kites/view", kiteUrl)', 'new URL("../api/a2a", kiteUrl)'],
    ["Path key", 'const routes = { path: "/kites/view", label: "open" }', 'const routes = { path: "/kites" }'],
    ["Nested Path suffix", 'const routes = { kite: { viewPath: "/kites/view", label: "open" } } as const', 'const routes = { kite: { viewPath: "/api/a2a" } }'],
    ["Only paths", 'const routes = { home: "/kites/view" }', 'const routes = { home: "/api/a2a" }'],
  ])("%s distinguishes an outside path from an accepted case", (_, refused, accepted) => {
    rejects(refused);
    passes(accepted, local);
  });

  it("reads a URL argument along its left spine", () => {
    rejects('new URL("/kites/" + id, kiteUrl)', "/kites/${}");
    rejects('kiteUrl + "/kites/" + id', "/kites/${}");
    rejects('new URL(kiteUrl + "/kites/view", kiteUrl)');
    rejects('new URL(`${kiteUrl}/kites/view`, kiteUrl)');
    passes('new URL(prefix + "/kites/view", kiteUrl)');
  });
  it("checks an independent join inside a served path's query", () => {
    rejects('interface KiteServerState { instanceUrl: string; serverUrl: string } ' +
      'instanceUrl + "/api/a2a?next=" + (serverUrl + "/kites/view")', entry.path, local);
    rejects('kiteUrl + "/api/a2a?next=" + `${kiteUrl}/kites/view`', entry.path, local);
  });
  it("keeps literal dollar signs and checks the first segment after normalization", () => {
    rejects('new URL("/$metadata", kiteUrl)', "/$metadata");
    passes('new URL(`/old/../${id}/view`, kiteUrl)');
  });
  it("stops at a right-side addition and keeps only the preceding text", () => {
    const r = scan('function open() { (row.kiteUrl + "/kites") + ("/" + "view#top") }', {
      recordedPaths: [{ ...entry, path: "/kites" }],
    });
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.pathRecorded).toBe(1);
  });
  it("normalizes joined paths and table entries before checking routes and segment counts", () => {
    passes('kiteUrl + "/api/./a2a"; const routes = { path: "/old/../kites", viewPath: "/api/./a2a" }', local);
    rejects('const routes = { path: "/old/../kites/view" }');
    rejects('kiteUrl + "//kites/view"', "//kites/view");
    passes('const routes = { path: "//kites/view" }');
  });
  it("keeps the fixed path before an interpolated suffix", () => {
    rejects('const open = (kiteUrl, suffix) => `${kiteUrl}/kites/view${suffix}`');
  });
  it("checks each entry after recognizing an all-path table", () => {
    rejects('const routes = { local: "/api/a2a", remote: "/kites/view" }', entry.path, local);
  });
  it.each([
    '`${row.kiteUrl}/flight/${id}`',
    'row.kiteUrl + `/flight/${id}`',
    'row.kiteUrl + "/flight/" + id',
    'new URL(`./flight/${id}`, row.kiteUrl)',
  ])("requires a dynamic route for the placeholder in %s", (source) => {
    rejects(source, "/flight/${}", { more: { "src/app/flight/view/page.tsx": "" } });
    passes(source, { more: { "src/app/flight/[id]/page.tsx": "" } });
  });
  it("reads a template join that follows other text", () => {
    rejects('"Open " + `${row.kiteUrl}/kites/view`');
  });
  it("needs a literal first segment", () => {
    passes('row.kiteUrl + "/" + id; `${row.kiteUrl}/${id}`; new URL(`/${id}`, row.kiteUrl)');
  });
  it("skips non-path URL arguments", () => {
    passes('new URL("//kite.example/a", kiteUrl); new URL("?view", kiteUrl); new URL("#top", kiteUrl)');
  });

  it.each([
    'tag`${kiteUrl}/kites/view`',
    'kiteUrl + ("/kites/" + id)',
    '`${kiteUrl}` + "/kites/view"',
    'register({ path: "/kites/view" })',
    'const base = row.kiteUrl; base + "/kites/view"',
    'function read() { return row.kiteUrl } read() + "/kites/view"',
    'trim(row.kiteUrl) + "/kites/view"',
    'function open(base) { return base + "/kites/view" } open(row.kiteUrl)',
    'const list = [row.kiteUrl]; list[0] + "/kites/view"',
    'const box = { base: row.kiteUrl }; box.base + "/kites/view"',
    '(row.kiteUrl ?? root) + "/kites/view"',
    '(row.kiteUrl || root) + "/kites/view"',
    'new URL(row.kiteUrl).pathname === "/kites/view"',
    'new URL(row.kiteUrl).pathname.startsWith("/kites/view")',
    'new URL("/kites/view", new URL(row.kiteUrl).origin)',
  ])("leaves indirect values and comparisons unread by design: %s", (source) => {
    passes(source);
  });
  it("passes single segments and mixed strings without a path key", () => {
    passes('const routes = { path: "/kites", label: "home", other: "/kites/view" }');
  });
  it("passes a static core route through groups and slots", () => {
    passes('row.kiteUrl + "/kites/view"', { more: { "src/app/(tools)/@panel/kites/view/route.ts": "" } });
  });
  it("passes dynamic core pages, substitutions and catch-all routes", () => {
    passes('row.kiteUrl + "/kites/view"; row.kiteUrl + `/flight/${id}`; const routes = { a: "/sky/a/b", b: "/air/all" }', {
      more: {
        "src/app/kites/[id]/page.tsx": '"use client";',
        "src/app/flight/[id]/page.tsx": "",
        "src/app/sky/[...items]/route.ts": "",
        "src/app/air/all/[[...items]]/route.ts": "",
      },
    });
  });
  it("passes an endpoint file", () => {
    passes('row.kiteUrl + "/kites/view"', { endpointFiles: { [file]: "our service" } });
  });
  it("passes a connector manifest declaration", () => {
    passes("", { pkgs: { kite: { name: "kite", connector: { path: "/kites/view" } } } });
  });
  it("passes a filesystem join", () => {
    passes('const dir = join(root, "store"); dir + "/kites/view"');
  });
  it("passes unrelated values even with a saved address in another scope", () => {
    passes('function one() { const x = row.kiteUrl } function two(x) { return x + "/kites/view" } ' +
      'client.baseUrl + "/kites/view"; raw.pathname.startsWith("/kites/view")');
  });
  it("skips client and test files for paths", () => {
    passes('"use client"; row.kiteUrl + "/kites/view"', { more: { "src/f.test.ts": 'row.kiteUrl + "/kites/view"' } });
  });
  it("counts repeated findings under one key", () => {
    const options = { recordedPaths: [entry] };
    const r = scan('function open() { row.kiteUrl + "/kites/view"; row.kiteUrl + "/kites/view" }', options);
    expect(r.ok, failText(r)).toBe(true);
    expect(r.counts.pathRecorded).toBe(2);
  });
  it("fails a stale recorded path", () => {
    const r = scan("", { recordedPaths: [entry] });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("connected-address-path: a recorded finding is gone");
  });
  it("fails closed without a derived address", () => {
    const r = scan("", { more: { "src/model.ts": "type KiteInstanceRow = { url: string }; type Client = { baseUrl: string }" } });
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain("no address fields derived");
  });
});
