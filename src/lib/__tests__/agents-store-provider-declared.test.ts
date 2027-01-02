/**
 * Regression tests for provider-declared agent discovery and skill matching:
 *
 *   - `readAgentsForSkillMatching()` must surface provider-declared
 *     agents under `<installDir>/cinatra/<slug>/` (mirrors `agent_source_list`).
 *     Without these the Matches tab shows only the few user-installed agents
 *     from `agent_templates` and hides the ~30 shipped Cinatra agents.
 *
 *   - The dropdown in `/configuration/skills?tab=matches` must
 *     exclude `level=agent` skills — agents are self-contained and their
 *     bundled skills are never assignable to a different agent. Covered by
 *     direct filter tests; the dropdown filter lives in `page.tsx` and is
 *     a one-line `level !== "agent"` guard, but we pin the contract on the
 *     reader so future refactors that surface bundled skills via the
 *     matcher's catalog read won't regress the UX.
 *
 *   - `matchAgentsToSkills()` must NOT add self-owned agent skills into the
 *     Matches projection. A `score=100`, rationale="Self-owned agent skill
 *     (level=agent)" row for every (agent, level=agent skill where
 *     skill.agentId === packageId) pair makes bundled skills look like
 *     cross-agent matches.
 *
 * DB-wins union (mandatory contract):
 *   - When the same `packageId` exists in both `agent_templates` and on
 *     disk, the DB row wins (richer metadata: humanReadableName from
 *     `agent_templates.name`, description from the saved template).
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import type { InstanceIdentity } from "@/lib/instance-identity-store";

vi.mock("server-only", () => ({}));

// Every path read through fs.readFileSync, in order (the table test below
// observes which definition file the walker really opens).
const readLog = vi.hoisted(() => [] as string[]);
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    readLog.push(String(args[0]));
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

vi.mock("@cinatra-ai/llm", () => ({
  runResolvedDeterministicLlmTask: vi.fn(),
  resolveConfiguredLlmRuntime: vi.fn(),
  parseStructuredJson: vi.fn(),
}));

const readInstalledAgentTemplatesMock = vi.fn();
vi.mock("@cinatra-ai/agents/store", () => ({
  readInstalledAgentTemplates: () => readInstalledAgentTemplatesMock(),
}));

const resolveAgentInstallDirMock = vi.fn();
vi.mock("@cinatra-ai/agents/agent-runtime-mount", () => ({
  resolveAgentRuntimeMountDir: () => resolveAgentInstallDirMock(),
  resolveDevExtensionSourceRoot: () => resolveAgentInstallDirMock(),
}));

// cinatra#538 (defect 2): the picker now enumerates the operator's OWN vendor
// segment (from the instance identity) in addition to first-party "cinatra-ai".
// Mock `readInstanceIdentity` so the picker never reaches the synchronous
// Postgres worker (which would HANG the vitest worker — the known footgun).
// Default: no identity → first-party "cinatra-ai" only. Tests override.
const readInstanceIdentityMock = vi.fn((): InstanceIdentity | null => null);
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => readInstanceIdentityMock(),
}));

// Build a complete InstanceIdentity for the mock. Only `instanceNamespace`
// matters to the picker; the other required fields are inert filler.
function makeInstanceIdentity(
  instanceNamespace: string,
  instanceDisplayName: string,
): InstanceIdentity {
  return {
    instanceNamespace,
    instanceDisplayName,
    firstPublishedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

vi.mock("@/lib/database", () => ({
  readAgentCatalogFromDatabase: vi.fn(() => ({ agents: [] })),
  readAgentSkillExclusionsFromDatabase: vi.fn(() => ({ exclusions: [], updatedAt: "" })),
  readAgentSkillMatchesFromDatabase: vi.fn(() => ({ matches: [], matchedAt: "" })),
  replaceAgentCatalogInDatabase: vi.fn(),
  replaceAgentSkillExclusionsInDatabase: vi.fn(),
  replaceAgentSkillMatchesInDatabase: vi.fn(),
  readSkillCatalogFromDatabase: vi.fn(() => ({ skills: [], skillPackages: [] })),
  replaceSkillCatalogInDatabase: vi.fn(),
}));

import { readAgentsForSkillMatching, readProviderDeclaredAgents } from "../agents-store";

const baseTemplate = {
  id: "tpl-1",
  orgId: null,
  creatorId: null,
  sourceNl: "",
  compiledPlan: [],
  inputSchema: {},
  outputSchema: null,
  approvalPolicy: {},
  taskSpec: null,
  packageVersion: null,
  currentVersionId: null,
  hitlScreens: null,
  agentDependencies: {},
  ioSpec: null,
  hitlRequired: false,
  executionProvider: "openai" as const,
  lgGraphCode: null,
  lgGraphId: null,
  sourceType: "internal" as const,
  type: "leaf" as const,
};

function makeProviderAgentDir(
  installRoot: string,
  slug: string,
  spec: {
    layout?: "new-oas" | "new-agent" | "legacy-cinatra" | "legacy-flat";
    legacyDirName?: string;
    packageName?: string | null;
    metadataPackageName?: string | null;
    description?: string | null;
    name?: string;
    siblingPackageName?: string | null;
    siblingDescription?: string | null;
    /** On-disk vendor segment for new-* layouts; defaults to first-party. */
    vendor?: string;
  },
) {
  const dirName = spec.legacyDirName ?? slug;
  const layout = spec.layout ?? "new-oas";
  const vendor = spec.vendor ?? "cinatra-ai";

  let jsonDir: string;
  let jsonFile: string;
  switch (layout) {
    case "new-oas":
      jsonDir = path.join(installRoot, vendor, dirName, "cinatra");
      jsonFile = "oas.json";
      break;
    case "new-agent":
      jsonDir = path.join(installRoot, vendor, dirName, "cinatra");
      jsonFile = "agent.json";
      break;
    case "legacy-cinatra":
      jsonDir = path.join(installRoot, dirName, "cinatra");
      jsonFile = "agent.json";
      break;
    case "legacy-flat":
      jsonDir = path.join(installRoot, dirName);
      jsonFile = "agent.json";
      break;
  }
  mkdirSync(jsonDir, { recursive: true });

  const agentContent: Record<string, unknown> = {
    name: spec.name ?? "Unnamed Agent",
    description: spec.description ?? null,
    packageName: spec.packageName ?? null,
    metadata: spec.metadataPackageName
      ? { cinatra: { packageName: spec.metadataPackageName } }
      : undefined,
  };
  writeFileSync(path.join(jsonDir, jsonFile), JSON.stringify(agentContent));

  if (spec.siblingPackageName !== undefined || spec.siblingDescription !== undefined) {
    const pkgDir =
      layout === "new-oas" || layout === "new-agent"
        ? path.join(installRoot, vendor, dirName)
        : path.join(installRoot, dirName);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({
        name: spec.siblingPackageName ?? undefined,
        description: spec.siblingDescription ?? undefined,
      }),
    );
  }
}

