// cinatra#3821 — the core/extension border, connector side (classes 4 and 5).
//
// A connector gives an agent its connection and its tools. It never creates
// an artifact, never claims an artifact type, never declares a produced type
// and never draws an artifact. The conformance checker refuses a package of
// kind connector that does (class 4, the manifest) or whose code names a road
// by which the application creates an artifact (class 5, the source).
//
// Every case runs the checker through runConformanceGate against a synthetic
// package written into a throwaway temp dir, exactly as conformance-gate.test.mjs
// does. The road list is read from the SDK's own declaration
// (ARTIFACT_CREATING_ROADS in artifact-contract.ts), never typed here, except
// where a fixture must NAME a road in its source.

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { runConformanceGate, checkConnectorArtifactBorder, checkConnectorManifestBorder } from "../conformance-gate.mjs";
import * as ruleLib from "../lib/conformance-rules.mjs";

const { loadLiveRules, CONNECTOR_OBJECT_WRITE_FLOOR } = ruleLib;

// A README that meets the README contract (rule readme.section-contract, cinatra#3828).
const FIXTURE_README =
  "# Fixture\n\nA made-up extension package for the tests of the shared conformance check. It reads nothing outside its own folder and does nothing when it runs.\n\n## Works with\n\n- The shared conformance check\n\n## Capabilities\n\n- Stands in for a real extension package\n- Carries only the files a test gives it\n";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");

const temps = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop(), { recursive: true, force: true });
});

function writeTree(prefix, files) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return root;
}

