// cinatra#5304 — the install road runs the kind role rules CI runs
// (scripts/extensions/lib/conformance-rules.mjs `checkKindRoles`) on the
// package it is about to install. For each rule: a made-up extension that
// breaks it is refused before any durable step, with the rule's own message,
// and the same extension without the fault installs. cinatra#3828 adds the agent
// role rules, judged by the effective kind.

import { describe, it, expect, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GENERATED_CONNECTOR_CONNECTION_DECLARATIONS } from "@/lib/generated/extensions.server";
import * as installGate from "@/lib/extension-kind-role-install-gate";
import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { AGENT_ROLE_RULES, connectorConnectionProblems, MORE_ROLE_RULES, ROLE_RULES, SHARING_PANELS_RULES, SHARING_PANELS_SPECIFIERS, loadLiveRules } from "../../../scripts/extensions/lib/conformance-rules.mjs";
import { runConformanceGate } from "../../../scripts/extensions/conformance-gate.mjs";

// red-first-pin: every sign-in method declared by a bundled connector is known
it("every sign-in method declared by a bundled connector is known", () => {
  const declarations = Object.entries(GENERATED_CONNECTOR_CONNECTION_DECLARATIONS);
  expect(declarations.length).toBeGreaterThan(0);
  for (const [name, declaration] of declarations) {
    if (!Object.hasOwn(declaration, "signInMethods")) continue;
    expect(connectorConnectionProblems({ signInMethods: declaration.signInMethods }, name), name).toEqual([]);
    expect(installGate.unknownSignInMethodFindings(declaration.signInMethods), name).toEqual([]);
  }
});

it("reports each unknown sign-in method including inherited names", () => {
  const { unknownSignInMethodFindings } = installGate;
  expect(typeof unknownSignInMethodFindings).toBe("function");
  expect(unknownSignInMethodFindings(["probe-unknown", "constructor"]).map((finding) => finding.detail)).toEqual([
    '"probe-unknown" is not a sign-in method this Cinatra knows.',
    '"constructor" is not a sign-in method this Cinatra knows.',
  ]);
});

const REGISTRY = "https://registry.cinatra.ai";
const INTEGRITY = sriForBytes(Buffer.from("made-up-tarball"));
const roots: string[] = [];

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** The access declaration a made-up connector ships (cinatra#5421: the manifest rules ask for it). */
const ACCESS_DECLARATION = JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } });

/**
 * What the manifest rules ask of each kind (cinatra#5421), so a made-up package
 * breaks only the rule its case names: an agent ships its definition file, a
 * connector its access declaration, an artifact its descriptor. A case that
 * gives one of them keeps its own; `kind` names the kind the install treats the
 * package as when the manifest names none. Its `files` list names what it ships,
 * so the look for warnings does not ask for one.
 */
function conforming(manifest: Record<string, unknown>, files: Record<string, string>, kind?: string) {
  const block = (manifest.cinatra ?? {}) as Record<string, unknown>;
  const k = kind ?? block.kind;
  const more: Record<string, string> = {};
  if (k === "agent") more["cinatra/oas.json"] = "{}\n";
  if (k === "connector") more["cinatra/config.json"] = ACCESS_DECLARATION;
  const m = k === "artifact" && !("artifact" in block) ? { ...manifest, cinatra: { ...block, artifact: { accepts: { dashboard: true } } } } : manifest;
  const shipped = { ...more, ...files };
  return { manifest: { files: Object.keys(shipped), ...m }, files: shipped };
}

/** A made-up extension unpacked on disk, as the store holds it. */
function madeUpPackage(given: Record<string, unknown>, givenFiles: Record<string, string> = {}, kind?: string): string {
  const { manifest, files } = conforming(given, givenFiles, kind);
  const dir = mkdtempSync(join(tmpdir(), "kind-role-"));
  roots.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, ...rel.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  }
  return dir;
}

async function install(storeDir: string, name: string, more: { expectedKind?: string; deps?: Partial<InstallPipelineDeps> } = {}) {
  const calls = { begun: 0, gced: [] as string[] };
  const deps: InstallPipelineDeps = {
    ...makeTestInstallPipelineDeps(),
    resolveIntegrity: async () => ({ integrity: INTEGRITY, registryUrl: REGISTRY }),
    materialize: async () => ({ storeDir, digest: "dgst", integrity: INTEGRITY, contentHash: "ch" }),
    beginInstallOp: async () => {
      calls.begun += 1;
    },
    gcStoreDir: async (dir) => {
      calls.gced.push(dir);
    },
    ...more.deps,
  };
  let error: unknown = null;
  try {
    await installExtensionFromRegistry({ packageName: name, version: "1.0.0", orgId: null, ...(more.expectedKind ? { expectedKind: more.expectedKind as never } : {}) }, deps);
  } catch (err) {
    error = err;
  }
  return { ...calls, error };
}

