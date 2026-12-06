// cinatra#4519 — the omission check (assert-generated-maps-omit.mjs) and the
// scope-free short-name file. A short name kept by a PRESENT package of the
// same kind in another scope is no leftover; a short name with no present
// owner still is; every other generated file keeps the bare-slug reading.
// Runs the real script in a scratch tree of made-up packs.
import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const roots = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function write(root, rel, text) {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
}

/** A scratch tree: one system agent, one kept non-system agent, the generated files. */
function scratchTree({ shortNames, setupPages = "export {};\n" }) {
  const root = mkdtempSync(path.join(tmpdir(), "omit-short-names-"));
  roots.push(root);
  for (const rel of ["scripts/ci/assert-generated-maps-omit.mjs", "scripts/extensions/generated-manifest-files.mjs"]) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, rel), path.join(root, rel));
  }
  write(root, "package.json", JSON.stringify({ cinatra: { systemExtensions: ["@example-org/sys-agent"] } }));
  for (const name of ["@example-org/sys-agent", KEPT]) {
    write(root, `extensions/${name.slice(1)}/package.json`, JSON.stringify({ name, cinatra: { kind: "agent" } }));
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
  it("passes when a present package of the same kind in another scope keeps the short name", () => {
    const root = scratchTree({ shortNames: { agent: ["foo-agent", "sys-agent"] } });
    const { status, failLines } = runCheck(root, PRUNED_SAME_SHORT_NAME);
    expect(failLines).toEqual([]);
    expect(status).toBe(0);
  });

  it("still fails for a short name that no present package of that kind carries", () => {
    const root = scratchTree({ shortNames: { agent: ["foo-agent", "gone-agent", "sys-agent"] } });
    const { status, failLines } = runCheck(root, PRUNED_ORPHAN);
    expect(status).toBe(1);
    expect(failLines).toHaveLength(1);
    expect(failLines[0]).toContain(SHORT_NAMES);
    expect(failLines[0]).toContain('short name "gone-agent" under agent with no present owner');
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
