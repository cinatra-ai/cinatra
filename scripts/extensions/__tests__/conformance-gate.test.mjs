import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { parse } from "yaml";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync, copyFileSync, symlinkSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runConformanceGate, CONFORMANCE_GATE_VERSION } from "../conformance-gate.mjs";
import { loadLiveRules } from "../lib/conformance-rules.mjs";
import * as conformanceRules from "../lib/conformance-rules.mjs";
import * as clientBundle from "@cinatra-ai/sdk-extensions/artifact-client-bundle";

// A README that meets the README contract (rule readme.section-contract, cinatra#3828).
const FIXTURE_README =
  "# Fixture\n\nA made-up extension package for the tests of the shared conformance check. It reads nothing outside its own folder and does nothing when it runs.\n\n## Works with\n\n- The shared conformance check\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files a test gives it\n";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");

/** The fields that each agent has in its manifest. */
const AGENT_FIELDS = { packageType: "agent", manifestVersion: 1, sourceTemplateId: "made-up", sourceVersionId: "made-up-1", sourceVersionNumber: 1, riskLevel: "low", hasApprovalGates: false, toolAccess: [], ownerOrgId: null };
function writeFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "conformance-gate-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const CLEAN_CONNECTOR_PKG = {
  name: "@cinatra-ai/fixture-connector",
  version: "0.0.1",
  license: "Apache-2.0",
  type: "module",
  files: ["src", "!src/__tests__", "cinatra"],
  main: "src/index.ts",
  exports: { ".": "./src/index.ts", "./register": "./src/register.ts" },
  dependencies: {},
  peerDependencies: { "@cinatra-ai/sdk-extensions": "*", "@cinatra-ai/sdk-ui": "*" },
  cinatra: {
    apiVersion: "cinatra.ai/v1",
    kind: "connector",
    dependencies: [],
    serverEntry: "./register",
    requestedHostPorts: ["capabilities", "ui"],
    sdkAbiRange: "^2",
  },
};

function cleanConnectorFiles(overrides = {}) {
  return {
    "package.json": JSON.stringify({ ...CLEAN_CONNECTOR_PKG, ...overrides.pkg }, null, 2),
    "README.md": FIXTURE_README,
    "src/index.ts": overrides.index ?? 'export {};\n',
    "src/register.ts":
      overrides.register ??
      'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
        "export function register(ctx: ExtensionHostContext) {\n" +
        '  ctx.ui.registerAction({});\n' +
        "}\n",
    "cinatra/config.json": overrides.accessConfig ?? JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }, null, 2),
  };
}