const base = (name: string, kind: string, cinatra: Record<string, unknown> = {}) => ({
  name,
  version: "1.0.0",
  cinatra: { kind, ...cinatra },
});

type Case = {
  rule: string;
  /** The name a test title shows, when the rule's id is not yet there (a title must not read `undefined`, or a test over sources without the rule has another name). */
  label?: string;
  faulty: () => string;
  clean: () => string;
};

const NAME = "@made-up/role-probe";

const CASES: Case[] = [
  {
    rule: ROLE_RULES.artifactDisplay,
    faulty: () => madeUpPackage(base(NAME, "connector", { artifact: { objectType: "made_up", ui: {} } })),
    clean: () => madeUpPackage(base(NAME, "connector")),
  },
  {
    rule: ROLE_RULES.artifactClaim,
    faulty: () => madeUpPackage(base(NAME, "agent", { artifact: { objectType: "made_up" } })),
    clean: () => madeUpPackage(base(NAME, "agent")),
  },
  {
    rule: ROLE_RULES.dashboardContribution,
    faulty: () => madeUpPackage(base(NAME, "skill", { dashboardContribution: { title: "Made up" } })),
    clean: () => madeUpPackage(base(NAME, "skill")),
  },
  {
    rule: ROLE_RULES.setupSurface,
    faulty: () => madeUpPackage(base(NAME, "agent", { uiSurface: "schema-config" })),
    clean: () => madeUpPackage(base(NAME, "agent")),
  },
  {
    rule: ROLE_RULES.setupPageFiles,
    faulty: () => madeUpPackage(base(NAME, "artifact"), { "src/setup-page.tsx": "export default null;\n" }),
    clean: () => madeUpPackage(base(NAME, "artifact"), { "src/view.tsx": "export default null;\n" }),
  },
  {
    rule: ROLE_RULES.setupPageExports,
    faulty: () => madeUpPackage({ ...base(NAME, "agent"), exports: { ".": "./index.js", "./setup-page": "./setup.js" } }),
    clean: () => madeUpPackage({ ...base(NAME, "agent"), exports: { ".": "./index.js" } }),
  },
  {
    // cinatra#5649: a step screen component in a package of a kind the rule reads (not agent, not artifact yet).
    rule: ROLE_RULES.stepScreenComponent,
    label: "roles.step-screen-component-declared",
    faulty: () => madeUpPackage(base(NAME, "skill", { fieldRenderers: [{ id: "made-up:review", kind: "made-up", component: { entry: "./src/review", propsApiVersion: 1 } }] })),
    clean: () => madeUpPackage(base(NAME, "skill")),
  },
  {
    // cinatra#5649, second stage: a step screen component in an artifact package; its views stay.
    rule: ROLE_RULES.stepScreenComponentInArtifact,
    label: "roles.step-screen-component-in-artifact",
    faulty: () => madeUpPackage(base(NAME, "artifact", { fieldRenderers: [{ id: "made-up:review", kind: "made-up", component: { entry: "./src/review", propsApiVersion: 1 } }] })),
    clean: () => madeUpPackage(base(NAME, "artifact", { fieldRenderers: [{ id: "made-up:review", kind: "made-up" }] })),
  },
];