const CONNECTOR_PKG = {
  name: "@example-org/fixture-connector",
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

const CLEAN_REGISTER =
  'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
  "export function register(ctx: ExtensionHostContext) {\n" +
  "  ctx.ui.registerAction({});\n" +
  "}\n";

function connector({ name, cinatra, register, extra } = {}) {
  const pkg = {
    ...CONNECTOR_PKG,
    ...(name ? { name } : {}),
    cinatra: { ...CONNECTOR_PKG.cinatra, ...(cinatra ?? {}) },
  };
  return writeTree("connector-artifact-border-", {
    "package.json": JSON.stringify(pkg, null, 2),
    "README.md": FIXTURE_README,
    "src/index.ts": "export {};\n",
    "src/register.ts": register ?? CLEAN_REGISTER,
    "cinatra/config.json": JSON.stringify({ formatVersion: 1, access: { scope: { default: "user" } } }, null, 2),
    ...(extra ?? {}),
  });
}

const gate = (packageDir, strict = false) => runConformanceGate({ packageDir, sdkRoot: REPO_ROOT, strict });
const allFindings = (r) => [...(r.blocking ?? []), ...(r.known ?? []), ...(r.advisory ?? [])];
const borderFindings = (r) => allFindings(r).filter((f) => f.rule.startsWith("border."));

// THE PROMPTING CASE (A4), RETIRED (cinatra#3862 leg 7): a connector that handed
// a page's words to the application's CMS review seam with its staged change.
// The application no longer publishes that capability and the SDK no longer
// lists it, so naming it is no road; the content-editor agents file the page
// snapshot themselves.
const CMS_REVIEW_REGISTER =
  'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
  "export function register(ctx: ExtensionHostContext) {\n" +
  '  const seam = ctx.capabilities.resolveProviders("@cinatra-ai/host:cms-review")[0];\n' +
  "  ctx.ui.registerAction({\n" +
  "    run: async (change) =>\n" +
  "      seam.impl.captureStagedWrite({ stagedChange: change, resolved: { words: change.pageWords } }),\n" +
  "  });\n" +
  "}\n";

// A host capability that still stores an artifact: the mail routing.
const MAIL_ROUTING_REGISTER = CMS_REVIEW_REGISTER.replace('"@cinatra-ai/host:cms-review"', '"@cinatra-ai/host:email-routing"');

describe("class 4 — a connector whose manifest declares a produced type or claims an object type", () => {
  it("U-a: cinatra.produces in package.json fails border.connector-declares-produces", () => {
    const r = gate(connector({ cinatra: { produces: ["@example-org/fixture:thing"] } }));
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-declares-produces");
    expect(hit.map((f) => f.file)).toEqual(["package.json"]);
  });

  it("U-b: metadata.cinatra.produces in cinatra/oas.json fails the same rule on that file", () => {
    const oas = { openapi: "3.1.0", info: { title: "x", version: "0.0.1" }, paths: {}, metadata: { cinatra: { produces: ["@example-org/fixture:thing"] } } };
    const r = gate(connector({ extra: { "cinatra/oas.json": JSON.stringify(oas, null, 2) } }));
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-declares-produces");
    expect(hit.map((f) => f.file)).toEqual(["cinatra/oas.json"]);
  });

  it("U-c: cinatra.artifact.objectTypes fails border.connector-claims-artifact naming objectTypes", () => {
    const r = gate(connector({ cinatra: { artifact: { objectTypes: [{ type: "@example-org/fixture:thing" }] } } }));
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-claims-artifact");
    expect(hit).toHaveLength(1);
    expect(hit[0].file).toBe("package.json");
    expect(hit[0].detail).toMatch(/objectTypes/);
  });

  it("U-d: cinatra.artifact.ui fails border.connector-claims-artifact naming ui", () => {
    const ui = { abiVersion: 1, slots: { detail: { entry: "./src/detail.tsx", propsApiVersion: 1 } } };
    const r = gate(connector({ cinatra: { artifact: { ui } } }));
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-claims-artifact");
    expect(hit).toHaveLength(1);
    expect(hit[0].detail).toMatch(/\bui\b/);
  });
});

describe("class 5 — a connector whose code calls a road that creates an artifact", () => {
  it("U-e: a host capability that stores an artifact (the mail routing) named in connector code fails border.connector-creates-artifact", () => {
    const r = gate(connector({ register: MAIL_ROUTING_REGISTER }));
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-creates-artifact");
    expect(hit).toHaveLength(1);
    expect(hit[0].file).toBe("src/register.ts");
    expect(hit[0].detail).toContain("@cinatra-ai/host:email-routing");
  });

  it("U-e: the retired CMS review capability is no road: a connector naming it carries no border finding (cinatra#3862 leg 7)", () => {
    const r = gate(connector({ register: CMS_REVIEW_REGISTER }));
    expect(r.infra).toBe(false);
    expect(borderFindings(r)).toEqual([]);
  });

  it("U-f: a tool that calls the MCP tool artifact_authoring_emit fails the same rule", () => {
    const tool =
      "export async function publish(client, text) {\n" +
      '  return client.callTool("artifact_authoring_emit", { declaredMime: "text/markdown", content: text });\n' +
      "}\n";
    const r = gate(connector({ extra: { "src/tools/publish.ts": tool } }));
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-creates-artifact");
    expect(hit).toHaveLength(1);
    expect(hit[0].file).toBe("src/tools/publish.ts");
    expect(hit[0].detail).toContain("artifact_authoring_emit");
  });

  it("U-f: a road id named only as part of a longer token is not a finding (whole token only)", () => {
    const near =
      "export const names = [\n" +
      '  "artifact_authoring_emit_extra",\n' +
      '  "my_artifact_materialize",\n' +
      '  "@cinatra-ai/host:cms-review-draft",\n' +
      '  "@cinatra-ai/host:email-routing/draft",\n' +
      '  "x@cinatra-ai/host:blog-routing",\n' +
      "];\n";
    const r = gate(connector({ extra: { "src/names.ts": near } }));
    expect(r.infra).toBe(false);
    expect(borderFindings(r)).toEqual([]);
  });

  it("U-f: a road named twice in one file after a multi-line comment is ONE finding naming its first line", () => {
    const register =
      CLEAN_REGISTER +
      "/* a block comment\n" +
      "   spanning two lines */\n" +
      'export const first = "artifact_materialize";\n' +
      'export const again = "artifact_materialize";\n';
    const r = gate(connector({ register }));
    const hit = r.blocking.filter((f) => f.rule === "border.connector-creates-artifact");
    expect(hit).toHaveLength(1);
    expect(hit[0].detail).toContain("first at line 7");
  });
});

// The SDK files loadLiveRules reads, copied into a made-up SDK root.
const RULE_FILES = [
  "packages/sdk-extensions/src/host-context.ts",
  "packages/sdk-extensions/src/artifact-contract.ts",
  "packages/sdk-extensions/src/chat-views-contract.ts",
  "packages/sdk-extensions/src/llm-provider-contract.ts",
  "packages/sdk-extensions/src/access-config.ts",
  "packages/sdk-extensions/src/artifact-client-bundle.ts",
  "packages/sdk-extensions/package.json",
  "packages/sdk-ui/package.json",
];

describe("the road list is derived from the SDK's declaration, fail closed", () => {

  it("U-g: loadLiveRules derives the three roads in their declared order", () => {
    const rules = loadLiveRules(REPO_ROOT);
    expect(rules.ok).toBe(true);
    expect(rules.artifactCreatingRoads).toEqual([
      "@cinatra-ai/host:email-routing",
      "artifact_materialize",
      "artifact_authoring_emit",
    ]);
  });

  it("U-g: an SDK root without the ARTIFACT_CREATING_ROADS declaration answers infra, never a silent pass", () => {
    const files = {};
    for (const rel of RULE_FILES) files[rel] = readFileSync(join(REPO_ROOT, rel), "utf8");
    const contract = files["packages/sdk-extensions/src/artifact-contract.ts"];
    const without = contract.replace(/export const ARTIFACT_CREATING_ROADS\b[\s\S]*?\]\s*(?:as const)?\s*;/, "");
    files["packages/sdk-extensions/src/artifact-contract.ts"] = without;
    const sdkRoot = writeTree("connector-artifact-border-sdk-", files);
    const r = runConformanceGate({ packageDir: connector(), sdkRoot });
    expect(r.infra).toBe(true);
    expect(r.message).toContain("ARTIFACT_CREATING_ROADS");
    expect(without).not.toBe(contract);
  });

  it("U-g: an SDK root whose ARTIFACT_CREATING_ROADS declaration is empty answers infra, never a silent pass", () => {
    const files = {};
    for (const rel of RULE_FILES) files[rel] = readFileSync(join(REPO_ROOT, rel), "utf8");
    const contract = files["packages/sdk-extensions/src/artifact-contract.ts"];
    const empty = contract.replace(
      /export const ARTIFACT_CREATING_ROADS\b[\s\S]*?\]\s*(?:as const)?\s*;/,
      "export const ARTIFACT_CREATING_ROADS = [] as const;",
    );
    expect(empty).not.toBe(contract);
    files["packages/sdk-extensions/src/artifact-contract.ts"] = empty;
    const sdkRoot = writeTree("connector-artifact-border-sdk-", files);
    const r = runConformanceGate({ packageDir: connector(), sdkRoot });
    expect(r.infra).toBe(true);
    expect(r.message).toContain("ARTIFACT_CREATING_ROADS");
  });
});

