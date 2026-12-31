// cinatra#4519 — the omission check (assert-generated-maps-omit.mjs) and the
// scope-free short-name file. A short name that the generator still catalogues
// for another package of the same kind is no leftover; a short name with no
// catalogued owner still is, also when an undeclared stale checkout on disk
// carries it; every other generated file keeps the bare-slug reading. Runs the
// real script, with the generator modules it imports, in a scratch tree.
import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GENERATED_MANIFEST_FILES } from "../../extensions/generated-manifest-files.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SHORT_NAMES = "src/lib/generated/extension-short-names.ts";
const SETUP_PAGES = "src/lib/generated/connector-setup-pages.ts";
const KEPT = "@example-org/foo-agent";
const PRUNED_SAME_SHORT_NAME = "@example-org-pruned/foo-agent";
const PRUNED_ORPHAN = "@example-org-pruned/gone-agent";
const STALE_UNDECLARED = "@example-org-stale/foo-agent";
const GENERATOR = "scripts/extensions/generate-extension-manifest.mjs";
// Copied when the generator imports it; a missing file is then an error of the copy, never skipped.
const CONNECTION_FIELDS = "scripts/extensions/lib/connector-connection-fields.mjs";
const DECLARED_LOGO = "scripts/extensions/lib/declared-logo.mjs";
const WEBHOOK_DECLARATIONS = "scripts/extensions/lib/connector-webhook-declarations.mjs";
const SITE_PATHS = "scripts/extensions/lib/widget-stream-site-paths.mjs";
const generatorSource = readFileSync(path.join(REPO_ROOT, GENERATOR), "utf8");
const COPIED = [
  "scripts/ci/assert-generated-maps-omit.mjs",
  "scripts/extensions/generated-manifest-files.mjs",
  GENERATOR,
  "scripts/extensions/inventory.mjs",
  "scripts/extensions/agent-binding-kinds.mjs",
  "scripts/extensions/artifact-objecttypes-claims.mjs",
  "scripts/extensions/lib/conformance-rules.mjs",
  // The rules files of the package folder; a tree from before the folder holds none.
  ...["conformance-rules", "agent-flow", "agent-flow-inputs", "agent-flow-review", "agent-flow-recorded", "agent-flow-steps", "assistant-declaration", "constants", "context-slots", "llm-requirements", "logo-content", "package-files"]
    .map((name) => `packages/extensions/check/src/${name}.mjs`)
    .filter((rel) => existsSync(path.join(REPO_ROOT, rel))),
  ...(generatorSource.includes(path.basename(CONNECTION_FIELDS)) ? [CONNECTION_FIELDS] : []),
  ...(generatorSource.includes(path.basename(DECLARED_LOGO)) ? [DECLARED_LOGO] : []),
  ...(generatorSource.includes(path.basename(WEBHOOK_DECLARATIONS)) ? [WEBHOOK_DECLARATIONS] : []),
  ...(generatorSource.includes(path.basename(SITE_PATHS)) ? [SITE_PATHS] : []),
  "scripts/extensions/build-client-renderer-bundle.mjs",
  "scripts/audit/connector-access-config-gate.mjs",
  "scripts/audit/lib/assert-extensions-cloned.mjs",
  "packages/connectors-catalog/src/descriptors.mjs",
];

const roots = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function write(root, rel, text) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

/**
 * A scratch tree: one system agent and one other agent, both declared in the
 * root manifest, plus any undeclared checkouts on disk and the generated files.
 */
