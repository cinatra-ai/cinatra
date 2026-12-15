// cinatra#5304 — the install road runs the kind role rules CI runs
// (scripts/extensions/lib/conformance-rules.mjs `checkKindRoles`) on the
// package it is about to install. For each rule: a made-up extension that
// breaks it is refused before any durable step, with the rule's own message,
// and the same extension without the fault installs. cinatra#3828 adds the agent
// role rules, judged by the effective kind.

import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  installExtensionFromRegistry,
  makeTestInstallPipelineDeps,
  type InstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import { UntrustedInstallRefusedError } from "@/lib/extension-trust";
import { sriForBytes } from "@/lib/extension-package-store-core";
import { AGENT_ROLE_RULES, ROLE_RULES } from "../../../scripts/extensions/lib/conformance-rules.mjs";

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

async function install(storeDir: string, name: string, more: { expectedKind?: string; orgId?: string | null; deps?: Partial<InstallPipelineDeps> } = {}) {
  const calls = { begun: 0, gced: [] as string[] };
  const deps: InstallPipelineDeps = {
    ...makeTestInstallPipelineDeps(),
    resolveIntegrity: async () => ({ integrity: INTEGRITY, registryUrl: REGISTRY }),
    materialize: async () => ({ storeDir, digest: "dgst", integrity: INTEGRITY, contentHash: "ch", reused: false }),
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
    await installExtensionFromRegistry(
      { packageName: name, version: "1.0.0", orgId: more.orgId ?? null, ...(more.expectedKind ? { expectedKind: more.expectedKind as never } : {}) },
      deps,
    );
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
  { what: "a tool module", rule: AGENT_ROLE_RULES.hostRunCode, cinatra: { tools: [{ name: "made_up", module: "./tools/made-up.mjs" }] } },
  { what: "a server entry", rule: AGENT_ROLE_RULES.hostRunCode, cinatra: { serverEntry: "./register" } },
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
    const dir = madeUpPackage(base(NAME, "connector", { serverEntry: "./register", tools: [{ name: "made_up", module: "./tools/made-up.mjs" }], migrationsDir: "./migrations" }));
    const r = await install(dir, NAME);
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });
});

// cinatra#3828: the rules judge the kind the product treats the package as, and a refusal deletes nothing.
describe("install road × the effective kind and the kept store directory (cinatra#3828)", () => {
  const MIGRATIONS = { migrationsDir: "./migrations" };

  it("an agent whose manifest names no kind, installed as an agent, is judged as an agent and refused", async () => {
    const dir = madeUpPackage({ name: NAME, version: "1.0.0", cinatra: { ...MIGRATIONS } });
    const r = await install(dir, NAME, { expectedKind: "agent" });
    expect(r.error).toBeInstanceOf(Error);
    expect((r.error as Error).message).toContain(`[${AGENT_ROLE_RULES.migrationsDir}]`);
    expect(r.begun).toBe(0);
  });

  it("the same manifest installed as a connector installs: the kind is the install's", async () => {
    const r = await install(madeUpPackage({ name: NAME, version: "1.0.0", cinatra: { ...MIGRATIONS } }), NAME, { expectedKind: "connector" });
    expect(r.error).toBeNull();
    expect(r.begun).toBe(1);
  });

  it("a package whose kind cannot be told is refused: no kind anywhere, or a manifest kind that contradicts the install's", async () => {
    const none = await install(madeUpPackage({ name: NAME, version: "1.0.0", cinatra: {} }), NAME);
    expect((none.error as Error)?.message).toContain("[roles.effective-kind]");
    expect(none.begun).toBe(0);
    const both = await install(madeUpPackage(base(NAME, "skill")), NAME, { expectedKind: "agent" });
    expect((both.error as Error)?.message).toContain("[roles.effective-kind]");
    expect(both.begun).toBe(0);
  });

  const placed = (reused: boolean | undefined, storeDir: string) => ({
    materialize: async () => ({ storeDir, digest: "dgst", integrity: INTEGRITY, contentHash: "ch", ...(reused === undefined ? {} : { reused }) }),
  });

  it("two organizations: a refusal for one leaves the reused store directory the other's live install uses", async () => {
    const dir = madeUpPackage(base(NAME, "agent", MIGRATIONS));
    // Organization B has this digest live, so the store reuses its directory; A's journal holds nothing.
    const readInstallOp: InstallPipelineDeps["readInstallOp"] = async (_pkg, orgId) =>
      (orgId === "org-b" ? { installOpId: "op-b", phase: "finalized", digest: "dgst" } : null) as never;
    const r = await install(dir, NAME, { orgId: "org-a", deps: { readInstallOp, ...placed(true, dir) } });
    expect(r.error).toBeInstanceOf(Error);
    expect(r.gced, "nothing is deleted").toEqual([]);
    expect(existsSync(join(dir, "package.json")), "organization B's payload is still there").toBe(true);
  });

  it("a directory this attempt placed is deleted on refusal; one whose origin was not reported is kept", async () => {
    const fresh = madeUpPackage(base(NAME, "agent", MIGRATIONS));
    expect((await install(fresh, NAME, { deps: placed(false, fresh) })).gced).toEqual([fresh]);
    const unknown = madeUpPackage(base(NAME, "agent", MIGRATIONS));
    expect((await install(unknown, NAME, { deps: placed(undefined, unknown) })).gced).toEqual([]);
  });

  it("every other refusal keeps its behaviour for a placed directory and keeps a reused one: the untrusted refusal reports what it removed", async () => {
    const untrusted = { trustedActivationHosts: () => [], allowMarketplaceBootstrapTrust: () => false };
    const fresh = madeUpPackage(base(NAME, "connector"));
    const a = await install(fresh, NAME, { deps: { ...untrusted, ...placed(false, fresh) } });
    expect(a.error).toBeInstanceOf(UntrustedInstallRefusedError);
    expect((a.error as UntrustedInstallRefusedError).bytesRemoved).toBe(true);
    expect(a.gced).toEqual([fresh]);
    const reused = madeUpPackage(base(NAME, "connector"));
    const b = await install(reused, NAME, { deps: { ...untrusted, ...placed(true, reused) } });
    expect(b.error).toBeInstanceOf(UntrustedInstallRefusedError);
    expect((b.error as UntrustedInstallRefusedError).bytesRemoved, "a kept directory is not reported as removed").toBe(false);
    expect(b.gced).toEqual([]);
  });
});