describe("not a connector, not a call — no border finding", () => {
  it("U-h: an agent that declares cinatra.produces and calls artifact_authoring_emit carries no border finding", () => {
    const dir = writeTree("connector-artifact-border-agent-", {
      "package.json": JSON.stringify(
        {
          name: "@example-org/fixture-agent",
          version: "0.0.1",
          license: "Apache-2.0",
          type: "module",
          files: ["src"],
          cinatra: { apiVersion: "cinatra.ai/v1", kind: "agent", produces: ["@example-org/fixture:thing"] },
        },
        null,
        2,
      ),
      "src/index.ts": 'export const emit = (client) => client.callTool("artifact_authoring_emit", {});\n',
    });
    const r = gate(dir);
    expect(r.infra).toBe(false);
    expect(borderFindings(r)).toEqual([]);
  });

  it("U-h: an artifact extension with a cinatra.artifact block carries no border finding", () => {
    const dir = writeTree("connector-artifact-border-artifact-", {
      "package.json": JSON.stringify(
        {
          name: "@example-org/fixture-artifact",
          version: "0.0.1",
          license: "Apache-2.0",
          type: "module",
          files: ["src"],
          cinatra: { apiVersion: "cinatra.ai/v1", kind: "artifact", artifact: { objectTypes: [{ type: "@example-org/fixture:thing" }] } },
        },
        null,
        2,
      ),
      "src/index.ts": "export {};\n",
    });
    const r = gate(dir);
    expect(r.infra).toBe(false);
    expect(borderFindings(r)).toEqual([]);
  });

  it("U-h: a connector that names a road only inside a comment carries no border finding", () => {
    const register =
      "// The application's @cinatra-ai/host:cms-review seam is an agent's road, never this connector's.\n" +
      "/* artifact_authoring_emit is not called here either. */\n" +
      CLEAN_REGISTER;
    const r = gate(connector({ register }));
    expect(r.infra).toBe(false);
    expect(borderFindings(r)).toEqual([]);
  });
});