function scratchTree({ shortNames, setupPages = "export {};\n", undeclared = [] }) {
  const root = mkdtempSync(path.join(tmpdir(), "omit-short-names-"));
  roots.push(root);
  for (const rel of COPIED) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
  }
  write(
    root,
    "package.json",
    JSON.stringify({ cinatra: { systemExtensions: ["@example-org/sys-agent"], extensions: ["@example-org/sys-agent", KEPT] } }),
  );
  write(root, "tsconfig.json", JSON.stringify({ compilerOptions: { paths: {} } }));
  for (const name of ["@example-org/sys-agent", KEPT, ...undeclared]) {
    write(root, `extensions/${name.slice(1)}/package.json`, JSON.stringify({ name, version: "0.1.0", cinatra: { kind: "agent" } }));
  }
  for (const rel of GENERATED_MANIFEST_FILES) write(root, rel, "export {};\n");
  write(root, "src/lib/generated/extensions.server.ts", `const a = "@example-org/sys-agent"; guardedExtensionImport(() => null);\n`);
  write(root, GENERATED_MANIFEST_FILES.find((p) => p.includes("__tests__")), `const rows = [{ map: "X" }];\n`);
  write(root, SETUP_PAGES, setupPages);
  write(
    root,
    SHORT_NAMES,
    `export const GENERATED_EXTENSION_SHORT_NAMES_BY_KIND: Readonly<Record<string, readonly string[]>> = {\n` +
      Object.entries(shortNames)
        .map(([kind, names]) => `  ${JSON.stringify(kind)}: [\n${names.map((n) => `    ${JSON.stringify(n)},\n`).join("")}  ],`)
        .join("\n") +
      `\n};\n`,
  );
  return root;
}

function runCheck(root, ...pkgs) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts/ci/assert-generated-maps-omit.mjs"), ...pkgs], {
    encoding: "utf8",
  });
  return { status: r.status, failLines: r.stderr.split("\n").filter((l) => l.includes("FAIL:")) };
}

describe("assert-generated-maps-omit — the scope-free short-name file", () => {
  it("passes when a declared package of the same kind in another scope keeps the short name", () => {
    const root = scratchTree({ shortNames: { agent: ["foo-agent", "sys-agent"] } });
    const { status, failLines } = runCheck(root, PRUNED_SAME_SHORT_NAME);
    expect(failLines).toEqual([]);
    expect(status).toBe(0);
  });

  it("fails when only an undeclared stale checkout on disk carries the short name", () => {
    const root = scratchTree({ shortNames: { agent: ["foo-agent", "sys-agent"] }, undeclared: [STALE_UNDECLARED] });
    // Here the declared KEPT owner is gone too: the only `foo-agent` on disk is the stale one.
    rmSync(path.join(root, "extensions", KEPT.slice(1)), { recursive: true, force: true });
    const { status, failLines } = runCheck(root, PRUNED_SAME_SHORT_NAME);
    expect(status).toBe(1);
    expect(failLines).toHaveLength(1);
    expect(failLines[0]).toContain(SHORT_NAMES);
    expect(failLines[0]).toContain('short name "foo-agent" under agent with no catalogued owner');
  });

  it("still fails for a short name that no catalogued package of that kind carries", () => {
    const root = scratchTree({ shortNames: { agent: ["foo-agent", "gone-agent", "sys-agent"] } });
    const { status, failLines } = runCheck(root, PRUNED_ORPHAN);
    expect(status).toBe(1);
    expect(failLines).toHaveLength(1);
    expect(failLines[0]).toContain(SHORT_NAMES);
    expect(failLines[0]).toContain('short name "gone-agent" under agent with no catalogued owner');
  });

  it("keeps the bare-slug reading for every other generated file", () => {
    const root = scratchTree({
      shortNames: { agent: ["foo-agent", "sys-agent"] },
      setupPages: `export const PAGES = { "foo-agent": null };\n`,
    });
    const { status, failLines } = runCheck(root, PRUNED_SAME_SHORT_NAME);
    expect(status).toBe(1);
    expect(failLines).toHaveLength(1);
    expect(failLines[0]).toContain(SETUP_PAGES);
    expect(failLines[0]).toContain('slug key "foo-agent"');
  });
});