describe("readProviderDeclaredAgents + readAgentsForSkillMatching union", () => {
  let tmpRoot: string;

  beforeEach(() => {
    readInstalledAgentTemplatesMock.mockReset();
    resolveAgentInstallDirMock.mockReset();
    readInstanceIdentityMock.mockReset();
    readInstanceIdentityMock.mockReturnValue(null);
    tmpRoot = mkdtempSync(path.join(tmpdir(), "cinatra-provider-declared-"));
    resolveAgentInstallDirMock.mockReturnValue(tmpRoot);
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("fails, when asked to, on a vendor or a folder it cannot read", () => {
    readInstanceIdentityMock.mockImplementation(() => {
      throw new Error("identity unreadable");
    });
    const strict = { throwOnError: true, failOnUnreadable: true };
    expect(() => readProviderDeclaredAgents(strict)).toThrow("identity unreadable");
    expect(readProviderDeclaredAgents({ throwOnError: true })).toEqual([]);
    expect(readProviderDeclaredAgents()).toEqual([]);

    readInstanceIdentityMock.mockReturnValue(null);
    // A link to itself cannot be read, and it is not missing.
    symlinkSync("cinatra-ai", path.join(tmpRoot, "cinatra-ai"));
    expect(() => readProviderDeclaredAgents(strict)).toThrow("ELOOP");
    expect(readProviderDeclaredAgents({ throwOnError: true })).toEqual([]);
    expect(readProviderDeclaredAgents()).toEqual([]);
  });

  it("surfaces a new-canonical (oas.json) provider agent", () => {
    makeProviderAgentDir(tmpRoot, "letter-draft-agent", {
      layout: "new-oas",
      metadataPackageName: "@cinatra-ai/letter-draft-agent",
      name: "Email Drafting Agent",
      description: "Drafts cold-outreach emails for a list of contacts.",
    });

    const result = readProviderDeclaredAgents();
    expect(result).toHaveLength(1);
    expect(result[0].packageId).toBe("@cinatra-ai/letter-draft-agent");
    expect(result[0].humanReadableName).toBe("Email Drafting Agent");
    expect(result[0].description).toBe("Drafts cold-outreach emails for a list of contacts.");
  });

  it("cinatra#538: discovers an agent under a NON-cinatra-ai operator vendor dir", () => {
    // Post-#537, a user agent authored on this instance is written under the
    // operator's OWN vendor segment (instanceNamespace), e.g.
    // `<installRoot>/marcushorndt-local/<slug>/cinatra/oas.json`. Before the
    // fix the picker only scanned `cinatra-ai`, so this agent never appeared
    // in `/agents`.
    readInstanceIdentityMock.mockReturnValue(
      makeInstanceIdentity("marcushorndt-local", "Marcus Local"),
    );
    makeProviderAgentDir(tmpRoot, "page-summarizer-agent", {
      layout: "new-oas",
      vendor: "marcushorndt-local",
      metadataPackageName: "@marcushorndt-local/page-summarizer-agent",
      name: "Page Summarizer Agent",
      description: "Summarizes a web page.",
    });

    const result = readProviderDeclaredAgents();
    expect(result).toHaveLength(1);
    expect(result[0].packageId).toBe("@marcushorndt-local/page-summarizer-agent");
    expect(result[0].humanReadableName).toBe("Page Summarizer Agent");
  });

  it("cinatra#538: unions operator-vendor AND first-party cinatra-ai agents", () => {
    // Operator vendor dir and the first-party dir must BOTH be enumerated.
    readInstanceIdentityMock.mockReturnValue(
      makeInstanceIdentity("marcushorndt-local", "Marcus Local"),
    );
    makeProviderAgentDir(tmpRoot, "page-summarizer-agent", {
      layout: "new-oas",
      vendor: "marcushorndt-local",
      metadataPackageName: "@marcushorndt-local/page-summarizer-agent",
      name: "Page Summarizer Agent",
      description: "User agent under the operator vendor dir.",
    });
    makeProviderAgentDir(tmpRoot, "letter-draft-agent", {
      layout: "new-oas",
      vendor: "cinatra-ai",
      metadataPackageName: "@cinatra-ai/letter-draft-agent",
      name: "Email Drafting Agent",
      description: "First-party agent under cinatra-ai.",
    });

    const packageIds = readProviderDeclaredAgents()
      .map((a) => a.packageId)
      .sort();
    expect(packageIds).toEqual([
      "@cinatra-ai/letter-draft-agent",
      "@marcushorndt-local/page-summarizer-agent",
    ]);
  });

  it("cinatra#538: a SAME-slug agent under operator AND cinatra-ai both surface (no shadowing)", () => {
    // Regression for the per-vendor resolution fix: when the operator authors an
    // agent whose slug collides with a shipped first-party slug, the picker must
    // return BOTH (distinct packageIds) — the operator dir must NOT shadow/hide
    // the first-party agent (the prior "operator-first, return first hit"
    // behavior dropped the first-party one).
    readInstanceIdentityMock.mockReturnValue(
      makeInstanceIdentity("marcushorndt-local", "Marcus Local"),
    );
    makeProviderAgentDir(tmpRoot, "letter-draft-agent", {
      layout: "new-oas",
      vendor: "marcushorndt-local",
      metadataPackageName: "@marcushorndt-local/letter-draft-agent",
      name: "My Email Drafter",
      description: "Operator's same-slug agent.",
    });
    makeProviderAgentDir(tmpRoot, "letter-draft-agent", {
      layout: "new-oas",
      vendor: "cinatra-ai",
      metadataPackageName: "@cinatra-ai/letter-draft-agent",
      name: "Email Drafting Agent",
      description: "First-party same-slug agent.",
    });

    const packageIds = readProviderDeclaredAgents()
      .map((a) => a.packageId)
      .sort();
    expect(packageIds).toEqual([
      "@cinatra-ai/letter-draft-agent",
      "@marcushorndt-local/letter-draft-agent",
    ]);
  });

  it("cinatra#538: with NO instance identity, still scans first-party cinatra-ai only", () => {
    // Default null identity → first-party segment retained; no operator dir.
    readInstanceIdentityMock.mockReturnValue(null);
    makeProviderAgentDir(tmpRoot, "letter-draft-agent", {
      layout: "new-oas",
      vendor: "cinatra-ai",
      metadataPackageName: "@cinatra-ai/letter-draft-agent",
      name: "Email Drafting Agent",
      description: "First-party agent.",
    });
    // An agent under a vendor dir we should NOT scan (no identity configured).
    makeProviderAgentDir(tmpRoot, "page-summarizer-agent", {
      layout: "new-oas",
      vendor: "marcushorndt-local",
      metadataPackageName: "@marcushorndt-local/page-summarizer-agent",
      name: "Page Summarizer Agent",
      description: "Should NOT be discovered without an instance identity.",
    });

    const packageIds = readProviderDeclaredAgents().map((a) => a.packageId);
    expect(packageIds).toEqual(["@cinatra-ai/letter-draft-agent"]);
  });

  // Every agent source directory under the install root is READ (surfaced) or
  // REPORTED (a warning naming the directory, the file found and the exact place
  // the definition must be), keyed by path, with no directory name skipped
  // (cinatra#4920). One table.
  const S = "acme-agent";
  const V = "cinatra-ai";
  const OP = "acme-ops";
  type Row = {
    name: string;
    files: string[];
    read: string[];
    reported?: Array<{ dir: string; found: string[]; at: string; also?: string }>;
    /** directory -> the directory a by-slug read selects instead (report line only) */
    shadowed?: Record<string, string>;
  };
  const ROWS: Row[] = [
    { name: "scoped canonical", files: [`${V}/${S}/cinatra/oas.json`], read: [`${V}/${S}`] },
    { name: "scoped old-only, cinatra/agent.json", files: [`${V}/${S}/cinatra/agent.json`], read: [], reported: [{ dir: `${V}/${S}`, found: ["cinatra/agent.json"], at: `${V}/${S}/cinatra/oas.json` }] },
    { name: "scoped old-only, root agent.json", files: [`${V}/${S}/agent.json`], read: [], reported: [{ dir: `${V}/${S}`, found: ["agent.json"], at: `${V}/${S}/cinatra/oas.json` }] },
    { name: "scoped old-only, both old forms", files: [`${V}/${S}/cinatra/agent.json`, `${V}/${S}/agent.json`], read: [], reported: [{ dir: `${V}/${S}`, found: ["cinatra/agent.json", "agent.json"], at: `${V}/${S}/cinatra/oas.json` }] },
    { name: "scoped both", files: [`${V}/${S}/cinatra/oas.json`, `${V}/${S}/cinatra/agent.json`, `${V}/${S}/agent.json`], read: [`${V}/${S}`] },
    { name: "flat canonical", files: [`${S}/cinatra/oas.json`], read: [], reported: [{ dir: `${S}`, found: ["cinatra/oas.json"], at: `${OP}/${S}/cinatra/oas.json` }] },
    { name: "flat old-only, cinatra/agent.json", files: [`${S}/cinatra/agent.json`], read: [], reported: [{ dir: `${S}`, found: ["cinatra/agent.json"], at: `${OP}/${S}/cinatra/oas.json` }] },
    { name: "flat old-only, root agent.json", files: [`${S}/agent.json`], read: [], reported: [{ dir: `${S}`, found: ["agent.json"], at: `${OP}/${S}/cinatra/oas.json` }] },
    { name: "flat both", files: [`${S}/cinatra/oas.json`, `${S}/cinatra/agent.json`, `${S}/agent.json`], read: [], reported: [{ dir: `${S}`, found: ["cinatra/oas.json", "cinatra/agent.json", "agent.json"], at: `${OP}/${S}/cinatra/oas.json` }] },
    { name: "slug cinatra, scoped", files: [`${V}/cinatra/cinatra/oas.json`], read: [`${V}/cinatra`] },
    { name: "a vendor directory that holds its own definition", files: [`${V}/agent.json`, `${V}/${S}/cinatra/oas.json`], read: [`${V}/${S}`], reported: [{ dir: `${V}`, found: ["agent.json"], at: `${OP}/${V}/cinatra/oas.json` }] },
    { name: "operator canonical + first-party canonical", files: [`${OP}/${S}/cinatra/oas.json`, `${V}/${S}/cinatra/oas.json`], read: [`${OP}/${S}`, `${V}/${S}`], shadowed: { [`${V}/${S}`]: `${OP}/${S}` } },
    { name: "operator old + first-party canonical", files: [`${OP}/${S}/cinatra/agent.json`, `${V}/${S}/cinatra/oas.json`], read: [`${V}/${S}`], reported: [{ dir: `${OP}/${S}`, found: ["cinatra/agent.json"], at: `${OP}/${S}/cinatra/oas.json` }], shadowed: { [`${V}/${S}`]: `${OP}/${S}` } },
    { name: "operator canonical + first-party old", files: [`${OP}/${S}/cinatra/oas.json`, `${V}/${S}/cinatra/agent.json`], read: [`${OP}/${S}`], reported: [{ dir: `${V}/${S}`, found: ["cinatra/agent.json"], at: `${V}/${S}/cinatra/oas.json` }], shadowed: { [`${V}/${S}`]: `${OP}/${S}` } },
    { name: "flat + scoped, same slug", files: [`${V}/${S}/cinatra/oas.json`, `${S}/agent.json`], read: [`${V}/${S}`], reported: [{ dir: `${S}`, found: ["agent.json"], at: `${OP}/${S}/cinatra/oas.json` }], shadowed: { [`${S}`]: `${V}/${S}` } },
    { name: "operator, first-party and flat directories with one slug", files: [`${OP}/${S}/cinatra/oas.json`, `${V}/${S}/cinatra/oas.json`, `${S}/cinatra/oas.json`], read: [`${OP}/${S}`, `${V}/${S}`], reported: [{ dir: `${S}`, found: ["cinatra/oas.json"], at: `${OP}/${S}/cinatra/oas.json`, also: "already holds a definition" }], shadowed: { [`${V}/${S}`]: `${OP}/${S}`, [`${S}`]: `${OP}/${S}` } },
    { name: "a flat directory keeps its own name (no slug map)", files: [`drupal-content-editor/cinatra/agent.json`], read: [], reported: [{ dir: `drupal-content-editor`, found: ["cinatra/agent.json"], at: `${OP}/drupal-content-editor/cinatra/oas.json` }] },
    { name: "a vendor directory the readers do not walk", files: [`other-vendor/${S}/cinatra/oas.json`], read: [] },
  ];

  for (const row of ROWS) {
    it(`table: ${row.name}`, () => {
      readInstanceIdentityMock.mockReturnValue(makeInstanceIdentity(OP, "Ops"));
      const rel = (p: string) => path.relative(process.cwd(), path.join(tmpRoot, p));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      for (const f of row.files) {
        mkdirSync(path.dirname(path.join(tmpRoot, f)), { recursive: true });
        const isOas = f.endsWith("cinatra/oas.json");
        writeFileSync(
          path.join(tmpRoot, f),
          JSON.stringify(isOas ? { name: f, metadata: { cinatra: { packageName: `@example-org/${path.dirname(path.dirname(f)).replace(/\//g, "--")}` } } } : { name: "OLD FILE MUST NOT BE READ" }),
        );
      }
      readLog.length = 0;

      const packageIds = readProviderDeclaredAgents().map((a) => a.packageId).sort();
      expect(packageIds).toEqual(row.read.map((d) => `@example-org/${d.replace(/\//g, "--")}`).sort());
      for (const d of row.read) expect(readLog).toContain(path.join(tmpRoot, d, "cinatra", "oas.json"));
      expect(readLog.filter((p) => /[\\/]agent\.json$/.test(p))).toEqual([]);

      const warnings = warn.mock.calls.map((c) => String(c[0]));
      const reported = row.reported ?? [];
      const shadowed = row.shadowed ?? {};
      const shadowedRead = row.read.filter((d) => shadowed[d]);
      expect(warnings.filter((w) => w.startsWith("[agents] "))).toHaveLength(reported.length + shadowedRead.length);
      for (const r of reported) {
        const warning = warnings.find((w) => w.startsWith(`[agents] ${rel(r.dir)} is an agent in the old layout`));
        expect(warning).toBeDefined();
        for (const text of [...r.found, rel(r.at), ...(r.also ? [r.also] : [])]) expect(warning).toContain(text);
        if (shadowed[r.dir]) expect(warning).toContain(`is also shadowed: a read of slug`);
      }
      // A READ directory a by-slug read does not select is still surfaced (above) and has its line.
      for (const d of shadowedRead) {
        expect(warnings.find((w) => w.startsWith(`[agents] ${rel(d)} is shadowed: a read of slug`))).toContain(rel(shadowed[d]));
      }
      warn.mockRestore();
    });
  }

  it("falls back to sibling package.json for packageName + description", () => {
    makeProviderAgentDir(tmpRoot, "fallback-agent", {
      layout: "new-oas",
      packageName: null,
      metadataPackageName: null,
      description: null,
      name: "Fallback Agent",
      siblingPackageName: "@cinatra/fallback-agent",
      siblingDescription: "Fallback description from package.json",
    });

    const [agent] = readProviderDeclaredAgents();
    expect(agent.packageId).toBe("@cinatra/fallback-agent");
    expect(agent.description).toBe("Fallback description from package.json");
  });

  it("drops agents with no resolvable packageName (cannot be keyed in skill_matches)", () => {
    makeProviderAgentDir(tmpRoot, "no-package-name", {
      layout: "new-oas",
      packageName: null,
      metadataPackageName: null,
      description: "Display name only",
      name: "No-Package Agent",
    });

    expect(readProviderDeclaredAgents()).toHaveLength(0);
  });

  it("union of DB-installed + provider-declared agents", async () => {
    readInstalledAgentTemplatesMock.mockResolvedValue([
      {
        ...baseTemplate,
        id: "tpl-installed",
        name: "Installed Web Scrape",
        description: "From agent_templates",
        packageName: "@example/page-scrape-agent",
        status: "active",
      },
    ]);
    makeProviderAgentDir(tmpRoot, "letter-draft-agent", {
      layout: "new-oas",
      metadataPackageName: "@example/letter-draft-agent",
      name: "Email Drafting Agent",
      description: "Provider-only — not in agent_templates.",
    });

    const result = await readAgentsForSkillMatching();
    const ids = result.map((r) => r.packageId).sort();
    expect(ids).toEqual([
      "@example/letter-draft-agent",
      "@example/page-scrape-agent",
    ]);
  });

  it("DB row wins when packageId collides", async () => {
    readInstalledAgentTemplatesMock.mockResolvedValue([
      {
        ...baseTemplate,
        id: "tpl-shared",
        name: "DB-rich Web Scrape",
        description: "DB description should win",
        packageName: "@example/page-scrape-agent",
        status: "active",
      },
    ]);
    makeProviderAgentDir(tmpRoot, "page-scrape-agent", {
      layout: "new-oas",
      metadataPackageName: "@example/page-scrape-agent",
      name: "Filesystem Web Scrape",
      description: "Filesystem description should LOSE",
    });

    const result = await readAgentsForSkillMatching();
    expect(result).toHaveLength(1);
    expect(result[0].humanReadableName).toBe("DB-rich Web Scrape");
    expect(result[0].description).toBe("DB description should win");
  });

  it("throwOnError propagates filesystem readdir failures", () => {
    resolveAgentInstallDirMock.mockImplementation(() => {
      throw new Error("install dir resolution failed");
    });

    expect(() => readProviderDeclaredAgents({ throwOnError: true })).toThrow(
      /install dir resolution failed/,
    );
    // Default behavior swallows the error and returns [].
    expect(readProviderDeclaredAgents()).toEqual([]);
  });

  it("throwOnError does not fail on a vendor directory that does not exist (only an unreadable one does)", () => {
    // The operator's vendor directory is absent: it is skipped, as it always
    // was, and the first-party agent is still surfaced.
    readInstanceIdentityMock.mockReturnValue(makeInstanceIdentity("marcushorndt-local", "Marcus Local"));
    makeProviderAgentDir(tmpRoot, "sample-agent", {
      layout: "new-oas",
      metadataPackageName: "@example-org/sample-agent",
      name: "Sample Agent",
      description: "A sample agent.",
    });
    expect(() => readProviderDeclaredAgents({ throwOnError: true })).not.toThrow();
    expect(readProviderDeclaredAgents({ throwOnError: true })).toHaveLength(1);
  });

  it("throwOnError propagates a malformed sibling package.json when it's the only packageName source", () => {
    // Provider agent without packageName in agent.json — depends on sibling
    // package.json fallback. If that sibling file exists but is malformed,
    // we must NOT silently drop the agent under throwOnError:true (matcher
    // write path); we must propagate so the projection doesn't get a
    // misleading snapshot. A missing sibling (ENOENT) is fine — that's a
    // legitimate "no fallback available" path.
    const slugDir = path.join(tmpRoot, "cinatra-ai", "needs-sibling", "cinatra");
    mkdirSync(slugDir, { recursive: true });
    writeFileSync(
      path.join(slugDir, "oas.json"),
      JSON.stringify({ name: "Needs Sibling", description: "ok" }),
    );
    // Malformed sibling package.json.
    writeFileSync(
      path.join(tmpRoot, "cinatra-ai", "needs-sibling", "package.json"),
      "{ broken json",
    );

    expect(() => readProviderDeclaredAgents({ throwOnError: true })).toThrow(
      /failed to read sibling package\.json/,
    );

    // Default behavior: log + skip (the agent is silently dropped because
    // we couldn't resolve packageName).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(readProviderDeclaredAgents()).toEqual([]);
    warn.mockRestore();
  });

  it("throwOnError propagates a malformed per-agent oas.json (so the matcher write path fails closed)", () => {
    const slugDir = path.join(tmpRoot, "cinatra-ai", "broken-agent", "cinatra");
    mkdirSync(slugDir, { recursive: true });
    writeFileSync(path.join(slugDir, "oas.json"), "{ this is not valid json");

    // Default permissive behavior: log + skip, don't blow up.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(readProviderDeclaredAgents()).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    // throwOnError must surface the parse failure to the matcher write path
    // (`matchAgentsToSkills`, fail-closed) so a transient corruption cannot
    // yield a partial / misleading canonical projection to callers.
    expect(() => readProviderDeclaredAgents({ throwOnError: true })).toThrow(
      /failed to parse OAS source at .*broken-agent/,
    );
  });
});

// Re-declare afterEach to satisfy the linter when vitest globals aren't enabled.
// This block is harmless when vitest globals are on.
import { afterEach } from "vitest";

import { readFileSync } from "fs";

describe("skill matching source contracts", () => {
  it("page.tsx dropdown filters out level=agent skills", () => {
    const source = readFileSync(
      path.join(process.cwd(), "src/app/configuration/skills/page.tsx"),
      "utf8",
    );
    // The filter must drop level=agent BEFORE the assignment check so the
    // dropdown never lists bundled skills from a different agent.
    expect(source).toMatch(/\.filter\(\(skill\) => skill\.level !== "agent"/);
  });

  it("matchAgentsToSkills does not push self-owned agent skills into the projection", () => {
    const source = readFileSync(
      path.join(process.cwd(), "src/lib/agents-store.ts"),
      "utf8",
    );
    // Rows with this rationale string make bundled skills look like
    // cross-agent matches. Any reappearance would re-introduce the bug.
    expect(source).not.toContain('rationale: "Self-owned agent skill (level=agent)"');
    // The source comment must explicitly document the invariant so future
    // edits don't reintroduce self-owned agent skills into the projection.
    expect(source).toContain("The self-owned agent-skill projection is intentionally absent here.");
  });
});