describe("the floor — the four connectors that name a road today", () => {
  const FLOORED = "@cinatra-ai/email-connector";
  const FLOORED_REGISTER = MAIL_ROUTING_REGISTER;

  it("U-i: a floored file naming its floored road is conform with the finding in known, and blocking under strict", () => {
    const dir = connector({ name: FLOORED, register: FLOORED_REGISTER });
    const r = gate(dir);
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(true);
    const known = r.known.filter((f) => f.rule === "border.connector-creates-artifact");
    expect(known).toHaveLength(1);
    expect(known[0].file).toBe("src/register.ts");
    const strict = gate(dir, true);
    expect(strict.conform).toBe(false);
    expect(strict.blocking.some((f) => f.rule === "border.connector-creates-artifact")).toBe(true);
  });

  it("U-i: a second road in the floored file is not conform", () => {
    const register = FLOORED_REGISTER + 'export const emitName = "artifact_authoring_emit";\n';
    const r = gate(connector({ name: FLOORED, register }));
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-creates-artifact");
    expect(hit.map((f) => f.detail).join("\n")).toContain("artifact_authoring_emit");
  });

  // A CURE MUST BE ABLE TO PASS: the connector's own repository runs the
  // single-package run at a pinned commit of the application whose floor still
  // holds the entry; the fleet reading below still fails it.
  it("U-i: a floored package naming no road passes its single-package run with a note naming the stale entry", () => {
    const key = `${FLOORED}:src/register.ts:@cinatra-ai/host:email-routing`;
    const dir = connector({ name: FLOORED });
    for (const r of [gate(dir), gate(dir, true)]) {
      expect(r.infra).toBe(false);
      expect(r.conform).toBe(true);
      expect(r.blocking.filter((f) => f.rule === "border.connector-floor-stale")).toEqual([]);
      expect(r.borderNotes).toHaveLength(1);
      expect(r.borderNotes[0].rule).toBe("border.connector-floor-stale");
      expect(r.borderNotes[0].floorKey).toBe(key);
      expect(r.borderNotes[0].detail).toContain(key);
    }

    const cli = join(REPO_ROOT, "scripts", "extensions", "conformance-gate.mjs");
    const run = spawnSync(process.execPath, [cli, "--package", dir, "--sdk-root", REPO_ROOT], { encoding: "utf8" });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain("NOTE  [border.connector-floor-stale] src/register.ts:");
    expect(run.stdout).toContain(key);
  });

  it("U-i: the fleet reading still returns a stale floor entry and fails on it", () => {
    const key = `${FLOORED}:src/register.ts:@cinatra-ai/host:email-routing`;
    const dir = connector({ name: FLOORED });
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const result = checkConnectorArtifactBorder(dir, pkg, loadLiveRules(REPO_ROOT));
    expect(result.findings).toEqual([]);
    expect(result.stale).toHaveLength(1);
    expect(result.stale[0].rule).toBe("border.connector-floor-stale");
    expect(result.stale[0].detail).toContain(key);
    const staleLines = result.stale.map((f) => `${pkg.name}: ${f.detail}`);
    expect(staleLines).not.toEqual([]);
    expect(() => expect(staleLines).toEqual([])).toThrow();
  });

  it("U-i: a use outside the floor still fails while the stale entry is a note", () => {
    const tool =
      "export async function publish(client, text) {\n" +
      '  return client.callTool("artifact_authoring_emit", { declaredMime: "text/markdown", content: text });\n' +
      "}\n";
    const dir = connector({ name: FLOORED, extra: { "src/tool.ts": tool } });
    const r = gate(dir);
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-creates-artifact");
    expect(hit).toHaveLength(1);
    expect(hit[0].file).toBe("src/tool.ts");
    expect(hit[0].detail).toContain("artifact_authoring_emit");

    const cli = join(REPO_ROOT, "scripts", "extensions", "conformance-gate.mjs");
    const run = spawnSync(process.execPath, [cli, "--package", dir, "--sdk-root", REPO_ROOT], { encoding: "utf8" });
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stdout).toContain("FAIL  [border.connector-creates-artifact] src/tool.ts:");
  });
});

