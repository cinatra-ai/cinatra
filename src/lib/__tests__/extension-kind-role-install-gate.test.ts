// cinatra#5304 — the install road runs the kind role rules CI runs
// (scripts/extensions/lib/conformance-rules.mjs `checkKindRoles`) on the
// package it is about to install. For each rule: a made-up extension that
// breaks it is refused before any durable step, with the rule's own message,
// and the same extension without the fault installs. cinatra#3828 adds the agent
// role rules, judged by the effective kind.

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { AGENT_ROLE_RULES, MORE_ROLE_RULES, ROLE_RULES, SHARING_PANELS_RULES, SHARING_PANELS_SPECIFIERS } from "../../../scripts/extensions/lib/conformance-rules.mjs";

const REGISTRY = "https://registry.cinatra.ai";
const INTEGRITY = sriForBytes(Buffer.from("made-up-tarball"));
const roots: string[] = [];

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A made-up extension unpacked on disk, as the store holds it. */
function madeUpPackage(manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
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

  it("not yet at install: an agent's tool module and its renderer component install, as the product still runs both (cinatra#5571, cinatra#5290)", async () => {
    const cinatra = {
      tools: [{ name: "made_up", module: "./tools/made-up.mjs" }],
      fieldRenderers: [{ id: "made-up:pick", kind: "made-up", component: { entry: "./src/pick", propsApiVersion: 1 } }],
    };
    const r = await install(madeUpPackage(base(NAME, "agent", cinatra)), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("installs the made-up agent with its definition and no host-run code", async () => {
    const r = await install(madeUpPackage(base(NAME, "agent", { fieldRenderers: [{ id: "made-up:pick", kind: "made-up" }] }), { "cinatra/oas.json": "{}\n" }), NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("the agent rules concern agents: a connector with a server entry, a tool and a migrations directory installs", async () => {
    const dir = madeUpPackage(base(NAME, "connector", { serverEntry: "./register", tools: [{ name: "made_up", module: "./tools/made-up.mjs" }], migrationsDir: "./migrations" }));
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
    const dir = madeUpPackage({ name: NAME, version: "1.0.0", cinatra: { ...MIGRATIONS } });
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

  it("the files a declared tool module and renderer component name install with them; another program file beside them is refused", async () => {
    const cinatra = {
      tools: [{ name: "made_up", module: "./tools/tally.mjs" }],
      fieldRenderers: [{ id: "made-up:pick", kind: "made-up", component: { entry: "./renderers/pick", propsApiVersion: 1 } }],
    };
    const files = { "cinatra/oas.json": "{}\n", "tools/tally.mjs": "export const t = 1;\n", "renderers/pick.ts": "export default function P() { return null; }\n" };
    const ok = await install(madeUpPackage({ ...base(NAME, "agent", cinatra), files: ["cinatra", "tools", "renderers"] }, files), NAME);
    expect(ok.error).toBeNull();
    expect(ok.begun).toBe(1);
    const extra = await install(madeUpPackage({ ...base(NAME, "agent", cinatra), files: ["cinatra", "tools", "renderers"] }, { ...files, "tools/other.mjs": "export {};\n" }), NAME);
    expect((extra.error as Error)?.message).toContain("[roles.program-file-in-agent] tools/other.mjs");
    expect(extra.begun).toBe(0);
  });

  it("a code file that does not parse refuses the install, never passes it", async () => {
    const r = await install(madeUpPackage(base(NAME, "workflow"), { "src/broken.ts": "export const = ;\n" }), NAME);
    expect(r.error).toBeInstanceOf(Error);
    expect((r.error as Error).message).toMatch(/does not parse/);
    expect(r.begun).toBe(0);
  });
});

// cinatra#5421: the sharing panels rule and the other role rules at install, one made-up package per kind.
const REST_CASES: { kind: string; what: string; rule: string; file: string; faulty: () => string; clean: () => string }[] = [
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
];

describe("install road × the sharing panels rule and the other role rules (cinatra#5421)", () => {
  // The two rules not refused at install yet: the pinned agents of cinatra#5107 still break them.
  const NOT_YET: string[] = [MORE_ROLE_RULES.extensionToolStep, MORE_ROLE_RULES.uiDependency];

  it("covers every rule of the two sets, but the two not yet at install", () => {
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

  it("a connector and an artifact keep their own code: src/components/ui and a UI dependency install", async () => {
    for (const kind of ["connector", "artifact"]) {
      const dir = madeUpPackage({ ...base(NAME, kind), peerDependencies: { react: "*" } }, { "src/components/ui/button.tsx": 'import React from "react";\nexport const B = () => <b />;\n' });
      const r = await install(dir, NAME);
      expect(r.error, kind).toBeNull();
      expect(r.begun, kind).toBe(1);
    }
  });

  it("not yet at install: an agent with a step that calls extension_tool and a UI dependency installs (cinatra#5107)", async () => {
    const dir = madeUpPackage(
      { ...base(NAME, "agent", { tools: [{ name: "made_up", module: "./cinatra/tools/made-up.mjs" }] }), peerDependencies: { react: "*" } },
      {
        "cinatra/oas.json": JSON.stringify({ steps: [{ id: "run", url: "x", data: { tool: "extension_tool", input: { name: "made_up" } } }] }),
        "cinatra/tools/made-up.mjs": "export default () => 1;\n",
      },
    );
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});