describe("conformance-gate — live rule derivation", () => {
  it("derives HOST_PORT_NAMES / ARTIFACT_ALLOWED_CINATRA_KEYS / connector access format version from THIS repo's live sources", () => {
    const rules = loadLiveRules(REPO_ROOT);
    expect(rules.ok).toBe(true);
    expect(rules.hostPortNames.has("ui")).toBe(true);
    expect(rules.hostPortNames.has("capabilities")).toBe(true);
    expect(rules.artifactAllowedCinatraKeys.has("artifact")).toBe(true);
    expect(rules.connectorAccessConfigFormatVersion).toBe(1);
  });

  it("reports an infra error (never a silent pass) when the SDK root doesn't own the expected source files", () => {
    const bogusRoot = mkdtempSync(join(tmpdir(), "conformance-gate-bogus-sdk-"));
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: bogusRoot });
    expect(result.infra).toBe(true);
    rmSync(bogusRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

describe("conformance-gate — a conformant connector fixture", () => {
  it("conforms cleanly", () => {
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.conform).toBe(true);
    expect(result.blocking).toEqual([]);
    expect(result.checkerVersion).toBe(CONFORMANCE_GATE_VERSION);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

describe("conformance-gate — published files checked for private names (cinatra#7012)", () => {
  const [repo] = conformanceRules.PRIVATE_ORG_REPO_SLUGS;
  const host = ["kon", "soleh"].join("");
  const privateRepo = "hygiene.private-repo-reference";
  const internalHost = "hygiene.internal-hostname-reference";

  it.each([
    { file: "dist/index.js", pkg: { files: ["dist"] }, expected: privateRepo },
    { file: "lib/example.js", pkg: { files: ["lib/*.js"] }, expected: privateRepo },
    { file: "root.js", pkg: { files: undefined }, name: host, expected: internalHost },
    { file: "src/ignored.js", pkg: { files: ["src"] }, extra: { "src/.npmignore": "ignored.js\n" }, expected: null },
    { file: "src/unlisted.js", pkg: { bundleDependencies: [] }, expected: null },
    { file: "README.md", pkg: { files: ["src"] }, expected: privateRepo },
    { file: "docs/GUIDE.MD", pkg: { files: ["docs"] }, expected: privateRepo },
    { file: "NOTICE", pkg: { files: ["src", "NOTICE*"] }, expected: privateRepo },
    { file: "src/blob.bin", pkg: { files: ["src"] }, lead: "\0", expected: null },
    // GitHub and the name system read these names without regard to capitals (cinatra#8725).
    { file: "src/capitals-repo.js", pkg: { files: ["src"] }, name: repo.toUpperCase(), expected: privateRepo },
    { file: "src/capitals-host.js", pkg: { files: ["src"] }, name: ["db", "Internal", "Cinatra", "AI"].join("."), expected: internalHost },
  ])("$file yields $expected", ({ file, pkg, name = repo, extra, lead = "", expected }) => {
    const files = cleanConnectorFiles({ pkg });
    const pkgDir = writeFixture({ ...files, ...extra, [file]: `${lead}${files[file] ?? ""}// ${name}\n` });
    try {
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(result.infra).toBe(false);
      expect(result.blocking.some((f) => f.rule === "packlist.pack-dry-run-failed")).toBe("bundleDependencies" in pkg);
      expect(result.blocking.filter((f) => f.rule.startsWith("hygiene."))).toMatchObject(expected ? [{ file, rule: expected }] : []);
    } finally {
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });
});

describe("conformance-gate — seeded violations (the #979 acceptance proof)", () => {
  it("flags a core-internal `@/` import", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ index: 'import { thing } from "@/lib/thing";\nexport {};\n' }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "imports.core-internal")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a deep dist/ import", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ index: 'import { thing } from "@cinatra-ai/some-package/dist/thing.js";\nexport {};\n' }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "imports.deep-dist")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an undeclared/non-SDK first-party @cinatra-ai/* import (cross-extension coupling)", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ index: 'import { helper } from "@cinatra-ai/some-other-connector/deps";\nexport {};\n' }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "imports.non-sdk-first-party")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an undeclared sdk-extensions subpath (not in its exports map)", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ index: 'import { x } from "@cinatra-ai/sdk-extensions/not-a-real-subpath";\nexport {};\n' }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "imports.undeclared-sdk-subpath")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("does NOT false-positive on prose containing the word \"from\" outside a real import (comment-stripped, syntax-anchored)", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({
        index:
          "// This value is derived from 'some upstream computation', not imported\n" +
          '// redacted: "all fields stripped"\n' +
          "export const ok = true;\n",
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a missing cinatra/config.json for a connector", () => {
    const pkgDir = writeFixture(cleanConnectorFiles());
    rmSync(join(pkgDir, "cinatra", "config.json"));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.connector-missing-access-config")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a connector access config with BOTH default and only set (scope XOR violation)", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({ accessConfig: JSON.stringify({ formatVersion: 1, access: { scope: { default: "user", only: "admin" } } }) }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.connector-access-config-scope-xor")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a connector access config with the wrong formatVersion", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({ accessConfig: JSON.stringify({ formatVersion: 2, access: { scope: { default: "user" } } }) }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.connector-access-config-format-version")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an artifact extension declaring cinatra.sdkAbiRange (must be ABSENT — the #978 fleet-audit false-positive rule, now enforced)", () => {
    const pkgDir = writeFixture({
      "package.json": JSON.stringify(
        {
          name: "@cinatra-ai/fixture-artifact",
          version: "0.0.1",
          license: "Apache-2.0",
          files: ["src", "cinatra"],
          main: "src/index.ts",
          cinatra: {
            kind: "artifact",
            apiVersion: "cinatra.ai/v1",
            artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
            sdkAbiRange: "^2",
          },
        },
        null,
        2,
      ),
      "README.md": FIXTURE_README,
      "src/index.ts": "export {};\n",
    });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-sdk-abi-range-present")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an artifact extension with an extraneous cinatra key", () => {
    const pkgDir = writeFixture({
      "package.json": JSON.stringify(
        {
          name: "@cinatra-ai/fixture-artifact",
          version: "0.0.1",
          license: "Apache-2.0",
          files: ["src", "cinatra"],
          main: "src/index.ts",
          cinatra: {
            kind: "artifact",
            apiVersion: "cinatra.ai/v1",
            artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
            riskLevel: "low",
          },
        },
        null,
        2,
      ),
      "README.md": FIXTURE_README,
      "src/index.ts": "export {};\n",
    });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-extraneous-keys")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a malformed cinatra.sdkAbiRange", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ pkg: { cinatra: { ...CLEAN_CONNECTOR_PKG.cinatra, sdkAbiRange: "not-a-range" } } }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.sdk-abi-range-malformed")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an undocumented ctx port used in the resolved serverEntry", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({
        register:
          'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
          "export function register(ctx: ExtensionHostContext) {\n" +
          "  ctx.filesystem.readEverything();\n" +
          "}\n",
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "ctx-ports.undocumented-access" && f.detail.includes("ctx.filesystem"))).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("does NOT flag a ctx.<port> access in a file OTHER than the resolved serverEntry (a webhook handler's differently-typed ctx)", () => {
    const pkgDir = writeFixture({
      ...cleanConnectorFiles(),
      "src/webhooks/post.ts": "export function factory() {\n  return (ctx) => { ctx.webhook.messageId; ctx.log(\"ok\"); };\n}\n",
    });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a direct node:fs import (cinatra#981) — and comment-only mentions do NOT false-positive", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({
        index:
          "// This module deliberately avoids node:fs — see cinatra#981.\n" +
          'import { readFile } from "node:fs/promises";\n' +
          "export {};\n",
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "fs-ban.direct-filesystem-access")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a direct process.env read (cinatra#982) — and comment-only mentions do NOT false-positive", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({
        index: "// connector code never reads process.env directly (cinatra#982).\nexport const url = process.env.SOME_URL;\n",
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "env-ban.direct-process-env-access")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("does not re-flag an fs-ban finding on the checker's own documented allowlist", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({
        pkg: { name: "@cinatra-ai/gemini-connector" },
        index: 'export {};\n',
      }),
    );
    // rename the fixture's src/index.ts content to mirror the allowlisted path exactly
    writeFileSync(join(pkgDir, "src", "log-retention.ts"), 'import { unlink } from "node:fs/promises";\nexport {};\n');
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.file === "src/log-retention.ts")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a forbidden file in the published tarball (packlist)", () => {
    const pkgDir = writeFixture({
      ...cleanConnectorFiles(),
      "src/secrets.env": "SECRET=1\n",
    });
    // .env files aren't picked up by the source-file walk; add via package.json files so npm packs it for the test.
    const pkg = JSON.parse(JSON.stringify(CLEAN_CONNECTOR_PKG));
    pkg.files = ["src", "cinatra"];
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify(pkg, null, 2));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "packlist.forbidden-file")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a reference to a non-public org repo (hygiene)", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ index: "// See cinatra-ai/engineering#123 for the design doc.\nexport {};\n" }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "hygiene.private-repo-reference")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("does NOT flag a reference to cinatra-ai/ci or cinatra-ai/extension-release-tooling (both public shared-tooling repos)", () => {
    const pkgDir = writeFixture(
      cleanConnectorFiles({ index: "// mirrors cinatra-ai/ci's shared gate and cinatra-ai/extension-release-tooling's template.\nexport {};\n" }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "hygiene.private-repo-reference")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an agent extension missing both a materialized agent.json and a cinatra/oas.json", () => {
    const pkgDir = writeFixture({
      "package.json": JSON.stringify(
        {
          name: "@cinatra-ai/fixture-agent",
          version: "0.0.1",
          license: "Apache-2.0",
          files: ["src", "cinatra"],
          main: "src/index.ts",
          cinatra: { ...AGENT_FIELDS, kind: "agent", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", dependencies: [] },
        },
        null,
        2,
      ),
      "README.md": FIXTURE_README,
      "src/index.ts": "export {};\n",
    });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.agent-missing-oas")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("follows a local relative re-export from serverEntry to catch ctx misuse in a split lifecycle file (codex convergence finding)", () => {
    const pkgDir = writeFixture({
      ...cleanConnectorFiles({ register: 'export { bootstrap } from "./bootstrap";\nexport { register } from "./register-impl";\n' }),
      "src/register-impl.ts":
        'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
        "export function register(ctx: ExtensionHostContext) {\n  ctx.ui.registerAction({});\n}\n",
      "src/bootstrap.ts":
        'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
        "export function bootstrap(ctx: ExtensionHostContext) {\n  ctx.notAPort.doThing();\n}\n",
    });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "ctx-ports.undocumented-access" && f.file === "src/bootstrap.ts")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a dynamic `await import(\"node:fs\")` (codex convergence finding — static-only regex missed this form)", () => {
    const pkgDir = writeFixture(cleanConnectorFiles({ index: 'export async function bad() {\n  const fs = await import("node:fs/promises");\n  return fs;\n}\n' }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "fs-ban.direct-filesystem-access")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a materialized root agent.json with the wrong formatVersion", () => {
    const pkgDir = writeFixture({
      "package.json": JSON.stringify(
        {
          name: "@cinatra-ai/fixture-agent",
          version: "0.0.1",
          license: "Apache-2.0",
          files: ["src", "cinatra"],
          main: "src/index.ts",
          cinatra: { ...AGENT_FIELDS, kind: "agent", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", dependencies: [] },
        },
        null,
        2,
      ),
      "README.md": FIXTURE_README,
      "src/index.ts": "export {};\n",
      "cinatra/oas.json": JSON.stringify({ ok: true }),
      "agent.json": JSON.stringify({ formatVersion: 1 }),
    });
    // The title is kept from main, but the root agent.json is no longer a
    // "materialized" file: since #4920 nothing writes or reads it. Here it is not
    // even published ("files" names only src and cinatra), and beside a published
    // cinatra/oas.json it is not a definition, so no finding names it.
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    const all = [...result.blocking, ...result.known, ...result.advisory];
    expect(all.filter((f) => f.file === "agent.json" || /^manifest\.agent-/.test(f.rule))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // cinatra#4920: an agent package has one definition file, cinatra/oas.json, or
  // it is a config-only assistant (cinatra/config.json with an `assistant` block).
  const agentFixture = (files, pkgFiles = ["cinatra"]) =>
    writeFixture({
      "package.json": JSON.stringify({
        name: "@example-org/fixture-agent",
        version: "0.0.1",
        license: "Apache-2.0",
        files: pkgFiles,
        cinatra: { ...AGENT_FIELDS, kind: "agent", apiVersion: "cinatra.ai/v1", sdkAbiRange: "^2", dependencies: [] },
      }),
      "README.md": FIXTURE_README,
      ...files,
    });
  const VALID_ASSISTANT_CONFIG = {
    formatVersion: 1,
    assistant: {
      abiVersion: 1,
      displayName: "Fixture",
      preferredTag: "fixture",
      persona: "You are a fixture assistant.",
      skillBundle: ["chat-assistant-core"],
      launch: { kind: "local" },
      delivery: { kind: "host-runtime" },
    },
  };
  const gateOver = (pkgDir) => {
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    rmSync(pkgDir, { recursive: true, force: true });
    return result;
  };
  const agentFindings = (result) =>
    [...result.blocking, ...result.known, ...result.advisory].filter((f) => /^manifest\.agent-/.test(f.rule));

  it("checks cinatra/oas.json even when a root agent.json stands beside it (#4920)", () => {
    const result = gateOver(
      agentFixture({ "cinatra/oas.json": "{ not json", "agent.json": JSON.stringify({ formatVersion: 2 }) }),
    );
    expect(result.conform).toBe(false);
    expect(agentFindings(result).map((f) => f.rule)).toEqual(["manifest.agent-oas-invalid-json"]);
  });

  it("fails a package that holds only an old-layout definition file and names the file to move (#4920)", () => {
    // The old file is published: cinatra/ ships, and "files" names the root agent.json.
    for (const old of ["cinatra/agent.json", "agent.json"]) {
      const result = gateOver(agentFixture({ [old]: JSON.stringify({ formatVersion: 2 }) }, ["cinatra", "agent.json"]));
      expect(result.conform).toBe(false);
      expect(agentFindings(result)).toEqual([
        {
          rule: "manifest.agent-missing-oas",
          file: "cinatra/oas.json",
          detail: `move ${old} to cinatra/oas.json: the product reads only cinatra/oas.json and does not load ${old}.`,
        },
      ]);
    }
  });

  // An agent that declares an assistant and publishes no flow also gets this warning (cinatra#7704).
  const NOT_INSTALLABLE = "manifest.agent-assistant-without-oas";
  /** The clean result of such an agent: the warning and nothing else. */
  const withWarningOnly = (result) => ({
    blocking: result.blocking,
    known: result.known,
    advisory: result.advisory.map((f) => f.rule),
    conform: result.conform,
  });
  const WARNING_ONLY = { blocking: [], known: [], advisory: [NOT_INSTALLABLE], conform: true };

  it("passes a valid config-only assistant that publishes cinatra/config.json, with the warning that it cannot be installed (#4920, #7704)", () => {
    const result = gateOver(agentFixture({ "cinatra/config.json": JSON.stringify(VALID_ASSISTANT_CONFIG) }));
    expect(withWarningOnly(result)).toEqual(WARNING_ONLY);
  });

  it("fails an assistant block the product's schema rejects (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/config.json": JSON.stringify({ formatVersion: 1, assistant: {} }) }));
    expect(result.conform).toBe(false);
    const found = agentFindings(result);
    expect(found.map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-invalid", NOT_INSTALLABLE]);
    expect(found[0].detail).toContain("assistant.abiVersion");
  });

  it("fails a config-only assistant whose files allow list omits cinatra (#4920)", () => {
    const result = gateOver(
      agentFixture({ "cinatra/config.json": JSON.stringify(VALID_ASSISTANT_CONFIG) }, ["README.md"]),
    );
    expect(result.conform).toBe(false);
    expect(agentFindings(result).map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-unpublished", NOT_INSTALLABLE]);
  });

  it("fails an agent package whose cinatra/config.json does not parse and has no cinatra/oas.json (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/config.json": "{ not json" }));
    expect(result.conform).toBe(false);
    const found = agentFindings(result);
    expect(found.map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-invalid"]);
    expect(found[0].detail).toContain("not valid JSON");
  });

  const ACCESS = { scope: { default: "user" } };

  it("fails an assistant config that also holds an access block, naming the exclusion (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/config.json": JSON.stringify({ ...VALID_ASSISTANT_CONFIG, access: ACCESS }) }));
    expect(result.conform).toBe(false);
    const found = agentFindings(result);
    expect(found.map((f) => f.rule)).toEqual(["manifest.agent-assistant-executor-exclusive", NOT_INSTALLABLE]);
    expect(found[0].detail).toContain("both an assistant block and an access block");
  });

  it("keeps an assistant config clean when its access block is null or absent (#4920)", () => {
    for (const config of [{ ...VALID_ASSISTANT_CONFIG, access: null }, VALID_ASSISTANT_CONFIG]) {
      const result = gateOver(agentFixture({ "cinatra/config.json": JSON.stringify(config) }));
      expect(withWarningOnly(result)).toEqual(WARNING_ONLY);
    }
  });

  it("checks the assistant declaration of an agent that also ships cinatra/oas.json (#4920)", () => {
    const withOas = (config) =>
      agentFindings(gateOver(agentFixture({ "cinatra/oas.json": JSON.stringify({ ok: true }), "cinatra/config.json": config })));
    expect(withOas(JSON.stringify({ formatVersion: 1, assistant: {} })).map((f) => f.rule)).toEqual([
      "manifest.agent-assistant-config-invalid",
    ]);
    expect(withOas("{ not json").map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-invalid"]);
    expect(withOas(JSON.stringify({ ...VALID_ASSISTANT_CONFIG, access: ACCESS })).map((f) => f.rule)).toEqual([
      "manifest.agent-assistant-executor-exclusive",
    ]);
    expect(withOas(JSON.stringify(VALID_ASSISTANT_CONFIG))).toEqual([]);
    expect(withOas(JSON.stringify({ formatVersion: 1, access: ACCESS }))).toEqual([]);
  });

  // The check judges the PUBLISHED files (npm's packlist), as the product installs them.
  const cleanOf = (result) => ({ blocking: result.blocking, known: result.known, advisory: result.advisory, conform: result.conform });
  const CLEAN = { blocking: [], known: [], advisory: [], conform: true };
  /** A flow without a fault in its build (cinatra#7021). */
  const FLOW = JSON.stringify({ component_type: "Flow", $referenced_components: { start: { component_type: "StartNode" }, end: { component_type: "EndNode" } } });

  it("passes a valid assistant beside a root agent.json that is not published (#4920)", () => {
    const result = gateOver(
      agentFixture({ "cinatra/config.json": JSON.stringify(VALID_ASSISTANT_CONFIG), "agent.json": JSON.stringify({ formatVersion: 2 }) }),
    );
    expect(withWarningOnly(result)).toEqual(WARNING_ONLY);
  });

  // Catches a rule that judges a draft in the folder that does not ship.
  it("judges the context slots of a flow that is published, and not of a draft beside a valid assistant (#7743)", () => {
    const files = {
      "cinatra/config.json": JSON.stringify(VALID_ASSISTANT_CONFIG),
      "cinatra/oas.json": JSON.stringify({ metadata: { cinatra: { contextSlots: "no list" } } }),
    };
    expect(withWarningOnly(gateOver(agentFixture(files, ["cinatra/config.json"])))).toEqual(WARNING_ONLY);
    const published = gateOver(agentFixture(files));
    expect(published.conform).toBe(false);
    expect(published.blocking.map((f) => f.rule)).toContain("manifest.context-slots-invalid");
  });

  // cinatra#7021: the rules on the flow document read it only when it ships.
  it("gives no warning about the flow of a draft beside a valid assistant", () => {
    const files = {
      "cinatra/config.json": JSON.stringify(VALID_ASSISTANT_CONFIG),
      "cinatra/oas.json": FLOW.replace('"Flow"', '"Flow","note":"{{INTERNAL_URL}}"'),
    };
    // red-first-expect: to deeply equal
    expect(withWarningOnly(gateOver(agentFixture(files, ["cinatra/config.json"])))).toEqual(WARNING_ONLY);
    const published = cleanOf(gateOver(agentFixture(files)));
    expect({ ...published, advisory: published.advisory.map((f) => f.rule) }).toEqual({ ...CLEAN, advisory: ["flow.environment-placeholder"] });
  });

  it("fails a valid cinatra/oas.json that is not published (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/oas.json": JSON.stringify({ ok: true }) }, ["src"]));
    expect(result.conform).toBe(false);
    expect(agentFindings(result).map((f) => f.rule)).toEqual(["manifest.agent-oas-unpublished"]);
    expect(agentFindings(result)[0].detail).toContain("cinatra/oas.json exists but is not published");
  });

  it("fails a published old-layout file without a published cinatra/oas.json (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/agent.json": JSON.stringify({ formatVersion: 2 }) }));
    expect(agentFindings(result).map((f) => f.detail)).toEqual([
      "move cinatra/agent.json to cinatra/oas.json: the product reads only cinatra/oas.json and does not load cinatra/agent.json.",
    ]);
  });

  it("ignores an unpublished old-layout file beside a published cinatra/oas.json (#4920)", () => {
    const result = gateOver(
      agentFixture({ "cinatra/oas.json": FLOW, "agent.json": JSON.stringify({ formatVersion: 2 }) }),
    );
    expect(cleanOf(result)).toEqual(CLEAN);
  });

  it("passes a published, valid cinatra/oas.json (#4920)", () => {
    expect(cleanOf(gateOver(agentFixture({ "cinatra/oas.json": FLOW })))).toEqual(CLEAN);
  });

  it("does not read an unpublished cinatra/config.json that does not parse beside a published cinatra/oas.json (#4920)", () => {
    const result = gateOver(
      agentFixture({ "cinatra/oas.json": FLOW, "cinatra/config.json": "{ not json" }, ["cinatra/oas.json"]),
    );
    expect(cleanOf(result)).toEqual(CLEAN);
  });

  it("reports the unpublished finding, and none of the schema, for an unpublished, invalid assistant block (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/config.json": JSON.stringify({ formatVersion: 1, assistant: {} }) }, ["README.md"]));
    expect(result.conform).toBe(false);
    expect(agentFindings(result).map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-unpublished", NOT_INSTALLABLE]);
  });

  it("fails a published cinatra/config.json that does not parse, also beside a published cinatra/oas.json (#4920)", () => {
    const result = gateOver(agentFixture({ "cinatra/oas.json": JSON.stringify({ ok: true }), "cinatra/config.json": "{ not json" }));
    expect(result.conform).toBe(false);
    expect(agentFindings(result).map((f) => f.rule)).toEqual(["manifest.agent-assistant-config-invalid"]);
  });
});

// ---------------------------------------------------------------------------
// cinatra.artifact.ui — the versioned renderer block (cinatra#1621, epic #1620).
// ---------------------------------------------------------------------------

const UI_RULES = loadLiveRules(REPO_ROOT);
const GEN_UI_RANGE = UI_RULES.artifactUiSdkAbiRange;

function artifactUiFixture({
  ui,
  files = ["src", "cinatra"],
  entryFile = "src/detail.tsx",
  withEntryFile = true,
  // THE PACKAGING RULE (cinatra#3025, plan §4.1 item 0.8): an artifact
  // extension declares its display through its OWN `exports`, so the host
  // imports a bare specifier instead of a deep internal source path. The key is
  // the one the MANIFEST GENERATOR derives from the entry — the entry minus its
  // source extension — so `./src/detail.tsx` is published at `./src/detail`.
  // `null` omits the map entirely (the pre-rule shape); an object replaces it.
  exportsField = { ".": "./src/index.ts", "./src/detail": "./src/detail.tsx" },
} = {}) {
  const pkg = {
    name: "@cinatra-ai/fixture-artifact",
    version: "0.0.1",
    license: "Apache-2.0",
    files,
    main: "src/index.ts",
    ...(exportsField === null ? {} : { exports: exportsField }),
    cinatra: {
      kind: "artifact",
      apiVersion: "cinatra.ai/v1",
      artifact: {
        accepts: { file: { mimeTypes: ["text/markdown"] } },
        ...(ui !== undefined ? { ui } : {}),
      },
    },
  };
  const out = {
    "package.json": JSON.stringify(pkg, null, 2),
    "README.md": FIXTURE_README,
    "src/index.ts": "export {};\n",
  };
  if (withEntryFile) out[entryFile] = "export default function R() { return null; }\n";
  return out;
}

const validUiBlock = () => ({
  abiVersion: UI_RULES.artifactUiAbiVersion,
  sdkAbiRange: GEN_UI_RANGE,
  renderers: { detail: { entry: "./src/detail.tsx", propsApiVersion: 1 } },
});

