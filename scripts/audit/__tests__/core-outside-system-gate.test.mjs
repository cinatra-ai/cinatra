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
const SCRIPT_RULE = "fixed-outside-host-in-script";
const INSTALL_RULE = "install-script-text";

/** The line a rule fails with (the counts line names every rule). */
const failed = (rule) => `FAIL — ${rule}: `;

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
function coreTree({
  rootDeps = {}, pkgs = {}, allowDeps = {}, recordedDeps = [], code = {}, recordedHosts = [], endpointFiles = {}, hostStage = 3,
  scripts = {}, tooling = [], recordedScripts = [], installScripts = [],
} = {}) {
  const files = {
    "package.json": { name: "core", dependencies: rootDeps, scripts },
    [ALLOW_REL]: { categories: CATEGORIES, dependencies: allowDeps, [ENDPOINT_FILES]: endpointFiles, "project-tooling-calls": tooling, "install-scripts": installScripts },
    [RECORDED_REL]: {
      dependencies: recordedDeps, [HOST_STAGE]: hostStage, [HOST_RULE]: recordedHosts,
      [SCRIPT_RULE]: recordedScripts,
    },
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
    expect(r.counts.hostFilesRead).toBe(1);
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
    expect(r.counts.hostFilesRead).toBe(0);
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
    expect(r.counts.hostFilesRead).toBe(3);
  });

  it.each([
    ["dist", true],
    ["node_modules", false],
    [".next", false],
  ])("walks the folder src/app/%s for its entry files only (route read: %s)", (name, read) => {
    const src = 'export const a = () => fetch("https://api.vendor-zed.example/x");\n';
    const r = hostCheck(src, { rel: `src/app/${name}/route.ts`, more: { [`src/app/${name}/helper.ts`]: src } });
    expect(r.counts.hostFilesRead).toBe(read ? 1 : 0);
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

describe(SCRIPT_RULE, () => {
  const file = "scripts/get-items.mjs";
  const call = 'function load() { return fetch("https://api.example.com/v1/items"); }';
  const code = { [file]: call };
  const entry = { file, name: "load", reason: "CI reads the code host API" };
  const recordedScripts = [{ file, name: "load", issue: "cinatra#1" }];

  it.each([
    [file, call, "load"],
    ["scripts/load.js", '"use client"; globalThis.fetch("https://api.example.com")', "(module)"],
    ["scripts/load.cjs", 'const https = require("node:https"); https.get("https://api.example.com/x")', "(module)"],
    ["scripts/load.ts", 'const base = "https://api.example.com"; fetch(`${base}/items`)', "base"],
    ["scripts/load.mts", 'import { URL_BASE } from "@/base"; fetch(URL_BASE)', "URL_BASE"],
  ])("checks %s only under the script rule", (path, source, name) => {
    const run = host => check(coreTree({ code: {
      [path]: source.replace("api.example.com", host),
      "src/base.ts": `export const URL_BASE = "https://${host}"`,
    } }));
    const r = run("api.example.com");
    expect(r.ok).toBe(false);
    expect(failText(r)).toContain(failed(SCRIPT_RULE));
    expect(failText(r)).toContain(`${path}:1 ${name} (host api.example.com)`);
    expect(failText(r)).not.toContain(failed(HOST_RULE));
    expect(run("127.0.0.1").ok).toBe(true);
  });

  it.each([
    'fetch("URL_TEXT")',
    'globalThis.fetch("URL_TEXT")',
    'const f = fetch; f("URL_TEXT")',
    'const f = globalThis.fetch; f("URL_TEXT")',
    'const f = x ?? globalThis.fetch; f("URL_TEXT")',
    'const f = x || fetch; f("URL_TEXT")',
    'function run(f = fetch) { f("URL_TEXT") }',
    'function run({f = globalThis.fetch}) { f("URL_TEXT") }',
    'const [f = fetch] = xs; f("URL_TEXT")',
    'http.request("URL_TEXT")',
    'https.request("URL_TEXT")',
    'http.get("URL_TEXT")',
    'https.get("URL_TEXT")',
    'new StreamableHTTPClientTransport(new URL("URL_TEXT"))',
    'fetch(`URL_TEXT`)',
    'fetch(`URL_TEXT/${id}`)',
    'fetch(`URL_TEXT?q=${id}`)',
    'fetch(`URL_TEXT#${id}`)',
    'fetch(`URL_TEXT:${port}/items`)',
    'const u = "URL_TEXT"; fetch(`${u}/items`)',
    'const u = "URL_TEXT"; fetch(u)',
    '{ const u = "URL_TEXT"; fetch(u) }',
    'namespace A { const u = "URL_TEXT"; fetch(u) }',
    'function run(u = "URL_TEXT") { fetch(u) }',
    'function run({u = "URL_TEXT"}) { fetch(u) }',
    'function run([u = "URL_TEXT"]) { fetch(u) }',
    'const {u = "URL_TEXT"} = opts; fetch(u)',
    'const [u = "URL_TEXT"] = xs; fetch(u)',
    'class C { constructor(private u = "URL_TEXT") { fetch(this.u) } }',
    'class C { constructor(); constructor(private u = "URL_TEXT") { fetch(this.u) } }',
    'class C { constructor(private u = "URL_TEXT") { fetch(`${this.u}/items`) } }',
  ])("checks the outside and relative URL in %s", source => {
    const run = url => check(coreTree({ code: { "scripts/load.ts": source.replace("URL_TEXT", url) } }));
    const r = run("https://api.example.com");
    expect(failText(r)).toContain(failed(SCRIPT_RULE));
    expect(failText(r)).toContain("scripts/load.ts:1 ");
    expect(failText(r)).toContain("(host api.example.com)");
    expect(run("/items").ok).toBe(true);
  });

  it.each([
    ["./base.mjs", "scripts/base.mjs", 'export const BASE = "URL_TEXT"'],
    ["../src/base", "src/base.ts", 'export const BASE = `URL_TEXT`'],
    ["@/base", "src/base.ts", 'export const BASE = "URL_TEXT"'],
  ])("reads a named constant from %s", (specifier, target, declaration) => {
    const run = url => check(coreTree({ code: {
      [file]: `import { BASE as u } from "${specifier}"; fetch(u)`,
      [target]: declaration.replace("URL_TEXT", url),
    } }));
    const r = run("https://api.example.com");
    expect(failText(r)).toContain(failed(SCRIPT_RULE));
    expect(failText(r)).toContain(`${file}:1 BASE (host api.example.com)`);
    expect(run("/items").ok).toBe(true);
  });

  it("looks up a fetch alias in the calling function", () => {
    const run = init => check(coreTree({ code: {
      [file]: `function a(f = fetch) {} function b() { const f = ${init}; f("https://api.example.com") }`,
    } }));
    expect(failText(run("fetch"))).toContain(failed(SCRIPT_RULE));
    expect(run("console.log").ok).toBe(true);
  });

  it("does not follow a script wrapper that forwards its first parameter", () => {
    const source = 'function read(u) { return fetch(u) } read("https://api.example.com")';
    expect(check(coreTree({ code: { [file]: source } })).ok).toBe(true);
  });

  it("keeps core findings separate", () => {
    const r = check(coreTree({ code: { "src/load.ts": call } }));
    expect(failText(r)).toContain(failed(HOST_RULE));
    expect(failText(r)).not.toContain(failed(SCRIPT_RULE));
  });

  it("passes the product's own endpoint, held by a const of an endpoint file", () => {
    const endpointFiles = { "src/base.ts": "the product's own registry endpoint" };
    const files = { [file]: 'import { OWN } from "@/base"; fetch(OWN)', "src/base.ts": 'export const OWN = "https://registry.product-own.example"' };
    expect(check(coreTree({ code: files, endpointFiles })).ok).toBe(true);
    expect(failText(check(coreTree({ code: files })))).toContain(failed(SCRIPT_RULE));
  });

  it("passes caller addresses, loopback and excluded files", () => {
    expect(check(coreTree({ code: {
      [file]: 'fetch(process.argv[2]); fetch("http://127.0.0.1:3000/x")',
      "scripts/a.test.cjs": call, "scripts/fixtures/a.js": call, "scripts/a.d.ts": call,
    } })).ok).toBe(true);
  });

  it("skips only whole stub folder names under scripts", () => {
    expect(check(coreTree({ code: { "scripts/stubs/client.js": call, "scripts/lib/stub/client.js": call } })).ok).toBe(true);
    const r = check(coreTree({ code: { "scripts/stubs-tool/client.js": call, "src/stubs/client.js": call } }));
    expect(failText(r)).toContain(failed(SCRIPT_RULE));
    expect(failText(r)).toContain(failed(HOST_RULE));
  });

  it("allows a tooling call only for this rule and requires a live match", () => {
    const tooling = [entry];
    expect(check(coreTree({ code, tooling })).ok).toBe(true);
    expect(failText(check(coreTree({ tooling })))).toContain("project-tooling-calls");
    const r = check(coreTree({ code, tooling, scripts: { prepare: "node " + file } }));
    expect(failText(r)).toContain(failed(INSTALL_RULE));
    expect(failText(r)).not.toContain(failed(SCRIPT_RULE));
    expect(check(coreTree({ code, recordedScripts })).ok).toBe(true);
    expect(failText(check(coreTree({ recordedScripts })))).toContain("- load @ " + file);
  });

  it("rejects malformed, duplicate and overlapping data before scanning", () => {
    for (const opts of [
      { tooling: [entry, entry] }, { tooling: [{ ...entry, reason: "" }] }, { tooling: [entry], recordedScripts },
      { recordedScripts: null },
    ]) expect(check(coreTree(opts)).counts).toBeNull();
  });
});

describe(INSTALL_RULE, () => {
  const file = "scripts/write.mjs";
  const text = "node " + file;
  const scripts = { postinstall: text };
  const entry = { manifest: "package.json", script: "postinstall", text, starts: [file], reason: "Write local data" };
  const installScripts = [entry];
  const code = { [file]: 'writeFileSync("out", "ok")' };

  it.each(["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "pnpm:devPreinstall"])(
    "prints the exact entry to add for %s", script => {
      const command = ' echo "first"\necho second ';
      const r = check(coreTree({ scripts: { [script]: command } }));
      expect(r.ok).toBe(false);
      expect(r.counts.installScriptsRead).toBe(1);
      expect(failText(r)).toContain(failed(INSTALL_RULE));
      expect(failText(r)).toContain(JSON.stringify({ manifest: "package.json", script, text: command, starts: [], reason: "" }));
      expect(failText(r)).toContain("reviewer");
    },
  );

  it("accepts exact text including line breaks and ignores unrelated scripts", () => {
    const prepare = "echo first\necho second";
    expect(check(coreTree({
      scripts: { prepare, build: "curl x" }, pkgs: { p: { scripts: { "pnpm:devPreinstall": "curl x" } } },
      installScripts: [{ ...entry, script: "prepare", text: prepare, starts: [] }],
    })).ok).toBe(true);
  });

  it("rejects even one extra space and reports the stale entry", () => {
    const r = check(coreTree({ scripts: { postinstall: text + " " }, installScripts, code }));
    expect(failText(r)).toContain(JSON.stringify(text + " "));
    expect(failText(r)).toContain("remove or change");
  });

  it("requires a separate entry for a package", () => {
    const r = check(coreTree({ scripts, pkgs: { p: { scripts } }, installScripts, code }));
    expect(failText(r)).toContain(failed(INSTALL_RULE));
    expect(failText(r)).toContain("packages/p/package.json");
  });

  it("rejects an entry after the script is removed", () => {
    expect(failText(check(coreTree({ installScripts, code })))).toContain("postinstall @ package.json");
  });

  it("passes after removing the script, hook and both entries", () => {
    expect(check(coreTree({ code: {}, scripts: {}, recordedScripts: [], installScripts: [] })).ok).toBe(true);
  });

  it.each(["scripts/missing.js", "scripts/stubs/client.js", "scripts/write.sh", "src/write.ts"])(
    "rejects a starts path outside the scan: %s", path => {
      const r = check(coreTree({ scripts, installScripts: [{ ...entry, starts: [file, path] }],
        code: { ...code, "scripts/stubs/client.js": "", "scripts/write.sh": "", "src/write.ts": "" } }));
      expect(failText(r)).toContain(failed(INSTALL_RULE));
      expect(failText(r)).toContain(path);
    },
  );

  it("checks a listed file for fixed outside URLs independently", () => {
    expect(check(coreTree({ scripts, installScripts, code })).ok).toBe(true);
    const r = check(coreTree({ scripts, installScripts, code: { [file]: 'fetch("https://api.example.com/v1/items")' } }));
    expect(failText(r)).toContain(failed(SCRIPT_RULE));
    expect(failText(r)).not.toContain(failed(INSTALL_RULE));
  });

  it("rejects malformed or duplicate entries before scanning", () => {
    for (const entries of [
      null, {}, [null], [entry, { ...entry, text: "other" }],
      ...[{ manifest: 1 }, { manifest: "" }, { script: 1 }, { script: "build" },
        { manifest: "packages/p/package.json", script: "pnpm:devPreinstall" },
        { text: false }, { starts: file }, { starts: [1] }, { reason: 1 }, { reason: "" },
        { reason: " " }, { reason: "two\nlines" }].map(fields => [{ ...entry, ...fields }]),
    ]) {
      const r = check(coreTree({ installScripts: entries }));
      expect(r.counts).toBeNull();
      expect(failText(r)).toContain("install-scripts");
    }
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
      expect(r.counts.scriptRecordedEntries).toBeLessThanOrEqual(1);
      expect(r.counts.installScriptsRecorded).toBeLessThanOrEqual(1);
      expect(r.counts.hostFilesRead).toBeGreaterThan(0);
    },
    120_000,
  );
});