describe("the manifest generator and the list of the pinned model providers", () => {
  const FACTS = "packages/extensions/check/src/model-provider-facts.mjs";
  const DESCRIPTORS = "packages/connectors-catalog/src/descriptors.mjs";
  const PROVIDER = "@example-org/spark-connector";
  const COMMITTED = 'export const PINNED_MODEL_FACTS = { libraries: ["@spark/new-sdk"], hosts: [] };\n';

  /** A scratch tree with one provider, checked out at a commit that names `@spark/sdk`, and locks that pin `pinned` or that commit. */
  function providerTree(pinned) {
    const root = scratchTree({ shortNames: {} });
    const dir = path.join(root, "extensions", PROVIDER.slice(1));
    const host = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    host.cinatra.extensions.push(PROVIDER);
    host.cinatra.devExtensions = {};
    write(root, "package.json", JSON.stringify(host));
    write(dir, "package.json", JSON.stringify({ name: PROVIDER, version: "0.1.0", dependencies: { "@spark/sdk": "1" }, cinatra: { kind: "connector", llmProvider: {}, serverExternalPackages: ["@spark/sdk"] } }));
    const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "a revision");
    const head = git("rev-parse", "HEAD");
    write(root, "cinatra-dev-extensions.lock.json", JSON.stringify({ packages: [{ packageName: PROVIDER, resolvedSha: pinned ?? head }] }));
    write(root, "cinatra-required-extensions.lock.json", JSON.stringify({ packages: [] }));
    write(root, FACTS, COMMITTED);
    // No connector of core's catalogue is in this tree; with it, every full check would fail for that alone.
    // Every other export of the real file stays: the generator may import more of them.
    copyFileSync(path.join(root, DESCRIPTORS), path.join(root, path.dirname(DESCRIPTORS), "real-descriptors.mjs"));
    write(root, DESCRIPTORS, 'export * from "./real-descriptors.mjs";\nexport const CONNECTOR_DESCRIPTORS = [];\n');
    const generate = (...args) => spawnSync(process.execPath, [path.join(root, GENERATOR), ...args], { encoding: "utf8" });
    return { root, head, generate, list: () => readFileSync(path.join(root, FACTS), "utf8") };
  }

  it("writes the missing list again from the pinned commit", () => {
    // red-first-expect: ENOENT: no such file or directory
    const { root, generate, list } = providerTree();
    rmSync(path.join(root, FACTS), { force: true });
    const run = generate();
    expect(run.status, run.stderr).toBe(0);
    expect(list()).toContain('libraries: Object.freeze(["@spark/sdk"])');
    // The tests below need this: the full check passes in such a tree, so there it fails for the list only.
    const check = generate("--check");
    expect(check.status, check.stderr).toBe(0);
  });

  it("keeps the committed list when the provider is one revision behind, says so, and fails the check", () => {
    // red-first-expect: does not contain the pinned commit
    const pinned = "b".repeat(40);
    const { root, head, generate, list } = providerTree(pinned);
    const sentence = `does not contain the pinned commit ${pinned} of ${PROVIDER}; the checkout is at ${head}`;
    const run = generate();
    expect(run.stderr).toContain(sentence);
    expect(run.status, run.stderr).toBe(0);
    expect(list()).toBe(COMMITTED);
    const check = generate("--check");
    expect(check.stderr).toContain(sentence);
    expect(check.status).toBe(1);
    const self = generate("--check", "--self");
    expect(self.stderr).toContain(`NOT CHECKED ${FACTS}`);
    expect(self.status, self.stderr).toBe(0);
  });

  it.each([["the write"], ["the full check", "--check"], ["the check of the image build", "--check", "--self"]])("fails in %s when the list is not on disk and cannot be written", (_mode, ...args) => {
    // red-first-expect: does not contain the pinned commit
    const { root, generate } = providerTree("b".repeat(40));
    expect(generate().stderr).toContain("does not contain the pinned commit");
    rmSync(path.join(root, FACTS));
    const run = generate(...args);
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr).toContain(FACTS);
    expect(existsSync(path.join(root, FACTS))).toBe(false);
  });
});