describe("class 4 — a connector that requests a host port whose calls write artifact content (cinatra#4529)", () => {
  const OBJECTS_REGISTER =
    'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
    "export function register(ctx: ExtensionHostContext) {\n" +
    '  ctx.ui.registerAction({ id: "draft", handler: (input) => ctx.objects.write("@example-org/fixture:post-draft", input) });\n' +
    "}\n";

  it("U-h: a connector that requests the objects port fails border.connector-requests-artifact-writing-port", () => {
    const r = gate(connector({ cinatra: { requestedHostPorts: ["authSession", "objects", "capabilities"] }, register: OBJECTS_REGISTER }));
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(false);
    const hit = r.blocking.filter((f) => f.rule === "border.connector-requests-artifact-writing-port");
    expect(hit.map((f) => f.file)).toEqual(["package.json"]);
    expect(hit[0].detail).toContain('"objects"');
  });

  it("U-h: a connector that requests only its connection and its tools carries no border finding", () => {
    const r = gate(connector({ cinatra: { requestedHostPorts: ["authSession", "nango", "capabilities", "ui"] } }));
    expect(r.infra).toBe(false);
    expect(borderFindings(r)).toEqual([]);
  });

  it("U-h: an agent package may request the objects port (the rule reads connectors only)", () => {
    const rules = loadLiveRules(REPO_ROOT);
    const pkg = { name: "@example-org/fixture-agent", cinatra: { kind: "agent", requestedHostPorts: ["objects"] } };
    expect(checkConnectorManifestBorder(connector(), pkg, rules)).toEqual([]);
  });

  it("U-h: loadLiveRules derives the writing ports from the SDK declaration", () => {
    const rules = loadLiveRules(REPO_ROOT);
    expect(rules.ok).toBe(true);
    expect(rules.artifactWritingHostPorts).toEqual(["objects"]);
  });

  it("U-h: an SDK root without the ARTIFACT_WRITING_HOST_PORTS declaration answers infra, never a silent pass", () => {
    const files = {};
    for (const rel of RULE_FILES) files[rel] = readFileSync(join(REPO_ROOT, rel), "utf8");
    const contract = files["packages/sdk-extensions/src/artifact-contract.ts"];
    const without = contract.replace(/export const ARTIFACT_WRITING_HOST_PORTS\b[\s\S]*?\]\s*(?:as const)?\s*;/, "");
    expect(without).not.toBe(contract);
    files["packages/sdk-extensions/src/artifact-contract.ts"] = without;
    const sdkRoot = writeTree("connector-artifact-border-sdk-", files);
    const r = runConformanceGate({ packageDir: connector(), sdkRoot });
    expect(r.infra).toBe(true);
    expect(r.message).toContain("ARTIFACT_WRITING_HOST_PORTS");
  });
});