describe("conformance-gate — artifact-ui rule derivation (cinatra#1621)", () => {
  it("derives the v1 slot enum, ui ABI version, and generated sdkAbiRange from live leaf source", () => {
    expect(UI_RULES.ok).toBe(true);
    expect(UI_RULES.artifactUiSlots.has("detail")).toBe(true);
    expect(UI_RULES.artifactUiSlots.has("preview")).toBe(true);
    // S7/M2 (cinatra#1631): listRow graduated from RESERVED to the active enum.
    expect(UI_RULES.artifactUiSlots.has("listRow")).toBe(true);
    expect(UI_RULES.artifactUiReservedSlots.has("listRow")).toBe(false);
    expect(UI_RULES.artifactUiReservedSlots.has("card")).toBe(true);
    expect(UI_RULES.artifactUiAbiVersion).toBe(1);
    expect(GEN_UI_RANGE).toMatch(/^\^\d+\.\d+\.\d+$/);
  });
});

describe("conformance-gate — cinatra.artifact.ui (fail-closed at publish)", () => {
  it("conforms cleanly with a valid v1 ui block (entry ships via files)", () => {
    const pkgDir = writeFixture(artifactUiFixture({ ui: validUiBlock() }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a renderer requesting host ports (v1 declares none)", () => {
    const ui = validUiBlock();
    ui.renderers.detail.ports = ["settings"];
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-renderer-ports")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("accepts the activated listRow slot (S7/M2, cinatra#1631)", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, renderers: { listRow: { entry: "./src/detail.tsx", propsApiVersion: 1 } } };
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-unknown-slot")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a RESERVED slot (card) in v1", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, renderers: { card: { entry: "./src/detail.tsx", propsApiVersion: 1 } } };
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-unknown-slot")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("accepts a hand-written sdkAbiRange that admits the present SDK ABI (^2) — the gate no longer pins the exact generated string", () => {
    const ui = { ...validUiBlock(), sdkAbiRange: "^2" };
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-sdk-abi-range")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("accepts a host-satisfiable, non-canonical range (^2.0.0) — the host only checks that the range admits the ABI", () => {
    const ui = { ...validUiBlock(), sdkAbiRange: "^2.0.0" };
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-sdk-abi-range")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an extraneous TOP-LEVEL ui key (gate is never looser than the leaf .strict())", () => {
    const ui = { ...validUiBlock(), somethingElse: true };
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-extraneous-key")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags the wrong ui abiVersion", () => {
    const ui = { ...validUiBlock(), abiVersion: 2 };
    const pkgDir = writeFixture(artifactUiFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-abi-version")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an entry that does not ship in the package (unresolved)", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, renderers: { detail: { entry: "./src/missing.tsx", propsApiVersion: 1 } } };
    const pkgDir = writeFixture(artifactUiFixture({ ui, withEntryFile: false }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-unresolved")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an uncontained (traversing) entry", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, renderers: { detail: { entry: "../escape.tsx", propsApiVersion: 1 } } };
    const pkgDir = writeFixture(artifactUiFixture({ ui, withEntryFile: false }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-uncontained")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an entry that resolves OUTSIDE the published files allowlist", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, renderers: { detail: { entry: "./tools/detail.tsx", propsApiVersion: 1 } } };
    const files = artifactUiFixture({ ui, withEntryFile: false });
    files["tools/detail.tsx"] = "export default function R() { return null; }\n";
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-out-of-scope")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // THE PACKAGING RULE (cinatra#3025, plan §4.1 item 0.8): "every artifact
  // extension declares its display through its own `exports`, the generator
  // requires it for artifact extensions, and the thirteen hand-maintained
  // display aliases are deleted". These cases are the gate half — an artifact
  // extension whose renderer entry is not reachable at a declared, literal
  // `exports` subpath is REFUSED, so the host can import a bare specifier and
  // the per-extension alias a host edit keeps alive can go.
  // -------------------------------------------------------------------------

  it("REFUSES an artifact extension that declares a display but NO exports map at all", () => {
    const pkgDir = writeFixture(artifactUiFixture({ ui: validUiBlock(), exportsField: null }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-exports-missing")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a renderer entry that no declared exports subpath reaches", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        // A well-formed exports map that simply does not publish the display.
        exportsField: { ".": "./src/index.ts", "./register": "./src/index.ts" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a WILDCARD subpath standing in for the display declaration", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        // "./*" re-exposes the package's internals wholesale — the very
        // coupling the packaging rule removes — so it is not a declaration.
        exportsField: { ".": "./src/index.ts", "./*": "./src/*" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS a display published at a declared subpath under a conditions object", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          "./src/detail": { default: "./src/detail.tsx" },
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS an extension-less exports target that resolves to the same module file", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": "./src/detail" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("does NOT raise the exports finding for an entry that never resolved (one finding per defect)", () => {
    const ui = {
      abiVersion: 1,
      sdkAbiRange: GEN_UI_RANGE,
      renderers: { detail: { entry: "./src/missing.tsx", propsApiVersion: 1 } },
    };
    const pkgDir = writeFixture(artifactUiFixture({ ui, withEntryFile: false, exportsField: null }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-unresolved")).toBe(true);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-exports-missing")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // SELECTION, NOT PRESENCE. Node resolves a subpath to ONE target — the first
  // applicable condition, the first valid array entry — so a subpath whose
  // branches disagree does not publish the display, however many of its leaves
  // name it.

  it("REFUSES a fallback ARRAY whose first entry is not the display", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          "./src/detail": ["./src/index.ts", "./src/detail.tsx"],
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a conditions object whose RUNTIME branch resolves elsewhere", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          // A bare import selects `default` — index.ts — not the display.
          "./src/detail": { default: "./src/index.ts", types: "./src/detail.tsx" },
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS a `types` branch beside a runtime branch that IS the display", () => {
    const files = artifactUiFixture({
      ui: validUiBlock(),
      exportsField: {
        ".": "./src/index.ts",
        "./src/detail": { types: "./src/detail.d.ts", import: "./src/detail.tsx", default: "./src/detail.tsx" },
      },
    });
    files["src/detail.d.ts"] = "export default function R(): null;\n";
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a BLOCKED subpath (a null target) standing in for the display", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": null },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES an exports map that MIXES subpath keys with condition keys (Node rejects it outright)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { "./src/detail": "./src/detail.tsx", default: "./src/index.ts" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-exports-invalid")).toBe(true);
    // ONE defect, ONE finding: the map is unusable, so the per-renderer check
    // does not also fire off a half-read map.
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a NARROW wildcard subpath — the policy is literal subpaths, not just \"./*\"", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./renderers/*": "./src/*" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES top-level STRING exports sugar — it declares only \".\", never the generator's key", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({ ui: validUiBlock(), exportsField: "./src/detail.tsx" }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    // The map EXISTS — this is not the missing-map defect.
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-exports-missing")).toBe(false);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a display published at some OTHER subpath than the generator's key", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        // Correct target, wrong key: the generated import is
        // "<pkg>/src/detail", so "./renderers/detail" publishes nothing the
        // host will ask for. This is the divergence that would break
        // generation the moment the per-extension alias is deleted.
        exportsField: { ".": "./src/index.ts", "./renderers/detail": "./src/detail.tsx" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // The gate SIMULATES the host's own resolution: an import-side walk in
  // declaration order, where the first always-matched condition ends it.

  it("ACCEPTS a VERSIONED types condition (types@{selector}) beside a runtime default", () => {
    const files = artifactUiFixture({
      ui: validUiBlock(),
      exportsField: {
        ".": "./src/index.ts",
        "./src/detail": {
          "types@>=5.2": "./src/detail.d.ts",
          types: "./src/detail.d.ts",
          default: "./src/detail.tsx",
        },
      },
    });
    files["src/detail.d.ts"] = "export default function R(): null;\n";
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a display reachable only through `require` — the host emits import()", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": { require: "./src/detail.tsx" } },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a display reachable only through a CUSTOM condition (resolution not guaranteed)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": { cinatra: "./src/detail.tsx" } },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS a `default` that PRECEDES a disagreeing branch (order decides selection)", () => {
    const files = artifactUiFixture({
      ui: validUiBlock(),
      exportsField: {
        ".": "./src/index.ts",
        // `default` matches first, so the `node` branch is unreachable.
        "./src/detail": { default: "./src/detail.tsx", node: "./src/index.ts" },
      },
    });
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES the SAME two branches in the other order (the host may select `node`)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          "./src/detail": { node: "./src/index.ts", default: "./src/detail.tsx" },
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS a fallback array whose FIRST resolvable entry is the display", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          "./src/detail": ["./src/detail.tsx", "./src/index.ts"],
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a dot-prefixed key that names NO importable specifier (\".not-a-subpath\")", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        // Every key starts with "." so the map is not "mixed", but no consumer
        // can import "@cinatra-ai/fixture-artifact.not-a-subpath".
        exportsField: { ".": "./src/index.ts", ".not-a-subpath": "./src/detail.tsx" },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a fallback array whose first VALID target is missing on disk (Node does not retry)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        // Node selects "./src/missing.tsx" — a well-formed target — and the
        // import then fails; it does not fall through to the next entry.
        exportsField: { ".": "./src/index.ts", "./src/detail": ["./src/missing.tsx", "./src/detail.tsx"] },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS a fallback array whose first entry is SYNTACTICALLY invalid (Node skips that one)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": ["src/detail.tsx", "./src/detail.tsx"] },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES an INVALID package target in an active branch (Node throws before any later branch)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": { node: false, default: "./src/detail.tsx" } },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a `node`-only branch — the display must be reachable portably (stated policy)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": { node: "./src/detail.tsx" } },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("the gate's required key IS the manifest generator's derived key (no second contract)", () => {
    // The generator computes `exportsKey = "./" + entry-without-extension` and
    // refuses to generate without it; the gate must demand the same string, or
    // a package could pass publish and break the build.
    // The manifest rules live in the shared rules since cinatra#5421 (the install road runs them too).
    const gateSrc = readFileSync(resolve(REPO_ROOT, "packages/extensions/check/src/conformance-rules.mjs"), "utf8");
    const genSrc = readFileSync(
      resolve(REPO_ROOT, "scripts/extensions/generate-extension-manifest.mjs"),
      "utf8",
    );
    // Bound to the artifact-renderer block: an identical derivation elsewhere in
    // the generator must not be able to keep this green while THIS one drifts.
    const blockStart = genSrc.indexOf("const ARTIFACT_UI_RENDER_SLOTS");
    const blockEnd = genSrc.indexOf("FAIL-CLOSED system-extension coverage", blockStart);
    expect(blockStart).toBeGreaterThan(-1);
    expect(blockEnd).toBeGreaterThan(blockStart);
    const genBlock = genSrc.slice(blockStart, blockEnd);
    expect(genBlock).toContain('const exportsKey = `./${importSubpath}`;');
    expect(genBlock).toContain('const importSubpath = entryRel.replace(/\\.(ts|tsx)$/, "");');
    // ...and the generator's entry candidates, which the gate now mirrors.
    expect(genBlock).toContain('const candidates = [entryPath, `${entryPath}.ts`, `${entryPath}.tsx`];');
    expect(gateSrc).toContain("function generatorResolvesEntryFile(tree, entry)");
    expect(gateSrc).toContain("function generatorExportsKeyForEntry(entry)");
    expect(gateSrc).toContain('return `./${rel.replace(/\\.(ts|tsx)$/, "")}`;');
  });

  it("ACCEPTS a fallback array whose first entry is null (Node walks past it)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": [null, "./src/detail.tsx"] },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS a fallback array whose first entry is a branch yielding nothing", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          // The `require`-only branch selects nothing on the import side, so
          // Node moves on to the next entry.
          "./src/detail": [{ require: "./src/index.ts" }, "./src/detail.tsx"],
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES a NUMERIC condition key (an invalid package configuration Node throws on)", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: { ".": "./src/index.ts", "./src/detail": { 0: "./src/detail.tsx", default: "./src/detail.tsx" } },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES an entry the GENERATOR could not resolve, however good the exports map is", () => {
    // Entry "./src/detail.js" with the file shipped as src/detail.ts: the
    // gate's general entry check resolves it (it strips any extension), but the
    // generator only tries the literal path, .ts and .tsx against "src/detail.js"
    // and throws. The packaging rule asks the generator's question.
    const files = artifactUiFixture({
      ui: {
        abiVersion: 1,
        sdkAbiRange: GEN_UI_RANGE,
        renderers: { detail: { entry: "./src/detail.js", propsApiVersion: 1 } },
      },
      withEntryFile: false,
      exportsField: { ".": "./src/index.ts", "./src/detail.js": "./src/detail.ts" },
    });
    files["src/detail.ts"] = "export default function R() { return null; }\n";
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS the conditional-fallback compatibility shape [{ node: display }, display]", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          // Node selects the branch when `node` matches and the bare fallback
          // when it does not: the display is selected either way.
          "./src/detail": [{ node: "./src/detail.tsx" }, "./src/detail.tsx"],
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("REFUSES the same shape when the branch and the fallback DISAGREE", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          "./src/detail": [{ node: "./src/index.ts" }, "./src/detail.tsx"],
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-entry-not-exported")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("ACCEPTS an always-matched branch that resolves NOWHERE, falling through to the next key", () => {
    const pkgDir = writeFixture(
      artifactUiFixture({
        ui: validUiBlock(),
        exportsField: {
          ".": "./src/index.ts",
          // `import` matches, but its value selects nothing on the import side,
          // so Node falls through to `default`.
          "./src/detail": { import: { require: "./src/index.ts" }, default: "./src/detail.tsx" },
        },
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("still bans a TOP-LEVEL cinatra.sdkAbiRange on an artifact (nested ui.sdkAbiRange is separate)", () => {
    const files = artifactUiFixture({ ui: validUiBlock() });
    const pkg = JSON.parse(files["package.json"]);
    pkg.cinatra.sdkAbiRange = "^2";
    files["package.json"] = JSON.stringify(pkg, null, 2);
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-sdk-abi-range-present")).toBe(true);
    // The nested ui block itself is still conformant.
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// cinatra.views — chat renderable-view declaration surface (cinatra#1626, epic
// #1620 S9/M4). FAIL-CLOSED at the publish gate; CROSS-KIND (validated for every
// kind). Uses a connector fixture (no top-level key allowlist) so the chat-views
// rules are isolated. The abiVersion literal is DERIVED from the live leaf.
// ---------------------------------------------------------------------------

// Inject a `cinatra.views` block into the clean connector fixture (merged into
// the cinatra block, not replacing it) and (by default) SHIP the renderer entry
// files so a well-formed block resolves within the published `files` scope.
function connectorWithViews(views, { shipEntry = true } = {}) {
  const files = cleanConnectorFiles({
    pkg: { cinatra: { ...CLEAN_CONNECTOR_PKG.cinatra, views } },
  });
  if (shipEntry) {
    files["src/views/chart.tsx"] = "export default function Chart() { return null; }\n";
    files["src/views/chart2.tsx"] = "export default function Chart2() { return null; }\n";
  }
  return files;
}
const validViewEntry = { viewType: "chart", entry: "./src/views/chart.tsx", propsApiVersion: 1 };
const chatViewsBlockingRules = (result) =>
  result.blocking.filter((f) => f.rule.startsWith("manifest.chat-views")).map((f) => f.rule);

describe("conformance-gate — cinatra.views derivation + leaf parity (cinatra#1626)", () => {
  it("derives the views ABI version from live leaf source", () => {
    expect(UI_RULES.ok).toBe(true);
    expect(UI_RULES.chatViewsAbiVersion).toBe(1);
  });

  it("the gate-derived views ABI version equals the leaf's declared literal (mirror parity)", () => {
    // Independent extraction of CHAT_VIEWS_ABI_VERSION straight from the leaf
    // source — proves loadLiveRules DERIVES the same value the leaf declares
    // (never a re-listed copy; the #979 addendum principle). This is the
    // leaf↔gate parity guard for the top-level cinatra.views field (the analog
    // of the S1 objects↔extensions byte-mirror, which does not apply to a
    // generator+gate-consumed top-level field).
    const leafSrc = readFileSync(
      join(REPO_ROOT, "packages/sdk-extensions/src/chat-views-contract.ts"),
      "utf8",
    );
    const m = /export const CHAT_VIEWS_ABI_VERSION\s*=\s*(\d+)/.exec(leafSrc);
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBe(UI_RULES.chatViewsAbiVersion);
  });
});

describe("conformance-gate — cinatra.views (fail-closed at publish)", () => {
  it("conforms cleanly with a valid v1 views block", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 1, entries: [validViewEntry] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(chatViewsBlockingRules(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a duplicate viewType (one effective provider per viewType)", () => {
    const views = { abiVersion: 1, entries: [validViewEntry, { ...validViewEntry, entry: "./src/views/chart2.tsx" }] };
    const pkgDir = writeFixture(connectorWithViews(views));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-duplicate-viewtype");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a non-snake_case viewType", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 1, entries: [{ ...validViewEntry, viewType: "Chart" }] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-viewtype");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a wrong abiVersion (derived, fail-closed)", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 2, entries: [validViewEntry] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-abi-version");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an uncontained (traversing) entry", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 1, entries: [{ ...validViewEntry, entry: "../escape.tsx" }] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-entry-path");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an extraneous entry key (closed v1 shape declares no host ports)", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 1, entries: [{ ...validViewEntry, ports: ["settings"] }] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-entry-extraneous-key");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an empty entries array", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 1, entries: [] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-empty");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an entry that does not ship in the package (unresolved) — as rigorous as artifact-ui renderers", () => {
    const pkgDir = writeFixture(connectorWithViews({ abiVersion: 1, entries: [validViewEntry] }, { shipEntry: false }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-entry-unresolved");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an entry that resolves OUTSIDE the published files allowlist", () => {
    const files = connectorWithViews(
      { abiVersion: 1, entries: [{ viewType: "chart", entry: "./tools/chart.tsx", propsApiVersion: 1 }] },
      { shipEntry: false },
    );
    files["tools/chart.tsx"] = "export default function Chart() { return null; }\n";
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(chatViewsBlockingRules(result)).toContain("manifest.chat-views-entry-out-of-scope");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("a connector with NO views block is unaffected (optional)", () => {
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(chatViewsBlockingRules(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("an ARTIFACT extension MAY declare a top-level cinatra.views (the initial carrier — cinatra#1626 allowlist widening)", () => {
    // The artifact kind is the initial cinatra.views carrier: `views` is admitted
    // to ARTIFACT_ALLOWED_CINATRA_KEYS, so a well-formed block does NOT trip the
    // artifact-extraneous-keys gate, and the views content itself conforms.
    const files = artifactUiFixture({ ui: validUiBlock() });
    const pkg = JSON.parse(files["package.json"]);
    pkg.cinatra.views = { abiVersion: 1, entries: [validViewEntry] };
    files["package.json"] = JSON.stringify(pkg, null, 2);
    files["src/views/chart.tsx"] = "export default function Chart() { return null; }\n";
    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-extraneous-keys")).toBe(false);
    expect(chatViewsBlockingRules(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// cinatra.llmProvider — LLM-provider declaration surface (cinatra#1712, epic
// #1711 S1 AC1). OPTIONAL (no connector declares it yet — AC6 later); FAIL-CLOSED
// at the publish gate when PRESENT; ZERO findings when ABSENT. Uses the clean
// connector fixture (an LLM connector is a `kind:"connector"`). The abiVersion +
// vocabularies are DERIVED from the live leaf.
// ---------------------------------------------------------------------------

// A valid v2 declaration mirroring the anthropic build-known catalog entry
// (ABI v2 per cinatra#2093, epic #2086 S6 — adds the two setup-time flags).
const validLlmProvider = {
  abiVersion: 2,
  provider: "anthropic",
  capabilities: {
    function_tools: true,
    media_input: false,
    native_mcp: { status: "native", approval: "unsupported" },
  },
  models: { default: "claude-sonnet-4-6", allowed: ["claude-sonnet-4-6", "claude-opus-4-7"] },
  defaultCapable: true,
  wizardEligible: true,
};
function connectorWithLlmProvider(llmProvider) {
  return cleanConnectorFiles({ pkg: { cinatra: { ...CLEAN_CONNECTOR_PKG.cinatra, llmProvider } } });
}
const llmProviderBlockingRules = (result) =>
  result.blocking.filter((f) => f.rule.startsWith("manifest.llm-provider")).map((f) => f.rule);

describe("conformance-gate — cinatra.llmProvider derivation + leaf parity (cinatra#1712)", () => {
  it("derives the llmProvider ABI version + vocabularies from live leaf source", () => {
    expect(UI_RULES.ok).toBe(true);
    expect(UI_RULES.llmProviderAbiVersion).toBe(2);
    expect(UI_RULES.llmProviderIdPattern).toBe("^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$");
    expect(UI_RULES.llmCapabilities).toEqual(["media_input", "function_tools", "native_mcp"]);
    expect([...UI_RULES.nativeMcpStatuses].sort()).toEqual(["dormant", "native", "unsupported"]);
    expect([...UI_RULES.mcpApprovalModes].sort()).toEqual(["approval_required", "auto_execute", "unsupported"]);
  });

  it("the gate-derived llmProvider ABI version equals the leaf's declared literal (mirror parity)", () => {
    // Independent extraction of LLM_PROVIDER_ABI_VERSION straight from the leaf
    // source — proves loadLiveRules DERIVES the same value the leaf declares
    // (never a re-listed copy; the #979 addendum principle). The leaf↔gate parity
    // guard for the top-level cinatra.llmProvider field.
    const leafSrc = readFileSync(
      join(REPO_ROOT, "packages/sdk-extensions/src/llm-provider-contract.ts"),
      "utf8",
    );
    const m = /export const LLM_PROVIDER_ABI_VERSION\s*=\s*(\d+)/.exec(leafSrc);
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBe(UI_RULES.llmProviderAbiVersion);
  });
});

// cinatra#5317: the fields a connector declares about its tools and its
// connection, cinatra.connectionKeys (ABI 2.12.0) among them, are judged in a
// connector's own repository by the rule the generator and the install road use.
function connectorDeclaring(fields) {
  return cleanConnectorFiles({ pkg: { cinatra: { ...CLEAN_CONNECTOR_PKG.cinatra, ...fields } } });
}
const connectionFieldDetails = (result) =>
  result.blocking.filter((f) => f.rule === "manifest.connector-connection-fields").map((f) => f.detail);

describe("conformance-gate — who owns a connector's settings (cinatra#7175)", () => {
  const page = { uiSurface: "bundled-react" };
  const rule = "manifest.connector-settings-owner-advisory";

  it("reports a missing owner only for a connector with a setup page and still succeeds", () => {
    for (const fields of [page, { ...page, settingsOwner: "person" }, {}]) {
      const pkgDir = writeFixture(connectorDeclaring(fields));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      rmSync(pkgDir, { recursive: true, force: true });
      expect(result.conform).toBe(true);
      const findings = result.advisory.filter((f) => f.rule === rule);
      expect(findings).toHaveLength(fields === page ? 1 : 0);
      if (fields === page) {
        expect(findings[0].severity).toBe("advisory");
        expect(findings[0].detail).toContain('"person", "organization" or "installation"');
      }
    }
  });
});

describe("conformance-gate — the declared connection fields of a connector (cinatra#5317)", () => {
  it("a connector that declares its connection fields and keys conforms", () => {
    const pkgDir = writeFixture(
      connectorDeclaring({ mcpPrimitivePrefixes: ["probe_"], connectionConfigurationOnly: false, connectionKeys: ["probeMail", "probeMailOauth"] }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(connectionFieldDetails(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // red-first-pin: a connector with well-formed sign-in methods conforms
  it("a connector with well-formed sign-in methods conforms", () => {
    const pkgDir = writeFixture(connectorDeclaring({ signInMethods: ["example", "2-probe"] }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags malformed sign-in methods with the shared sentence", () => {
    const malformed = ["probe", [], null, [""], [7], ["Probe"], ["probe id"], ["probe/id"], ["-probe"]];
    const cases = malformed.map((value) => [
      value,
      `cinatra.signInMethods must be a non-empty list of sign-in method ids in lower-case letters, digits and hyphens, starting with a letter or digit, such as ["example"], but it is ${JSON.stringify(value)}.`,
    ]);
    cases.push([["probe", "probe"], 'cinatra.signInMethods must name each id once, but it is ["probe","probe"].']);
    for (const [signInMethods, sentence] of cases) {
      const pkgDir = writeFixture(connectorDeclaring({ signInMethods }));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(result.conform).toBe(false);
      expect(connectionFieldDetails(result)).toEqual([sentence]);
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });

  it("flags connection keys that are not a list of unique non-empty strings, with the shared sentence", () => {
    for (const [connectionKeys, sentence] of [
      ["probeMail", 'cinatra.connectionKeys must be a list of non-empty strings, such as ["exampleMail"]; it is "probeMail".'],
      [["probeMail", ""], 'cinatra.connectionKeys must be a list of non-empty strings, such as ["exampleMail"]; it is ["probeMail",""].'],
      [["probeMail", "probeMail"], 'cinatra.connectionKeys must name each key once; it is ["probeMail","probeMail"].'],
    ]) {
      const pkgDir = writeFixture(connectorDeclaring({ connectionKeys }));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(result.conform).toBe(false);
      expect(connectionFieldDetails(result)).toEqual([sentence]);
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });

  for (const outsideSystem of [
    "probe", 7, false, null, [], {}, { name: 7 }, { name: "" }, { name: " \t" },
    { name: "probe", ordinaryWord: "false" }, { name: "probe", ordinaryWord: null },
    { name: "probe", extra: true },
  ]) {
    it(`refuses cinatra.outsideSystem ${JSON.stringify(outsideSystem)} with the shared sentence`, () => {
      const pkgDir = writeFixture(connectorDeclaring({ outsideSystem }));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(result.conform).toBe(false);
      expect(connectionFieldDetails(result)).toEqual([
        `cinatra.outsideSystem must be {"name": a non-empty string, "ordinaryWord": true or false}, the second optional, such as {"name":"examplecrm"}; it is ${JSON.stringify(outsideSystem)}.`,
      ]);
      rmSync(pkgDir, { recursive: true, force: true });
    });
  }

  it("flags a wrong value of the other declared fields too", () => {
    const pkgDir = writeFixture(connectorDeclaring({ mcpPrimitivePrefixes: "probe_" }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(connectionFieldDetails(result)).toHaveLength(1);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

describe("conformance-gate — cinatra.llmProvider (optional; fail-closed at publish)", () => {
  it("a connector with NO llmProvider block is unaffected (optional — the current fleet state)", () => {
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(llmProviderBlockingRules(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("conforms cleanly with a valid v2 llmProvider block", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider(validLlmProvider));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(llmProviderBlockingRules(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a wrong abiVersion (derived, fail-closed)", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider({ ...validLlmProvider, abiVersion: 3 }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-abi-version");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // cinatra#2093 (epic #2086 S6) — the ABI v2 flags. PUBLISH is fail-closed on
  // v1 even though the HOST transitionally accepts an allowlisted v1 block:
  // a release is exactly the moment a connector can and must carry v2, and this
  // is the one door the v1-retirement ratchet exists to close.
  it("flags a RETIRING v1 block at publish (the host-side allowlist is not honoured here)", () => {
    const { defaultCapable: _dc, wizardEligible: _we, ...v1 } = validLlmProvider;
    const pkgDir = writeFixture(connectorWithLlmProvider({ ...v1, abiVersion: 1, provider: "gemini", models: { default: "g", allowed: ["g"] } }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-abi-version");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a MISSING v2 flag", () => {
    const { wizardEligible: _omitted, ...noFlag } = validLlmProvider;
    const pkgDir = writeFixture(connectorWithLlmProvider(noFlag));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-flag-type");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a NON-BOOLEAN v2 flag (no truthiness coercion)", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider({ ...validLlmProvider, defaultCapable: "true" }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-flag-type");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags the INCOHERENT wizardEligible-without-defaultCapable combination", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, defaultCapable: false, wizardEligible: true }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-wizard-subset");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("accepts the GEMINI matrix (defaultCapable true, wizardEligible false)", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({
        ...validLlmProvider,
        provider: "gemini",
        capabilities: { function_tools: true, media_input: true, native_mcp: { status: "unsupported" } },
        models: { default: "gemini-3.5-flash", allowed: ["gemini-3.5-flash"] },
        defaultCapable: true,
        wizardEligible: false,
      }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(llmProviderBlockingRules(result)).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  const madeUpProvider = {
    ...validLlmProvider,
    provider: "made-up-provider",
    models: { default: "made-up-model", allowed: ["made-up-model"] },
  };

  it("accepts a made-up provider", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider(madeUpProvider));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // red-first-pin: flags a malformed provider id
  it("flags a malformed provider id", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider({ ...madeUpProvider, provider: "made_up" }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-provider");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an extraneous top-level key (closed v1 shape)", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider({ ...validLlmProvider, extra: true }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-extraneous-key");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // cinatra#5112: the optional skill delivery transport.
  it("derives the transport names from the leaf, never a re-listed copy", () => {
    const leafSrc = readFileSync(
      join(REPO_ROOT, "packages/sdk-extensions/src/llm-provider-contract.ts"),
      "utf8",
    );
    for (const name of UI_RULES.llmSkillDeliveryTransports) {
      expect(leafSrc).toContain(`"${name}"`);
    }
    expect([...UI_RULES.llmSkillDeliveryTransports].sort()).toEqual([
      "hosted_shell",
      "provider_container",
      "system_prompt_inline",
    ]);
  });

  it("accepts each declared transport name, with no finding", () => {
    for (const skillDeliveryTransport of UI_RULES.llmSkillDeliveryTransports) {
      const pkgDir = writeFixture(connectorWithLlmProvider({ ...validLlmProvider, skillDeliveryTransport }));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(llmProviderBlockingRules(result)).toEqual([]);
      expect(result.conform).toBe(true);
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });

  it("flags a transport outside the names, and a transport that is not a string", () => {
    for (const skillDeliveryTransport of ["made_up_transport", 7]) {
      const pkgDir = writeFixture(connectorWithLlmProvider({ ...validLlmProvider, skillDeliveryTransport }));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(result.conform).toBe(false);
      expect(llmProviderBlockingRules(result)).toEqual(["manifest.llm-provider-skill-delivery-transport"]);
      rmSync(pkgDir, { recursive: true, force: true });
    }
  });

  it("flags a missing required capability key", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, capabilities: { function_tools: true, native_mcp: { status: "native" } } }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-capabilities-missing");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a non-boolean capability flag", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, capabilities: { function_tools: "yes", media_input: false, native_mcp: { status: "native" } } }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-capability-flag");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an unknown native_mcp status (derived vocabulary)", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, capabilities: { function_tools: true, media_input: false, native_mcp: { status: "maybe" } } }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-native-mcp-status");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an unknown native_mcp approval mode (derived vocabulary)", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native", approval: "sometimes" } } }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-native-mcp-approval");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an empty native_mcp transports array (nonempty when present)", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, capabilities: { function_tools: true, media_input: false, native_mcp: { status: "native", transports: [] } } }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-native-mcp-transports");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an empty models.allowed", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider({ ...validLlmProvider, models: { default: "x", allowed: [] } }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-models-allowed");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags models.default NOT in models.allowed (the cross-field rule)", () => {
    const pkgDir = writeFixture(
      connectorWithLlmProvider({ ...validLlmProvider, models: { default: "gpt-9", allowed: ["claude-sonnet-4-6"] } }),
    );
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-models-default-not-allowed");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a non-object llmProvider block", () => {
    const pkgDir = writeFixture(connectorWithLlmProvider("nope"));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(llmProviderBlockingRules(result)).toContain("manifest.llm-provider-shape");
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// cinatra.artifact.ui.registryItems — extension-contributed shadcn registry
// items (cinatra#1623, epic #1620 S5). FAIL-CLOSED at the publish gate.
// ---------------------------------------------------------------------------

const statTile = (over = {}) => ({
  name: "stat-tile",
  entry: "./src/registry/stat-tile.tsx",
  type: "registry:ui",
  description: "A presentational KPI stat tile.",
  ...over,
});

// A fixture whose ui declares registryItems (+ optional renderers), with the
// item entry files written so they resolve within `files`.
function registryItemsFixture({ ui, extraFiles = {} } = {}) {
  const files = artifactUiFixture({ ui, withEntryFile: Boolean(ui.renderers) });
  files["src/registry/stat-tile.tsx"] = "export default function StatTile() { return null; }\n";
  for (const [k, v] of Object.entries(extraFiles)) files[k] = v;
  return files;
}

describe("conformance-gate — artifact-ui registryItems rule derivation (cinatra#1623)", () => {
  it("derives the closed registry-item type enum from live leaf source", () => {
    expect(UI_RULES.artifactUiRegistryItemTypes.has("registry:ui")).toBe(true);
    expect(UI_RULES.artifactUiRegistryItemTypes.has("registry:lib")).toBe(true);
  });
});

describe("conformance-gate — cinatra.artifact.ui.registryItems (fail-closed at publish)", () => {
  it("conforms with renderers + registryItems (both ship)", () => {
    const ui = { ...validUiBlock(), registryItems: [statTile()] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("conforms with registryItems ONLY (no renderers — the S5 optional-coupling relaxation)", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile()] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking.filter((f) => f.rule.startsWith("manifest.artifact-ui"))).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an empty ui block (NEITHER renderers nor registryItems)", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE };
    const pkgDir = writeFixture(artifactUiFixture({ ui, withEntryFile: false }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-empty")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an empty registryItems array", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [] };
    const pkgDir = writeFixture(artifactUiFixture({ ui, withEntryFile: false }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-items-shape")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a registry item declaring a disallowed field (npm/registry deps are extracted from SOURCE, never declared)", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile({ dependencies: ["radix-ui"] })] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-item-extraneous-key")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a non-strict-lowercase component name", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile({ name: "StatTile" })] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-item-name")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a registry item whose entry does not resolve in the package", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile({ entry: "./src/registry/missing.tsx" })] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-item-entry-unresolved")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an unknown registry item type", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile({ type: "registry:page" })] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-item-type")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags an empty description", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile({ description: "" })] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-item-description")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags duplicate registry item names within a manifest", () => {
    const ui = { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile(), statTile()] };
    const pkgDir = writeFixture(registryItemsFixture({ ui }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === "manifest.artifact-ui-registry-item-duplicate-name")).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// cinatra.logo across EVERY extension kind (cinatra#2469, follow-up to
// #1482/#2467).
//
// Maintainer decision on cinatra#2469 (2026-08-06): "Every extension kind must
// be able to self-define `cinatra.logo`". The ONLY per-kind cinatra-key set the
// gate closes is the artifact one (`rules.artifactAllowedCinatraKeys`, DERIVED
// from the live `ARTIFACT_ALLOWED_CINATRA_KEYS` source) — connector / agent /
// skill / workflow carry no closed set, so the key was already structurally
// admitted for them. These fixtures pin BOTH halves of the outcome: the artifact
// widening actually landed in the derived rules, and no kind regressed.
//
// Every fixture below is IN-REPO (a tmpdir the test writes), never an external
// package — the acceptance criterion on the issue.
// ---------------------------------------------------------------------------

// A minimal, sanitizer-clean brand glyph: a bare <svg> document with one path.
const FIXTURE_LOGO_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>\n';

/** A metadata-only fixture of any kind, optionally declaring `cinatra.logo`. */
function kindLogoFixture(kind, { logo, extraCinatra = {} } = {}) {
  const cinatra = {
    kind,
    apiVersion: "cinatra.ai/v1",
    ...(kind === "artifact" ? { artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } } } : {}),
    ...(logo !== undefined ? { logo } : {}),
    ...extraCinatra,
  };
  const files = {
    "package.json": JSON.stringify(
      {
        name: `@cinatra-ai/fixture-${kind}`,
        version: "0.0.1",
        license: "Apache-2.0",
        // `logo.svg` is listed so the fixture is a package that would ACTUALLY
        // ship its declared asset (codex round-1): a fixture whose `files`
        // omitted the logo would prove the gate accepts the declaration while
        // quietly modelling a package that publishes a dangling pointer.
        files: ["src", "cinatra", "logo.svg"],
        main: "src/index.ts",
        cinatra,
      },
      null,
      2,
    ),
    "README.md": FIXTURE_README,
    "src/index.ts": "export {};\n",
    "logo.svg": FIXTURE_LOGO_SVG,
  };
  // An agent fixture must ship the authored `cinatra/oas.json` proxy or the
  // agent arm flags `manifest.agent-missing-oas` for reasons unrelated to logo.
  if (kind === "agent") files["cinatra/oas.json"] = JSON.stringify({ openapi: "3.1.0" }, null, 2);
  return files;
}

/** Every finding the gate produced, at any severity. */
function allFindings(result) {
  return [...result.blocking, ...(result.advisory ?? []), ...(result.info ?? [])];
}

/** Findings that name the extraneous-key rule for the artifact kind. */
function extraneousKeyFindings(result) {
  return allFindings(result).filter((f) => f.rule === "manifest.artifact-extraneous-keys");
}

/**
 * Findings that COMPLAIN about the logo declaration, at any severity and under
 * ANY rule. Used for the non-artifact kinds, where filtering on the artifact
 * extraneous-key rule alone would be vacuous (codex round-0): those kinds have
 * no closed key set, so that rule can never fire for them and asserting its
 * absence proves nothing. Matching the word `logo` across every rule catches a
 * kind-specific rejection landing under some OTHER rule name.
 */
function logoComplaints(result) {
  return allFindings(result).filter((f) => /\blogo\b/i.test(`${f.rule} ${f.detail ?? ""}`));
}

describe("conformance-gate — cinatra.logo is admitted for EVERY kind (cinatra#2469)", () => {
  it("derives the WIDENED artifact key set from live source — `logo` alongside displayName/vendor", () => {
    const rules = loadLiveRules(REPO_ROOT);
    expect(rules.ok).toBe(true);
    // The derivation is the load-bearing half: the gate reads
    // ARTIFACT_ALLOWED_CINATRA_KEYS out of the live .ts source text, so this
    // failing means the widening did not reach the gate at all.
    expect(rules.artifactAllowedCinatraKeys.has("logo")).toBe(true);
    expect(rules.artifactAllowedCinatraKeys.has("displayName")).toBe(true);
    expect(rules.artifactAllowedCinatraKeys.has("vendor")).toBe(true);
  });

  it("renders the DERIVED key list in the extraneous-key detail (never a stale hand-copied list)", () => {
    const pkgDir = writeFixture(kindLogoFixture("artifact", { extraCinatra: { riskLevel: "low" } }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    const found = extraneousKeyFindings(result);
    expect(found.length).toBe(1);
    // The message must advertise `logo` as declarable now that it is.
    expect(found[0].detail).toMatch(/\blogo\b/);
    expect(found[0].detail).toMatch(/riskLevel/);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("an ARTIFACT fixture declaring a valid cinatra.logo conforms cleanly (the #2469 capability gap, closed)", () => {
    const pkgDir = writeFixture(kindLogoFixture("artifact", { logo: "./logo.svg" }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(extraneousKeyFindings(result)).toEqual([]);
    expect(result.blocking).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("the SAME artifact fixture WITHOUT a logo is equally clean (absent stays the documented default)", () => {
    const pkgDir = writeFixture(kindLogoFixture("artifact"));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it.each([
    ["a non-.svg path", "./logo.png", "manifest.logo-not-svg"],
    ["a blank declaration", "   ", "manifest.logo-malformed"],
    ["a non-string declaration", 42, "manifest.logo-malformed"],
    ["a lexical escape", "../evil.svg", "manifest.logo-escapes-package"],
    ["a missing file", "./nope.svg", "manifest.logo-unresolved"],
  ])("fails CLOSED on %s (the #1482/#2467 contract, mirrored for every kind)", (_label, logo, rule) => {
    const pkgDir = writeFixture(kindLogoFixture("artifact", { logo }));
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.some((f) => f.rule === rule)).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a logo that resolves on disk but would NOT SHIP (outside the `files` allowlist)", () => {
    // codex round-7: the ONE check no other layer can make. The asset exists and
    // every path rule passes, so the generator is happy — but `npm pack` obeys
    // `files`, so the tarball carries the POINTER and not the ASSET and every
    // consumer silently falls back to the generic kind emblem.
    const files = kindLogoFixture("artifact", { logo: "./logo.svg" });
    const pkg = JSON.parse(files["package.json"]);
    pkg.files = ["src", "cinatra"]; // logo.svg deliberately NOT listed
    files["package.json"] = JSON.stringify(pkg, null, 2);

    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    const finding = result.blocking.find((f) => f.rule === "manifest.logo-out-of-scope");
    expect(finding).toBeDefined();
    // The message must tell the author exactly what to add.
    expect(finding.detail).toContain("logo.svg");
    expect(finding.detail).toContain('"files"');
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("flags a logo excluded by a NESTED .npmignore — proved against npm's own packlist, not the `files` heuristic", () => {
    // codex round-8: `isInScope` models ONLY the `files` array. npm additionally
    // applies root and NESTED .npmignore files, its built-in ignores, and full
    // glob semantics. This package lists the logo's directory in `files` (so the
    // heuristic is satisfied) while a nested .npmignore excludes every .svg —
    // `npm pack` ships package.json and NOT the logo. Only the real packlist
    // catches it, and this is the release path for all ~111 extension repos.
    const files = kindLogoFixture("artifact", { logo: "./assets/logo.svg" });
    const pkg = JSON.parse(files["package.json"]);
    pkg.files = ["src", "cinatra", "assets"];
    files["package.json"] = JSON.stringify(pkg, null, 2);
    delete files["logo.svg"];
    files["assets/logo.svg"] = FIXTURE_LOGO_SVG;
    files["assets/.npmignore"] = "*.svg\n";

    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    const finding = result.blocking.find((f) => f.rule === "manifest.logo-out-of-scope");
    expect(finding).toBeDefined();
    expect(finding.detail).toContain("npm pack --dry-run");
    expect(finding.detail).toContain(".npmignore");
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("passes the SAME package once the nested .npmignore stops excluding the asset (the check is not blanket-strict)", () => {
    const files = kindLogoFixture("artifact", { logo: "./assets/logo.svg" });
    const pkg = JSON.parse(files["package.json"]);
    pkg.files = ["src", "cinatra", "assets"];
    files["package.json"] = JSON.stringify(pkg, null, 2);
    delete files["logo.svg"];
    files["assets/logo.svg"] = FIXTURE_LOGO_SVG;

    const pkgDir = writeFixture(files);
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "manifest.logo-out-of-scope")).toBe(false);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it.each(["connector", "agent", "skill", "workflow"])(
    "a %s fixture declaring cinatra.logo raises no key-set finding (no closed set — unchanged by #2469)",
    (kind) => {
      const withLogo = writeFixture(kindLogoFixture(kind, { logo: "./logo.svg" }));
      const without = writeFixture(kindLogoFixture(kind));
      const a = runConformanceGate({ packageDir: withLogo, sdkRoot: REPO_ROOT });
      const b = runConformanceGate({ packageDir: without, sdkRoot: REPO_ROOT });
      expect(a.infra).toBe(false);
      // NOT the artifact extraneous-key rule (which can never fire for these
      // kinds, so asserting its absence would be vacuous): assert that NO
      // finding, under ANY rule and at ANY severity, complains about the logo.
      expect(logoComplaints(a)).toEqual([]);
      // Declaring a logo must change NOTHING about the kind's blocking verdict:
      // same rules fire with and without it (a per-kind no-regression pin, not
      // an assertion that these bare fixtures are otherwise conformant).
      expect(a.blocking.map((f) => f.rule).sort()).toEqual(b.blocking.map((f) => f.rule).sort());
      rmSync(withLogo, { recursive: true, force: true });
      rmSync(without, { recursive: true, force: true });
    },
  );
});

// ---------------------------------------------------------------------------
// cinatra#3867 — two false findings cured, the known older findings of
// connectors on a floor.
// ---------------------------------------------------------------------------

// The files the reusable workflow's sparse checkout holds, READ FROM THE
// WORKFLOW ITSELF: the rules must be derivable from these alone, or every
// connector repository's run is an infra failure.
const REUSABLE_WORKFLOW_TEXT = readFileSync(
  join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate-reusable.yml"),
  "utf8",
);

it("only checks out and runs the pinned runtime for packages with a flow", () => {
  const { steps } = parse(REUSABLE_WORKFLOW_TEXT).jobs["extension-conformance-gate"];
  const gate = steps.findIndex((step) => step.name === "Run the conformance gate");
  expect(gate).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(steps.slice(0, gate + 1))).not.toContain("docker/wayflow");
  const runtime = steps.slice(gate + 1);
  expect(runtime).toHaveLength(2);
  for (const step of runtime) {
    expect(step.if).toBe("${{ !cancelled() && hashFiles('package-under-test/cinatra/oas.json') != '' }}");
  }
  const [checkout, check] = runtime;
  expect(checkout.uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
  expect(checkout.with).toEqual({
    repository: "cinatra-ai/cinatra",
    ref: "${{ inputs.ref }}",
    path: "cinatra-agent-runtime",
    "sparse-checkout": "docker/wayflow/",
    "sparse-checkout-cone-mode": false,
    "persist-credentials": false,
  });
  const script = "docker/wayflow/tests/assert_flow_starts.py";
  expect(check.run).toBe(
    `python3 ${checkout.with.path}/${script} --package package-under-test --enforce "$ENFORCE"`,
  );
  expect(existsSync(join(REPO_ROOT, script))).toBe(true);
  expect(check.env).toEqual({ ENFORCE: "${{ inputs.enforce }}" });
  expect(check["timeout-minutes"]).toBe(10);
});

function sparseCheckoutList(workflowText) {
  const lines = workflowText.split("\n");
  const start = lines.findIndex((l) => /^\s*sparse-checkout:\s*\|\s*$/.test(l));
  if (start < 0) return [];
  const keyIndent = lines[start].search(/\S/);
  const out = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") continue;
    if (line.search(/\S/) <= keyIndent) break;
    out.push(line.trim());
  }
  return out;
}

// An entry that ends in "/" is a folder: it holds every file under it, and
// none while the folder does not exist.
function filesOfEntry(entry) {
  if (!entry.endsWith("/")) return [entry];
  if (!existsSync(join(REPO_ROOT, entry))) return [];
  return readdirSync(join(REPO_ROOT, entry), { recursive: true, withFileTypes: true })
    .map((e) => (e.isFile() ? relative(REPO_ROOT, join(e.parentPath, e.name)) : null))
    .filter((rel) => rel !== null && !rel.split("/").includes("node_modules"));
}

function sdkRootFrom(transform = (files) => files, workflowText = REUSABLE_WORKFLOW_TEXT) {
  const files = {};
  for (const rel of sparseCheckoutList(workflowText).flatMap(filesOfEntry)) files[rel] = readFileSync(join(REPO_ROOT, rel), "utf8");
  return writeFixture(transform(files));
}

// cinatra#5331: the reusable workflow installs the TypeScript parser next to
// the checker (`npm install --prefix <checkout>/scripts/extensions`); a test
// copy gets core's own installed package at the same place.
function installParser(sdkRoot) {
  mkdirSync(join(sdkRoot, "scripts", "extensions", "node_modules"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules", "typescript"), join(sdkRoot, "scripts", "extensions", "node_modules", "typescript"), "dir");
  return sdkRoot;
}
const runSparse = (sdkRoot, pkgDir) =>
  spawnSync(process.execPath, [join(sdkRoot, "scripts", "extensions", "conformance-gate.mjs"), "--package", pkgDir, "--sdk-root", sdkRoot, "--json"], { encoding: "utf8", cwd: sdkRoot });

const HOST_MODULE = clientBundle.HOST_DESIGN_PRIMITIVES_MODULE;
const importOf = (spec) => `import { Button } from "${spec}";\nexport const B = Button;\n`;

// cinatra#7010: a caller names one commit for the workflow and for the checker. The
// repository here stands for core: its older commit has no packages/extensions/check/,
// which the workflow's list names. Each commit's checker says which commit it is of.
describe("cinatra#7010 — a caller pinned at a commit from before the package of the rules", () => {
  // red-first-pin: the workflow's own steps check out and run the checker of the commit the caller names, older or newer
  it("the workflow's own steps check out and run the checker of the commit the caller names, older or newer", () => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), "older-pin-")));
    try {
      const git = (cwd, ...args) => {
        const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
        expect(run.status, `git ${args.join(" ")}: ${run.stderr}`).toBe(0);
        return run.stdout.trim();
      };
      const core = join(work, "core");
      const commit = (files) => {
        for (const [rel, text] of Object.entries(files)) {
          mkdirSync(dirname(join(core, rel)), { recursive: true });
          writeFileSync(join(core, rel), text);
        }
        git(core, "add", "-A");
        git(core, "commit", "-q", "-m", "state");
        return git(core, "rev-parse", "HEAD");
      };
      mkdirSync(core);
      git(core, "init", "-q", "-b", "main");
      const RULES = "scripts/extensions/lib/conformance-rules.mjs";
      const older = commit({
        "scripts/extensions/conformance-gate.mjs": 'import { AGE } from "./lib/conformance-rules.mjs";\nconsole.log(`${AGE}: ${process.argv.slice(2).join(" ")}`);\n',
        [RULES]: 'export const AGE = "older";\n',
      });
      const newer = commit({
        [RULES]: 'export * from "../../../packages/extensions/check/src/conformance-rules.mjs";\n',
        "packages/extensions/check/src/conformance-rules.mjs": 'export const AGE = "newer";\n',
      });

      const { steps } = parse(REUSABLE_WORKFLOW_TEXT).jobs["extension-conformance-gate"];
      const checkout = steps.find((step) => step.name === "Checkout the cinatra conformance checker (pinned)").with;
      const gate = steps.find((step) => step.name === "Run the conformance gate");
      expect(checkout["sparse-checkout-cone-mode"]).toBe(false);
      for (const [age, sha] of [["older", older], ["newer", newer]]) {
        const filled = (text) => text.replaceAll("${{ inputs.ref }}", sha).replaceAll("${{ inputs.enforce }}", "true");
        const run = join(work, age);
        mkdirSync(run);
        const dir = join(run, checkout.path);
        git(run, "clone", "-q", "--no-checkout", core, dir);
        git(dir, "sparse-checkout", "set", "--no-cone", ...checkout["sparse-checkout"].trim().split("\n"));
        git(dir, "checkout", "-q", filled(checkout.ref));
        const result = spawnSync("bash", ["-e", "-c", filled(gate.run)], { cwd: run, encoding: "utf8" });
        expect(result.status, result.stderr + result.stdout).toBe(0);
        expect(result.stdout.trim()).toBe(`${age}: --package package-under-test --sdk-root ${checkout.path}`);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe("cinatra#4920 — the checker loads from the reusable workflow's sparse checkout", () => {
  it("every relative import reachable from conformance-gate.mjs is in the sparse-checkout list", () => {
    const listed = new Set(sparseCheckoutList(REUSABLE_WORKFLOW_TEXT));
    const seen = new Set();
    const missing = [];
    const walk = (rel) => {
      if (seen.has(rel)) return;
      seen.add(rel);
      if (!listed.has(rel) && ![...listed].some((e) => e.endsWith("/") && rel.startsWith(e))) missing.push(rel);
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      for (const m of text.matchAll(/^(?:import|export)\s[^;]*?from\s+"(\.{1,2}\/[^"]+)"|^import\s+"(\.{1,2}\/[^"]+)"/gm)) {
        walk(join(dirname(rel), m[1] ?? m[2]));
      }
    };
    walk("scripts/extensions/conformance-gate.mjs");
    expect(seen.has("packages/extensions/check/src/assistant-declaration.mjs")).toBe(true);
    expect(missing).toEqual([]);
  });

  it("runs from a directory that holds only the sparse-checkout files", () => {
    // realpath: the script runs main() only when argv[1] equals its own resolved URL.
    const sdkRoot = installParser(realpathSync(sdkRootFrom()));
    const pkgDir = writeFixture({
      "package.json": JSON.stringify({
        name: "@example-org/fixture-assistant",
        version: "0.0.1",
        license: "Apache-2.0",
        files: ["cinatra"],
        cinatra: { ...AGENT_FIELDS, kind: "agent", apiVersion: "cinatra.ai/v1", dependencies: [] },
      }),
      "README.md": FIXTURE_README,
      "cinatra/config.json": JSON.stringify({ formatVersion: 1, assistant: {} }),
    });
    const run = spawnSync(
      process.execPath,
      [join(sdkRoot, "scripts", "extensions", "conformance-gate.mjs"), "--package", pkgDir, "--sdk-root", sdkRoot, "--json"],
      { encoding: "utf8", cwd: sdkRoot },
    );
    rmSync(sdkRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
    expect(run.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find module/);
    expect(run.status).toBe(1);
    expect(JSON.parse(run.stdout).blocking.map((f) => f.rule)).toContain("manifest.agent-assistant-config-invalid");
  });
});

// cinatra#5331: the UI imports role rule needs the TypeScript parser. Both
// workflows that run the checker install it at the version core's own install
// resolves; without it an agent, a skill or a workflow fails closed (exit 2)
// and a connector does so only for a start file or a file that names a model
// service (cinatra#7999).
describe("cinatra#5331 — the parser the UI imports rule reads with", () => {
  const SCREEN = 'import React from "react";\nexport const V = () => <div />;\n';
  const fixture = (kind, more = {}) =>
    writeFixture({
      "package.json": JSON.stringify({ name: `@example-org/made-up-${kind}`, version: "0.0.1", license: "Apache-2.0", files: ["src"], cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [] } }),
      "README.md": FIXTURE_README,
      "src/view.tsx": SCREEN,
      ...more,
    });
  const sparseRun = (kind, withParser, more) => {
    // The checker's copy gets a list of made-up names, so that a new pin changes no result here.
    const list = 'export const PINNED_MODEL_FACTS = { libraries: ["@spark/sdk"], hosts: ["api.spark.example"] };\n';
    const sdkRoot = realpathSync(sdkRootFrom((files) => ({ ...files, "packages/extensions/check/src/model-provider-facts.mjs": list })));
    if (withParser) installParser(sdkRoot);
    const pkgDir = fixture(kind, more);
    try {
      return runSparse(sdkRoot, pkgDir);
    } finally {
      rmSync(sdkRoot, { recursive: true, force: true });
      rmSync(pkgDir, { recursive: true, force: true });
    }
  };

  it("an agent fails closed with exit 2 and names the missing parser package when the parser is not installed", () => {
    const run = sparseRun("agent", false);
    expect(run.status, run.stderr).toBe(2);
    expect(run.stderr).toMatch(/cannot load the TypeScript parser \(the package "typescript": MODULE_NOT_FOUND\).*fails closed/);
  });
  it("with the parser installed as the workflow installs it, the agent's UI import is a finding (exit 1)", () => {
    const run = sparseRun("agent", true);
    expect(run.status, run.stderr).toBe(1);
    expect(JSON.parse(run.stdout).blocking.filter((f) => f.rule === "roles.ui-import-in-agent-skill-or-workflow").map((f) => f.file)).toEqual(["src/view.tsx"]);
  });
  // red-first-pin: a connector runs without the parser package
  it("a connector runs without the parser package", () => {
    const run = sparseRun("connector", false);
    expect(run.status, run.stderr).not.toBe(2);
  });
  // Without the parser the model rule reads in code only the ids of the two model services; a library is still refused as a dependency.
  // A connector with a start file needs the parser for other rules, so this one has none; that is its one finding.
  const NO_START = ["manifest.connector-start-file-missing", "package.json", undefined];
  const whole = (manifest = {}) => ({
    "package.json": JSON.stringify({ name: "@example-org/made-up-connector", version: "0.0.1", license: "Apache-2.0", files: ["src", "cinatra"], ...manifest, cinatra: { kind: "connector", apiVersion: "cinatra.ai/v1", dependencies: [] } }),
    "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }),
  });
  const bareConnector = (more, manifest) => {
    const run = sparseRun("connector", false, { ...whole(manifest), ...more });
    return { status: run.status, blocking: JSON.parse(run.stdout).blocking.map((f) => [f.rule, f.file, f.item]) };
  };
  // red-first-pin: without the parser package the model rule finds nothing in a connector that only mentions a provider
  it("without the parser package the model rule finds nothing in a connector that only mentions a provider", () => {
    const code = '// import Client from "@spark/sdk"\n// see https://api.spark.example/v1\nimport type Client from "@spark/sdk";\nexport const help = \'import Client from "@spark/sdk"\';\nexport const entry = { "@spark/sdk": { rank: 1 } };\n';
    expect(bareConnector({ "src/ask.ts": code })).toEqual({ status: 1, blocking: [NO_START] });
  });
  // red-first-pin: without the parser package an import and an address in code are not read
  it("without the parser package an import and an address in code are not read", () => {
    const code = 'import Client from "@spark/sdk";\nexport const at = () => [Client, "https://api.spark.example/v1"];\n';
    expect(bareConnector({ "src/ask.ts": code })).toEqual({ status: 1, blocking: [NO_START] });
  });
  it("without the parser package a declared library of the list is still refused", () => {
    // red-first-expect: to deeply equal
    expect(bareConnector({}, { dependencies: { "@spark/sdk": "^1.0.0" } })).toEqual({ status: 1, blocking: [NO_START, ["connector.asks-model", "package.json", "dependencies @spark/sdk"]] });
  });
  // red-first-pin: without the parser package a file that names a model service fails closed with exit 2
  it("without the parser package a file that names a model service fails closed with exit 2", () => {
    const run = sparseRun("connector", false, { "src/ask.ts": 'export const id = "llm-provider-adapter";\n' });
    expect(run.status, run.stderr).toBe(2);
    expect(run.stderr).toMatch(/cannot load the TypeScript parser/);
  });
  it("both workflows install the parser next to the checker, at the version core's own install resolves", () => {
    const version = JSON.parse(readFileSync(join(REPO_ROOT, "node_modules", "typescript", "package.json"), "utf8")).version;
    const own = readFileSync(join(REPO_ROOT, ".github", "workflows", "extension-conformance-gate.yml"), "utf8");
    const step = (prefix) => `npm install --prefix ${prefix} --no-save --no-package-lock --ignore-scripts --no-audit --no-fund typescript@${version}`;
    expect(REUSABLE_WORKFLOW_TEXT).toContain(step("cinatra-conformance-gate/scripts/extensions"));
    expect(own).toContain(step("scripts/extensions"));
  });
});

describe("cinatra#3867 — the import rule admits exactly the host-served primitives module", () => {
  it("derives the module from the SDK's own declaration, from the reusable workflow's files alone", () => {
    const listed = sparseCheckoutList(REUSABLE_WORKFLOW_TEXT);
    expect(listed).toContain("scripts/extensions/conformance-gate.mjs");
    expect(listed).toContain("packages/sdk-extensions/src/artifact-client-bundle.ts");
    const sdkRoot = sdkRootFrom();
    const rules = loadLiveRules(sdkRoot);
    expect(rules.ok).toBe(true);
    expect(typeof HOST_MODULE).toBe("string");
    expect(rules.hostDesignPrimitivesModule).toBe(HOST_MODULE);
    expect(loadLiveRules(REPO_ROOT).hostDesignPrimitivesModule).toBe(HOST_MODULE);
    rmSync(sdkRoot, { recursive: true, force: true });
  });

  it("answers infra, never a silent pass, when the workflow's checkout lacks the declaring file", () => {
    const line = /^\s*packages\/sdk-extensions\/src\/artifact-client-bundle\.ts\n/m;
    const withoutLine = REUSABLE_WORKFLOW_TEXT.replace(line, "");
    expect(withoutLine).not.toBe(REUSABLE_WORKFLOW_TEXT);
    const sdkRoot = sdkRootFrom(undefined, withoutLine);
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot });
    expect(result.infra).toBe(true);
    expect(result.message).toContain("artifact-client-bundle.ts");
    rmSync(sdkRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("answers infra, never a silent pass, when the SDK declares no host-served module", () => {
    let removed = false;
    const sdkRoot = sdkRootFrom((files) => {
      const key = "packages/sdk-extensions/src/artifact-client-bundle.ts";
      const without = files[key].replace(/export const HOST_DESIGN_PRIMITIVES_MODULE\b[^;]*;/, "");
      removed = without !== files[key];
      return { ...files, [key]: without };
    });
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot });
    expect(removed).toBe(true);
    expect(result.infra).toBe(true);
    expect(result.message).toContain("HOST_DESIGN_PRIMITIVES_MODULE");
    rmSync(sdkRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("a connector that imports the host-served module passes the import rule AND the private-repository rule", () => {
    const pkgDir = writeFixture({ ...cleanConnectorFiles(), "src/setup-page.tsx": importOf(HOST_MODULE) });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking).toEqual([]);
    expect(result.known).toEqual([]);
    expect(result.conform).toBe(true);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("the same connector run with the reusable workflow's SDK files alone passes too", () => {
    const sdkRoot = sdkRootFrom();
    const pkgDir = writeFixture({ ...cleanConnectorFiles(), "src/setup-page.tsx": importOf(HOST_MODULE) });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot });
    expect(result.infra).toBe(false);
    expect(result.blocking).toEqual([]);
    rmSync(sdkRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it.each([
    ["a subpath of the host-served module", `${HOST_MODULE}/button`],
    ["the design-token module", clientBundle.HOST_DESIGN_TOKEN_MODULE],
    ["another package of the organisation", "@cinatra-ai/some-other-connector"],
    ["a package whose name begins with the host-served module", `${HOST_MODULE}-extra`],
  ])("%s still fails imports.non-sdk-first-party", (_label, spec) => {
    const pkgDir = writeFixture({ ...cleanConnectorFiles(), "src/setup-page.tsx": importOf(spec) });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    const hit = result.blocking.filter((f) => f.rule === "imports.non-sdk-first-party");
    expect(hit.map((f) => f.file)).toEqual(["src/setup-page.tsx"]);
    expect(hit[0].detail).toContain(`"${spec}"`);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

describe("cinatra#3828 — the import rule admits exactly the host-served dashboard composition module", () => {
  const DASHBOARD_MODULE = clientBundle.HOST_DASHBOARD_COMPOSITION_MODULE;
  const viewImport = (spec) => `import { ReadOnlyComposedDashboard } from "${spec}";\nexport const V = ReadOnlyComposedDashboard;\n`;

  it("derives the module from the SDK's declaration, from the reusable workflow's files alone", () => {
    const sdkRoot = sdkRootFrom();
    const rules = loadLiveRules(sdkRoot);
    rmSync(sdkRoot, { recursive: true, force: true });
    expect(typeof DASHBOARD_MODULE).toBe("string");
    expect(rules.hostDashboardCompositionModule).toBe(DASHBOARD_MODULE);
  });

  it("an artifact that imports the exact specifier passes the import rule (workflow files alone)", () => {
    const sdkRoot = sdkRootFrom();
    const pkgDir = writeFixture({ ...cleanConnectorFiles(), "src/detail.tsx": viewImport(DASHBOARD_MODULE) });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot });
    rmSync(sdkRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
    expect(result.infra).toBe(false);
    expect(result.blocking.filter((f) => f.rule.startsWith("imports."))).toEqual([]);
  });

  it("answers infra, never a silent pass, when the SDK declares no dashboard composition module", () => {
    let removed = false;
    const sdkRoot = sdkRootFrom((files) => {
      const key = "packages/sdk-extensions/src/artifact-client-bundle.ts";
      const without = files[key].replace(/export const HOST_DASHBOARD_COMPOSITION_MODULE\b[^;]*;/, "");
      removed = without !== files[key];
      return { ...files, [key]: without };
    });
    const pkgDir = writeFixture(cleanConnectorFiles());
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot });
    rmSync(sdkRoot, { recursive: true, force: true });
    rmSync(pkgDir, { recursive: true, force: true });
    expect(removed).toBe(true);
    expect(result.infra).toBe(true);
    expect(result.message).toContain("HOST_DASHBOARD_COMPOSITION_MODULE");
  });

  it.each([
    ["the base package of the module", DASHBOARD_MODULE.split("/").slice(0, 2).join("/")],
    ["another subpath of that package", `${DASHBOARD_MODULE.split("/").slice(0, 2).join("/")}/internal`],
    ["a subpath below the module", `${DASHBOARD_MODULE}/extra`],
    ["a name that begins with the module", `${DASHBOARD_MODULE}-extra`],
  ])("%s still fails imports.non-sdk-first-party", (_label, spec) => {
    const pkgDir = writeFixture({ ...cleanConnectorFiles(), "src/detail.tsx": viewImport(spec) });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    rmSync(pkgDir, { recursive: true, force: true });
    const hit = result.blocking.filter((f) => f.rule === "imports.non-sdk-first-party");
    expect(hit.map((f) => f.file)).toEqual(["src/detail.tsx"]);
  });
});

describe("cinatra#3867 — the private-repository rule matches whole repository names only", () => {
  const privateHits = (text) => {
    const pkgDir = writeFixture({ ...cleanConnectorFiles(), "src/notes.md": text });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    rmSync(pkgDir, { recursive: true, force: true });
    return result.blocking.filter((f) => f.rule === "hygiene.private-repo-reference");
  };

  it("the list of private repositories is unchanged", () => {
    expect(conformanceRules.PRIVATE_ORG_REPO_SLUGS).toHaveLength(4);
  });

  it.each(conformanceRules.PRIVATE_ORG_REPO_SLUGS)("a longer package or repository name that begins with %s is no reference", (slug) => {
    for (const text of [
      `import x from "@${slug}-primitives";\n`,
      `see ${slug}-tools/README.md\n`,
      `see ${slug}_archive for it\n`,
      `see ${slug}.gitops today\n`,
      `${slug}-x`,
    ]) {
      expect(privateHits(text), text).toEqual([]);
    }
  });

  it.each(conformanceRules.PRIVATE_ORG_REPO_SLUGS)("the name %s itself fails in each boundary form", (slug) => {
    for (const text of [
      `see ${slug}`,
      `see ${slug}/issues/1\n`,
      `repo: "${slug}"\n`,
      `repo: '${slug}'\n`,
      `repo: \`${slug}\`\n`,
      `see ${slug} for it\n`,
      `see ${slug}\tfor it\n`,
      `see ${slug}\n`,
      `git clone ${slug}.git\n`,
      `see ${slug}#12\n`,
      `see ${slug}?tab=readme\n`,
      `[the repo](${slug})\n`,
      `[${slug}]\n`,
      `see ${slug}.\n`,
      `see ${slug}, then\n`,
    ]) {
      const hits = privateHits(text);
      expect(hits.map((f) => f.file), JSON.stringify(text)).toEqual(["src/notes.md"]);
      expect(hits[0].detail).toContain(`"${slug}"`);
    }
  });
});

// The test of record: the floor's exact lines. It only shrinks — a line is
// removed by the change that cures its finding in the connector's repository.
// It holds no line now.
const EXPECTED_KNOWN_FINDINGS_FLOOR = {};

const ENV_READ = "export const base = process.env.PLANE_BASE_URL;\n";

describe("cinatra#3867 — the floor of the known older findings of connectors", () => {
  it("THE TEST OF RECORD: the floor holds no line", () => {
    const floor = conformanceRules.CONNECTOR_KNOWN_FINDINGS_FLOOR;
    expect(floor).toEqual(EXPECTED_KNOWN_FINDINGS_FLOOR);
    expect(Object.isFrozen(floor)).toBe(true);
  });

  it("the allow lists did not grow when the last line left", () => {
    expect(conformanceRules.NODE_FS_ALLOWLIST.size).toBe(9);
    expect(conformanceRules.PROCESS_ENV_ALLOWLIST.size).toBe(3);
  });

  it("an environment read in the file of the last removed line fails now", () => {
    const files = cleanConnectorFiles({ pkg: { name: "@cinatra-ai/plane-connector" } });
    const pkgDir = writeFixture({ ...files, "src/dev-setup.ts": ENV_READ });
    const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule} ${f.file}`)).toEqual(["env-ban.direct-process-env-access src/dev-setup.ts"]);
    expect(result.known).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

// The mechanism stays. The real list holds no line, so these run the check with
// a made-up line for a made-up connector.
const MADE_UP = "@cinatra-ai/fixture-floored-connector";
const MADE_UP_FLOOR = Object.freeze({
  [`${MADE_UP}:src/dev-setup.ts:env-ban.direct-process-env-access`]:
    "env-ban.direct-process-env-access — removed by cinatra#3828",
});

describe("cinatra#3867 — the floor mechanism, with a made-up line", () => {
  let flooredGate;
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock("../lib/conformance-rules.mjs", async (importOriginal) => ({
      ...(await importOriginal()),
      CONNECTOR_KNOWN_FINDINGS_FLOOR: MADE_UP_FLOOR,
    }));
    flooredGate = await import("../conformance-gate.mjs");
  });
  afterAll(() => {
    vi.doUnmock("../lib/conformance-rules.mjs");
    vi.resetModules();
  });

  const floored = (extra) => writeFixture({ ...cleanConnectorFiles({ pkg: { name: MADE_UP } }), ...extra });

  it("known findings on the floor are reported as known and the exit is 0 (strict fails them)", () => {
    const pkgDir = floored({ "src/dev-setup.ts": ENV_READ });
    const result = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking).toEqual([]);
    expect(result.conform).toBe(true);
    expect(result.known.map((f) => `${f.rule} ${f.file}`).sort()).toEqual([
      "env-ban.direct-process-env-access src/dev-setup.ts",
    ]);
    expect(result.known.every((f) => f.detail.includes("cinatra#3828"))).toBe(true);
    const strict = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT, strict: true });
    expect(strict.conform).toBe(false);
    expect(strict.blocking.filter((f) => f.rule === "env-ban.direct-process-env-access")).toHaveLength(1);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("a second finding of the same rule in another file of the same package fails", () => {
    const pkgDir = floored({ "src/dev-setup.ts": ENV_READ, "src/other.ts": ENV_READ });
    const result = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule} ${f.file}`)).toEqual(["env-ban.direct-process-env-access src/other.ts"]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("a finding of another rule in a floored file fails", () => {
    const fsImport = 'import { readFileSync } from "node:fs";\n';
    const pkgDir = floored({ "src/dev-setup.ts": fsImport + ENV_READ });
    const result = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(false);
    expect(result.blocking.map((f) => `${f.rule} ${f.file}`)).toEqual(["fs-ban.direct-filesystem-access src/dev-setup.ts"]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  // A CURE MUST BE ABLE TO PASS: the connector's own repository runs the gate
  // at a pinned commit of the application whose floor still holds the line.
  it("a cured connector's SINGLE-PACKAGE run passes with a note for its line (also under --strict), and reads no other package's lines", () => {
    const cured = "export const base = 'x';\n";
    const pkgDir = floored({ "src/dev-setup.ts": cured });
    const result = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.infra).toBe(false);
    expect(result.blocking).toEqual([]);
    expect(result.conform).toBe(true);
    expect(result.known).toEqual([]);
    expect(result.notes.map((f) => `${f.rule} ${f.file}`)).toEqual(["floor.connector-known-finding-cured src/dev-setup.ts"]);
    expect(result.notes[0].detail).toContain(`${MADE_UP}:src/dev-setup.ts:env-ban.direct-process-env-access`);
    expect(result.notes[0].detail).toContain("cured here");
    const strict = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT, strict: true });
    expect(strict.blocking).toEqual([]);
    expect(strict.notes).toHaveLength(1);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("a fully cured connector's single-package run passes with a note for every line of its own", () => {
    const pkgDir = floored({});
    const result = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.conform).toBe(true);
    expect(result.notes.map((f) => f.file).sort()).toEqual(["src/dev-setup.ts"]);
    rmSync(pkgDir, { recursive: true, force: true });
  });

  it("the FLEET run over a materialized tree fails the same stale line, and a floored package that is not materialized", () => {
    const cured = "export const base = 'x';\n";
    const tree = writeFixture({});
    const flooredDir = join(tree, "fixture-floored-connector");
    const flooredFiles = { ...cleanConnectorFiles({ pkg: { name: MADE_UP } }), "src/dev-setup.ts": cured };
    for (const [rel, content] of Object.entries(flooredFiles)) {
      mkdirSync(dirname(join(flooredDir, rel)), { recursive: true });
      writeFileSync(join(flooredDir, rel), content);
    }
    const report = flooredGate.checkKnownFindingsFloorOverTree([flooredDir], { sdkRoot: REPO_ROOT });
    expect(report.infra).toEqual([]);
    expect(report.checked).toEqual([MADE_UP]);
    expect(report.stale.map((f) => `${f.rule} ${f.floorKey}`)).toEqual([
      `floor.connector-known-finding-stale ${MADE_UP}:src/dev-setup.ts:env-ban.direct-process-env-access`,
    ]);
    const floorPackages = [...new Set(Object.keys(MADE_UP_FLOOR).map((k) => k.split(":")[0]))];
    expect(report.unmaterialized.sort()).toEqual(floorPackages.filter((n) => n !== MADE_UP).sort());

    writeFileSync(join(flooredDir, "src/dev-setup.ts"), ENV_READ);
    const healed = flooredGate.checkKnownFindingsFloorOverTree([flooredDir], { sdkRoot: REPO_ROOT });
    expect(healed.stale).toEqual([]);
    rmSync(tree, { recursive: true, force: true });
  });

  it("a package of another kind under a floored name gets no floor", () => {
    const files = cleanConnectorFiles({ pkg: { name: MADE_UP, cinatra: { apiVersion: "cinatra.ai/v1", kind: "skill" } } });
    const pkgDir = writeFixture({ ...files, "src/dev-setup.ts": ENV_READ });
    const result = flooredGate.runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
    expect(result.blocking.some((f) => f.rule === "env-ban.direct-process-env-access" && f.file === "src/dev-setup.ts")).toBe(true);
    expect(result.known).toEqual([]);
    expect(result.notes ?? []).toEqual([]);
    rmSync(pkgDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// cinatra#5131 — cinatra.artifact.ui.sdkAbiRange: the gate asks whether the
// declared range ADMITS the present SDK ABI (same semantics as the host), not
// whether it equals one generated string.
// ---------------------------------------------------------------------------

// Parity table. `isSdkAbiRangeAdmitted` mirrors the HOST function
// `isSdkAbiRangeSatisfied` (+ its helper `rangeBounds`) in
// packages/sdk-extensions/src/register.ts. The expected values below were
// derived by reading that function: a change there needs the same change in
// the rules library and a row here.
const HOST_RANGE_PARITY = [
  // [hostAbi, range, expected]
  ["2.6.0", "^2.5.0", true],
  ["2.6.0", "^2.6.0", true],
  ["2.6.0", "^2", true],
  ["2.6.0", "^2.x", true],
  ["2.6.0", "^2.*", true],
  ["2.6.0", "^2.5.x", true],
  ["2.6.0", "^2.7.0", false],
  ["2.6.0", "^3.0.0", false],
  ["2.6.0", "^1.9.0", false],
  ["2.0.0", "^2.5.0", false],
  ["2.6.0", "~2.6.0", true],
  ["2.6.0", "~2.6", true],
  ["2.6.0", "~2", true],
  ["2.6.0", "~2.5.0", false],
  ["2.6.0", ">=2.6.0", true],
  ["2.6.0", ">=2.5", true],
  ["2.6.0", ">=1", true],
  ["2.6.0", ">=2.7.0", false],
  ["2.6.0", "2.6.0", true],
  ["2.6.0", "2.6.1", false],
  ["2.6.0", "2.6", true],
  ["2.6.0", "2.6.x", true],
  ["2.6.0", "2.5", false],
  ["2.6.0", "2.x", true],
  ["2.6.0", "2", true],
  ["2.6.0", "3", false],
  ["2.6.0", "=2.6.0", true],
  ["2.6.0", "^ 2.5.0", true],
  ["2.6.0", "  ^2.5.0  ", true],
  // major 0 is rejected by the host (different caret semantics)
  ["2.6.0", "^0.5.0", false],
  ["2.6.0", "0.6.0", false],
  // forms the host does NOT accept
  ["2.6.0", "not-a-range", false],
  ["2.6.0", ">2.5.0", false],
  ["2.6.0", "<3", false],
  ["2.6.0", "<=2.6.0", false],
  ["2.6.0", "^2.5.0 || ^3", false],
  ["2.6.0", "^2.5.0 <3", false],
  ["2.6.0", "2.5.0 - 2.7.0", false],
  ["2.6.0", "^2.5.0-beta.1", false],
  ["2.6.0", "v2.5.0", false],
  ["2.6.0", "^2.5.0.1", false],
  ["2.6.0", "latest", false],
  // unpinned forms the host treats as compatible
  ["2.6.0", "", true],
  ["2.6.0", "*", true],
  ["2.6.0", null, true],
  ["2.6.0", undefined, true],
  // a host ABI that does not parse fails closed
  ["garbage", "^2", false],
  ["garbage", "*", true],
];

describe("conformance-rules — isSdkAbiRangeAdmitted mirrors the host isSdkAbiRangeSatisfied (cinatra#5131)", () => {
  it("returns the host function's verdict for every row of the parity table", () => {
    const fn = conformanceRules.isSdkAbiRangeAdmitted;
    expect(typeof fn).toBe("function");
    const actual = HOST_RANGE_PARITY.map(([abi, range]) => fn(abi, range));
    const expected = HOST_RANGE_PARITY.map(([, , want]) => want);
    expect(actual).toEqual(expected);
  });
});

// A copy of the live SDK sources the rules derive from, with the SDK ABI
// version moved to `abi` — so the gate runs against an ABI other than the
// present one without touching the repository.
function sdkRootAtAbi(abi) {
  const root = mkdtempSync(join(tmpdir(), "conformance-sdk-root-"));
  const rels = [
    "packages/sdk-extensions/src/host-context.ts",
    "packages/sdk-extensions/src/artifact-contract.ts",
    "packages/sdk-extensions/src/chat-views-contract.ts",
    "packages/sdk-extensions/src/llm-provider-contract.ts",
    "packages/sdk-extensions/src/access-config.ts",
    "packages/sdk-extensions/src/artifact-client-bundle.ts",
    "packages/sdk-ui/package.json",
  ];
  for (const rel of rels) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    copyFileSync(join(REPO_ROOT, rel), join(root, rel));
  }
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "packages/sdk-extensions/package.json"), "utf8"));
  pkg.cinatra.sdkAbiVersion = abi;
  writeFileSync(join(root, "packages/sdk-extensions/package.json"), JSON.stringify(pkg, null, 2));
  return root;
}

describe("conformance-gate — cinatra.artifact.ui.sdkAbiRange must ADMIT the SDK ABI (cinatra#5131)", () => {
  const ABI = "2.6.0";
  const RULE = "manifest.artifact-ui-sdk-abi-range";
  const cases = [
    ["^2.5.0", true],
    ["^2.6.0", true],
    ["^2", true],
    ["^2.7.0", false],
    ["^3.0.0", false],
    ["^1.9.0", false],
    ["not-a-range", false],
    [undefined, false],
    ["", false],
  ];
  it("with SDK ABI 2.6.0, passes exactly the ranges that admit it and names the ABI in the finding", () => {
    const sdkRoot = sdkRootAtAbi(ABI);
    const actual = [];
    for (const [range] of cases) {
      const ui = { ...validUiBlock() };
      if (range === undefined) delete ui.sdkAbiRange;
      else ui.sdkAbiRange = range;
      const pkgDir = writeFixture(artifactUiFixture({ ui }));
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot });
      expect(result.infra).toBe(false);
      const found = result.blocking.filter((f) => f.rule === RULE);
      actual.push({
        range,
        findings: found.length,
        namesAbi: found.every((f) => f.detail.includes(`does not admit the SDK ABI ${ABI}`)),
      });
      rmSync(pkgDir, { recursive: true, force: true });
    }
    rmSync(sdkRoot, { recursive: true, force: true });
    expect(actual).toEqual(cases.map(([range, ok]) => ({ range, findings: ok ? 0 : 1, namesAbi: true })));
  });
});

describe("conformance-gate — what npm publishes, for display entries and the model rule (cinatra#8725)", () => {
  const blocks = [
    { rule: "manifest.artifact-ui-entry-out-of-scope", entry: "detail.tsx", fixture: () => artifactUiFixture({ ui: validUiBlock() }) },
    {
      rule: "manifest.artifact-ui-registry-item-entry-out-of-scope",
      entry: "registry/stat-tile.tsx",
      fixture: () => registryItemsFixture({ ui: { abiVersion: 1, sdkAbiRange: GEN_UI_RANGE, registryItems: [statTile()] } }),
    },
    { rule: "manifest.chat-views-entry-out-of-scope", entry: "views/chart.tsx", fixture: () => connectorWithViews({ abiVersion: 1, entries: [validViewEntry] }) },
  ];
  const cases = [
    { name: "a pattern in files publishes the entry", files: ["src/**", "cinatra"], ignored: false, count: 0 },
    { name: "an ignore file leaves the entry out", files: ["src", "cinatra"], ignored: true, count: 1 },
  ];
  const found = (files) => {
    const pkgDir = writeFixture(files);
    try {
      const result = runConformanceGate({ packageDir: pkgDir, sdkRoot: REPO_ROOT });
      expect(result.infra).toBe(false);
      return result.blocking;
    } finally {
      rmSync(pkgDir, { recursive: true, force: true });
    }
  };

  it.each(blocks.flatMap((block) => cases.map((one) => ({ ...block, ...one }))))("$rule: $name", ({ rule, entry, fixture, files, ignored, count }) => {
    const out = fixture();
    out["package.json"] = JSON.stringify({ ...JSON.parse(out["package.json"]), files }, null, 2);
    if (ignored) out["src/.npmignore"] = `${entry}\n`;
    expect(found(out).filter((f) => f.rule === rule)).toHaveLength(count);
  });

  // `src/` is always read. Outside it the model rule reads what npm publishes and the start file.
  it("the model rule reads src/, the published files and the start file", () => {
    const load = 'import "openai";\n';
    const blocking = found({
      ...cleanConnectorFiles({
        pkg: {
          main: "boot.ts",
          exports: { ".": "./src/index.ts", "./register": "./entry/register.ts" },
          files: ["src", "!src/dev", "tools", "!tools/dev", "cinatra"],
        },
      }),
      "entry/register.ts": `${load}export function register() {}\n`,
      "boot.ts": load,
      "tools/dev/probe.ts": load,
      "src/dev/probe.ts": load,
    });
    expect(blocking.filter((f) => f.rule === "connector.asks-model").map((f) => f.file).sort()).toEqual(["boot.ts", "entry/register.ts", "src/dev/probe.ts"]);
  });
});
