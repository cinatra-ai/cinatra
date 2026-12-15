// cinatra#5304 — the install road runs the kind role rules CI runs
// (scripts/extensions/lib/conformance-rules.mjs `checkKindRoles`) on the
// package it is about to install. For each rule: a made-up extension that
// breaks it is refused before any durable step, with the rule's own message,
// and the same extension without the fault installs. The agent role rule
// (host-run code in an agent) is a next stage (#5107) and does not refuse yet.

import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { ROLE_RULES } from "../../../scripts/extensions/lib/conformance-rules.mjs";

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

async function install(storeDir: string, name: string) {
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
  };
  let error: unknown = null;
  try {
    await installExtensionFromRegistry({ packageName: name, version: "1.0.0", orgId: null }, deps);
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
    clean: () => madeUpPackage(base(NAME, "skill", { fieldRenderers: [{ id: "made-up:review", kind: "made-up" }] })),
  },
];

describe("install road × kind role rules (cinatra#5304)", () => {
  it("covers every kind role rule CI runs", () => {
    expect(CASES.map((c) => c.rule).sort()).toEqual(Object.values(ROLE_RULES).sort());
  });

  it("the step screen component rule is a kind role rule the install road runs (cinatra#5649)", () => {
    // red-first-expect: the rule is one of the kind role rules: expected undefined to be 'roles.step-screen-component-declared'
    expect(ROLE_RULES.stepScreenComponent, "the rule is one of the kind role rules").toBe("roles.step-screen-component-declared");
  });

  for (const c of CASES) {
    it(`refuses a made-up extension that breaks ${c.label ?? c.rule}, before any durable step`, async () => {
      const dir = c.faulty();
      const r = await install(dir, NAME);
      // red-first-expect: expected null to be an instance of Error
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

  it("next stage: an agent that declares a tool module is not refused by this gate yet (#5107)", async () => {
    const dir = madeUpPackage(base(NAME, "agent", { tools: [{ name: "made_up", module: "./tools/made-up.mjs" }] }));
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});