describe("class 5 — a connector that writes an object through the objects provider (cinatra#4529)", () => {
  const RULE = "border.connector-writes-object";
  const CRM = "@cinatra-ai/crm-connector";
  const CRM_FILE = "src/integration/pointer-writer-core.ts";
  const writes = (r) => r.blocking.filter((f) => f.rule === RULE);

  // The shape of the retired LinkedIn draft writer: the register file resolves
  // the provider, a leaf file that never names the road writes the draft.
  const DRAFT_REGISTER =
    'import type { ExtensionHostContext, ObjectsProvider } from "@cinatra-ai/sdk-extensions";\n' +
    'import { writePostDraftWith } from "./integration/post-draft-writer-core";\n' +
    "type Shape = { getObjectsProvider(): ObjectsProvider | null };\n" +
    "export function register(ctx: ExtensionHostContext) {\n" +
    '  const found = ctx.capabilities.resolveProviders("@cinatra-ai/host:objects-integration")[0];\n' +
    "  const provider = (found?.impl as Shape | undefined)?.getObjectsProvider() ?? null;\n" +
    '  ctx.ui.registerAction({ id: "draft", handler: (input) => writePostDraftWith(provider!, input, {}) });\n' +
    "}\n";
  const DRAFT_WRITER =
    'import type { ObjectsProvider } from "@cinatra-ai/sdk-extensions";\n' +
    "export async function writePostDraftWith(provider: ObjectsProvider, input: Record<string, unknown>, actor: unknown) {\n" +
    '  return provider.saveObject({ typeHint: "@example-org/fixture:post-draft", rawData: input, actor, mode: "agentic" });\n' +
    "}\n";
  const TYPES_REGISTER =
    'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
    "export function register(ctx: ExtensionHostContext) {\n" +
    '  const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:objects-integration")[0]?.impl.getObjectsProvider();\n' +
    "  // saveObject is never called here\n" +
    '  provider?.registerObjectType({ type: "@example-org/fixture:record" });\n' +
    '  provider?.registerSyncAdapter({ adapterId: "fixture" });\n' +
    "}\n";

  it("U-o: the old LinkedIn draft writer fails, in the file that writes", () => {
    const r = gate(connector({ register: DRAFT_REGISTER, extra: { "src/integration/post-draft-writer-core.ts": DRAFT_WRITER } }));
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(false);
    expect(writes(r).map((f) => f.file)).toEqual(["src/integration/post-draft-writer-core.ts"]);
    expect(writes(r)[0].detail).toContain("saveObject at line 3");
  });

  it.each([
    ["an optional call", "export const w = (p, request) => p?.saveObject(request);\n"],
    ["a quoted member", 'export const w = (p, request) => p["saveObject"](request);\n'],
    ["a destructured method", "export const w = (p, request) => {\n  const { saveObject } = p;\n  return saveObject(request);\n};\n"],
    ["a method taken into a name", "export const w = (p, request) => {\n  const save = p.saveObject;\n  return save(request);\n};\n"],
    ["a request built first", 'export const w = (p, rawData) => {\n  const request = { typeHint: "t", rawData };\n  return p.saveObject(request);\n};\n'],
    ["a destructuring assignment", "export const w = (p, request) => {\n  let saveObject;\n  ({ saveObject } = p);\n  return saveObject(request);\n};\n"],
    ["a renaming assignment", "export const w = (p, request) => {\n  let save;\n  ({ saveObject: save } = p);\n  return save(request);\n};\n"],
    ["a destructured parameter that hides an outer constant", "const request = { id: 1 };\nexport const own = request;\nexport function w(p, { request }) {\n  return p.saveObject(request);\n}\n"],
    ["a destructured constant that hides an outer one", "const request = { id: 1 };\nexport const own = request;\nexport function w(p, input) {\n  const { request } = input;\n  return p.saveObject(request);\n}\n"],
    ["a request that gets its typeHint later", 'export const w = (p, rawData) => {\n  const request = { rawData };\n  request.typeHint = "t";\n  return p.saveObject(request);\n};\n'],
    ["a spread request", "export const w = (p, base) => p.saveObject({ ...base });\n"],
  ])("U-o: %s is read as a write", (_label, source) => {
    const r = gate(connector({ register: TYPES_REGISTER, extra: { "src/write.ts": source } }));
    expect(writes(r).map((f) => f.file)).toEqual(["src/write.ts"]);
  });

  it("U-o: a package that names the provider only by the destructured SDK constant is read", () => {
    const register =
      'import type { ExtensionHostContext } from "@cinatra-ai/sdk-extensions/host-context";\n' +
      'import { HOST_CONNECTOR_SERVICE_CAPABILITIES } from "./capabilities";\n' +
      "export function register(ctx: ExtensionHostContext) {\n" +
      "  const { objectsIntegration } = HOST_CONNECTOR_SERVICE_CAPABILITIES;\n" +
      "  const found = ctx.capabilities.resolveProviders(objectsIntegration)[0];\n" +
      '  ctx.ui.registerAction({ id: "draft", handler: (input) => found.impl.objects.saveObject(input) });\n' +
      "}\n";
    const r = gate(connector({ register, extra: { "src/capabilities.ts": "export declare const HOST_CONNECTOR_SERVICE_CAPABILITIES: any;\n" } }));
    expect(writes(r).map((f) => f.file)).toEqual(["src/register.ts"]);
  });

  it("U-o: registering an object type or a sync adapter alone passes", () => {
    const r = gate(connector({ register: TYPES_REGISTER }));
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(true);
    expect(borderFindings(r)).toEqual([]);
  });

  it("U-o: a method of the same name on the connector's own client is no object write", () => {
    const own =
      "export class Client {\n  saveObject(record) { return record; }\n  save(record) { return this.saveObject(record); }\n}\n" +
      'export const a = (client) => client.saveObject({ id: "1", fields: {} });\n' +
      'export const c = (client) => client.saveObject({ 123: "value", ["fields"]: {} });\n' +
      "export const d = (saveObject) => ({ saveObject });\n" +
      'export const b = (client) => {\n  const record = { id: "2" };\n  return client.saveObject(record);\n};\n';
    expect(borderFindings(gate(connector({ register: TYPES_REGISTER, extra: { "src/client.ts": own } })))).toEqual([]);
    // A package that never names the objects provider is not read at all.
    expect(borderFindings(gate(connector({ extra: { "src/client.ts": "export const a = (c, x) => c.saveObject(x);\n" } })))).toEqual([]);
  });

  it("U-o: the recorded CRM pointer write is known, and strict fails it", () => {
    const dir = connector({ name: CRM, extra: { [CRM_FILE]: DRAFT_WRITER } });
    const r = gate(dir);
    expect(r.conform).toBe(true);
    expect(r.known.filter((f) => f.rule === RULE).map((f) => f.file)).toEqual([CRM_FILE]);
    expect(r.borderNotes).toEqual([]);
    expect(gate(dir, true).conform).toBe(false);
  });

  it("U-o: a second write fails, in the recorded file and in another", () => {
    const second = "export const again = (provider, request) => provider.saveObject(request);\n";
    const same = gate(connector({ name: CRM, extra: { [CRM_FILE]: DRAFT_WRITER + second } }));
    expect(writes(same).map((f) => f.file)).toEqual([CRM_FILE]);
    const other = gate(connector({ name: CRM, extra: { [CRM_FILE]: DRAFT_WRITER, "src/other.ts": second } }));
    expect(writes(other).map((f) => f.file)).toEqual(["src/other.ts"]);
  });

  it("U-o: a recorded write that is gone is a note in the single-package run and stale in the fleet reading", () => {
    const dir = connector({ name: CRM });
    const r = gate(dir);
    expect(r.conform).toBe(true);
    expect(r.borderNotes.map((n) => n.floorKey)).toEqual([`${CRM}:${CRM_FILE}`]);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect(checkConnectorArtifactBorder(dir, pkg, loadLiveRules(REPO_ROOT)).stale).toHaveLength(1);
  });

  it("U-o: the recorded list holds at most the one pointer write", () => {
    expect(CONNECTOR_OBJECT_WRITE_FLOOR).toBeDefined();
    for (const [key, count] of Object.entries(CONNECTOR_OBJECT_WRITE_FLOOR)) {
      expect(key).toBe(`${CRM}:${CRM_FILE}`);
      expect(count).toBe(1);
    }
  });

  // A projection a sync adapter could write: the connector composes the text.
  const EPISODE =
    "export const project = (provider, row, orgId) =>\n" +
    '  provider.addGraphitiEpisodeForObject({ objectId: row.id, orgId, name: row.title, episodeBody: JSON.stringify(row), sourceDescription: "draft" });\n';

  it("U-o: a knowledge-graph write through the provider fails, and the finding names the method", () => {
    const r = gate(connector({ register: TYPES_REGISTER, extra: { "src/project.ts": EPISODE } }));
    expect(r.infra).toBe(false);
    expect(r.conform).toBe(false);
    expect(writes(r).map((f) => f.file)).toEqual(["src/project.ts"]);
    expect(writes(r)[0].detail).toContain("addGraphitiEpisodeForObject at line 2");
  });

  it.each([
    ["an optional call", "export const w = (p, input) => p?.addGraphitiEpisodeForObject(input);\n"],
    ["a quoted member", 'export const w = (p, input) => p["addGraphitiEpisodeForObject"](input);\n'],
    ["a destructured method", "export const w = (p, input) => {\n  const { addGraphitiEpisodeForObject: add } = p;\n  return add(input);\n};\n"],
    ["a destructuring assignment", "export const w = (p, input) => {\n  let add;\n  ({ addGraphitiEpisodeForObject: add } = p);\n  return add(input);\n};\n"],
  ])("U-o: %s of the knowledge-graph method is read as a write", (_label, source) => {
    const r = gate(connector({ register: TYPES_REGISTER, extra: { "src/write.ts": source } }));
    expect(writes(r).map((f) => f.file)).toEqual(["src/write.ts"]);
  });

  it.each([
    ["declaration", "const { addGraphitiEpisodeForObject, saveObject } = this;"],
    ["assignment", "let addGraphitiEpisodeForObject, saveObject;\n    ({ addGraphitiEpisodeForObject, saveObject } = this);"],
  ])("U-o: the connector's own methods destructured off this in a %s are no write, a provider held on this is", (_label, take) => {
    const own = (source) => `export class Graph {\n  run(x) {\n    ${source}\n    return [addGraphitiEpisodeForObject(x), saveObject(x)];\n  }\n}\n`;
    expect(borderFindings(gate(connector({ register: TYPES_REGISTER, extra: { "src/graph.ts": own(take) } })))).toEqual([]);
    const held = gate(connector({ register: TYPES_REGISTER, extra: { "src/graph.ts": own(take.replace("= this", "= this.provider")) } }));
    expect(writes(held)).toHaveLength(2);
  });

  it("U-o: a typeHint on a request of one function does not touch the request of another", () => {
    const source =
      'export function other(request) {\n  request.typeHint = "t";\n  return request;\n}\n' +
      "export function own(client) {\n  const request = { id: 1 };\n  return client.saveObject(request);\n}\n";
    expect(borderFindings(gate(connector({ register: TYPES_REGISTER, extra: { "src/client.ts": source } })))).toEqual([]);
  });

  it.each([
    ["a function declaration", 'function prepare(r) {\n  r.typeHint = "t";\n}\n'],
    ["an arrow function", 'const prepare = (r) => {\n  r.typeHint = "t";\n};\n'],
    ["a function that hands it on", 'const prepare = (r) => finish(r);\nfunction finish(x) {\n  Object.assign(x, { typeHint: "t" });\n}\n'],
  ])("U-o: a request completed by %s of the same file is a write", (_label, helper) => {
    const source = helper + "export function w(p, rawData) {\n  const request = { rawData };\n  prepare(request);\n  return p.saveObject(request);\n}\n";
    expect(writes(gate(connector({ register: TYPES_REGISTER, extra: { "src/write.ts": source } }))).map((f) => f.file)).toEqual(["src/write.ts"]);
  });

  it("U-o: handing the own client's record to a function that adds no typeHint is no write", () => {
    const source = "const check = (r) => {\n  if (!r.id) throw new Error();\n};\nexport function own(client) {\n  const record = { id: 1 };\n  check(record);\n  console.log(record);\n  return client.saveObject(record);\n}\n";
    expect(borderFindings(gate(connector({ register: TYPES_REGISTER, extra: { "src/client.ts": source } })))).toEqual([]);
  });

  it("U-o: the connector's own method of that name, or a package that never names the provider, is no knowledge-graph write", () => {
    const own = "export class Graph {\n  addGraphitiEpisodeForObject(x) { return x; }\n  add(x) { return this.addGraphitiEpisodeForObject(x); }\n}\n";
    expect(borderFindings(gate(connector({ register: TYPES_REGISTER, extra: { "src/graph.ts": own } })))).toEqual([]);
    expect(borderFindings(gate(connector({ extra: { "src/project.ts": EPISODE } })))).toEqual([]);
  });

  it("U-o: the CRM record covers its object write only, not a knowledge-graph write in the same file", () => {
    const both = gate(connector({ name: CRM, extra: { [CRM_FILE]: EPISODE + DRAFT_WRITER } }));
    expect(writes(both)).toHaveLength(1);
    expect(writes(both)[0].detail).toContain("addGraphitiEpisodeForObject at line 2");
    expect(both.known.filter((f) => f.rule === RULE).map((f) => f.file)).toEqual([CRM_FILE]);
    // The object write is gone and a knowledge-graph write is there: the record does not cover it.
    const swapped = gate(connector({ name: CRM, register: TYPES_REGISTER, extra: { [CRM_FILE]: EPISODE } }));
    expect(writes(swapped)).toHaveLength(1);
    expect(swapped.borderNotes.map((n) => n.floorKey)).toEqual([`${CRM}:${CRM_FILE}`]);
  });

  it("U-o: every method of the SDK's objects provider is a registration or a write the rule reads", () => {
    const rel = "packages/sdk-extensions/src/objects-provider-contract.ts";
    const sf = ts.createSourceFile(rel, readFileSync(join(REPO_ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true);
    const provider = sf.statements.find((s) => ts.isInterfaceDeclaration(s) && s.name.text === "ObjectsProvider");
    const registrations = ["registerObjectType", "registerSyncAdapter"];
    expect(provider.members.map((m) => m.name.getText(sf)).sort()).toEqual(
      [...registrations, ...(ruleLib.OBJECTS_PROVIDER_WRITE_METHODS ?? [])].sort(),
    );
  });

  it("U-o: a file that spells saveObject and does not parse answers infra, never a silent pass", () => {
    const r = gate(connector({ register: TYPES_REGISTER, extra: { "src/broken.ts": "export const w = (p => p.saveObject(;\n" } }));
    expect(r.infra).toBe(true);
  });
});