describe("install road × kind role rules (cinatra#5304)", () => {
  it("covers every kind role rule CI runs", () => {
    expect(CASES.map((c) => c.rule).sort()).toEqual(Object.values(ROLE_RULES).sort());
  });

  it("the step screen component rule is a kind role rule the install road runs (cinatra#5649)", () => {
    expect(ROLE_RULES.stepScreenComponent, "the rule is one of the kind role rules").toBe("roles.step-screen-component-declared");
  });

  for (const c of CASES) {
    it(`refuses a made-up extension that breaks ${c.label ?? c.rule}, before any durable step`, async () => {
      const dir = c.faulty();
      const r = await install(dir, NAME);
      expect(r.error).toBeInstanceOf(Error);
      expect((r.error as Error).message).toContain(`[${c.rule}]`);
      expect((r.error as Error).message).toContain(NAME);
      expect(r.begun).toBe(0);
      expect(r.gced).toEqual([dir]);
    });

    it(`installs the same extension without the fault (${c.label ?? c.rule})`, async () => {
      const r = await install(c.clean(), NAME);
      expect(r.error).toBeNull();
      expect(r.begun).toBe(1);
    });
  }

  it("the owning kind keeps its role: a connector with a setup surface and a setup page installs", async () => {
    const dir = madeUpPackage(
      { ...base(NAME, "connector", { uiSurface: "bundled-react" }), exports: { "./setup-page": "./setup.js" } },
      { "src/setup-page.tsx": "export default null;\n" },
    );
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

});

// cinatra#3828: the agent role rules at install. Each crossing the rules read, in a made-up agent.
const AGENT_CASES: { what: string; rule: string; cinatra: Record<string, unknown> }[] = [
  { what: "a server entry", rule: AGENT_ROLE_RULES.hostRunCode, cinatra: { serverEntry: "./register" } },
  { what: "a tool module", rule: AGENT_ROLE_RULES.hostRunCode, cinatra: { tools: [{ name: "made_up", module: "./tools/made-up.mjs" }] } },
  { what: "a renderer component", rule: AGENT_ROLE_RULES.hostRunCode, cinatra: { fieldRenderers: [{ id: "made-up:pick", kind: "made-up", component: { entry: "./src/pick", propsApiVersion: 1 } }] } },
  { what: "chat views", rule: AGENT_ROLE_RULES.hostRunCode, cinatra: { views: { abiVersion: 1, entries: [] } } },
  { what: "a migrations directory", rule: AGENT_ROLE_RULES.migrationsDir, cinatra: { migrationsDir: "./migrations" } },
];

describe("install road × agent role rules (cinatra#3828)", () => {
  it("covers every agent role rule CI runs", () => {
    expect([...new Set(AGENT_CASES.map((c) => c.rule))].sort()).toEqual(Object.values(AGENT_ROLE_RULES).sort());
  });

  for (const c of AGENT_CASES) {
    it(`refuses a made-up agent that declares ${c.what}, before any durable step`, async () => {
      const dir = madeUpPackage(base(NAME, "agent", c.cinatra));
      const r = await install(dir, NAME);
      expect(r.error).toBeInstanceOf(Error);
      expect((r.error as Error).message).toContain(`[${c.rule}]`);
      expect((r.error as Error).message).toContain(NAME);
      expect(r.begun).toBe(0);
      expect(r.gced).toEqual([dir]);
    });
  }

  it("installs the made-up agent with its definition and no host-run code", async () => {
    const r = await install(madeUpPackage(base(NAME, "agent", { fieldRenderers: [{ id: "made-up:pick", kind: "made-up" }] }), { "cinatra/oas.json": "{}\n" }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("the agent rules concern agents: a connector with a server entry, a tool and a migrations directory installs", async () => {
    const dir = madeUpPackage(
      { ...base(NAME, "connector", { serverEntry: "./register", tools: [{ name: "made_up", module: "./tools/made-up.mjs" }], migrationsDir: "./migrations" }), exports: { "./register": "./register.mjs" } },
      { "register.mjs": "export default function register() {}\n" },
    );
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});

// cinatra#3828: the rules judge the kind the product treats the package as. The
// materializer stub keeps the store's kind refusals (extension-package-store.ts,
// KIND RESOLUTION): a manifest kind that contradicts the expected kind, and a
// package with neither, are refused there, before the gate.
describe("install road × the effective kind (cinatra#3828)", () => {
  const MIGRATIONS = { migrationsDir: "./migrations" };
  const storeKinds = (storeDir: string) => ({
    materialize: async (i: { packageName: string; expectedKind?: string }) => {
      const declared = (JSON.parse(readFileSync(join(storeDir, "package.json"), "utf8")) as { cinatra?: { kind?: unknown } }).cinatra?.kind;
      const declaredKind = typeof declared === "string" ? declared : undefined;
      if (i.expectedKind && declaredKind && declaredKind !== i.expectedKind) {
        throw new Error(`[package-store] ${i.packageName}: manifest cinatra.kind "${declaredKind}" contradicts the caller's expected kind "${i.expectedKind}"; refusing.`);
      }
      if (!(i.expectedKind ?? declaredKind)) throw new Error(`[package-store] ${i.packageName}: no extension kind; refusing.`);
      return { storeDir, digest: "dgst", integrity: INTEGRITY, contentHash: "ch" };
    },
  });

  it("an agent whose manifest names no kind, installed as an agent, is judged as an agent and refused", async () => {
    const dir = madeUpPackage({ name: NAME, version: "1.0.0", cinatra: { ...MIGRATIONS } });
    const r = await install(dir, NAME, { expectedKind: "agent", deps: storeKinds(dir) });
    expect(r.error).toBeInstanceOf(Error);
    expect((r.error as Error).message).toContain(`[${AGENT_ROLE_RULES.migrationsDir}]`);
    expect(r.begun).toBe(0);
  });

  // red-first-pin: an older published agent whose manifest names no kind still installs, and a program file in it is still refused
  it("an older published agent whose manifest names no kind still installs, and a program file in it is still refused", async () => {
    const manifest = { name: NAME, version: "1.0.0", cinatra: { packageType: "agent" } };
    const clean = madeUpPackage(manifest, { "cinatra/oas.json": "{}\n" });
    const ok = await install(clean, NAME, { expectedKind: "agent", deps: storeKinds(clean) });
    expect(ok.error).toBeNull();
    expect(ok.begun).toBe(1);
    const faulty = madeUpPackage(manifest, { "cinatra/oas.json": "{}\n", "cinatra/tools/run.mjs": "export default () => 1;\n" });
    const refused = await install(faulty, NAME, { expectedKind: "agent", deps: storeKinds(faulty) });
    expect((refused.error as Error | null)?.message).toContain("[roles.program-file-in-agent] cinatra/tools/run.mjs");
    expect(refused.begun).toBe(0);
  });

  it("the same manifest installed as a connector installs: the kind is the install's", async () => {
    const dir = madeUpPackage({ name: NAME, version: "1.0.0", cinatra: { ...MIGRATIONS } }, {}, "connector");
    const r = await install(dir, NAME, { expectedKind: "connector", deps: storeKinds(dir) });
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("a manifest kind that contradicts the install's, and no kind at all, end as the store's refusal before the gate", async () => {
    const both = madeUpPackage(base(NAME, "skill", MIGRATIONS));
    const r1 = await install(both, NAME, { expectedKind: "agent", deps: storeKinds(both) });
    expect((r1.error as Error)?.message).toMatch(/\[package-store\].*contradicts the caller's expected kind/);
    expect(r1.begun).toBe(0);
    const none = madeUpPackage({ name: NAME, version: "1.0.0", cinatra: {} });
    const r2 = await install(none, NAME, { deps: storeKinds(none) });
    expect((r2.error as Error)?.message).toMatch(/\[package-store\].*no extension kind/);
    expect(r2.begun).toBe(0);
  });
});

// cinatra#3828: the UI imports rule and the program file rule at install.
describe("install road × the UI imports rule and the program file rule (cinatra#3828)", () => {
  it("refuses a skill whose code imports a UI package, with the rule named", async () => {
    const dir = madeUpPackage(base(NAME, "skill"), { "src/view.ts": 'import React from "react";\nexport const v = React;\n' });
    const r = await install(dir, NAME);
    expect((r.error as Error)?.message).toContain("[roles.ui-import-in-agent-skill-or-workflow]");
    expect(r.begun).toBe(0);
  });

  it("a connector may import a UI package and installs", async () => {
    const r = await install(madeUpPackage(base(NAME, "connector"), { "src/view.tsx": 'import React from "react";\nexport const V = () => <div />;\n' }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("refuses an agent that ships a program file, declared or not", async () => {
    const dir = madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": "{}\n", "cinatra/tools/run.mjs": "export default () => 1;\n" });
    const r = await install(dir, NAME);
    expect((r.error as Error)?.message).toContain("[roles.program-file-in-agent]");
    expect(r.begun).toBe(0);
  });

  it("refuses the files a declared tool module and renderer component name, like any other program file", async () => {
    const cinatra = {
      tools: [{ name: "made_up", module: "./tools/tally.mjs" }],
      fieldRenderers: [{ id: "made-up:pick", kind: "made-up", component: { entry: "./renderers/pick", propsApiVersion: 1 } }],
    };
    const files = { "cinatra/oas.json": "{}\n", "tools/tally.mjs": "export const t = 1;\n", "renderers/pick.ts": "export default function P() { return null; }\n" };
    const r = await install(madeUpPackage({ ...base(NAME, "agent", cinatra), files: ["cinatra", "tools", "renderers"] }, files), NAME);
    const message = (r.error as Error)?.message;
    expect(message).toContain("[roles.program-file-in-agent] tools/tally.mjs");
    expect(message).toContain("[roles.program-file-in-agent] renderers/pick.ts");
    expect(r.begun).toBe(0);
  });

  it("a code file that does not parse refuses the install, never passes it", async () => {
    const r = await install(madeUpPackage(base(NAME, "workflow"), { "src/broken.ts": "export const = ;\n" }), NAME);
    expect(r.error).toBeInstanceOf(Error);
    expect((r.error as Error).message).toMatch(/does not parse/);
    expect(r.begun).toBe(0);
  });
});

const PASSTHROUGH = "{{CINATRA_BASE_URL}}/api/agents/passthrough";
const flowWithRequest = (url: string, data: unknown) => JSON.stringify({ component_type: "Flow", nodes: [{ component_type: "ApiNode", id: "run", url, data }] });
const STEP_CALLS_A_MODULE = flowWithRequest(PASSTHROUGH, { tool: "extension_tool", input: { name: "made_up" } });

const ASKS_A_MODEL = 'export const ask = (ctx) => ctx.capabilities.resolveProviders("llm-provider-adapter")[0];\n';

// cinatra#5421: the sharing panels rule and the other role rules at install, one made-up package per kind.
const REST_CASES: { kind: string; what: string; rule: string; file: string; faulty: () => string; clean: () => string }[] = [
  {
    kind: "agent",
    what: "has a flow step that calls extension_tool",
    rule: MORE_ROLE_RULES.extensionToolStep,
    file: "cinatra/oas.json",
    faulty: () => madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": STEP_CALLS_A_MODULE }),
    clean: () => madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": "{}\n" }),
  },
  ...["agent", "artifact", "connector", "skill", "workflow"].map((kind) => ({
    kind,
    what: "imports the sharing panels",
    rule: SHARING_PANELS_RULES.sharingPanelsImport,
    file: "src/panels.mjs",
    faulty: () => madeUpPackage(base(NAME, kind), { "src/panels.mjs": `import * as p from "${SHARING_PANELS_SPECIFIERS[0]}";\nexport default p;\n` }),
    // The specifier in a string is no import. An agent ships no program file at all.
    clean: () => madeUpPackage(base(NAME, kind), kind === "agent" ? {} : { "src/panels.mjs": `export default "${SHARING_PANELS_SPECIFIERS[0]}";\n` }),
  })),
  ...["connector", "skill", "workflow"].map((kind) => ({
    kind,
    what: "declares a HITL step",
    rule: MORE_ROLE_RULES.hitlDeclaration,
    file: "package.json",
    faulty: () => madeUpPackage(base(NAME, kind, { fieldRenderers: [{ id: "made-up:review", kind: "made-up" }] })),
    clean: () => madeUpPackage(base(NAME, kind)),
  })),
  ...["agent", "skill", "workflow"].map((kind) => ({
    kind,
    what: "keeps a copy of a design primitive",
    rule: MORE_ROLE_RULES.primitiveCopy,
    file: "src/components/ui/button.d.ts",
    faulty: () => madeUpPackage(base(NAME, kind), { "src/components/ui/button.d.ts": "export {};\n" }),
    clean: () => madeUpPackage(base(NAME, kind), { "src/button.d.ts": "export {};\n" }),
  })),
  // cinatra#3828: the same code in a plain program file is no screen file.
  ...[["skill", "src/view.tsx"], ["workflow", "src/view.jsx"]].map(([kind, file]) => ({
    kind,
    what: "keeps a screen file",
    rule: MORE_ROLE_RULES.screenFile,
    file,
    faulty: () => madeUpPackage(base(NAME, kind), { [file]: "export const v = 1;\n" }),
    clean: () => madeUpPackage(base(NAME, kind), { "src/view.mjs": "export const v = 1;\n" }),
  })),
  // cinatra#7999
  {
    kind: "connector",
    what: "ships a skill it does not declare",
    rule: MORE_ROLE_RULES.connectorSkill,
    file: "skills/writer/SKILL.md",
    faulty: () => madeUpPackage(base(NAME, "connector"), { "skills/writer/SKILL.md": "# Writer\n" }),
    clean: () => madeUpPackage(base(NAME, "connector", { capabilities: { "widget-chat.writer": "writer" } }), { "skills/writer/SKILL.md": "# Writer\n" }),
  },
  {
    kind: "connector",
    what: "asks a model through the host",
    rule: MORE_ROLE_RULES.connectorModel,
    file: "src/ask.mjs",
    faulty: () => madeUpPackage(base(NAME, "connector"), { "src/ask.mjs": ASKS_A_MODEL }),
    // The same code in a test is not read.
    clean: () => madeUpPackage(base(NAME, "connector"), { "src/ask.test.mjs": ASKS_A_MODEL }),
  },
];

// cinatra#8000: an extension of one assistant brings no chat function of its own.
describe("install road × an assistant's chat functions (cinatra#8000)", () => {
  const assistant = (id: string, more: Record<string, unknown> = {}) =>
    madeUpPackage(base(NAME, "connector", { widgetStream: { agentSlug: "made-up" }, requestedHostPorts: ["capabilities"], ...more }), {
      "src/register.mjs": `export function register(ctx) {\n  ctx.capabilities.registerProvider("${id}", { impl: {} });\n}\n`,
    });
  const CASES: [string, string, () => string][] = [
    ["requests the jobs port", "[assistant.chat-port] package.json", () => assistant("email-send", { requestedHostPorts: ["capabilities", "jobs"] })],
    ["writes into every conversation", "[assistant.chat-provider] src/register.mjs", () => assistant("chat-user-context")],
    ["draws a view into the chat", "[assistant.chat-manifest-field] package.json", () => assistant("email-send", { views: { abiVersion: 1, entries: [] } })],
  ];
  it.each(CASES)("refuses a made-up assistant that %s, before any durable step", async (_, message, faulty) => {
    const r = await install(faulty(), NAME);
    expect(r.error).toBeInstanceOf(Error);
    expect((r.error as Error).message).toContain(message);
    expect(r.begun).toBe(0);
  });
  it("installs the same assistant without the fault, a mail connector too", async () => {
    const r = await install(assistant("email-send"), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});

describe("install road × the sharing panels rule and the other role rules (cinatra#5421)", () => {
  // The one rule not refused at install yet (cinatra#5107).
  const NOT_YET: string[] = [MORE_ROLE_RULES.uiDependency];

  it("covers every rule of the two sets, but the one not yet at install", () => {
    const all = [...Object.values(SHARING_PANELS_RULES), ...Object.values(MORE_ROLE_RULES)].filter((r) => !NOT_YET.includes(r));
    expect([...new Set(REST_CASES.map((c) => c.rule))].sort()).toEqual(all.sort());
  });

  for (const c of REST_CASES) {
    it(`refuses a made-up ${c.kind} that ${c.what}, before any durable step`, async () => {
      const dir = c.faulty();
      const r = await install(dir, NAME);
      expect(r.error).toBeInstanceOf(Error);
      expect((r.error as Error).message).toContain(`refusing to install ${NAME}`);
      expect((r.error as Error).message).toContain(`[${c.rule}] ${c.file}`);
      expect(r.begun).toBe(0);
      expect(r.gced).toEqual([dir]);
    });

    it(`installs the same ${c.kind} without the fault (${c.what})`, async () => {
      const r = await install(c.clean(), NAME);
      expect(r.error).toBeNull();
      expect(r.begun).toBe(1);
    });
  }

  it("refuses an artifact whose type names a core record kind core does not have (cinatra#8061)", async () => {
    const probe = (coreRecord: string) =>
      madeUpPackage(base(NAME, "artifact", { artifact: { accepts: { dashboard: true }, objectTypes: [{ type: `${NAME}:entry`, claim: "dedicated", coreRecord, schema: { type: "object" } }] } }));
    const refused = await install(probe("ledger"), NAME);
    expect(String((refused.error as Error).message)).toContain(
      `objectTypes claim '${NAME}:entry': coreRecord names "ledger", which is no record kind of this Cinatra version (known: dashboard)`,
    );
    expect(refused.begun).toBe(0);
    const known = await install(probe("dashboard"), NAME);
    expect(known.error).toBeNull();
    expect(known.begun).toBe(1);
  });

  it("a connector and an artifact keep their own code: src/components/ui and a UI dependency install", async () => {
    for (const kind of ["connector", "artifact"]) {
      const dir = madeUpPackage({ ...base(NAME, kind), peerDependencies: { react: "*" } }, { "src/components/ui/button.tsx": 'import React from "react";\nexport const B = () => <b />;\n' });
      const r = await install(dir, NAME);
      expect(r.error, kind).toBeNull();
      expect(r.begun, kind).toBe(1);
    }
  });

  it("installs an agent whose flow metadata only quotes a call of extension_tool: no step calls it", async () => {
    const flow = { component_type: "Flow", nodes: [], metadata: { cinatra: { example: { data: { tool: "extension_tool", input: { name: "made_up" } } } } } };
    const r = await install(madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": JSON.stringify(flow) }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it.each([
    ["the same body", { tool: "extension_tool", input: { name: "made_up" } }],
    ["a text body that is no JSON", "plain text"],
  ])("installs an agent whose step sends %s to an address that is no passthrough", async (_, data) => {
    const flow = flowWithRequest("https://api.example.com/v1/jobs", data);
    const r = await install(madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": flow }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("installs an agent whose other JSON file holds a sample step: only the definition file is a flow", async () => {
    const r = await install(madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": "{}\n", "cinatra/examples.json": STEP_CALLS_A_MODULE }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it.each(["connector", "artifact", "skill", "workflow"])("installs a %s whose definition path holds a sample of such a step: nothing compiles it", async (kind) => {
    const r = await install(madeUpPackage(base(NAME, kind), { "cinatra/oas.json": STEP_CALLS_A_MODULE }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("refuses that step in a package installed as an agent, also when the manifest names no kind", async () => {
    const dir = madeUpPackage({ name: NAME, version: "1.0.0", cinatra: {} }, { "cinatra/oas.json": STEP_CALLS_A_MODULE });
    const r = await install(dir, NAME, { expectedKind: "agent" });
    expect((r.error as Error | null)?.message).toContain(`[${MORE_ROLE_RULES.extensionToolStep}] cinatra/oas.json`);
    expect(r.begun).toBe(0);
  });

  it("not yet at install: an agent with a UI dependency installs (cinatra#5107)", async () => {
    const dir = madeUpPackage({ ...base(NAME, "agent"), peerDependencies: { react: "*" } }, { "cinatra/oas.json": "{}\n" });
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});

/** An agent with a folder where its definition file belongs, plus `files`. */
function withDefinitionFolder(files: Record<string, string> = {}): string {
  const dir = madeUpPackage(base(NAME, "agent"), files);
  const definition = join(dir, "cinatra", "oas.json");
  rmSync(definition);
  mkdirSync(definition);
  writeFileSync(join(definition, "a.json"), "{}\n"); // a content file: no other rule speaks
  return dir;
}

const ASSISTANT_DECLARATION = JSON.stringify({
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
});

function connectorWithProvider(provider: string): string {
  const llmProvider = {
    abiVersion: 2,
    provider,
    capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
    models: { default: "made-up-model", allowed: ["made-up-model"] },
    defaultCapable: false,
    wizardEligible: false,
  };
  return madeUpPackage(base(NAME, "connector", { llmProvider }));
}

// cinatra#5421: the manifest rules of the shared conformance check run at
// install, by the check's own code. One made-up package of each kind breaks one
// manifest rule: the install refuses it with the rule's id, the check reports
// the same rule for the same package, and the package without the fault installs.
const MANIFEST_CASES: { kind: string; what: string; rule: string; file: string; faulty: () => string; clean: () => string }[] = [
  {
    kind: "agent",
    what: "ships a definition file that does not parse",
    rule: "manifest.agent-oas-invalid-json",
    file: "cinatra/oas.json",
    faulty: () => madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": "{ not json\n" }),
    clean: () => madeUpPackage(base(NAME, "agent"), { "cinatra/oas.json": "{}\n" }),
  },
  {
    kind: "agent",
    what: "has a folder in place of its definition file and declares no assistant",
    rule: "manifest.agent-oas-unpublished",
    file: "cinatra/oas.json",
    faulty: () => withDefinitionFolder(),
    clean: () => withDefinitionFolder({ "cinatra/config.json": ASSISTANT_DECLARATION }),
  },
  {
    kind: "connector",
    what: "declares a malformed LLM provider id",
    rule: "manifest.llm-provider-provider",
    file: "package.json",
    faulty: () => connectorWithProvider("made_up"),
    clean: () => connectorWithProvider("made-up-provider"),
  },
  {
    kind: "connector",
    what: "declares its access in a format the product does not read",
    rule: "manifest.connector-access-config-format-version",
    file: "cinatra/config.json",
    faulty: () => madeUpPackage(base(NAME, "connector"), { "cinatra/config.json": JSON.stringify({ formatVersion: 2, access: { scope: { default: "admin" } } }) }),
    clean: () => madeUpPackage(base(NAME, "connector"), { "cinatra/config.json": ACCESS_DECLARATION }),
  },
  {
    kind: "artifact",
    what: "declares an SDK range, which an artifact never does",
    rule: "manifest.artifact-sdk-abi-range-present",
    file: "package.json",
    faulty: () => madeUpPackage(base(NAME, "artifact", { sdkAbiRange: "^2" })),
    clean: () => madeUpPackage(base(NAME, "artifact")),
  },
  {
    kind: "skill",
    what: "declares an SDK range the product cannot read",
    rule: "manifest.sdk-abi-range-malformed",
    file: "package.json",
    faulty: () => madeUpPackage(base(NAME, "skill", { sdkAbiRange: "<2" })),
    clean: () => madeUpPackage(base(NAME, "skill", { sdkAbiRange: "^2" })),
  },
  {
    kind: "workflow",
    what: "declares its dependencies in a form the install cannot read",
    rule: "manifest.dependencies-malformed",
    file: "package.json",
    faulty: () => madeUpPackage(base(NAME, "workflow", { dependencies: [{ packageName: "@made-up/other" }] })),
    clean: () => madeUpPackage(base(NAME, "workflow", { dependencies: [] })),
  },
];

describe("install road × the manifest rules of the conformance check (cinatra#5421)", () => {
  for (const c of MANIFEST_CASES) {
    it(`refuses a made-up ${c.kind} that ${c.what}, with the rule named, before any durable step`, async () => {
      const dir = c.faulty();
      const r = await install(dir, NAME);
      expect(r.error).toBeInstanceOf(Error);
      expect((r.error as Error).message).toContain(`refusing to install ${NAME}`);
      expect((r.error as Error).message).toContain(`[${c.rule}] ${c.file}`);
      expect(r.begun).toBe(0);
      expect(r.gced).toEqual([dir]);
    });

    it(`the shared check refuses the same made-up ${c.kind} for the same rule`, () => {
      const result = runConformanceGate({ packageDir: c.faulty(), sdkRoot: process.cwd(), baseline: {} });
      expect(result.infra).toBe(false);
      expect((result.blocking ?? []).map((f: { rule: string }) => f.rule)).toContain(c.rule);
    });

    it(`installs the same ${c.kind} without the fault`, async () => {
      const r = await install(c.clean(), NAME);
      expect(r.error).toBeNull();
      expect(r.begun).toBe(1);
    });
  }

  it("the values the rules compare with are those the check reads from the SDK sources", () => {
    const live = loadLiveRules(process.cwd());
    expect(live.ok).toBe(true);
    const own = installGate.manifestRuleValues() as Record<string, unknown>;
    const plain = (v: unknown) => (v instanceof Set ? [...v].sort() : Array.isArray(v) ? [...v].sort() : v);
    for (const key of Object.keys(own)) {
      expect(plain(own[key]), key).toEqual(plain((live as Record<string, unknown>)[key]));
    }
  });

  it("an advisory of the check does not refuse: a connector without an SDK range installs", async () => {
    const r = await install(madeUpPackage(base(NAME, "connector")), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("a package installed while the app runs is judged by what it holds: a display outside its files list and without exports installs", async () => {
    const ui = { abiVersion: installGate.manifestRuleValues().artifactUiAbiVersion, sdkAbiRange: "^2", renderers: { detail: { entry: "./bundle.js", propsApiVersion: 1 } } };
    const dir = madeUpPackage(base(NAME, "artifact", { artifact: { accepts: { dashboard: true }, ui } }), { "bundle.js": "export default 1;\n" });
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});

// The installation reads a list of made-up names here, so that a new pin changes no result. The thread of the
// reading has modules of its own, so the reading runs in this process.
vi.mock("node:worker_threads", async (importOriginal) => (await import("./helpers/reading-in-place")).withReadingInPlace(await importOriginal<typeof import("node:worker_threads")>()));
vi.mock("../../../packages/extensions/check/src/model-provider-facts.mjs", () => ({
  PINNED_MODEL_FACTS: { libraries: ["@spark/sdk"], hosts: ["api.spark.example"] },
}));

/** A declaration of a model provider as the manifest rules ask for it. */
const LLM_PROVIDER = {
  abiVersion: 2,
  provider: "made-up",
  capabilities: { function_tools: true, media_input: false, native_mcp: { status: "unsupported" } },
  models: { default: "made-up-1", allowed: ["made-up-1"] },
  defaultCapable: false,
  wizardEligible: false,
};

describe("install road × the connector model rule (cinatra#7999)", () => {
  const ask = (library: string) => ({ "src/ask.ts": `// made up\nimport Client from ${JSON.stringify(library)};\nexport default Client;\n` });

  it("refuses a library of the list, with the file", async () => {
    // red-first-expect: to contain
    const r = await install(madeUpPackage(base(NAME, "connector"), ask("@spark/sdk")), NAME);
    expect(String((r.error as Error | null)?.message)).toContain(`[${MORE_ROLE_RULES.connectorModel}] src/ask.ts: this connector uses the library `);
    expect(r.begun).toBe(0);
  });

  const installBroken = async (more: Record<string, unknown>) => {
    const r = await install(madeUpPackage(base(NAME, "connector", more), { "src/broken.ts": "export const x = ;\n" }), NAME);
    return { message: String((r.error as Error | null)?.message), begun: r.begun };
  };
  it("refuses a connector with a published file that does not parse, also one that nothing imports", async () => {
    // red-first-expect: to deeply equal
    expect(await installBroken({})).toEqual({ message: expect.stringContaining("src/broken.ts does not parse"), begun: 0 });
  });
  // The assistant rule parses the files of a declared provider too, so it was refused before.
  // red-first-pin: refuses a declared provider with a published file that does not parse, also one that nothing imports
  it("refuses a declared provider with a published file that does not parse, also one that nothing imports", async () => {
    expect(await installBroken({ llmProvider: LLM_PROVIDER })).toEqual({ message: expect.stringContaining("src/broken.ts does not parse"), begun: 0 });
  });

  // Each installation stands alone here, so this says nothing about one installed package reaching another: it shows
  // that both are judged by the list, which does not hold the common library.
  // The names come from the list alone, never from the providers that are installed.
  // red-first-pin: a provider that lists a common library installs, and so does a connector that uses it
  it("a provider that lists a common library installs, and so does a connector that uses it: the list judges each", async () => {
    const provider = madeUpPackage({ name: "@example-org/spark-connector", version: "1.0.0", dependencies: { zod: "^4.0.0" }, cinatra: { ...base(NAME, "connector").cinatra as object, serverExternalPackages: ["zod"], llmProvider: LLM_PROVIDER } });
    expect((await install(provider, "@example-org/spark-connector")).error).toBeNull();
    const r = await install(madeUpPackage(base(NAME, "connector"), ask("zod")), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});
