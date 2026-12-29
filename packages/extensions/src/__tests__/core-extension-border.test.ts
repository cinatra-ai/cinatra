// THE CORE/EXTENSION BORDER: WHAT THIS SUITE CHECKS AND WHAT THE STEP CHECKS.
//
// This file lives in packages/extensions/src/__tests__/ on purpose: the
// `Canonical extension invariants` job runs the WHOLE package
// (`cd packages/extensions && pnpm test`), so a border regression fails that
// job without any workflow edit. That job is not one of the checks the
// protection of main requires.
//
// WHAT THIS SUITE CHECKS:
//   1. FIXTURES — a synthetic snippet per crossing class, proving the scanner
//      catches the class rather than one file that happens to be on main.
//   2. THE REPOSITORY — the same scanner over the real tree, proving the
//      committed ledger covers exactly the standing debt and nothing new. It
//      compares the code with the ledger of the checkout ITSELF, so it cannot
//      see a pull request that adds a crossing together with its ledger entry.
//   3. THE BASE GUARD'S LOGIC — against temporary git repositories: a ledger
//      that grew against the base branch fails, one that shrank passes, a base
//      that cannot be read fails with its reason, and a stale entry fails.
//
// WHAT THE STEP CHECKS: the step `Core/extension border — base guard` of the
// job `gates-pnpm` in .github/workflows/gates.yml runs
// scripts/ci/core-extension-border-gate.mjs with CORE_EXTENSION_BORDER_BASE set
// to the pull request's base. The gate compares the committed ledger with the
// copy on that base (a new entry, a new recorded file or a raised count fails),
// fails closed on a base it cannot read, fails on any crossing outside the
// ledger and fails on a stale entry.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { NESTING_KEYS } from "../../../agents/src/artifact-binding";
import { existsSync, readFileSync } from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

// A test that scans the product's own tree takes about 30 s on a CI runner since the vendor-name rule reads every
// pinned extension (cinatra#5357); the package's default limit is 30 s, so such a test failed by its clock, not by an
// assertion. The limit of this file is raised; a test that names its own limit keeps it.
vi.setConfig({ testTimeout: 120_000 });

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const GATE_PATH = path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-gate.mjs");
// The old config/ path is read only so this file still loads on the base tree of
// the move, where the list has not moved yet.
const NEW_BASELINE_PATH = path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-baseline.json");
const BASELINE_PATH = existsSync(NEW_BASELINE_PATH)
  ? NEW_BASELINE_PATH
  : path.join(REPO_ROOT, "config", "core-extension-border-baseline.json");

/** Vendor-named places of the road that copies skills from and to a chosen repository. That road is
 *  core's own function, so these places stay and their rows name no removing issue (cinatra#7326). */
const SKILLS_ROAD_PLACES = new Set([
  "packages/skills/src/github.ts::file github carries github",
  "packages/skills/src/github.ts::export pushSkillStoreToGitHub carries github",
  "src/app/configuration/skills/save-skills-github-pat-form.tsx::file save-skills-github-pat-form carries github",
  "src/app/configuration/skills/save-skills-github-pat-form.tsx::export SaveSkillsGitHubPatForm carries github",
  "src/app/configuration/skills/page.tsx::imports src/app/configuration/skills/save-skills-github-pat-form.tsx (file save-skills-github-pat-form carries github)",
  "src/app/configuration/skills/actions.ts::export saveGitHubPersonalAccessTokenAction carries github",
  "src/app/configuration/skills/actions.ts::export saveGitHubRepoFromSkillsAction carries github",
]);

type Finding = {
  rule: string;
  file: string;
  line: number;
  detail: string;
  message: string;
};

type GateModule = {
  unboundedHostServiceMemberFindings: (input: { repoRoot: string }) => Finding[];
  maskComments: (text: string, file?: string) => string;
  packNameTokens: (packs: Iterable<string>) => Set<string>;
  admissionCrossesBorder: (tool: string, tokens: Set<string>) => string | null;
  scanTextForCrossings: (input: {
    file: string;
    text: string;
    packs: Set<string>;
    workspacePackages: Set<string>;
  }) => Finding[];
  scanScopedToolAdmissions: (input: { file: string; text: string; packs: Set<string> }) => Finding[];
  legacyExceptionFindings: (input: { file: string; doc: unknown }) => Finding[];
  loadPackUniverse: (
    repoRoot: string,
    baselineEntries?: { rule: string; key: string }[],
  ) => { packs: Set<string>; workspacePackages: Set<string> };
  readBaseline: (baselinePath: string) => {
    entries: { rule: string; key: string; reason: string }[];
    keys: Set<string>;
    reasons: Map<string, string>;
  };
  unjustifiedBaselineEntries: (baseline: unknown) => string[];
  baselineDefects: (baseline: unknown) => string[];
  baselineGrowth: (previous: unknown, current: unknown) => string[];
  packTypeNamespaces: (packs: Set<string>, workspacePackages?: Set<string>) => Map<string, string>;
  walkProductFiles: (dir: string, acc?: string[], repoRoot?: string | null) => string[];
  GENERATED_PATHS: Set<string>;
  keyOf: (finding: Finding) => string;
  violationsOf: (findings: Finding[], keys: Set<string>) => Finding[];
  scanRepository: (input: {
    repoRoot: string;
    baselinePath?: string;
    ports?: boolean;
    declaredTypeIds?: Map<string, string[]>;
    singleFamilyKinds?: Map<string, string[]>;
    coreToolRegistrations?: { primitiveName: string; file: string; road: string; line: number }[];
  }) => {
    findings: Finding[];
    violations: Finding[];
    stale: string[];
  };
  shrinkPackShapedEntries: (
    repoRoot: string,
    previousEntries: { rule: string; key: string; reason: string; files?: Record<string, number> }[],
  ) => {
    entries: { rule: string; key: string; reason: string; files: Record<string, number> }[];
    refused: string[];
  };
  FLOOR_BASE_VAR: string;
  FLOOR_FILE: string;
  checkFloorAgainstBase: (input?: {
    repoRoot?: string;
    env?: Record<string, string | undefined>;
    headFloor?: unknown;
  }) => { status: string; ok: boolean; lines: string[]; ref?: string; growth?: string[] };
  staleVerdict: (stale: string[]) => { ok: boolean; lines: string[] };
  shrunkSetEntries: (previous: unknown[], current: unknown[]) => Map<string, { rule: string; key: string }>;
  KNOWN_RULES: Set<string>;
  RETIRED_RULES: Set<string>;
  rulesListDefects: (doc: unknown, opts?: { requireList?: boolean }) => string[];
  packStepWordRuns: (packs: Iterable<string>) => Set<string>;
  kindCrossesBorder: (kind: string, runs: Set<string>) => string | null;
  scanStepScreenKindTables: (input: {
    file: string;
    text: string;
    packs: Set<string>;
    singleFamilyKinds?: Map<string, string[]>;
  }) => {
    findings: Finding[];
    tables: number;
  };
  SINGLE_FAMILY_KIND_RULE?: string;
  singleFamilyStepKinds?: (manifests: Map<string, unknown>) => Map<string, string[]>;
};

const loadedGate = (await import(pathToFileURL(GATE_PATH).href)) as unknown as GateModule;

// ONE SCAN OF THE PRODUCT'S OWN TREE (cinatra#5516). Many tests below ask for exactly
// `scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH })`, each a full scan of about 30 s on a CI
// runner. Such a call returns the outcome of the first one; any other argument (another key, another ledger, a
// made-up tree) passes through unchanged. The scan reads no environment value of its own; the key holds the values
// that change what its `git ls-files` child sees, so a test that changes one gets a fresh scan. The shared result is
// deep-frozen (a Set or Map refuses add/set/delete/clear), so a test that mutates it fails at once instead of
// changing what the others read. A scan that throws is shared too: each such call re-throws the same error.
const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  if (value instanceof Set || value instanceof Map) {
    const refuse = () => {
      throw new TypeError("the shared real-tree scan result is read-only");
    };
    for (const m of ["add", "set", "delete", "clear"]) Object.defineProperty(value, m, { value: refuse });
    for (const v of value.values()) deepFreeze(v);
    if (value instanceof Map) for (const k of value.keys()) deepFreeze(k);
  }
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v);
  return value;
};
const SCAN_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"];
const sharedScans = new Map<string, { ok: true; value: ReturnType<GateModule["scanRepository"]> } | { ok: false; error: unknown }>();
const sharedScan: GateModule["scanRepository"] = (input) => {
  const keys = input ? Object.keys(input) : [];
  const realTree =
    keys.length === 2 && input.repoRoot === REPO_ROOT && input.baselinePath === BASELINE_PATH && keys.includes("repoRoot") && keys.includes("baselinePath");
  if (!realTree) return loadedGate.scanRepository(input);
  const key = JSON.stringify(SCAN_ENV_KEYS.map((k) => process.env[k] ?? null));
  let outcome = sharedScans.get(key);
  if (!outcome) {
    try {
      outcome = { ok: true, value: deepFreeze(loadedGate.scanRepository(input)) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    sharedScans.set(key, outcome);
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
};
const gate: GateModule = { ...loadedGate, scanRepository: sharedScan };

const PACKS = new Set(["@cinatra-ai/blog-pipeline-agent", "@cinatra-ai/screenshot-artifact"]);
const WORKSPACE = new Set(["@cinatra-ai/agents", "@cinatra-ai/extensions", "@cinatra-ai/chat"]);

function scan(file: string, text: string): Finding[] {
  return gate.scanTextForCrossings({ file, text, packs: PACKS, workspacePackages: WORKSPACE });
}

describe("core/extension border — fixture detection per crossing class", () => {
  it("catches a pack's physical table name spelled in core", () => {
    const found = scan(
      "src/lib/blog/stored-ideas-gate.ts",
      'export const IDEA_RELATION_TABLE = "ext_cinatra_ai_blog_pipeline_agent_idea_drafts";\n',
    );
    expect(found.map((f) => f.rule)).toContain("pack-table-literal");
    expect(found[0].line).toBe(1);
    expect(found[0].detail).toBe("ext_cinatra_ai_blog_pipeline_agent_idea_drafts");
  });

  it("catches a pack's type id hard-coded in core", () => {
    const found = scan(
      "packages/agents/src/synthetic-core-binding-fixture.tsx",
      'const BINDING = "@cinatra-ai/blog-pipeline-agent:idea-selection";\n',
    );
    expect(found.map((f) => f.rule)).toEqual(["pack-type-id-in-core"]);
    expect(found[0].detail).toBe("@cinatra-ai/blog-pipeline-agent:idea-selection");
  });

  it("catches a package-name branch in product code", () => {
    const found = scan(
      "src/lib/router.ts",
      'if (packageName === "@cinatra-ai/blog-pipeline-agent") { return special(); }\n',
    );
    expect(found.map((f) => f.rule)).toEqual(["pack-package-name-branch"]);
  });

  it("catches the reversed package-name branch too", () => {
    const found = scan("src/lib/router.ts", 'if ("@cinatra-ai/screenshot-artifact" !== name) {}\n');
    expect(found.map((f) => f.rule)).toEqual(["pack-package-name-branch"]);
  });

  it("catches a host-authored duplicate of a pack's declaration by its type anchor", () => {
    const found = scan(
      "src/lib/artifacts/featured-image-fields.ts",
      [
        'const TYPE = "@cinatra-ai/screenshot-artifact:picture";',
        'export const FEATURED_PLACEMENT = "featured" as const;',
      ].join("\n") + "\n",
    );
    expect(found.map((f) => f.rule)).toEqual(["pack-type-id-in-core"]);
    expect(found[0].line).toBe(1);
  });

  it("states its limit: a restated value with no pack anchor is not text-detectable", () => {
    // The gate catches a duplicated declaration through the pack type id the
    // duplicate is written against. A bare value with nothing tying it to a
    // pack ("featured") is indistinguishable from any other host constant, and
    // the contract says so rather than the gate pretending otherwise.
    expect(scan("src/lib/x.ts", 'export const PLACEMENT = "featured" as const;\n')).toEqual([]);
  });

  it("catches a package-name branch written as a switch case", () => {
    const found = scan(
      "src/lib/router.ts",
      'switch (name) { case "@cinatra-ai/blog-pipeline-agent": return a(); }\n',
    );
    expect(found.map((f) => f.rule)).toEqual(["pack-package-name-branch"]);
  });

  it("catches a pack-named admission in a lower-camel tool set too", () => {
    const found = gate.scanScopedToolAdmissions({
      file: "src/lib/x.ts",
      text: 'const runScopedTools = new Set(["objects_save", "blog_pipeline_ideas"]);\n',
      packs: PACKS,
    });
    expect(found.map((f) => f.detail)).toEqual(["blog_pipeline_ideas"]);
  });

  it("counts a repeated crossing so a second occurrence cannot ride the first entry", () => {
    const found = scan(
      "src/lib/x.ts",
      [
        'const a = "ext_cinatra_ai_blog_pipeline_agent_idea_drafts";',
        'const b = "ext_cinatra_ai_blog_pipeline_agent_idea_drafts";',
      ].join("\n") + "\n",
    );
    expect(found.map((f) => f.detail)).toEqual([
      "ext_cinatra_ai_blog_pipeline_agent_idea_drafts",
      "ext_cinatra_ai_blog_pipeline_agent_idea_drafts (occurrence 2)",
    ]);
  });

  it("catches a passthrough tool admitted under one pack's name", () => {
    const found = gate.scanScopedToolAdmissions({
      file: "src/lib/extension-scoped-tools.ts",
      text: [
        "export const EXTENSION_SCOPED_TOOLS = new Set<string>([",
        '  "extension_data",',
        '  "artifacts_list",',
        '  "artifacts_get",',
        '  "artifact_content_read",',
        '  "blog_pipeline_ideas",',
        "]);",
      ].join("\n"),
      packs: PACKS,
    });
    expect(found.map((f) => f.detail)).toEqual(["blog_pipeline_ideas"]);
    expect(found[0].rule).toBe("pack-named-passthrough");
  });

  it("leaves the four generic, scope-derived admissions alone", () => {
    const tokens = gate.packNameTokens(PACKS);
    for (const generic of ["extension_data", "artifacts_list", "artifacts_get", "artifact_content_read"]) {
      expect(gate.admissionCrossesBorder(generic, tokens)).toBeNull();
    }
  });

  it("reports every entry of the shrink-only skill legacy list", () => {
    const found = gate.legacyExceptionFindings({
      file: "config/skill-packaging-legacy-exceptions.json",
      doc: {
        exceptions: [],
        embeddedSkills: [
          "@cinatra-ai/media-transcript-agent :: skills/transcribe-media/SKILL.md",
          "@cinatra-ai/screenshot-artifact :: skills/screenshot-matcher/SKILL.md",
        ],
      },
    });
    expect(found).toHaveLength(2);
    expect(found.every((f) => f.rule === "skill-legacy-exception")).toBe(true);
    // A NEW entry is a violation because only the recorded one is baselined.
    const baselined = new Set([
      gate.keyOf(found[0]),
    ]);
    const violations = gate.violationsOf(found, baselined);
    expect(violations.map((f) => f.detail)).toEqual([
      "embeddedSkills :: @cinatra-ai/screenshot-artifact :: skills/screenshot-matcher/SKILL.md",
    ]);
  });

  it("refuses a duplicated legacy-list value instead of letting it ride the first", () => {
    const found = gate.legacyExceptionFindings({
      file: "config/skill-packaging-legacy-exceptions.json",
      doc: {
        exceptions: [],
        embeddedSkills: [
          "@cinatra-ai/media-transcript-agent :: skills/transcribe-media/SKILL.md",
          "@cinatra-ai/media-transcript-agent :: skills/transcribe-media/SKILL.md",
        ],
      },
    });
    const baselined = new Set([gate.keyOf(found[0])]);
    expect(gate.violationsOf(found, baselined)).toHaveLength(1);
  });

  it("does not flag a pack named only in a comment", () => {
    const text = [
      '// A run of "@cinatra-ai/blog-pipeline-agent:idea-selection" declares its own type.',
      "/* ext_cinatra_ai_blog_pipeline_agent_idea_drafts is the pack's own table. */",
      "export const ok = 1;",
    ].join("\n");
    expect(scan("src/lib/notes.ts", text)).toEqual([]);
  });

  it("does not flag a branch on a workspace package of this repository", () => {
    expect(scan("packages/skills/src/x.ts", 'if (packageName === "@cinatra-ai/chat") {}\n')).toEqual([]);
  });

  it("does not flag the reserved host namespace", () => {
    expect(scan("src/lib/x.ts", 'const S = "@cinatra-ai/host:wordpress-mcp";\n')).toEqual([]);
    expect(scan("src/lib/y.ts", 'if (p === "@cinatra-ai/host") {}\n')).toEqual([]);
  });

  it("masks comments without moving line numbers", () => {
    const masked = gate.maskComments("const a = 1;\n/* two\n   lines */\nconst b = 2;\n");
    expect(masked.split("\n")).toHaveLength(5);
    expect(masked).not.toContain("lines");
  });

  it("does not mistake a URL inside a string for a comment", () => {
    const found = scan(
      "src/lib/x.ts",
      'const u = "https://example.invalid/a"; const t = "@cinatra-ai/blog-pipeline-agent:idea";\n',
    );
    expect(found.map((f) => f.rule)).toEqual(["pack-type-id-in-core"]);
  });
});

describe("core/extension border — the repository itself", () => {
  const result = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });

  it("is clean against the committed baseline", () => {
    expect(result.violations.map((f) => `${f.rule} ${f.file} ${f.detail}`)).toEqual([]);
  });

  it("names and justifies every baseline entry, with no wildcard", () => {
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    expect(gate.unjustifiedBaselineEntries(doc)).toEqual([]);
    for (const entry of doc.entries) {
      expect(entry.key).not.toContain("*");
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });

  it("carries the standing debt the audit named", () => {
    const baseline = gate.readBaseline(BASELINE_PATH);
    const keys = [...baseline.keys].join("\n");
    expect(keys).toContain("src/lib/blog");
  });

  it("records the drafts review screen no longer: the screen left core (cinatra#4852)", () => {
    const screen = "packages/agents/src/email-drafts-review-renderer.tsx";
    expect(existsSync(path.join(REPO_ROOT, screen))).toBe(false);
    expect([...gate.readBaseline(BASELINE_PATH).keys].join("\n")).not.toContain(screen);
  });

  it("records the recipients review screen no longer: the screen left core (cinatra#4852)", () => {
    const screen = "packages/agents/src/campaign-recipients-review-renderer.tsx";
    expect(existsSync(path.join(REPO_ROOT, screen))).toBe(false);
    expect([...gate.readBaseline(BASELINE_PATH).keys].join("\n")).not.toContain(screen);
  });

  it("fails closed when the committed locks are not there to read", () => {
    expect(() => gate.loadPackUniverse(path.join(REPO_ROOT, "docs"))).toThrow(/pack universe/i);
  });

  it("reads the pack universe from the committed locks", () => {
    const { packs, workspacePackages } = gate.loadPackUniverse(REPO_ROOT);
    expect(packs.size).toBeGreaterThan(50);
    expect(workspacePackages.has("@cinatra-ai/extensions")).toBe(true);
    expect(packs.has("@cinatra-ai/extensions")).toBe(false);
  });

  // cinatra#5354: the scan above is the real run, so it holds the findings of
  // `pack-flow-shape-in-core`; they are exactly the recorded entries, each
  // naming the issue that removes it.
  it("pack-flow-shape-in-core: every finding is recorded with its removing issue, and nothing else is", () => {
    const RULE = "pack-flow-shape-in-core";
    const found = result.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
    expect(doc.rules).toContain(RULE);
    expect(entries.map((x) => x.key).sort()).toEqual(found);
    // Each reason names its removing issue in the ledger's own form, `cinatra#<n> removes it`, and
    // that issue is not this rule's own issue (cinatra#5354).
    const removing = entries.map((x) => [x.key, /\bcinatra#(\d+) removes it\b/.exec(x.reason)?.[1] ?? null]);
    expect(removing.filter(([, n]) => n === null || n === "5354")).toEqual([]);
  });

  // cinatra#5354: the scan above is the real run, so it holds the findings of
  // `pack-named-core-tool-table`; they are exactly the recorded entries, each
  // naming the issue that removes it in the form `cinatra#<n> removes it`
  // (another issue than cinatra#5354 itself).
  it("pack-named-core-tool-table: every finding is recorded with its removing issue, and nothing else is", () => {
    const RULE = "pack-named-core-tool-table";
    const found = result.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
    expect(doc.rules).toContain(RULE);
    expect(entries.map((x) => x.key).sort()).toEqual(found);
    // Each reason names its removing issue in the ledger's own form, `cinatra#<n> removes it`, and
    // that issue is not this rule's own issue (cinatra#5354).
    const removing = entries.map((x) => [x.key, /\bcinatra#(\d+) removes it\b/.exec(x.reason)?.[1] ?? null]);
    expect(removing.filter(([, n]) => n === null || n === "5354")).toEqual([]);
  });

  // cinatra#4866: this proves only that the places the scan finds are exactly the recorded ones.
  it("pack-named-value-in-core: every finding is recorded, and nothing else is", () => {
    const RULE = "pack-named-value-in-core";
    const found = result.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string }[];
    expect(doc.rules).toContain(RULE);
    // red-first-expect: The scan finds the recorded places
    expect(found, "The scan finds the recorded places").toEqual(entries.map((x) => x.key).sort());
  });
});

// THE CONVERGENCE ROUND. Each test below was written RED against the first
// scanner: it names one way a real crossing slipped past, or one way the
// ratchet could be widened instead of shrunk.

describe("core/extension border — evasions the scanner must not fall for", () => {
  it("names a pack in a lookup list, with no comparison operator beside it", () => {
    // `=== "@cinatra-ai/..."` was the only shape the branch rule read, so an
    // ordinary lookup table or `.includes([...])` list carried the same
    // behaviour past it.
    const found = scan(
      "src/lib/x.ts",
      'const SPECIAL = ["@cinatra-ai/blog-pipeline-agent"];\nif (SPECIAL.includes(pkg)) special();\n',
    );
    expect(found.map((f) => f.rule)).toEqual(["pack-package-name-branch"]);
    expect(found[0].detail).toBe("@cinatra-ai/blog-pipeline-agent");
  });

  it("names a pack used as a computed object key", () => {
    const found = scan("src/lib/x.ts", 'const forms = { ["@cinatra-ai/blog-pipeline-agent"]: ["title"] };\n');
    expect(found.map((f) => f.rule)).toEqual(["pack-package-name-branch"]);
  });

  it("reports a pack name only once, not once per matching rule shape", () => {
    const found = scan("src/lib/x.ts", 'if (pkg === "@cinatra-ai/blog-pipeline-agent") go();\n');
    expect(found.filter((f) => f.rule === "pack-package-name-branch")).toHaveLength(1);
  });

  it("catches a type id declared under the pack's bare stem, not its package name", () => {
    // `@cinatra-ai/email-artifacts` declares `@cinatra-ai/email:*`. Reading only
    // the package spelling made every restatement of those types invisible.
    const packs = new Set(["@cinatra-ai/email-artifacts"]);
    const found = gate.scanTextForCrossings({
      file: "packages/objects/src/integration/register-types.ts",
      text: 'registerType({ type: "@cinatra-ai/email:recipient", schema });\n',
      packs,
      workspacePackages: WORKSPACE,
    });
    expect(found.map((f) => f.rule)).toEqual(["pack-type-id-in-core"]);
    expect(found[0].message).toContain("@cinatra-ai/email-artifacts");
  });

  it("does not read a host namespace as a pack merely because a pack name starts with it", () => {
    const namespaces = gate.packTypeNamespaces(
      new Set(["@cinatra-ai/chat-assistant-core-agent"]),
      new Set(["@cinatra-ai/chat-assistant-core"]),
    );
    expect(namespaces.has("@cinatra-ai/chat-assistant-core")).toBe(false);
  });

  it("catches an admission spelled through a same-file constant", () => {
    // `new Set([...GENERIC, BLOG_TOOL])` admits the tool exactly as the inline
    // literal does; only the literal form was read before.
    const found = gate.scanScopedToolAdmissions({
      file: "src/lib/extension-scoped-tools.ts",
      text:
        'const BLOG_TOOL = "blog_pipeline_ideas";\n' +
        "export const EXTENSION_SCOPED_TOOLS = new Set([...GENERIC_TOOLS, BLOG_TOOL]);\n",
      packs: PACKS,
    });
    expect(found).toHaveLength(1);
    expect(found[0].detail).toBe("blog_pipeline_ideas");
  });

  it("keeps a real crossing that sits after a regular expression holding a slash", () => {
    // Without regex-literal state the masker read the `/` inside the character
    // class as a block comment and blanked the rest of the file — losing the
    // crossing on the next line.
    const text = 'const delimiter = /[/*]/;\nconst TYPE = "@cinatra-ai/blog-pipeline-agent:idea";\n';
    expect(gate.maskComments(text)).toContain("@cinatra-ai/blog-pipeline-agent:idea");
    const found = scan("src/lib/x.ts", text);
    expect(found.map((f) => f.rule)).toEqual(["pack-type-id-in-core"]);
    expect(found[0].line).toBe(2);
  });

  it("scans an ordinary directory that happens to be named generated", () => {
    // Only the materializer's own map directory is crossing (2). Skipping every
    // directory of that name anywhere gave a crossing a place to hide.
    expect(gate.GENERATED_PATHS.has("src/lib/generated")).toBe(true);
    expect(gate.GENERATED_PATHS.has("packages/objects/src/generated")).toBe(false);
  });
});

// cinatra#5399: the text reading of `pack-type-id-in-core` compares the WHOLE value of a parsed string
// token with the canonical type id grammar under a lock-derived namespace. On the base (a raw-text search
// for a quote-bounded id) the cases marked RED fail by assertion: a finding where none belongs, or none
// where one belongs.
describe("core/extension border — the text reading of type ids reads whole parsed literals", () => {
  const ids = (file: string, text: string, packs: Set<string> = PACKS) =>
    gate
      .scanTextForCrossings({ file, text, packs, workspacePackages: WORKSPACE })
      .filter((f) => f.rule === "pack-type-id-in-core")
      .map((f) => `${f.line} ${f.detail}`);

  it("RED: an id inside a longer string literal is no finding; the same id as a whole literal is", () => {
    const packs = new Set(["@cinatra-ai/zephyr-artifacts"]);
    expect(ids("src/lib/help.ts", 'const help = \'Use type "@cinatra-ai/zephyr:card" here\';\n', packs)).toEqual([]);
    expect(ids("src/lib/help.ts", 'const type = "@cinatra-ai/zephyr:card";\n', packs)).toEqual(["1 @cinatra-ai/zephyr:card"]);
  });

  it("reads a whole-literal id in single quotes, double quotes and a backtick without a substitution", () => {
    const text = [
      "const a = '@cinatra-ai/blog-pipeline:idea';",
      'const b = "@cinatra-ai/blog-pipeline:draft";',
      "const c = `@cinatra-ai/blog-pipeline:outline`;",
    ].join("\n");
    expect(ids("src/lib/x.ts", text)).toEqual([
      "1 @cinatra-ai/blog-pipeline:idea",
      "2 @cinatra-ai/blog-pipeline:draft",
      "3 @cinatra-ai/blog-pipeline:outline",
    ]);
  });

  it("RED: reads a whole id written as JSX text", () => {
    expect(ids("src/app/panel.tsx", "export const P = () => <p>  @cinatra-ai/blog-pipeline:idea </p>;\n")).toEqual([
      "1 @cinatra-ai/blog-pipeline:idea",
    ]);
  });

  it("reads an id written as an object key and inside an `as const` array", () => {
    const text = [
      'const LABELS = { "@cinatra-ai/blog-pipeline:idea": "Idea", ["@cinatra-ai/blog-pipeline:draft"]: "Draft" };',
      'const TYPES = ["@cinatra-ai/blog-pipeline:outline", "@cinatra-ai/screenshot:picture"] as const;',
    ].join("\n");
    expect(ids("src/lib/x.ts", text)).toEqual([
      "1 @cinatra-ai/blog-pipeline:idea",
      "1 @cinatra-ai/blog-pipeline:draft",
      "2 @cinatra-ai/blog-pipeline:outline",
      "2 @cinatra-ai/screenshot:picture",
    ]);
  });

  it("RED: an id-like value with a dot or a slash in its local part is not a type id", () => {
    const text = [
      'const a = "@cinatra-ai/blog-pipeline:idea.v2";',
      "const b = '@cinatra-ai/blog-pipeline:ideas/list';",
      "const c = `@cinatra-ai/blog-pipeline:./draft`;",
    ].join("\n");
    expect(ids("src/lib/x.ts", text)).toEqual([]);
  });

  it("an id in a comment, a URL, a template with a substitution or an id-shaped text of no lock namespace is no finding", () => {
    const text = [
      '// "@cinatra-ai/blog-pipeline:idea" is named in a comment',
      '/* "@cinatra-ai/blog-pipeline:draft" */',
      'const u = "https://example.invalid/@cinatra-ai/blog-pipeline:idea";',
      "const t = `${prefix}@cinatra-ai/blog-pipeline:idea`;",
      'const o = "@cinatra-ai/unpinned:idea";',
      'const h = "@cinatra-ai/host:wordpress-mcp";',
      'const w = "@cinatra-ai/agents:run";',
    ].join("\n");
    expect(ids("src/lib/x.ts", text)).toEqual([]);
  });
});

describe("core/extension border — the ratchet only shrinks", () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    rule: "pack-shaped-core-domain",
    key: "src/lib/blog",
    reason: "standing debt recorded when the gate landed, kept file by file",
    files: { "src/lib/blog/store.ts": 1606 },
    ...over,
  });

  it("refuses a ledger that gained an entry", () => {
    const previous = { rules: [...gate.KNOWN_RULES], entries: [entry()] };
    const current = {
      entries: [
        entry(),
        { rule: "pack-table-literal", key: "src/lib/blog/new.ts::ext_cinatra_ai_x_y", reason: "a reason long enough" },
      ],
    };
    expect(gate.baselineGrowth(previous, current)).toEqual([
      "new entry: pack-table-literal::src/lib/blog/new.ts::ext_cinatra_ai_x_y",
    ]);
  });

  it("refuses a ledger that raised a recorded allowance", () => {
    const grown = gate.baselineGrowth(
      { rules: [...gate.KNOWN_RULES], entries: [entry()] },
      { entries: [entry({ files: { "src/lib/blog/store.ts": 1700 } })] },
    );
    expect(grown).toEqual(["raised allowance under pack-shaped-core-domain::src/lib/blog: src/lib/blog/store.ts 1606 -> 1700"]);
  });

  it("refuses a ledger that recorded a new file inside a module", () => {
    const grown = gate.baselineGrowth(
      { rules: [...gate.KNOWN_RULES], entries: [entry()] },
      { entries: [entry({ files: { "src/lib/blog/store.ts": 1606, "src/lib/blog/gate.ts": 40 } })] },
    );
    expect(grown).toEqual(["new file recorded under pack-shaped-core-domain::src/lib/blog: src/lib/blog/gate.ts"]);
  });

  it("accepts a ledger that only lost entries and lowered allowances", () => {
    expect(
      gate.baselineGrowth(
        { rules: [...gate.KNOWN_RULES], entries: [entry(), { rule: "pack-table-literal", key: "a::b", reason: "gone now" }] },
        { entries: [entry({ files: { "src/lib/blog/store.ts": 1200 } })] },
      ),
    ).toEqual([]);
  });
});

// cinatra#6513: an entry of a set rule records one closed set of names. A set that loses a member
// changes its key; that key is a shrink of the base entry, never a new entry. Made-up names only.
describe("core/extension border — a recorded set that loses a member is a shrink", () => {
  const RULE = "pack-short-name-set-in-core";
  const FILE = "src/app/example-registry.tsx";
  const set = (names: string, position = "switch cases", over: Record<string, unknown> = {}) => ({
    rule: RULE,
    key: `${FILE}::${names} (${position})`,
    reason: "standing debt in a fixture, a reason long enough",
    ...over,
  });
  const doc = (entries: unknown[]) => ({ rules: [...gate.KNOWN_RULES], entries });

  it("passes a set whose names are a strict subset of the base set's names, at the same file and position", () => {
    expect(gate.baselineGrowth(doc([set("alpha, bravo, delta, kilo")]), doc([set("bravo, delta, kilo")]))).toEqual([]);
  });

  it("passes the same shrink for the skill-name set rule and for a later occurrence", () => {
    const skill = (names: string) => set(names, "array literal", { rule: "pack-skill-name-set-in-core" });
    expect(gate.baselineGrowth(doc([skill("alpha, bravo, kilo")]), doc([skill("alpha, kilo")]))).toEqual([]);
    const base = doc([set("alpha, bravo, kilo"), { ...set("alpha, bravo, kilo"), key: `${FILE}::alpha, bravo, kilo (switch cases) (occurrence 2)` }]);
    expect(gate.baselineGrowth(base, doc([set("alpha, bravo, kilo"), set("alpha, kilo")]))).toEqual([]);
  });

  it("fails a set that gains a name", () => {
    expect(gate.baselineGrowth(doc([set("alpha, bravo, kilo")]), doc([set("alpha, bravo, kilo, zulu")]))).toEqual([
      `new entry: ${RULE}::${FILE}::alpha, bravo, kilo, zulu (switch cases)`,
    ]);
  });

  it("fails a set that swaps a name for another (not a subset)", () => {
    expect(gate.baselineGrowth(doc([set("alpha, bravo, kilo")]), doc([set("alpha, zulu")]))).toEqual([
      `new entry: ${RULE}::${FILE}::alpha, zulu (switch cases)`,
    ]);
  });

  it("fails a smaller set beside the base set that stays (a new set, not a shrink)", () => {
    expect(gate.baselineGrowth(doc([set("alpha, bravo, kilo")]), doc([set("alpha, bravo, kilo"), set("alpha, bravo")]))).toEqual([
      `new entry: ${RULE}::${FILE}::alpha, bravo (switch cases)`,
    ]);
  });

  it("fails one set split in two: a base entry covers one shrunk key only", () => {
    expect(gate.baselineGrowth(doc([set("alpha, bravo, kilo")]), doc([set("alpha, bravo"), set("alpha, kilo")]))).toEqual([
      `new entry: ${RULE}::${FILE}::alpha, kilo (switch cases)`,
    ]);
  });

  it("fails a subset at another position, in another file or under another rule", () => {
    const base = doc([set("alpha, bravo, kilo")]);
    expect(gate.baselineGrowth(base, doc([set("alpha, bravo", "object keys")]))).toEqual([
      `new entry: ${RULE}::${FILE}::alpha, bravo (object keys)`,
    ]);
    expect(gate.baselineGrowth(base, doc([{ ...set("alpha, bravo"), key: "src/app/other.tsx::alpha, bravo (switch cases)" }]))).toEqual([
      `new entry: ${RULE}::src/app/other.tsx::alpha, bravo (switch cases)`,
    ]);
    expect(gate.baselineGrowth(base, doc([set("alpha, bravo", "switch cases", { rule: "pack-skill-name-set-in-core" })]))).toEqual([
      "new entry: pack-skill-name-set-in-core::src/app/example-registry.tsx::alpha, bravo (switch cases)",
    ]);
  });

  it("matches one to one whatever the order of the entries", () => {
    // alpha, bravo fits both base sets and is read first; alpha, bravo, zulu fits only the one with
    // zulu, which sorts first. A first-fit pass would give that one to alpha, bravo and leave
    // alpha, bravo, zulu as growth.
    const base = doc([set("alpha, bravo, golf, zulu"), set("alpha, bravo, kilo")]);
    const head = doc([set("alpha, bravo"), set("alpha, bravo, zulu")]);
    expect(gate.baselineGrowth(base, head)).toEqual([]);
    expect(gate.shrunkSetEntries(head.entries, base.entries).size).toBe(0);
  });
});

describe("core/extension border — the ledger is validated, not merely read", () => {
  const ok = { rule: "pack-table-literal", key: "src/a.ts::ext_cinatra_ai_x", reason: "a stated reason, long enough" };

  it("refuses an unknown rule", () => {
    expect(gate.baselineDefects({ entries: [{ ...ok, rule: "made-up" }] })).toContain(
      "unknown rule: made-up::src/a.ts::ext_cinatra_ai_x",
    );
  });

  it("refuses a duplicate entry", () => {
    expect(gate.baselineDefects({ entries: [ok, ok] })).toContain(
      "duplicate entry: pack-table-literal::src/a.ts::ext_cinatra_ai_x",
    );
  });

  it("refuses a pack-shaped module with no recorded line map", () => {
    expect(
      gate.baselineDefects({ entries: [{ rule: "pack-shaped-core-domain", key: "src/lib/blog", reason: "r" }] }),
    ).toContain("no recorded line map: pack-shaped-core-domain::src/lib/blog");
  });

  it("refuses a module key broad enough to be a shape", () => {
    expect(
      gate.baselineDefects({
        entries: [{ rule: "pack-shaped-core-domain", key: "src", reason: "r", files: {} }],
      }).join("\n"),
    ).toContain("must name a path under");
  });

  it("refuses a recorded file that sits outside the module it is recorded under", () => {
    expect(
      gate.baselineDefects({
        entries: [
          { rule: "pack-shaped-core-domain", key: "src/lib/blog", reason: "r", files: { "src/lib/email/x.ts": 3 } },
        ],
      }).join("\n"),
    ).toContain("outside the module");
  });

  it("accepts the committed ledger", () => {
    expect(gate.baselineDefects(JSON.parse(readFileSync(BASELINE_PATH, "utf8")))).toEqual([]);
  });

  it("fails closed when the ledger is absent, rather than reading it as empty", () => {
    expect(() => gate.readBaseline(path.join(REPO_ROOT, "config", "no-such-ledger.json"))).toThrow(/fails closed/i);
  });
});

describe("core/extension border — the pack universe is durable", () => {
  it("keeps a pack the ledger names even after it leaves the locks", () => {
    // Acquisition membership changes. A recorded crossing may not become
    // invisible because the pack it names was unpinned.
    const { packs } = gate.loadPackUniverse(REPO_ROOT, [
      { rule: "pack-type-id-in-core", key: "src/lib/x.ts::@cinatra-ai/not-in-any-lock-agent:thing" },
    ]);
    expect(packs.has("@cinatra-ai/not-in-any-lock-agent")).toBe(true);
  });
});

// cinatra#5493: the product's own loader (loadDevExtensionPins) accepts an empty development lock
// when the required lock covers every configured extension, and the lock generator writes exactly
// that state. The border check read it as a defect. The first case fails by assertion on a tree
// without the change (the scan throws "cannot read the pack universe").
describe("core/extension border — an empty development lock is accepted, as the product's loader does", () => {
  const PACK = "@example-org/quill-ledger-agent";
  const tree = (locks: { required?: string; dev?: string }) => {
    const root = mkdtempSync(path.join(tmpdir(), "border-empty-dev-lock-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    spawnSync("git", ["init", "-q"], { cwd: root });
    if (locks.required !== undefined) put("cinatra-required-extensions.lock.json", locks.required);
    if (locks.dev !== undefined) put("cinatra-dev-extensions.lock.json", locks.dev);
    put("src/lib/plain.ts", 'export const T = "plain";\n');
    put(
      "packages/agents/src/synthetic-kind-table.ts",
      'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
    );
    const baselinePath = path.join(root, "ledger.json");
    writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
    return { root, baselinePath };
  };
  const named = JSON.stringify({ schemaVersion: 1, packages: [{ packageName: PACK, repo: "example-org/quill-ledger-agent", resolvedSha: "0".repeat(40) }] });
  const empty = JSON.stringify({ schemaVersion: 1, packages: [] });
  const scan = (t: { root: string; baselinePath: string }) =>
    gate.scanRepository({ repoRoot: t.root, baselinePath: t.baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
  const withTree = (locks: { required?: string; dev?: string }, body: (t: { root: string; baselinePath: string }) => void) => {
    const t = tree(locks);
    try {
      body(t);
    } finally {
      rmSync(t.root, { recursive: true, force: true });
    }
  };

  it("the whole scan reads a tree whose required lock names the package and whose development lock is empty", () => {
    withTree({ required: named, dev: empty }, (t) => {
      expect(() => scan(t)).not.toThrow();
      expect(scan(t).violations).toEqual([]);
    });
  });

  it("the pack universe holds the required lock's package when the development lock is empty", () => {
    withTree({ required: named, dev: empty }, (t) => {
      expect(() => gate.loadPackUniverse(t.root)).not.toThrow();
      expect(gate.loadPackUniverse(t.root).packs.has(PACK)).toBe(true);
    });
  });

  it("an empty required lock still fails, also beside a development lock that names a package", () => {
    withTree({ required: empty, dev: named }, (t) => {
      expect(() => scan(t)).toThrow(/cannot read the pack universe .*no named package in cinatra-required-extensions\.lock\.json/);
    });
  });

  it("two locks that together name no package still fail", () => {
    withTree({ required: empty, dev: empty }, (t) => {
      expect(() => scan(t)).toThrow(/cannot read the pack universe/);
    });
  });

  it("a missing development lock file still fails", () => {
    withTree({ required: named }, (t) => {
      expect(() => scan(t)).toThrow(/cannot read the pack universe \(1 of 2 committed locks/);
    });
  });

  it("a development lock whose packages is not a list still fails", () => {
    withTree({ required: named, dev: JSON.stringify({ schemaVersion: 1 }) }, (t) => {
      expect(() => scan(t)).toThrow(/no named package in cinatra-dev-extensions\.lock\.json/);
    });
  });

  it("a development lock whose list holds only rows without a package name still fails, the product's loader refuses such a row", () => {
    withTree({ required: named, dev: '{"packages":[{}]}' }, (t) => {
      expect(() => scan(t)).toThrow(/no named package in cinatra-dev-extensions\.lock\.json/);
    });
    // A package name that is not text is counted as named by the lock reading; the scan then
    // stops further on (the name is not a string), so the tree is refused either way.
    withTree({ required: named, dev: '{"packages":[{"packageName":5}]}' }, (t) => {
      expect(() => scan(t)).toThrow();
    });
  });

  it("a development lock that is not valid JSON still fails", () => {
    withTree({ required: named, dev: "{ not json" }, (t) => {
      expect(() => scan(t)).toThrow();
    });
  });

  // cinatra#5490: the product's loader (readPinLock) refuses a row whose packageName is not text,
  // also beside named rows. The lock reading skipped such a row, or counted a name that is no text
  // and stopped later with a type error; it now names the lock and the row.
  const twoRows = (second: unknown) =>
    JSON.stringify({ schemaVersion: 1, packages: [JSON.parse(named).packages[0], second] });

  it("a row without a packageName beside a named row fails with the lock and the row index", () => {
    withTree({ required: twoRows({ repo: "example-org/other" }), dev: empty }, (t) => {
      expect(() => scan(t)).toThrow(/no named package in cinatra-required-extensions\.lock\.json at packages\[1\]/);
    });
  });

  it("a row whose packageName is not text fails with the lock and the row index", () => {
    withTree({ required: named, dev: twoRows({ packageName: 5 }) }, (t) => {
      expect(() => scan(t)).toThrow(/no named package in cinatra-dev-extensions\.lock\.json at packages\[1\]/);
    });
  });

  // The rows the loader decides at its name step (readPinLock): it refuses a row that is not an
  // object and accepts any packageName that is a string, also empty, whitespace or without a scope.
  const shaped = (packageName: string) => ({ packageName, repo: "example-org/other", resolvedSha: "1".repeat(40) });

  it("a row that is not an object fails with the lock and the row index, as the loader refuses it", () => {
    for (const row of [null, 7, "@example-org/quill-ledger-agent"]) {
      withTree({ required: twoRows(row), dev: empty }, (t) => {
        expect(() => scan(t)).toThrow(/no named package in cinatra-required-extensions\.lock\.json at packages\[1\]/);
      });
    }
  });

  it("a fully shaped row with an empty packageName beside valid pins is accepted, as the loader accepts it, and is no pack", () => {
    withTree({ required: twoRows(shaped("")), dev: empty }, (t) => {
      expect(() => scan(t)).not.toThrow();
      expect(scan(t).violations).toEqual([]);
      expect([...gate.loadPackUniverse(t.root).packs]).toEqual([PACK]);
    });
  });

  it("a row whose packageName is whitespace or has no scope is accepted, as the loader accepts any string", () => {
    for (const name of ["  ", "quill-ledger-tools"]) {
      withTree({ required: twoRows(shaped(name)), dev: empty }, (t) => {
        expect(() => scan(t)).not.toThrow();
        expect(gate.loadPackUniverse(t.root).packs.has(name)).toBe(true);
      });
    }
  });
});

// cinatra#5490: a short name is also a name an extension declares for itself in its manifest
// (`cinatra.slug`, `cinatra.llmProvider.provider`, `cinatra.widgetStream.agentSlug`), not only its
// package leaf without the kind suffix. On a tree without the manifest reading the first case fails
// by assertion (no finding).
describe("core/extension border — a short name is also a name the manifest declares", () => {
  const KIND_TABLE = 'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n';
  const LEDGER = "@example-org/quill-ledger-connector";
  const RELAY = "@example-org/zephyr-relay-connector";
  const NOTES = "@example-org/notes-artifact";
  const tree = (cinatra: Record<string, Record<string, unknown>>, files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), "border-manifest-names-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    spawnSync("git", ["init", "-q"], { cwd: root });
    const lock = JSON.stringify({ packages: [LEDGER, RELAY, NOTES].map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    const blocks: Record<string, Record<string, unknown>> = {
      [NOTES]: { kind: "artifact", artifact: { objectTypes: [{ type: "@example-org/notes:note" }] } },
      ...cinatra,
    };
    for (const name of [LEDGER, RELAY, NOTES]) {
      put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, cinatra: blocks[name] ?? {} }));
    }
    put("packages/agents/src/synthetic-kind-table.ts", KIND_TABLE);
    for (const [f, text] of Object.entries(files)) put(f, text);
    const baselinePath = path.join(root, "ledger.json");
    writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
    return { root, baselinePath };
  };
  const sets = (root: string, baselinePath: string) =>
    gate
      .scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], singleFamilyKinds: new Map() })
      .violations.filter((f) => f.rule === "pack-short-name-set-in-core")
      .map((f) => `${f.file}:${f.line} ${f.detail}`);
  const CORE = {
    "src/lib/desks.ts":
      'export const DESKS = ["ledger-desk", "skylark"];\n' +
      'export type Relay = "zephyr-relay" | "mcp-hub";\n' +
      'export const PLAIN = ["ledger-desk", "plain"];\n' +
      'export const MIXED = ["ledger-desk", "zephyr-relay"];\n',
  };
  const DECLARING = {
    [LEDGER]: { widgetStream: [{ agentSlug: "ledger-desk" }] },
    [RELAY]: { slug: "mcp-hub", llmProvider: { provider: "skylark" } },
  };

  it("a closed set of names of two different packs is a finding; the names of one pack are not", () => {
    const { root, baselinePath } = tree(DECLARING, CORE);
    try {
      // Line 2 holds two names of ONE pack (its leaf and its slug): no set of extensions.
      expect(sets(root, baselinePath).sort()).toEqual([
        "src/lib/desks.ts:1 ledger-desk, skylark (array literal)",
        "src/lib/desks.ts:4 ledger-desk, zephyr-relay (array literal)",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("two names that one pack declares in its manifest are no finding", () => {
    const { root, baselinePath } = tree(
      { [LEDGER]: { widgetStream: [{ agentSlug: "ledger-desk" }] }, [RELAY]: { slug: "mcp-hub", llmProvider: { provider: "skylark" } } },
      { "src/lib/relay.ts": 'export type Relay = "mcp-hub" | "skylark";\n' },
    );
    try {
      expect(sets(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("two manifest names of two different packs are a finding", () => {
    const { root, baselinePath } = tree(DECLARING, { "src/lib/pair.ts": 'export type Pair = "mcp-hub" | "ledger-desk";\n' });
    try {
      expect(sets(root, baselinePath)).toEqual(["src/lib/pair.ts:1 ledger-desk, mcp-hub (union type)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a manifest name and the package-derived short name of another pack are a finding", () => {
    const { root, baselinePath } = tree(DECLARING, { "src/lib/mixed.ts": 'export const M = ["zephyr-relay", "ledger-desk"];\n' });
    try {
      expect(sets(root, baselinePath)).toEqual(["src/lib/mixed.ts:1 ledger-desk, zephyr-relay (array literal)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("without the manifest names the same core file is no finding", () => {
    const { root, baselinePath } = tree({ [LEDGER]: { displayName: "ledger-desk" }, [RELAY]: { displayName: "skylark" } }, CORE);
    try {
      expect(sets(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an artifact's manifest names are not read, as an artifact's leaf is not", () => {
    const { root, baselinePath } = tree(
      { [LEDGER]: { widgetStream: [{ agentSlug: "ledger-desk" }] }, [NOTES]: { kind: "artifact", slug: "skylark", artifact: { objectTypes: [{ type: "@example-org/notes:note" }] } } },
      { "src/lib/desks.ts": 'export const DESKS = ["ledger-desk", "skylark"];\n' },
    );
    try {
      expect(sets(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a pinned extension whose manifest cannot be read fails the manifest reading with a clear message", () => {
    const load = (gate as unknown as { loadManifestShortNames?: (root: string, packs: Set<string>) => Map<string, string[]> }).loadManifestShortNames;
    expect(load).toBeTypeOf("function");
    const { root } = tree(DECLARING, {});
    try {
      expect(() => load?.(root, new Set([LEDGER, "@example-org/absent-connector"]))).toThrow(
        /cannot read the manifest names of the pinned extensions .*@example-org\/absent-connector/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // cinatra#5512: `pack-skill-name-set-in-core` reads the same sets with the skill names the manifests
  // declare under `cinatra.capabilities` added. On a tree without the rule the first case fails by
  // assertion (no finding).
  const ruleFindings = (root: string, baselinePath: string) =>
    gate
      .scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], singleFamilyKinds: new Map() })
      .violations.filter((f) => f.rule === "pack-skill-name-set-in-core" || f.rule === "pack-short-name-set-in-core")
      .map((f) => `${f.rule} ${f.file}:${f.line} ${f.detail}`)
      .sort();
  const SKILLS = { [RELAY]: { kind: "connector", capabilities: { "desk.open": "brisk-desk", "note.write": "harbor-note" } } };

  it("a set of one extension's capability skill name and another pack's short name is a finding of the skill-name rule", () => {
    const { root, baselinePath } = tree(SKILLS, { "src/lib/skills.ts": 'export const S = ["brisk-desk", "quill-ledger"];\n' });
    try {
      expect(ruleFindings(root, baselinePath)).toEqual(["pack-skill-name-set-in-core src/lib/skills.ts:1 brisk-desk, quill-ledger (array literal)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a set of two capability skill names of ONE extension is no finding", () => {
    const { root, baselinePath } = tree(SKILLS, { "src/lib/skills.ts": 'export const S = ["brisk-desk", "harbor-note"];\n' });
    try {
      expect(ruleFindings(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a set the short-name rule's own names cover is a finding of that rule only", () => {
    const { root, baselinePath } = tree(SKILLS, { "src/lib/skills.ts": 'export const S = ["quill-ledger", "zephyr-relay"];\n' });
    try {
      expect(ruleFindings(root, baselinePath)).toEqual(["pack-short-name-set-in-core src/lib/skills.ts:1 quill-ledger, zephyr-relay (array literal)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a capability value that is not a non-empty string, and a capabilities list, are skipped without a crash", () => {
    const { root, baselinePath } = tree(
      { [RELAY]: { kind: "connector", capabilities: { "desk.open": 5, "desk.close": "", "note.write": "harbor-note" } }, [LEDGER]: { kind: "connector", capabilities: ["brisk-desk"] } },
      { "src/lib/skills.ts": 'export const S = ["harbor-note", "quill-ledger"];\nexport const T = ["brisk-desk", "zephyr-relay"];\n' },
    );
    try {
      expect(ruleFindings(root, baselinePath)).toEqual(["pack-skill-name-set-in-core src/lib/skills.ts:1 harbor-note, quill-ledger (array literal)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The product's resolver takes a capability from a manifest of any declared kind a caller allows
  // (`allowKinds`), an artifact included; a manifest without `cinatra.kind` is never a provider.
  const ARTIFACT_SKILL = {
    [NOTES]: { kind: "artifact", capabilities: { "note.make": "inkwell" }, artifact: { objectTypes: [{ type: "@example-org/notes:note" }] } },
  };

  it("an artifact's capability skill name beside another pack's short name is a finding of the skill-name rule", () => {
    const { root, baselinePath } = tree(ARTIFACT_SKILL, { "src/lib/skills.ts": 'export const S = ["inkwell", "quill-ledger"];\n' });
    try {
      expect(ruleFindings(root, baselinePath)).toEqual(["pack-skill-name-set-in-core src/lib/skills.ts:1 inkwell, quill-ledger (array literal)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an artifact's own short name is still no pack short name", () => {
    const { root, baselinePath } = tree(ARTIFACT_SKILL, { "src/lib/skills.ts": 'export const S = ["notes", "quill-ledger"];\n' });
    try {
      expect(ruleFindings(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The short-name rule reports no set of names that one pack owns; the skill-name rule then judges
  // the set with the capability owners added.
  it("two short names of one pack that two other packs declare as capability skill names are a finding of the skill-name rule", () => {
    const { root, baselinePath } = tree(
      {
        [LEDGER]: { kind: "connector", slug: "alpha", widgetStream: [{ agentSlug: "beta" }] },
        [RELAY]: { kind: "connector", capabilities: { "a.run": "alpha" } },
        [NOTES]: { kind: "artifact", capabilities: { "b.run": "beta" }, artifact: { objectTypes: [{ type: "@example-org/notes:note" }] } },
      },
      { "src/lib/skills.ts": 'export const S = ["alpha", "beta"];\n' },
    );
    try {
      expect(ruleFindings(root, baselinePath)).toEqual(["pack-skill-name-set-in-core src/lib/skills.ts:1 alpha, beta (array literal)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a short name and a capability skill name that one pack owns are no finding", () => {
    const { root, baselinePath } = tree(
      { [LEDGER]: { kind: "connector", slug: "alpha", capabilities: { "b.run": "beta" } } },
      { "src/lib/skills.ts": 'export const S = ["alpha", "beta"];\nexport const T = ["quill-ledger", "beta"];\n' },
    );
    try {
      expect(ruleFindings(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the capabilities of a manifest without a declared kind are not read", () => {
    const { root, baselinePath } = tree({ [RELAY]: { capabilities: { "desk.open": "brisk-desk" } } }, { "src/lib/skills.ts": 'export const S = ["brisk-desk", "quill-ledger"];\n' });
    try {
      expect(ruleFindings(root, baselinePath)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// cinatra#4531: `pack-type-id-in-core` reads the object type ids the pinned extensions DECLARE in
// their manifests, so it holds for an extension of any package name and any namespace. On a tree
// without the declared reading the first case fails by assertion (no finding, no throw).
describe("core/extension border — pack-type-id-in-core reads the declared type ids", () => {
  const KIND_TABLE = 'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n';
  const fixture = (manifests: Record<string, unknown>, files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), "border-declared-types-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    spawnSync("git", ["init", "-q"], { cwd: root });
    const lock = JSON.stringify({ packages: Object.keys(manifests).map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    for (const [name, manifest] of Object.entries(manifests)) {
      if (manifest) put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...(manifest as object) }));
    }
    put("packages/agents/src/synthetic-kind-table.ts", KIND_TABLE);
    for (const [f, text] of Object.entries(files)) put(f, text);
    const baselinePath = path.join(root, "ledger.json");
    writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
    return { root, baselinePath };
  };
  const declares = (...types: string[]) => ({ cinatra: { artifact: { objectTypes: types.map((type) => ({ type })) } } });

  it("a core string equal to a declared id is a finding under any package name and namespace, each place once", () => {
    const { root, baselinePath } = fixture(
      { "@example-org/quill-ledger-artifact": declares("@example-org/quill-ledger:invoice"), "@cinatra-ai/zephyr-artifacts": declares("@cinatra-ai/zephyr:card") },
      {
        "src/lib/route.ts":
          'export const T = "@example-org/quill-ledger:invoice";\n' +
          "export const U = `@example-org/quill-ledger:invoice`;\n" +
          '// "@example-org/quill-ledger:invoice" in a comment is not code\n' +
          'export const V = "see @example-org/quill-ledger:invoice";\n' +
          'export const W = "@cinatra-ai/zephyr:card";\n',
      },
    );
    try {
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [] });
      expect(r.violations.filter((f) => f.rule === "pack-type-id-in-core").map((f) => `${f.file}:${f.line} ${f.detail}`).sort()).toEqual([
        "src/lib/route.ts:1 @example-org/quill-ledger:invoice",
        "src/lib/route.ts:2 @example-org/quill-ledger:invoice (occurrence 2)",
        "src/lib/route.ts:5 @cinatra-ai/zephyr:card",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("JSX text equal to a declared id is a finding, also under a namespace the text reading knows", () => {
    const { root, baselinePath } = fixture(
      { "@cinatra-ai/zephyr-artifacts": declares("@cinatra-ai/zephyr:card") },
      { "src/app/panel.tsx": "export function Panel() {\n  return <p>@cinatra-ai/zephyr:card</p>;\n}\n" },
    );
    try {
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [] });
      expect(r.violations.filter((f) => f.rule === "pack-type-id-in-core").map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([
        "src/app/panel.tsx:2 @cinatra-ai/zephyr:card",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("an id under a namespace a pinned extension declares ids in is a finding, also when that id is not declared", () => {
    const { root, baselinePath } = fixture(
      {
        "@acme/charts-pack": declares("@acme/charts:bar"),
        "@cinatra-ai/widget-delivery-agent": declares("@cinatra-ai/widget:receipt"),
      },
      {
        "src/lib/charts.ts": 'export const LINE = "@acme/charts:line";\nexport const AREA = `@acme/charts:area`;\n',
        "src/app/widget.tsx": 'export const REFUND = "@cinatra-ai/widget:refund";\nexport function W() {\n  return <p>@cinatra-ai/widget:refund</p>;\n}\n',
      },
    );
    try {
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [] });
      expect(r.violations.filter((f) => f.rule === "pack-type-id-in-core").map((f) => `${f.file}:${f.line} ${f.detail}`).sort()).toEqual([
        "src/app/widget.tsx:1 @cinatra-ai/widget:refund",
        "src/app/widget.tsx:3 @cinatra-ai/widget:refund (occurrence 2)",
        "src/lib/charts.ts:1 @acme/charts:line",
        "src/lib/charts.ts:2 @acme/charts:area",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the namespace reading knows a type id by the product's canonical grammar (claims.ts)", () => {
    const { root, baselinePath } = fixture(
      {
        "@acme/charts-pack": declares("@acme/charts:bar"),
        "@acme_labs/charts_2-pack": declares("@Acme_Labs/Charts_2:bar"),
      },
      {
        "src/lib/charts.ts":
          'export const A = "@acme/charts:line_item";\n' +
          'export const B = "@acme/charts:LineItem";\n' +
          'export const C = "@acme/charts:item2";\n' +
          'export const D = "@acme/charts:line-item";\n' +
          'export const E = "@Acme_Labs/Charts_2:Other_1";\n' +
          'export const F = "@acme/charts:line.item";\n' +
          'export const G = "@acme/charts:a:b";\n' +
          'export const H = "@acme/charts:";\n' +
          'export const I = "@acme/charts:line item";\n',
      },
    );
    try {
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [] });
      expect(r.violations.filter((f) => f.rule === "pack-type-id-in-core").map((f) => `${f.file}:${f.line} ${f.detail}`).sort()).toEqual([
        "src/lib/charts.ts:1 @acme/charts:line_item",
        "src/lib/charts.ts:2 @acme/charts:LineItem",
        "src/lib/charts.ts:3 @acme/charts:item2",
        "src/lib/charts.ts:4 @acme/charts:line-item",
        "src/lib/charts.ts:5 @Acme_Labs/Charts_2:Other_1",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the gate's type id grammar is the product's canonical one, character for character", () => {
    const claims = readFileSync(path.join(REPO_ROOT, "packages", "objects", "src", "claims.ts"), "utf8");
    const product = claims.match(/export const CLAIMED_OBJECT_TYPE_ID_RE = (\/.+\/[a-z]*);/)?.[1];
    expect(product).toBeTruthy();
    const mirror = (gate as unknown as { TYPE_ID_GRAMMAR_RE?: RegExp }).TYPE_ID_GRAMMAR_RE;
    expect(String(mirror)).toBe(product);
  });

  it("an id under a namespace no extension declares is not a finding, and a declared id is reported once", () => {
    const { root, baselinePath } = fixture(
      {
        "@acme/charts-pack": declares("@acme/charts:bar"),
        "@cinatra-ai/widget-delivery-agent": declares("@cinatra-ai/widget:receipt"),
        "@cinatra-ai/zephyr-artifacts": declares("@cinatra-ai/zephyr:card"),
      },
      {
        "src/lib/route.ts":
          'export const A = "@acme/maps:pin";\n' +
          'export const B = "@cinatra-ai/nobody:thing";\n' +
          'export const C = "@acme/charts:bar";\n' +
          'export const D = "@cinatra-ai/widget:receipt";\n' +
          'export const E = "@cinatra-ai/zephyr:other";\n' +
          'export const F = "see @acme/charts:line";\n',
      },
    );
    try {
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [] });
      expect(r.violations.filter((f) => f.rule === "pack-type-id-in-core").map((f) => `${f.file}:${f.line} ${f.detail}`).sort()).toEqual([
        "src/lib/route.ts:3 @acme/charts:bar",
        "src/lib/route.ts:4 @cinatra-ai/widget:receipt",
        "src/lib/route.ts:5 @cinatra-ai/zephyr:other",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a locked package without a readable manifest fails closed", () => {
    const { root, baselinePath } = fixture(
      { "@example-org/quill-ledger-artifact": declares("@example-org/quill-ledger:invoice"), "@example-org/absent-connector": null },
      { "src/lib/route.ts": 'export const T = "plain";\n' },
    );
    try {
      expect(() => gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [] })).toThrow(
        /cannot read the declared object type ids .*@example-org\/absent-connector/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("core/extension border — the writer drops a spent entry", () => {
  const REASON = "standing debt recorded in a fixture, kept file by file";
  const exampleEntry = () => ({
    rule: "pack-shaped-core-domain",
    key: "src/lib/example-module",
    reason: REASON,
    files: { "src/lib/example-module/a.ts": 3, "src/lib/example-module/b.ts": 2 },
  });
  const otherEntry = () => ({
    rule: "pack-shaped-core-domain",
    key: "src/lib/other-module",
    reason: REASON,
    files: { "src/lib/other-module/c.ts": 4 },
  });

  // Each arm builds its own temporary tree and removes it, whatever the arm reads.
  function inTree(files: Record<string, number>, read: (dir: string) => void) {
    const dir = mkdtempSync(path.join(tmpdir(), "border-writer-"));
    try {
      for (const [rel, lines] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, Array.from({ length: lines }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
      }
      read(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("leaves out an entry whose module is gone", () => {
    inTree({ "src/lib/other-module/c.ts": 4 }, (dir) => {
      const { entries, refused } = gate.shrinkPackShapedEntries(dir, [exampleEntry(), otherEntry()]);
      expect(entries).toEqual([{ ...otherEntry(), files: { "src/lib/other-module/c.ts": 4 } }]);
      expect(refused).toEqual([]);
    });
  });

  it("leaves out a single-file entry whose file is gone", () => {
    inTree({}, (dir) => {
      const { entries } = gate.shrinkPackShapedEntries(dir, [
        {
          rule: "pack-shaped-core-domain",
          key: "src/lib/example-module/one.ts",
          reason: REASON,
          files: { "src/lib/example-module/one.ts": 5 },
        },
      ]);
      expect(entries).toEqual([]);
    });
  });

  it("keeps the files that remain when only some are gone", () => {
    inTree({ "src/lib/example-module/a.ts": 3 }, (dir) => {
      const { entries, refused } = gate.shrinkPackShapedEntries(dir, [exampleEntry()]);
      expect(entries).toEqual([{ ...exampleEntry(), files: { "src/lib/example-module/a.ts": 3 } }]);
      expect(refused).toEqual([]);
    });
  });

  it("keeps the entry of a module that lost its files but gained a new one, and refuses the growth", () => {
    inTree({ "src/lib/example-module/z.ts": 1 }, (dir) => {
      const { entries, refused } = gate.shrinkPackShapedEntries(dir, [exampleEntry()]);
      expect(entries).toEqual([{ ...exampleEntry(), files: {} }]);
      expect(refused).toEqual(["src/lib/example-module :: src/lib/example-module/z.ts is a NEW file"]);
    });
  });

  it("names an entry with an empty line map as stale", () => {
    const defects = gate.baselineDefects({
      entries: [{ rule: "pack-shaped-core-domain", key: "src/lib/example-module", reason: REASON, files: {} }],
    });
    const stale = defects.filter(
      (d) => d.includes("stale entry") && d.includes("pack-shaped-core-domain::src/lib/example-module"),
    );
    expect(stale).toHaveLength(1);
  });

  it("finds no defect in a live entry", () => {
    expect(
      gate.baselineDefects({
        entries: [
          {
            rule: "pack-shaped-core-domain",
            key: "src/lib/example-module",
            reason: REASON,
            files: { "src/lib/example-module/a.ts": 3 },
          },
        ],
      }),
    ).toEqual([]);
  });
});

// cinatra#3831: the committed ledger is compared with the copy on the base
// branch, entry by entry and count by count, so a pull request cannot admit a
// crossing by writing its entry into the ledger in the same change. The git
// fixture is the one the sibling floor gates use; every call passes its
// environment explicitly, so a CI run's own base variables never reach a case.
type FloorFixture = {
  makeFloorRepo: (input: { base: Record<string, unknown>; head: Record<string, unknown> }) => {
    root: string;
    cleanup: () => void;
  };
  PULL_REQUEST_RUN: Record<string, string>;
  UNREADABLE_BASE_RUN: Record<string, string>;
  envWithoutBase: (env?: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
};

const floorFixture: FloorFixture = (await import(
  pathToFileURL(path.join(REPO_ROOT, "scripts", "audit", "__tests__", "floor-base-fixture.mjs")).href
)) as unknown as FloorFixture;

describe("core/extension border — the floor is compared with the base branch", () => {
  // The gate's own ledger path (the old config/ path on the base tree of the move).
  const FLOOR = gate.FLOOR_FILE;
  const KEY = "src/lib/example-module.ts::@cinatra-ai/web-research-agent:finding";
  const REASON = "a crossing recorded in a fixture ledger, with its reason";
  const typeEntry = () => ({ rule: "pack-type-id-in-core", key: KEY, reason: REASON });
  const domainEntry = (lines: number) => ({
    rule: "pack-shaped-core-domain",
    key: "src/lib/example-module",
    reason: REASON,
    files: { "src/lib/example-module/a.ts": lines },
  });
  const ledger = (entries: unknown[]) => ({ rules: [...gate.KNOWN_RULES], entries });

  const fixtures: { cleanup: () => void }[] = [];
  afterEach(() => {
    while (fixtures.length) fixtures.pop()?.cleanup();
  });
  function repo(base: Record<string, unknown>, head: Record<string, unknown>): string {
    const f = floorFixture.makeFloorRepo({ base, head });
    fixtures.push(f);
    return f.root;
  }

  it("a ledger that gained an entry FAILS against the base", () => {
    const root = repo({ [FLOOR]: ledger([domainEntry(3)]) }, { [FLOOR]: ledger([domainEntry(3), typeEntry()]) });
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env: floorFixture.PULL_REQUEST_RUN });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.growth).toEqual([`new entry: pack-type-id-in-core::${KEY}`]);
  });

  it("a ledger that lost an entry and lowered a count PASSES", () => {
    const root = repo({ [FLOOR]: ledger([domainEntry(3), typeEntry()]) }, { [FLOOR]: ledger([domainEntry(2)]) });
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env: floorFixture.PULL_REQUEST_RUN });
    expect(r.ok).toBe(true);
    expect(r.status).toBe("held");
  });

  it.each([
    ["a flag-like base", { CORE_EXTENSION_BORDER_BASE: "-x" }, true, "is flag-like"],
    ["a base that does not resolve", { CORE_EXTENSION_BORDER_BASE: "example-org-no-such-ref" }, true, "did not resolve"],
    ["a base commit that holds no ledger", { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" }, false, "is not on the base"],
    ["a pull request's run with no base branch", { GITHUB_EVENT_NAME: "pull_request" }, true, "GITHUB_BASE_REF is empty"],
  ])("%s FAILS closed with its reason", (_name, env, ledgerOnBase, reason) => {
    const root = ledgerOnBase
      ? repo({ [FLOOR]: ledger([typeEntry()]) }, {})
      : repo({ "README.md": "a base commit without the ledger\n" }, { [FLOOR]: ledger([typeEntry()]) });
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toContain("cannot be compared with the base");
    expect(r.lines[0]).toContain(reason);
  });

  // The ledger moved from config/ to beside its script. A base commit that
  // predates the move holds it at the old path; it is read there, never skipped.
  const NEW_FLOOR = "scripts/ci/core-extension-border-baseline.json";
  const LEGACY_FLOOR = "config/core-extension-border-baseline.json";

  it("a base that still holds the ledger at its old path is compared there: growth FAILS", () => {
    const root = repo({ [LEGACY_FLOOR]: ledger([domainEntry(3)]) }, { [NEW_FLOOR]: ledger([domainEntry(3), typeEntry()]) });
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env: floorFixture.PULL_REQUEST_RUN });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("grew");
    expect(r.growth).toEqual([`new entry: pack-type-id-in-core::${KEY}`]);
  });

  it("a base that still holds the ledger at its old path is compared there: a shrink PASSES", () => {
    const root = repo({ [LEGACY_FLOOR]: ledger([domainEntry(3), typeEntry()]) }, { [NEW_FLOOR]: ledger([domainEntry(3)]) });
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env: floorFixture.PULL_REQUEST_RUN });
    expect(r.ok).toBe(true);
    expect(r.status).toBe("held");
    expect(r.lines.join("\n")).toContain(`${NEW_FLOOR} does not grow against`);
  });

  it("a base with the ledger at neither path still FAILS closed", () => {
    const root = repo(
      { "README.md": "a base without a ledger\n" },
      { [NEW_FLOOR]: ledger([typeEntry()]), [LEGACY_FLOOR]: ledger([typeEntry()]) },
    );
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env: floorFixture.PULL_REQUEST_RUN });
    expect(r.ok).toBe(false);
    expect(r.status).toBe("unreadable");
    expect(r.lines[0]).toContain(`${NEW_FLOOR} is not on the base`);
  });

  it("a stale entry FAILS, and no stale entry passes", () => {
    const staleKey = `pack-type-id-in-core::${KEY}`;
    const r = gate.staleVerdict([staleKey]);
    expect(r.ok).toBe(false);
    expect(r.lines[0]).toBe(
      "[core-extension-border] FAIL — 1 baseline entry is gone; run --write-baseline to shrink the ratchet:",
    );
    expect(r.lines).toContain(`  - ${staleKey}`);
    expect(gate.staleVerdict([])).toEqual({ ok: true, lines: [] });
  });

  it("a raised line count of a pack-shaped module FAILS against the base", () => {
    const root = repo({ [FLOOR]: ledger([domainEntry(3)]) }, { [FLOOR]: ledger([domainEntry(5)]) });
    const r = gate.checkFloorAgainstBase({ repoRoot: root, env: floorFixture.PULL_REQUEST_RUN });
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual([
      "raised allowance under pack-shaped-core-domain::src/lib/example-module: src/lib/example-module/a.ts 3 -> 5",
    ]);
  });

  it("the gate itself runs the guard: an unreadable base fails it with the reason", () => {
    const res = spawnSync(process.execPath, [GATE_PATH], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...floorFixture.envWithoutBase(process.env), ...floorFixture.UNREADABLE_BASE_RUN },
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("cannot be compared with the base");
    expect(res.stderr).toContain("did not resolve");
  }, 120_000);

  it("the gate itself compares the ledger with a named base", () => {
    const res = spawnSync(process.execPath, [GATE_PATH], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...floorFixture.envWithoutBase(process.env), CORE_EXTENSION_BORDER_BASE: "HEAD" },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('does not grow against the base "HEAD"');
  }, 120_000);
});

// cinatra#4852: core registers no step-screen kind named after one pack's
// step. The pack word runs come from the locks; the kind table is found by its
// shape (`const <NAME>KIND_TABLE = { ... }`), never by a file name.
describe("core/extension border — pack-step-kind-in-core", () => {
  const STEP_PACKS = new Set([
    "@cinatra-ai/acme-invoice-agent",
    "@cinatra-ai/zephyr-connector",
    "@example-org/note-artifact",
  ]);
  const TABLE_FILE = "packages/agents/src/synthetic-kind-table.ts";
  const table = (keys: string[]) =>
    [
      "const RENDERER_KIND_TABLE: Readonly<Record<",
      "  string,",
      "  { renderer: ComponentType<P>; makeCondition?: (ids: readonly string[]) => Cond }",
      ">> = {",
      ...keys.map((k) => `  "${k}": { renderer: Floor, bareAliases: ["${k}"] },`),
      "};",
      "",
    ].join("\n");
  const scanKinds = (keys: string[]) =>
    gate.scanStepScreenKindTables({ file: TABLE_FILE, text: table(keys), packs: STEP_PACKS });

  it("finds a kind that carries a pack's step words, and names the line", () => {
    const r = scanKinds(["list-picker", "acme-invoice-approval"]);
    expect(r.tables).toBe(1);
    expect(r.findings.map((f) => [f.rule, f.detail, f.line])).toEqual([
      ["pack-step-kind-in-core", "acme-invoice-approval (@cinatra-ai/acme-invoice-agent)", 6],
    ]);
    expect(r.findings[0].message).toContain("(acme-invoice)");
  });

  it("finds a kind that carries a connector's vendor word", () => {
    expect(scanKinds(["zephyr-sender"]).findings.map((f) => f.detail)).toEqual(["zephyr-sender (@cinatra-ai/zephyr-connector)"]);
  });

  it("passes a generic kind named for the screen's shape, and an artifact's type word", () => {
    expect(scanKinds(["list-picker", "form", "artifact-review", "confirmation", "note-input"]).findings).toEqual([]);
  });

  it("derives the word runs from the pack names, not from a list", () => {
    const runs = gate.packStepWordRuns(STEP_PACKS);
    expect(runs.has("acme-invoice")).toBe(true);
    expect(runs.has("zephyr")).toBe(true);
    expect(runs.has("acme")).toBe(false);
    expect(runs.has("note")).toBe(false);
    expect(gate.kindCrossesBorder("acme-invoice-review", runs)).toBe("acme-invoice");
  });

  it("does not read a kind table named only in a comment", () => {
    const text = `// const RENDERER_KIND_TABLE = { "zephyr-sender": 1 };\n`;
    expect(gate.scanStepScreenKindTables({ file: TABLE_FILE, text, packs: STEP_PACKS })).toEqual({
      findings: [],
      tables: 0,
    });
  });

  it("the real table has no pack-named kind and only the recorded kinds are unused", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const keys = ["final-list-review", "scrape-schema-review", "wayflow-setup-form"].map((k) => `packages/agents/src/register-default-renderers.ts::${k}`);
    for (const rule of ["pack-step-kind-in-core", "unused-step-kind"]) {
      const expected = rule === "unused-step-kind" ? keys : [];
      expect(doc.rules).toContain(rule);
      // Sorted on both sides: the order of the declarations in the table is not part of the check.
      expect(doc.entries.filter((e: { rule: string }) => e.rule === rule).map((e: { key: string }) => e.key).sort()).toEqual([...expected].sort());
      expect(r.findings.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort()).toEqual([...expected].sort());
      expect(r.violations.filter((f) => f.rule === rule)).toEqual([]);
    }
  });

  it("the committed ledger lists every rule it ratchets", () => {
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    expect(gate.rulesListDefects(doc, { requireList: true })).toEqual([]);
    expect(gate.rulesListDefects({ entries: [] }, { requireList: true })).toEqual([
      "the ledger has no `rules` array (the rules it ratchets)",
    ]);
  });

  const KIND_KEY = `${TABLE_FILE}::zephyr-sender (@cinatra-ai/zephyr-connector)`;
  const kindEntry = (key = KIND_KEY) => ({
    rule: "pack-step-kind-in-core",
    key,
    reason: "a standing pack-named kind recorded in a fixture ledger",
  });
  const withRules = (rules: string[], entries: unknown[]) => ({ rules, entries });
  const ALL = () => [...gate.KNOWN_RULES];
  const BEFORE = () => ALL().filter((r) => r !== "pack-step-kind-in-core");

  it("the pull request that adds the rule seeds its standing kinds once", () => {
    expect(gate.baselineGrowth(withRules(BEFORE(), []), withRules(ALL(), [kindEntry()]))).toEqual([]);
  });

  it("once the base lists the rule, a pull request adding a kind entry fails", () => {
    expect(
      gate.baselineGrowth(withRules(ALL(), [kindEntry()]), withRules(ALL(), [kindEntry(), kindEntry(`${TABLE_FILE}::acme-invoice-review`)])),
    ).toEqual([`new entry: pack-step-kind-in-core::${TABLE_FILE}::acme-invoice-review`]);
    // also after the rule's last entry left the ledger
    expect(gate.baselineGrowth(withRules(ALL(), []), withRules(ALL(), [kindEntry()]))).toEqual([
      `new entry: pack-step-kind-in-core::${KIND_KEY}`,
    ]);
  });

  it("the ledger can shrink", () => {
    expect(gate.baselineGrowth(withRules(ALL(), [kindEntry()]), withRules(ALL(), []))).toEqual([]);
  });

  it("the base guard refuses a kind entry the base ledger did not hold", () => {
    const FLOOR = "scripts/ci/core-extension-border-baseline.json";
    const f = floorFixture.makeFloorRepo({
      base: { [FLOOR]: withRules(ALL(), []) },
      head: { [FLOOR]: withRules(ALL(), [kindEntry()]) },
    });
    try {
      const r = gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      expect(r.ok).toBe(false);
      expect(r.growth).toEqual([`new entry: pack-step-kind-in-core::${KIND_KEY}`]);
    } finally {
      f.cleanup();
    }
  });

  it("a kind entry whose kind left the table is stale, and a tree with no kind table fails closed", () => {
    const root = mkdtempSync(path.join(tmpdir(), "step-kind-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = { packages: [...STEP_PACKS].map((packageName) => ({ packageName })) };
      writeFileSync(path.join(root, "cinatra-required-extensions.lock.json"), JSON.stringify(lock));
      writeFileSync(path.join(root, "cinatra-dev-extensions.lock.json"), JSON.stringify(lock));
      mkdirSync(path.join(root, "packages", "agents", "src"), { recursive: true });
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify(withRules(ALL(), [kindEntry()])));
      expect(() => gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() })).toThrow(/no step-screen kind table/);
      writeFileSync(path.join(root, TABLE_FILE), table(["list-picker", "acme-invoice-approval"]));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      expect(r.stale).toEqual([`pack-step-kind-in-core::${KIND_KEY}`]);
      expect(gate.staleVerdict(r.stale).ok).toBe(false);
      expect(r.violations.map((f) => f.detail)).toEqual(["acme-invoice-approval (@cinatra-ai/acme-invoice-agent)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// cinatra#5364: a step kind with no pack word in its name is still found when
// only one extension family uses it. The family comes from what the pinned
// extensions declare in their manifests (their bindings and the packages they
// name), never from a list of words or kinds.
describe("core/extension border — a step kind that one extension family uses", () => {
  const RULE = "single-family-step-kind-in-core";
  const bind = (kind: string, id: string) => ({ cinatra: { fieldRenderers: [{ id, kind, priority: 50 }] } });
  const derive = (manifests: Record<string, unknown>) =>
    gate.singleFamilyStepKinds?.(new Map(Object.entries(manifests))) ?? new Map<string, string[]>();

  it("finds a kind with no package word that one made-up extension uses", () => {
    const kinds = derive({
      "@example-org/quill-agent": bind("ledger-pick", "@example-org/quill-agent:pick"),
      "@example-org/maple-artifact": {},
    });
    expect([...kinds]).toEqual([["ledger-pick", ["@example-org/quill-agent"]]]);
  });

  it("finds a kind that an extension and the packs it names use together", () => {
    const kinds = derive({
      "@example-org/quill-agent": { cinatra: { uses: ["@example-org/quill-artifacts"] } },
      "@example-org/quill-artifacts": bind("ledger-pick", "@example-org/quill-agent:pick"),
    });
    expect([...kinds]).toEqual([["ledger-pick", ["@example-org/quill-agent", "@example-org/quill-artifacts"]]]);
  });

  it("passes a kind that two unrelated made-up extensions use, and a kind that none uses", () => {
    const kinds = derive({
      "@example-org/quill-agent": bind("row-choice", "@example-org/quill-agent:choose"),
      "@other-org/maple-agent": bind("row-choice", "@other-org/maple-agent:choose"),
    });
    expect([...kinds]).toEqual([]);
  });

  it("passes a kind of one shared extension that two unrelated extensions build on", () => {
    const kinds = derive({
      "@example-org/topic-agent": bind("topic-pick", "@example-org/topic-agent:pick"),
      "@example-org/quill-agent": { cinatra: { steps: [{ agent: "@example-org/topic-agent" }] } },
      "@other-org/maple-agent": { dependencies: { "@example-org/topic-agent": "1.0.0" } },
    });
    expect([...kinds]).toEqual([]);
  });

  it("finds the kind in the kind table, reports a kind the word reading finds only once, and leaves an unused kind", () => {
    const text = [
      "const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: R }>> = {",
      '  "ledger-pick": { renderer: A },',
      '  "acme-invoice-review": { renderer: B },',
      '  "note-input": { renderer: C },',
      "};",
      "",
    ].join("\n");
    const r = gate.scanStepScreenKindTables({
      file: "packages/agents/src/synthetic-kind-table.ts",
      text,
      packs: new Set(["@cinatra-ai/acme-invoice-agent"]),
      singleFamilyKinds: new Map([
        ["ledger-pick", ["@example-org/quill-agent"]],
        ["acme-invoice-review", ["@cinatra-ai/acme-invoice-agent"]],
      ]),
    });
    expect(r.findings.map((f) => [f.rule, f.detail, f.line])).toEqual([
      [RULE, "ledger-pick", 2],
      ["pack-step-kind-in-core", "acme-invoice-review (@cinatra-ai/acme-invoice-agent)", 3],
    ]);
  });

  it("seeds unused-step-kind once and refuses later additions even after the last entry leaves", () => {
    const rule = "unused-step-kind";
    const rules = [...gate.KNOWN_RULES];
    expect(rules).toContain(rule);
    const row = { rule, key: "src/steps.ts::note-input", reason: "made up" };
    const head = { rules, entries: [row] };
    expect(gate.baselineGrowth({ rules: rules.filter((r) => r !== rule), entries: [] }, head)).toEqual([]);
    const extra = { ...row, key: "src/steps.ts::other-input" };
    expect(gate.baselineGrowth(head, { rules, entries: [row, extra] })).toEqual([`new entry: ${rule}::${extra.key}`]);
    expect(gate.baselineGrowth({ rules, entries: [] }, head)).toEqual([`new entry: ${rule}::${row.key}`]);
  });

  it("reads pinned manifests, refusing an unused kind and accepting a shared kind", () => {
    const root = mkdtempSync(path.join(tmpdir(), "single-family-kind-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const manifests: Record<string, unknown> = {
        "@example-org/quill-agent": bind("ledger-pick", "@example-org/quill-agent:pick"),
        "@example-org/maple-agent": bind("row-choice", "@example-org/maple-agent:choose"),
        "@other-org/fern-agent": bind("row-choice", "@other-org/fern-agent:choose"),
      };
      const lock = (...names: string[]) => JSON.stringify({ packages: names.map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock("@example-org/quill-agent"));
      put("cinatra-dev-extensions.lock.json", lock("@example-org/maple-agent", "@other-org/fern-agent"));
      for (const [name, m] of Object.entries(manifests)) {
        put(`extensions/${name.replace(/^@/, "")}/package.json`, JSON.stringify({ name, ...(m as object) }));
      }
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: R }>> = {\n  "ledger-pick": { renderer: A },\n  "row-choice": { renderer: B },\n  "note-input": { renderer: C },\n};\n',
      );
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map() });
      expect(r.violations.filter((f) => f.rule === "unused-step-kind").map((f) => [f.file, f.line, f.detail])).toEqual([
        ["packages/agents/src/synthetic-kind-table.ts", 4, "note-input"],
      ]);
      expect(r.violations.filter((f) => f.detail === "row-choice")).toEqual([]);
      expect(r.violations.filter((f) => f.rule === RULE).map((f) => [f.detail, f.message.includes("(@example-org/quill-agent)")])).toEqual([["ledger-pick", true]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // The users of a kind are data of its entry, never part of its key: one user
  // leaving the kind (unpinned, or no longer binding it) while another still
  // binds it is a normal shrink that lands with no new key and no stale entry.
  describe("the users of a recorded kind may shrink", () => {
    const A = "@example-org/quill-agent";
    const B = "@example-org/quill-artifacts";
    const TABLE = "packages/agents/src/synthetic-kind-table.ts";
    const run = (kinds: [string, string[]][], entries: unknown[]) => {
      const root = mkdtempSync(path.join(tmpdir(), "single-family-shrink-"));
      try {
        spawnSync("git", ["init", "-q"], { cwd: root });
        const lock = JSON.stringify({ packages: [A, B].map((packageName) => ({ packageName })) });
        writeFileSync(path.join(root, "cinatra-required-extensions.lock.json"), lock);
        writeFileSync(path.join(root, "cinatra-dev-extensions.lock.json"), lock);
        mkdirSync(path.join(root, "packages", "agents", "src"), { recursive: true });
        writeFileSync(
          path.join(root, TABLE),
          'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: R }>> = {\n  "ledger-pick": { renderer: A },\n  "row-choice": { renderer: B },\n};\n',
        );
        const baselinePath = path.join(root, "ledger.json");
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
        return gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(kinds) });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const ledgerOf = (findings: Finding[]) =>
      findings.filter((f) => f.rule === RULE).map((f) => ({ rule: f.rule, key: `${f.file}::${f.detail}`, reason: "fixture" }));
    const seeded = () => ledgerOf(run([["ledger-pick", [A, B]]], []).findings);

    it("baseline `kind (A, B)`, A leaves and B stays: no new key, no stale entry", () => {
      const before = seeded();
      expect(before).toHaveLength(1);
      const r = run([["ledger-pick", [B]]], before);
      expect(r.violations.filter((f) => f.rule === RULE)).toEqual([]);
      expect(r.stale).toEqual([]);
      const after = ledgerOf(r.findings);
      const doc = (entries: unknown[]) => ({ rules: [...gate.KNOWN_RULES], entries });
      expect(gate.baselineGrowth(doc(before), doc(after))).toEqual([]);
      expect(after).toEqual(before);
    });

    it("A and B both leave: the entry is stale", () => {
      const before = seeded();
      const r = run([], before);
      expect(r.stale).toEqual(before.map((e) => `${RULE}::${e.key}`));
      expect(gate.staleVerdict(r.stale).ok).toBe(false);
    });

    it("a new single-family kind is refused as before", () => {
      const before = seeded();
      const r = run([["ledger-pick", [B]], ["row-choice", [A]]], before);
      expect(r.violations.filter((f) => f.rule === RULE).map((f) => [f.file, f.detail])).toEqual([[TABLE, "row-choice"]]);
      expect(r.stale).toEqual([]);
    });
  });

  it("the product's own tree gives exactly the recorded entries of the rule", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const recorded = doc.entries.filter((e: { rule: string }) => e.rule === RULE).map((e: { key: string }) => e.key).sort();
    expect(found).toEqual(recorded);
    // The record can be empty. The rule still reads the product's own kind table:
    // told that one made-up extension uses a kind of it, it reports that entry.
    const probe = gate.scanRepository({
      repoRoot: REPO_ROOT,
      baselinePath: BASELINE_PATH,
      singleFamilyKinds: new Map([["context-selector", ["@example-org/quill-agent"]]]),
    });
    expect(probe.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`)).toEqual([
      "packages/agents/src/register-default-renderers.ts::context-selector",
    ]);
  });
});

// A kind table is read whole or the check fails (fail closed): an entry whose
// key the scanner cannot resolve to a literal name is itself a finding, never
// skipped, so a pack-named kind cannot pass under a computed key or a spread.
describe("core/extension border — an unreadable kind table entry fails the check", () => {
  const STEP_PACKS = new Set(["@cinatra-ai/acme-invoice-agent", "@cinatra-ai/zephyr-connector"]);
  const FILE = "packages/agents/src/synthetic-kind-table.ts";
  const scan = (text: string) =>
    gate.scanStepScreenKindTables({ file: FILE, text, packs: STEP_PACKS }).findings.map((f) => f.detail);
  const tableOf = (body: string, tail = "") =>
    `const RENDERER_KIND_TABLE: Readonly<Record<string, Entry>> = {\n${body}\n}${tail};\n`;

  it("judges a computed key whose same-file const holds the name", () => {
    const text =
      `const PACK_KIND = "zephyr-sender";\nconst GENERIC = 'list-picker' as const;\n` +
      tableOf(`  [PACK_KIND]: { renderer: Floor },\n  [GENERIC]: { renderer: Picker },`);
    expect(scan(text)).toEqual(["zephyr-sender (@cinatra-ai/zephyr-connector)"]);
  });

  it("judges a computed string or plain template-literal key", () => {
    expect(scan(tableOf('  ["zephyr-sender"]: { renderer: Floor },\n  [`acme-invoice-review`]: { renderer: Floor },'))).toEqual([
      "zephyr-sender (@cinatra-ai/zephyr-connector)",
      "acme-invoice-review (@cinatra-ai/acme-invoice-agent)",
    ]);
  });

  it("reads a numeric key, a shorthand key and an `as const` or `satisfies` wrapped table", () => {
    expect(scan(tableOf("  1: { renderer: Floor },\n  cta,\n  form: { renderer: Form },", " as const"))).toEqual([]);
    expect(scan(tableOf('  "zephyr-sender": { renderer: Floor },', " satisfies Record<string, Entry>"))).toEqual([
      "zephyr-sender (@cinatra-ai/zephyr-connector)",
    ]);
  });

  it("refuses a computed key bound to an imported const", () => {
    const text = `import { PACK_KIND } from "./kinds";\n` + tableOf("  [PACK_KIND]: { renderer: Floor },");
    expect(scan(text)).toEqual(["unreadable entry: [PACK_KIND]"]);
  });

  it("refuses a template-literal key with a substitution, and a member-expression key", () => {
    expect(scan(tableOf("  [`${VENDOR}-sender`]: { renderer: Floor },\n  [Kinds.Sender]: { renderer: Floor },"))).toEqual([
      "unreadable entry: [`${VENDOR}-sender`]",
      "unreadable entry: [Kinds.Sender]",
    ]);
  });

  it("refuses a spread entry", () => {
    expect(scan(tableOf('  "list-picker": { renderer: Picker },\n  ...PACK_KINDS,'))).toEqual(["unreadable entry: ...PACK_KINDS"]);
  });

  it("refuses a table built by a call, a Map, or declared with no object", () => {
    expect(scan("const RENDERER_KIND_TABLE: Readonly<Kinds> = buildKinds();\n")).toEqual(["unreadable entry: buildKinds()"]);
    expect(scan('const RENDERER_KIND_TABLE: Readonly<Kinds> = new Map([["zephyr-sender", Floor]]);\n')).toEqual([
      'unreadable entry: new Map([["zephyr-sender", Floor]])',
    ]);
    expect(scan("let RENDERER_KIND_TABLE: Readonly<Record<string, Entry>>;\n")).toEqual([
      "kind table shape: RENDERER_KIND_TABLE (not `const`)",
      "unreadable entry: (no initializer)",
    ]);
  });

  it("the real kind table is read whole: no unreadable entry", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    expect(r.findings.filter((f) => f.detail.startsWith("unreadable entry"))).toEqual([]);
  });
});

// The gate judges the table's DECLARATION only. What code does with the table
// afterwards is left to tsc: the table must be `const` and typed `Readonly<...>`
// at its declaration, so an entry added later does not compile.
describe("core/extension border — a kind table is declared in the frozen shape", () => {
  const STEP_PACKS = new Set(["@cinatra-ai/zephyr-connector"]);
  const FILE = "packages/agents/src/synthetic-kind-table.ts";
  const scan = (text: string) =>
    gate.scanStepScreenKindTables({ file: FILE, text, packs: STEP_PACKS }).findings.map((f) => [f.detail, f.line]);

  it("a table that is not const or not typed Readonly is a finding", () => {
    expect(scan('const RENDERER_KIND_TABLE: Record<string, Entry> = { "list-picker": 1 };\n')).toEqual([
      ["kind table shape: RENDERER_KIND_TABLE (not typed `Readonly<...>`)", 1],
    ]);
    expect(scan('let RENDERER_KIND_TABLE: Readonly<Record<string, Entry>> = { "list-picker": 1 };\n')).toEqual([
      ["kind table shape: RENDERER_KIND_TABLE (not `const`)", 1],
    ]);
    expect(scan('\nvar RENDERER_KIND_TABLE = { "list-picker": 1 } as const;\n')).toEqual([
      ["kind table shape: RENDERER_KIND_TABLE (not `const`, not typed `Readonly<...>`)", 2],
    ]);
  });

  it("a const table typed Readonly passes the shape, and its entries are still judged", () => {
    expect(scan('const RENDERER_KIND_TABLE: Readonly<Record<string, Entry>> = {\n  "list-picker": 1,\n  "zephyr-sender": 2,\n};\n')).toEqual([
      ["zephyr-sender (@cinatra-ai/zephyr-connector)", 3],
    ]);
  });

  it("the real kind table passes the shape", () => {
    const file = "packages/agents/src/register-default-renderers.ts";
    const text = readFileSync(path.join(REPO_ROOT, file), "utf8");
    const r = gate.scanStepScreenKindTables({ file, text, packs: STEP_PACKS });
    expect(r.tables).toBe(1);
    expect(r.findings.map((f) => f.detail)).toEqual([]);
  });
});

// cinatra#4852, third round: the kind tables are read from the TypeScript
// syntax tree, never by text patterns, and each finding names the pinned
// package(s) whose words it carries, so the ledger keeps a pack in the
// universe after it leaves the locks.
describe("core/extension border — pack-step-kind-in-core reads the syntax tree", () => {
  const STEP_PACKS = new Set(["@cinatra-ai/acme-invoice-agent", "@cinatra-ai/zephyr-connector"]);
  const FILE = "packages/agents/src/synthetic-kind-table.ts";
  const Z = "zephyr-sender (@cinatra-ai/zephyr-connector)";
  const scanIn = (file: string, text: string) => gate.scanStepScreenKindTables({ file, text, packs: STEP_PACKS });
  const scan = (text: string, file = FILE) => scanIn(file, text).findings.map((f) => f.detail);
  const tableOf = (body: string, name = "RENDERER_KIND_TABLE") =>
    `const ${name}: Readonly<Record<string, Entry>> = {\n${body}\n};\n`;

  it("reads a pack-named key after an entry whose value holds a regex literal with a brace", () => {
    const text = tableOf(
      '  "list-picker": { renderer: Picker, makeCondition: (v: string) => /\\}/.test(v) },\n' +
        '  "zephyr-sender": { renderer: Floor },',
    );
    expect(scan(text)).toEqual([Z]);
  });

  it("reads past braces in a template literal, a string, a comment, and nested object values", () => {
    const text = tableOf(
      [
        "  // a comment with a brace }",
        '  "list-picker": { renderer: Picker, label: "a } brace", hint: `x ${"}"} y`, nested: { deep: { deeper: {} } } },',
        "  /* } */ form: { renderer: Form },",
        '  "zephyr-sender": { renderer: Floor },',
      ].join("\n"),
    );
    expect(scan(text)).toEqual([Z]);
  });

  it("reads a table exported in another statement, two tables in one file, and a table inside a function", () => {
    const text =
      tableOf('  "zephyr-sender": { renderer: Floor },') +
      "export { RENDERER_KIND_TABLE };\n" +
      tableOf('  "acme-invoice-review": { renderer: Floor },', "OTHER_KIND_TABLE") +
      "export function make() {\n" +
      '  const localKindTable: Readonly<Record<string, number>> = { "zephyr-sender": 1 };\n' +
      "  return Object.keys(localKindTable);\n" +
      "}\n";
    const r = scanIn(FILE, text);
    expect(r.tables).toBe(3);
    expect(r.findings.map((f) => [f.detail, f.line])).toEqual([
      [Z, 2],
      ["acme-invoice-review (@cinatra-ai/acme-invoice-agent)", 6],
      [`${Z} (occurrence 2)`, 9],
    ]);
  });

  it("reads a TSX table whose values hold JSX, and fails closed on a file that does not parse", () => {
    const tsx = tableOf(
      '  "list-picker": { render: () => <div className="a}">{"}"}</div> },\n  "zephyr-sender": { render: () => <Floor /> },',
    );
    expect(scan(tsx, "packages/agents/src/synthetic-kind-table.tsx")).toEqual([Z]);
    const broken = tableOf('  "list-picker": { renderer: Picker ,,, },\n  "zephyr-sender": {');
    expect(scan(broken)[0]).toMatch(/^unreadable entry: \(the file does not parse: /);
  });

  it("refuses a method or an accessor in the table", () => {
    expect(scan(tableOf("  get zephyrSender() { return Floor; },\n  form() { return Form; },"))).toEqual([
      "unreadable entry: get zephyrSender",
      "unreadable entry: method form",
    ]);
  });

  it("names the pinned package(s) each kind matched", () => {
    const packs = new Set([...STEP_PACKS, "@cinatra-ai/zephyr-mail-connector", "@example-org/note-artifact"]);
    const r = gate.scanStepScreenKindTables({ file: FILE, text: tableOf('  "zephyr-sender": 1,\n  "note-input": 2,'), packs });
    expect(r.findings.map((f) => f.detail)).toEqual([
      "zephyr-sender (@cinatra-ai/zephyr-connector, @cinatra-ai/zephyr-mail-connector)",
    ]);
  });

  // The reviewer's case: a pack leaves the locks while its kind stays in the
  // core table. The kind's ledger row names the pack, so the pack stays in the
  // universe and the row stays live until the kind itself leaves the table.
  describe("a pack that leaves the locks", () => {
    const LEDGER_KEY = `${FILE}::${Z}`;
    const setup = (lockPacks: string[], kinds: string[]) => {
      const root = mkdtempSync(path.join(tmpdir(), "step-kind-unpin-"));
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = { packages: lockPacks.map((packageName) => ({ packageName })) };
      writeFileSync(path.join(root, "cinatra-required-extensions.lock.json"), JSON.stringify(lock));
      writeFileSync(path.join(root, "cinatra-dev-extensions.lock.json"), JSON.stringify(lock));
      mkdirSync(path.join(root, "packages", "agents", "src"), { recursive: true });
      writeFileSync(path.join(root, FILE), tableOf(kinds.map((k) => `  "${k}": { renderer: Floor },`).join("\n")));
      const baselinePath = path.join(root, "ledger.json");
      const entries = [{ rule: "pack-step-kind-in-core", key: LEDGER_KEY, reason: "fixture" }];
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
      return { repoRoot: root, baselinePath, ports: false, declaredTypeIds: new Map<string, string[]>(), singleFamilyKinds: new Map<string, string[]>(), coreToolRegistrations: [] };
    };

    it("keeps the kind's row live after the pack is unpinned, and stale once the kind is gone", () => {
      const kept = setup(["@cinatra-ai/acme-invoice-agent"], ["list-picker", "zephyr-sender"]);
      const gone = setup(["@cinatra-ai/acme-invoice-agent"], ["list-picker"]);
      try {
        const r = gate.scanRepository(kept);
        expect(r.stale).toEqual([]);
        expect(r.violations).toEqual([]);
        expect(r.findings.filter((f) => f.rule === "pack-step-kind-in-core").map((f) => f.detail)).toEqual([Z]);
        expect(gate.scanRepository(gone).stale).toEqual([`pack-step-kind-in-core::${LEDGER_KEY}`]);
      } finally {
        rmSync(kept.repoRoot, { recursive: true, force: true });
        rmSync(gone.repoRoot, { recursive: true, force: true });
      }
    });

    it("keeps the recorded row when a pack added to the locks matches the same kind", () => {
      const f = setup([...STEP_PACKS, "@cinatra-ai/zephyr-mail-connector"], ["zephyr-sender"]);
      try {
        const r = gate.scanRepository(f);
        expect(r.stale).toEqual([]);
        expect(r.violations).toEqual([]);
      } finally {
        rmSync(f.repoRoot, { recursive: true, force: true });
      }
    });
  });
});

// The one-time seeding of a rule's standing findings is open ONLY to a rule
// the base did not know. A base ledger written before the `rules` list names
// the rules it ratchets through the BASE COPY OF THE GATE SCRIPT; a zero-entry
// rule there (B) is ratcheted all the same. The base script unread fails closed.
describe("core/extension border — only a truly new rule may seed (the migration case)", () => {
  const FLOOR = "scripts/ci/core-extension-border-baseline.json";
  const SCRIPT = "scripts/ci/core-extension-border-gate.mjs";
  const A = "pack-table-literal";
  const B = "pack-named-passthrough";
  const C = "pack-step-kind-in-core";
  const REASON = "a standing crossing recorded in a fixture ledger";
  const e = (rule: string, key: string) => ({ rule, key: `src/lib/x.ts::${key}`, reason: REASON });
  const BASE_SCRIPT = `export const KNOWN_RULES = new Set([\n  "${A}",\n  "${B}",\n]);\n`;
  const run = (base: Record<string, unknown>, head: Record<string, unknown>) => {
    const f = floorFixture.makeFloorRepo({ base, head });
    try {
      return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
    } finally {
      f.cleanup();
    }
  };
  const preRulesBase = { [FLOOR]: { entries: [e(A, "a1")] }, [SCRIPT]: BASE_SCRIPT };

  it("a zero-entry rule the base script knows cannot gain an entry", () => {
    const r = run(preRulesBase, { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(B, "b1")] } });
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual([`new entry: ${B}::src/lib/x.ts::b1`]);
  });

  it("the rule this change adds seeds its entries once", () => {
    const r = run(preRulesBase, { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(C, "c1"), e(C, "c2")] } });
    expect(r.lines).toEqual([expect.stringContaining("does not grow against")]);
    expect(r.ok).toBe(true);
  });

  it("on the next change the seeded rule cannot grow", () => {
    const r = run(
      { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(C, "c1")] }, [SCRIPT]: BASE_SCRIPT },
      { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(C, "c1"), e(C, "c2")] } },
    );
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual([`new entry: ${C}::src/lib/x.ts::c2`]);
  });

  // The rule set is append-only against the base: a rule the base ratchets
  // that the head no longer knows fails, so a rename cannot reset a floor.
  it("a rule the base ratchets that the head no longer knows fails, naming it", () => {
    const RETIRED = "pack-retired-rule";
    const r = run(
      { [FLOOR]: { rules: [A, B, RETIRED], entries: [e(A, "a1"), e(RETIRED, "r1")] } },
      { [FLOOR]: { rules: [A, B], entries: [e(A, "a1")] } },
    );
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual([`a rule of the base is gone at the head (the rule set is append-only): ${RETIRED}`]);
  });

  // cinatra#5060: the word-based rules are retired on purpose. A base that
  // still ratchets one of them does not fail the head; a head that names one
  // is an unknown rule.
  it("a retired rule the base still ratchets is no failure at the head, and the head cannot name it", () => {
    const WORD_RULE = "registry-word-in-core";
    expect(gate.RETIRED_RULES.has(WORD_RULE)).toBe(true);
    expect(gate.KNOWN_RULES.has(WORD_RULE)).toBe(false);
    const all = [...gate.KNOWN_RULES];
    const r = run(
      { [FLOOR]: { rules: [...all, WORD_RULE], entries: [e(A, "a1"), e(WORD_RULE, "w1")] } },
      { [FLOOR]: { rules: all, entries: [e(A, "a1")] } },
    );
    expect(r.ok).toBe(true);
    expect(gate.rulesListDefects({ rules: [...all, WORD_RULE], entries: [] })).toEqual([
      `unknown rule in \`rules\`: ${WORD_RULE}`,
    ]);
    expect(gate.baselineDefects({ rules: all, entries: [e(WORD_RULE, "w1")] })).toContain(
      `unknown rule: ${WORD_RULE}::src/lib/x.ts::w1`,
    );
  });

  it("a renamed rule whose rows are re-seeded under the new name fails", () => {
    const RENAMED = "pack-step-kind-in-host";
    const r = run(
      { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(C, "c1")] } },
      { [FLOOR]: { rules: [A, B, RENAMED], entries: [e(A, "a1"), e(RENAMED, "c1"), e(RENAMED, "c2")] } },
    );
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual([`a rule of the base is gone at the head (the rule set is append-only): ${C}`]);
  });

  it("a rule added on top of the base's list still seeds once", () => {
    const r = run(
      { [FLOOR]: { rules: [A, B], entries: [e(A, "a1")] } },
      { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(C, "c1"), e(C, "c2")] } },
    );
    expect(r.ok).toBe(true);
  });

  it("a head ledger whose rules list drops a rule the gate script still knows fails", () => {
    const r = run(
      { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1")] } },
      { [FLOOR]: { rules: [A, B], entries: [e(A, "a1")] } },
    );
    expect(r.ok).toBe(false);
    expect(r.growth).toEqual([`a rule of the base is gone at the head (the rule set is append-only): ${C}`]);
    // and the committed-ledger check refuses any list that is not the script's KNOWN_RULES
    const all = [...gate.KNOWN_RULES];
    expect(gate.rulesListDefects({ rules: all.filter((x) => x !== C), entries: [] })).toEqual([
      `a rule of the gate is not in \`rules\`: ${C}`,
    ]);
    expect(gate.rulesListDefects({ rules: [...all, "pack-extra"], entries: [] })).toEqual([
      "unknown rule in `rules`: pack-extra",
    ]);
  });

  it("fails closed when the base gate script cannot be read or names no rules", () => {
    const head = { [FLOOR]: { rules: [A, B, C], entries: [e(A, "a1"), e(C, "c1")] } };
    const gone = run({ [FLOOR]: { entries: [e(A, "a1")] } }, head);
    expect(gone.status).toBe("unreadable");
    expect(gone.lines.join("\n")).toContain(`${SCRIPT} is not on the base`);
    const blank = run({ [FLOOR]: { entries: [e(A, "a1")] }, [SCRIPT]: "export const X = 1;\n" }, head);
    expect(blank.status).toBe("unreadable");
    expect(blank.lines.join("\n")).toContain("names no rule list");
  });
});

// cinatra#4872: `unbounded-port-member`. A host port member that takes a FREE NAME (a plain `string`
// parameter) together with an UNTYPED PAYLOAD (`any` or `unknown`) is a generic tunnel. A finding is
// keyed `<context property>.<member>`, the grant name. Every case compares the WHOLE list of findings;
// a throw shows as a line of the list, so on a tree without the rule a case fails by assertion.
describe("core/extension border — unbounded-port-member", () => {
  const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: [] } });
  const REGISTER = 'import type { ExtensionHostContext } from "./host-context";\nexport type ExtensionServerEntry = { register(ctx: ExtensionHostContext): void };\n';
  type Ports = { unboundedPortMemberFindings?: (input: { repoRoot?: string; contractFile?: string }) => Finding[] };
  function found(files: Record<string, string>): Finding[] | string {
    const dir = mkdtempSync(path.join(tmpdir(), "border-port-"));
    try {
      for (const [name, text] of Object.entries({ "tsconfig.json": TSCONFIG, "register.ts": REGISTER, ...files })) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), text);
      }
      return (gate as unknown as Ports).unboundedPortMemberFindings?.({ repoRoot: dir, contractFile: "register.ts" }) ?? "not a function";
    } catch (e) {
      return `threw: ${(e as Error).message}`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const keys = (files: Record<string, string>) => {
    const r = found(files);
    return typeof r === "string" ? [r] : r.map((f) => f.detail);
  };
  const ctx = (decls: string, props: string) => ({ "host-context.ts": `${decls}export type ExtensionHostContext = ${props};\n` });
  const jobs = (m: string, kind = "interface") => keys(ctx(`${kind} JobsPort { ${m} }\n`, "{ jobs: JobsPort }"));
  const RUN = "run(name: string, input: unknown): void";

  it("the issue's fixture: run(name: string, input: unknown) is reported; a literal-union name passes", () => {
    expect(jobs(RUN)).toEqual(["jobs.run"]);
    expect(jobs('run(name: "a" | "b", input: unknown): void')).toEqual([]);
  });

  it("an untyped name counts as a free name; one untyped parameter alone and a literal-union name pass", () => {
    expect(jobs("run(name, input): void")).toEqual(["jobs.run"]);
    expect(jobs("run(name: any, input: unknown): void")).toEqual(["jobs.run"]);
    expect(jobs("run(a: unknown, b: unknown): void")).toEqual(["jobs.run"]);
    expect(jobs("emit(event: unknown): void")).toEqual([]);
    expect(jobs('run(name: "a" | "b", input: unknown): void')).toEqual([]);
  });

  it.each([
    ["an any payload", "run(name: string, input: any): void"],
    ["a generic payload", "run<T>(name: string, input: T): void"],
    ["an optional name", "run(name?: string, input?: unknown): void"],
    ["a name constrained to string", "run<N extends string>(name: N, input: unknown): void"],
    ["a name with an open end", 'run(name: "a" | (string & {}), input: unknown): void'],
    ["a function-typed property", "run: (name: string, input: unknown) => void"],
    ["an overload of which one has the shape", 'run(name: "a", input: unknown): void; run(name: string, input: unknown): void'],
  ])("%s is reported", (_n, m) => expect(jobs(m)).toEqual(["jobs.run"]));

  it.each([
    ["a name constrained to a literal union", 'run<N extends "a" | "b">(name: N, input: unknown): void'],
    ["a typed payload", "run(name: string, input: { id: string }): void"],
    ["a record payload", "run(name: string, input: Record<string, unknown>): void"],
    ["a name only", "run(name: string): void"],
  ])("%s passes", (_n, m) => expect(jobs(m)).toEqual([]));
  it("a private member is not part of the surface", () => {
    expect(jobs("private run(name: string, input: unknown): void {}", "class")).toEqual([]);
  });

  describe("a finding is keyed by the context property, with no deduplication", () => {
    const base = `interface JobsPort { ${RUN} }\ninterface DerivedPort extends JobsPort { id: string }\n`;
    it("two context properties of one port type are two findings, and one ledger entry covers only its own", () => {
      expect(keys(ctx(base, "{ jobs: JobsPort; cache: JobsPort }"))).toEqual(["jobs.run", "cache.run"]);
      const r = found(ctx(base, "{ jobs: JobsPort; cache: JobsPort }")) as Finding[];
      expect(gate.violationsOf(r, new Set([gate.keyOf(r[0])])).map((f) => f.detail)).toEqual(["cache.run"]);
    });
    it("a derived port on another property is its own finding", () => {
      expect(keys(ctx(base, "{ jobs: JobsPort; derived: DerivedPort }"))).toEqual(["jobs.run", "derived.run"]);
    });
    it("an alias, a union with null and an intersection do not hide a property", () => {
      expect(keys(ctx(`${base}type Jobs = JobsPort;\n`, "{ a: Jobs; b: JobsPort | null; c: JobsPort & { id: string } }"))).toEqual(["a.run", "b.run", "c.run"]);
    });
    it("a union context is read per constituent; one key of one file is one finding", () => {
      expect(keys(ctx(base, "{ jobs: JobsPort } | { jobs: JobsPort } | { id: string }"))).toEqual(["jobs.run"]);
      expect(keys(ctx(`${base}interface Other { ${RUN} }\n`, "{ jobs: JobsPort } | { cache: Other }"))).toEqual(["jobs.run", "cache.run"]);
    });
    it("a member that is a sub-namespace is read, and a self-referencing port ends", () => {
      expect(keys(ctx(`interface Sub { ${RUN} }\ninterface Self { self: Self; sub: Sub }\n`, "{ p: Self }"))).toEqual(["p.sub.run"]);
    });
    it("a context property that is itself a function is keyed by its name", () => {
      expect(keys(ctx("", "{ jobs: (name: string, input: unknown) => void }"))).toEqual(["jobs"]);
    });
  });

  // A rest parameter is not read (a stated limit): only the ordinary parameters of a signature are.
  it("a rest parameter is never evaluated: these members produce no finding", () => {
    for (const m of [
      "run(name: string, ...ids: number[]): void",
      "run(...args: [id: number]): void",
      "run(...args: [a: number] | [b: boolean]): void",
      "run(name: string, ...args: [unknown] & [{ id: string }]): void",
      "run(...args: unknown[]): void",
    ]) expect(jobs(m)).toEqual([]);
  });
  it("a variadic registration context fails closed with a plain line", () => {
    const register = REGISTER.replace("register(ctx: ExtensionHostContext)", "register(...ctx: [ExtensionHostContext])");
    expect(keys({ ...ctx(`interface JobsPort { ${RUN} }\n`, "{ jobs: JobsPort }"), "register.ts": register })).toEqual([
      "threw: [core-extension-border] the registration contract ExtensionServerEntry.register(…) is variadic: the registration context is variadic; the border check cannot read it in register.ts — the rule fails closed rather than reading no port",
    ]);
  });

  it("a member of a dependency's interface is read", () => {
    const dep = {
      "node_modules/@example-org/jobs-port/package.json": JSON.stringify({ name: "@example-org/jobs-port", version: "1.0.0", types: "index.d.ts" }),
      "node_modules/@example-org/jobs-port/index.d.ts": `export interface DependencyJobsPort { ${RUN} }\n`,
    };
    expect(keys({ ...dep, ...ctx('import type { DependencyJobsPort } from "@example-org/jobs-port";\n', "{ jobs: DependencyJobsPort }") })).toEqual(["jobs.run"]);
  });

  it("a tree without the contract file fails closed and names the expected file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "border-port-gone-"));
    let r: string;
    try {
      writeFileSync(path.join(dir, "tsconfig.json"), TSCONFIG);
      const run = (gate as unknown as Ports).unboundedPortMemberFindings;
      r = run ? (() => { try { return JSON.stringify(run({ repoRoot: dir })); } catch (e) { return `threw: ${(e as Error).message}`; } })() : "not a function";
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(r).toBe(
      "threw: [core-extension-border] the registration contract file packages/sdk-extensions/src/register.ts is missing — the port rule fails closed rather than reading no port",
    );
  });

  it("an unresolved type and a missing anchor fail closed with a plain line", () => {
    expect(jobs("run(name: string, input: Missing): void")).toEqual(["threw: [core-extension-border] the border check could not resolve a type of input in register.ts"]);
    expect(keys({ ...ctx("", "{}"), "register.ts": "export type Other = {};\n" })).toEqual([
      "threw: [core-extension-border] the registration contract ExtensionServerEntry.register(…) is not an export of its module in register.ts — the rule fails closed rather than reading no port",
    ]);
  });

  describe("the ledger of this rule", () => {
    const RULE = "unbounded-port-member";
    const KEY = "packages/sdk-extensions/src/host-context.ts::jobs.enqueue";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing member recorded in a fixture ledger" });
    const growth = (base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({ base: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: base } }, head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } } });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };
    it("the base guard refuses a new entry of the rule and lets a shrink pass", () => {
      const grew = growth([e(KEY)], [e(KEY), e(`${KEY}2`)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}2`]);
      expect(growth([e(KEY), e(`${KEY}2`)], [e(KEY)]).ok).toBe(true);
    });
    it("an entry whose member no longer has the shape is stale and fails", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "border-port-ledger-"));
      try {
        const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
        doc.entries.push(e("packages/sdk-extensions/src/host-context.ts::jobs.gone"));
        const baselinePath = path.join(dir, "ledger.json");
        writeFileSync(baselinePath, JSON.stringify(doc));
        const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath });
        expect(r.stale).toEqual([`${RULE}::packages/sdk-extensions/src/host-context.ts::jobs.gone`]);
        expect(gate.staleVerdict(r.stale).ok).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
    it("the real tree: the four members on main, whole list, each recorded", () => {
      const file = "packages/sdk-extensions/src/host-context.ts";
      const real = (gate as unknown as Ports).unboundedPortMemberFindings?.({ repoRoot: REPO_ROOT }) ?? [];
      const list = real.map((f) => `${f.file}::${f.detail}`).sort();
      expect(list).toEqual(["jobs.enqueue", "mcp.callPrimitive", "objects.write", "settings.set"].map((d) => `${file}::${d}`));
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(list);
    }, 120_000);
  });
});

describe("host service members with a free name", () => {
  const rule = "unbounded-host-service-member";
  const injected = "unbounded-injected-service-member";
  const objectRule = "unbounded-host-service-object-member";
  const src = "packages/sdk-extensions/src";
  const contract = "host-connector-services-contract.ts";
  const other = "quill.ts";
  const method = "run(name: string, input: unknown): void";
  const fn = "(name: string, input: unknown) => void";
  const run = "run ( name : string , input : unknown ) : void";
  const service = `export interface HostQuillService { ${method} }`;
  const body = (member: string) => `export interface Quill { ${member} }`;

  function read(files: Record<string, string>) {
    const repoRoot = mkdtempSync(path.join(tmpdir(), "border-services-"));
    try {
      writeFileSync(path.join(repoRoot, "tsconfig.json"), JSON.stringify({
        compilerOptions: { strict: true, noEmit: true, module: "esnext", moduleResolution: "bundler", lib: ["esnext"] },
        include: ["packages/**/*.ts"],
      }));
      for (const [file, text] of Object.entries(files)) {
        const target = path.join(repoRoot, src, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, text);
      }
      return gate.unboundedHostServiceMemberFindings({ repoRoot }).map(gate.keyOf);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  }
  const scan = (file: string, text: string) => read({ [contract]: body(""), [file]: text });
  const typed = "run(name: string, input: number): void";
  const safeFn = "(name: string, input: number) => void";
  const store = (member: string) => `interface QuillStore { ${member} }`;
  const setter = "export function setQuillStore(impl: QuillStore) {}";
  const wiredAlias = (member: string) =>
    `export function setQuill(id: string, impl: (Quill | null)) {} type Quill = { ink: { ${member} } }`;
  const wiredHost = (member: string) =>
    `export function setQuill(impl: HostQuillService) {} export type HostQuillService = { ink?: ({ ${member} } | null) | undefined }`;
  const resolver = (type: string) => `export function setQuillResolver(impl: (${type}) | null) {}`;
  it("an exported function declaration selects the injected type", () => {
    const declaration = "export function setQuill(impl: Quill) {}";
    expect(scan(other, `${body(method)} ${declaration}`)).toEqual([`${injected}::${src}/${other}::Quill: ${run}`]);
    expect(scan(other, `${body(typed)} ${declaration}`)).toEqual([]);
  });

  it.each([
    ["wired store", `${store(method)} ${setter}`, `${store(typed)} ${setter}`, `QuillStore: ${run}`],
    ["wired alias", wiredAlias(method), wiredAlias(typed), `Quill.ink: ${run}`],
    ["resolver", resolver(fn), resolver(safeFn), "setQuillResolver: ( name : string , input : unknown ) => void"],
  ])("%s checks the injected signature", (_, refused, accepted, detail) => {
    expect(scan(other, refused)).toEqual([`${injected}::${src}/${other}::${detail}`]);
    expect(scan(other, accepted)).toEqual([]);
  });

  it.each([
    ["nested object", other, `export interface HostQuillService { ink: { ${method} } }`,
      `export interface HostQuillService { ink: { ${typed} } }`, `HostQuillService.ink: ${run}`],
    ["wired host service", other, wiredHost(method), wiredHost(typed), `HostQuillService.ink: ${run}`],
    ["contract interface", contract, body(method), body(typed), `Quill: ${run}`],
    ["contract alias", contract, `export type Ink = { ${method} }`, `export type Ink = { ${typed} }`, `Ink: ${run}`],
    ["service name", other, service, body(method), `HostQuillService: ${run}`],
    ["shortest service name", other, `export interface HostService { ${method} }`, `export interface HostServices { ${method} }`, `HostService: ${run}`],
    ["callable alias", contract, `export type Ink = ${fn}`, `export type Ink = ${safeFn}`, "Ink: ( name : string , input : unknown ) => void"],
    ["call signature", contract, body("(n: string, v: unknown): void"), body("(n: string, v: number): void"), "Quill: ( n : string , v : unknown ) : void"],
    ["method", contract, body(method), body("emit(event: unknown): void"), `Quill: ${run}`],
    ["optional method", contract, body("run?(n: string, v: unknown): void"), body("run?(n: string): void"), "Quill: run ? ( n : string , v : unknown ) : void"],
    ["overload", contract, body(`${typed}; ${method}`), body("run(n: string): void; run(v: unknown): void"), `Quill: ${run}`],
    ["function property", contract, body(`run: ${fn}`), body(`run: ${safeFn}`), "Quill: run : ( name : string , input : unknown ) => void"],
    ["string name", contract, body('"ink-it"(n: string, v: unknown): void'), body('"ink-it"(n: string): void'), 'Quill: "ink-it" ( n : string , v : unknown ) : void'],
    ["parentheses", contract, "export type Ink = ({ run: ((n: (string), v: (unknown)) => void) })",
      "export type Ink = ({ run: ((n: (string), v: (number)) => void) })", "Ink: run : ( ( n : ( string ) , v : ( unknown ) ) => void )"],
    ["any", contract, body("run(v: any, n: string): void"), body("run(v: object, n: string): void"), "Quill: run ( v : any , n : string ) : void"],
    ["unknown", contract, body("run(n: string, v?: unknown): void"), body("run(n: string, v?: {}): void"), "Quill: run ( n : string , v ? : unknown ) : void"],
    ["own parameter", contract, body("run<T>(n: string, v: T): void"), body("run<T extends unknown>(n: string, v: T): void"), "Quill: run < T > ( n : string , v : T ) : void"],
    ["string", contract, body(method), body('run(n: "ink" | "wash", v: unknown): void'), `Quill: ${run}`],
  ])("%s refuses only the free name and untyped value together", (_, file, refused, accepted, detail) => {
    expect(scan(file, refused)).toEqual([`${rule}::${src}/${file}::${detail}`]);
    expect(scan(file, accepted)).toEqual([]);
  });

  const host = (member: string) => `export interface HostQuillService { ${member} }`;
  const fields = "{ name: string, input: unknown }";
  const objectMethod = `run(arg: ${fields}): void`;
  const objectRun = "run ( arg : { name : string , input : unknown } ) : void";
  const namedRun = "run ( arg : R ) : void";
  const imported = `import type { R } from "./index"; ${host(namedRun)}`;
  const generic = "interface R<T = number> { name: string, input: T }";
  const open = "open ( ) : Ink";
  const callable = "( name : string , input : unknown ) => void";
  const cases: [string, string, string?, Record<string, string>?, string?][] = [
    ["object literal", host(objectMethod), objectRun],
    ["optional union with null", host(`run(arg?: ${fields} | null): void`),
      "run ( arg ? : { name : string , input : unknown } | null ) : void"],
    ["local interface", `interface R ${fields} ${host(namedRun)}`, namedRun],
    ["imported alias", imported, namedRun, { "index.ts": `export type R = ${fields}` }],
    ["method type argument", `${generic} ${host("run<T>(arg: R<T>): T")}`, "run < T > ( arg : R < T > ) : T"],
    ["intersection", `type R = { name: string } & { input: unknown }; ${host(namedRun)}`, namedRun],
    ["wired service", `${store(objectMethod)} ${setter}`, objectRun],
    ["returned literal", host(`open(): { ${method} }`), `open ( ) : { ${run} } => HostQuillService: ${run}`],
    ["returned imported interface", `import type { Ink } from "./ink"; ${host(open)}`, `${open} => Ink: run : ${callable}`,
      { "ink.ts": `export interface Ink { run: ${fn} }` }, "ink.ts"],
    ["returned Promise", `type Ink = { (name: string, input: unknown): void }; ${host("open(): Promise<Ink | null>")}`,
      "open ( ) : Promise < Ink | null > => Ink: ( name : string , input : unknown ) : void"],
    ["returned function", `type Ink = ${fn}; ${host(open)}`, `${open} => Ink: ${callable}`],
    ["returned object parameter", host("open<T>(): { run(arg: { n: string, v: T }): void }"),
      "open < T > ( ) : { run ( arg : { n : string , v : T } ) : void } => HostQuillService: run ( arg : { n : string , v : T } ) : void"],
    ["global type of a declaration file", host("run(arg: InkArg): void"), "run ( arg : InkArg ) : void",
      { "ink.d.ts": `interface InkArg ${fields}` }],
    ["nested property", host(`run(arg: { inner: ${fields} }): void`)],
    ["split union", host("run(arg: { name: string } | { input: unknown }): void")],
    ["pair split between a parameter and an object parameter", host("run(name: string, arg: { input: unknown }): void")],
    ["library properties", host("run(arg: Error & { input: unknown }): void")],
    ["property that a type of an external package declares", `import type { P } from "quill-lib"; ${host("run(arg: P & { input: unknown }): void")}`,
      undefined, { "../../../node_modules/quill-lib/index.d.ts": "export interface P { message: string }" }],
    ["array", host(`run(arg: ${fields}[]): void`)],
    ["tuple", host("run(arg: [string, unknown]): void")],
    ["member computed by a mapped type", `type Ink = ${fn}; ${host('open(): Record<"read" | "write", Ink>')}`],
    ["member a mapped type makes over local keys", `interface Ops { run: number } type Ink = { [K in keyof Ops]: ${fn} }; ${host(open)}`],
    ["member of a returned generic interface given type arguments",
      `interface Ink<T> { ${method}; other: T } ${host("open(): Ink<number>")}`],
    ["overloaded returned member", `interface Ink { ${method}; run(id: number): void } ${host(open)}`],
    ["second return", host(`open(): { next(): { ${method} } }`)],
    ["returned class", `class Ink { ${method} {} } ${host(open)}`],
    ["member that a module outside the SDK adds", `import type { Ink } from "./ink"; ${host(open)}`, undefined,
      { "ink.ts": "export interface Ink { note(): void }", "../../app/add.ts": `export {}; declare module "../sdk-extensions/src/ink" { interface Ink { ${method} } }` }],
    ["inherited member of a host service", `interface Ink { ${objectMethod} } export interface HostQuillService extends Ink {}`],
  ];
  it.each(cases)("%s", (_, text, detail, extra, file = other) => {
    const files = { [contract]: body(""), [other]: text, ...extra };
    const name = text.includes(setter) ? "QuillStore" : "HostQuillService";
    // A returned member's record names the file of the returning member too.
    const from = detail?.includes(" => ") ? `${src}/${other}::` : "";
    expect(read(files)).toEqual(detail ? [`${objectRule}::${src}/${file}::${from}${name}: ${detail}`] : []);
    if (detail) {
      const typed = Object.fromEntries(Object.entries(files).map(([path, source]) =>
        [path, source.replace(/: (unknown|T)\b/, ": number")]));
      expect(read(typed)).toEqual([]);
    }
  });

  it("keys each overload that returns the same service", () => {
    const text = `interface Ink { ${method} } ${host("open(): Ink; open(id: number): Ink")}`;
    expect(scan(other, text)).toEqual([open, "open ( id : number ) : Ink"].map((signature) =>
      `${objectRule}::${src}/${other}::${src}/${other}::HostQuillService: ${signature} => Ink: ${run}`));
  });

  it("keys two files that return the same imported interface apart", () => {
    const text = `import type { Ink } from "./ink"; ${host(open)}`;
    const files = { [contract]: body(""), [other]: text, "nib.ts": text, "ink.ts": `export interface Ink { ${method} }` };
    expect(read(files).sort()).toEqual(["nib.ts", other].map((file) =>
      `${objectRule}::${src}/ink.ts::${src}/${file}::HostQuillService: ${open} => Ink: ${run}`).sort());
  });

  it.each([
    ["a method", `interface Ops { ${method} }`],
    ["a function property", `interface Ops { run: ${fn} }`],
  ])("records a member that borrows the type of %s under its own declaration", (_, ops) => {
    const text = `${ops} interface Ink { read: Ops["run"]; write: Ops["run"] } ${host(open)}`;
    expect(scan(other, text).sort()).toEqual(["read", "write"].map((name) =>
      `${objectRule}::${src}/${other}::${src}/${other}::HostQuillService: ${open} => Ink: ${name} : Ops [ "run" ]`));
  });

  it("reads each part of a returned intersection at its own declaration", () => {
    const text = `interface Ink { run(n: string): void } interface Nib { ${method} } ${host("open(): Ink & Nib")}`;
    expect(scan(other, text)).toEqual([
      `${objectRule}::${src}/${other}::${src}/${other}::HostQuillService: open ( ) : Ink & Nib => Nib: ${run}`,
    ]);
  });

  it("records the same method of two returned union alternatives once", () => {
    const text = `type Ink = { kind: "a"; ${method} } | { kind: "b"; ${method} }; ${host(open)}`;
    expect(scan(other, text)).toEqual([
      `${objectRule}::${src}/${other}::${src}/${other}::HostQuillService: ${open} => Ink: ${run}`,
    ]);
  });

  it("fails closed on a type of an object parameter that it cannot resolve", () => {
    expect(() => read({ [contract]: body(""), [other]: host("run(arg: { name: string, input: Missing }): void") }))
      .toThrow("could not resolve a type of HostQuillService");
  });

  it("keys two returned types of one file apart", () => {
    const text = `interface Ink { ${method} } interface Nib { ${method} } ${host("open(): Ink | Nib")}`;
    expect(scan(other, text).sort()).toEqual(["Ink", "Nib"].map((name) =>
      `${objectRule}::${src}/${other}::${src}/${other}::HostQuillService: open ( ) : Ink | Nib => ${name}: ${run}`));
  });

  it.each([
    ["test", "quill.test.ts", service],
    ["test folder", "__tests__/quill.ts", service],
    ["test helper", "test-host-context.ts", service],
    ["declaration", "quill.d.ts", service],
    ["private type", other, `interface HostQuillService { ${method} }`],
    ["export list", other, `interface HostQuillService { ${method} } export { HostQuillService }`],
    ["re-export", other, 'export { Ink as HostQuillService } from "./ink"'],
    ["default", other, `export default interface HostQuillService { ${method} }`],
    ["class", other, `export class HostQuillService { ${method} {} }`],
    ["inheritance", other, `interface Ink { ${method} } export interface HostQuillService extends Ink {}`],
    ["store without setter", other, store(method)],
    ["private setter", other, `${store(method)} function setQuillStore(impl: QuillStore) {}`],
    ["exported arrow", other, `${body(method)} export const setQuill = (impl: Quill) => {}`],
    ["setter export list", other, `${body(method)} function setQuill(impl: Quill) {} export { setQuill }`],
    ["aliased setter", other, `${body(method)} function inner(impl: Quill) {} export { inner as setQuill }`],
    ["union alias parameter", other, `type QuillStore = { ${method} } | null; ${setter}`],
    ["class parameter", other, `class QuillStore { ${method} {} } ${setter}`],
    ["function type parameter", other, `interface T { ${method} } export function setValue<T>(value: T) {}`],
    ["two levels down", other, `export interface HostQuillService { ink: { nib: { ${method} } } }`],
    ["named object", other, `${store(method)} export interface HostQuillService { ink: QuillStore }`],
    ["rest", contract, body("run(n: string, ...v: unknown): void")],
    ["this", contract, body("run(this: string, v: unknown): void")],
    ["computed name", contract, body('["run"](n: string, v: unknown): void')],
    ["numeric name", contract, body("0(n: string, v: unknown): void")],
    ["index signature", contract, body(`[key: string]: ${fn}`)],
    ["constructor", contract, body("new (n: string, v: unknown): Quill")],
    ["accessor", contract, body(`get run(): ${fn}`)],
    ["union", other, `export type HostQuillService = { ${method} } | {}`],
    ["intersection", other, `export type HostQuillService = { ${method} } & {}`],
    ["optional union", contract, body(`run?: (${fn}) | undefined`)],
    ["default argument", other, `export interface HostQuillService<T = ${fn}> { run: T }`],
    ["outer parameter", other, "export interface HostQuillService<T> { run(n: string, v: T): void }"],
    ["named function", other, `type Ink = ${fn}; export interface HostQuillService { run: Ink }`],
    ["namespace", other, `export namespace Ink { ${service} }`],
    ["ambient module", other, `declare module "ink" { ${service} }`],
  ])("skips %s", (_, file, text) => {
    expect(scan(file, text)).toEqual([]);
  });

  it("reports repeated signatures once per file and key", () => {
    expect(read({ [contract]: service, [other]: `${service}\n${service}` }).sort()).toEqual(
      [contract, other].map((file) => `${rule}::${src}/${file}::HostQuillService: ${run}`),
    );
  });

  it("gives every written signature its own key, whatever its layout and comments", () => {
    const own = `${rule}::${src}/${contract}::HostNibService: read < T > ( key : string , fallback : T ) : T`;
    const scanBody = (text: string) => read({ [contract]: `export interface HostNibService { ${text} }` });
    const recorded = "read<T>(key: string, fallback: T): T";
    expect(scanBody(recorded)).toEqual([own]);
    expect(scanBody("/** Reads. */ read<T>(\n  key: string, // the key\n  fallback: T\n): T,")).toEqual([own]);
    for (const next of [
      "read<T>(id: string, key: string, fallback: T): T", "read<T>(key: string, fallback: T): T | null",
      "read(key: string, fallback: any): void", "read?<T>(key: string, fallback: T): T",
      "read: <T>(key: string, fallback: T) => T", "<T>(key: string, fallback: T): T", '"read"<T>(key: string, fallback: T): T',
    ]) {
      const both = scanBody(`${recorded}; ${next}`);
      expect(both, next).toHaveLength(2);
      expect(both, next).toContain(own);
      expect(scanBody(next), next).not.toContain(own);
    }
    expect(new Set(scanBody('"a b"(n: string, v: any): void; "a  b"(n: string, v: any): void')).size).toBe(2);
  });

  it("refuses a recorded member whose signature changed and reports the old row as stale", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "border-service-change-"));
    try {
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const [found] = gate.unboundedHostServiceMemberFindings({ repoRoot: REPO_ROOT });
      if (!found) return;
      const entry = doc.entries.find((e: { rule: string; key: string }) => `${e.rule}::${e.key}` === gate.keyOf(found));
      entry.key += " | null";
      const baselinePath = path.join(dir, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify(doc));
      const { violations, stale } = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath });
      expect(violations.map(gate.keyOf)).toEqual([gate.keyOf(found)]);
      expect(stale).toEqual([`${entry.rule}::${entry.key}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires the contract and a selected type in it", () => {
    expect(() => read({ [other]: service })).toThrow(/Missing host service contract/);
    expect(() => read({ [contract]: "export const ink = 1", [other]: service })).toThrow(/No host service type selected/);
  });

  it("matches the service rules against the real ledger", () => {
    const entries = gate.readBaseline(BASELINE_PATH).entries.filter((e) => [rule, injected, objectRule].includes(e.rule));
    const found = gate.unboundedHostServiceMemberFindings({ repoRoot: REPO_ROOT });
    expect(found.map(gate.keyOf).sort()).toEqual(entries.map((e) => `${e.rule}::${e.key}`).sort());
    for (const e of entries) {
      if (e.rule === rule) expect(e.reason).toMatch(/cinatra#\d+ removes it\.$/);
      else expect(e.reason).toContain(e.rule === objectRule ? "cinatra#7627" : "cinatra#7329");
    }
  });

  const row = { rule, key: `${src}/${contract}::Quill: ${run}`, reason: "A fixture service accepts any input." };
  it.each([
    row,
    { ...row, rule: injected, key: `${src}/${other}::QuillStore: ${run}` },
    { ...row, rule: objectRule, key: `${src}/${other}::HostQuillService: ${objectRun}` },
  ])("$rule allows the seed once and refuses a new row after that", (seed) => {
    const rules = [...gate.KNOWN_RULES];
    const growth = (baseRules: string[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: [] } },
        head: { [gate.FLOOR_FILE]: { rules, entries: [seed] } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };
    expect(growth(rules.filter((r) => r !== seed.rule)).ok).toBe(true);
    expect(growth(rules).growth).toEqual([`new entry: ${seed.rule}::${seed.key}`]);
  });

  it("reports a stale row", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "border-service-ledger-"));
    try {
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      doc.entries.push(row);
      const baselinePath = path.join(dir, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify(doc));
      const { stale } = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath });
      expect(stale).toEqual([`${rule}::${row.key}`]);
      expect(gate.staleVerdict(stale).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// cinatra#4932: `port-shape`. The registration context and each host port is a CLOSED SHAPE: after
// null and undefined are removed, one object type (not a union), no index signature, not callable or
// constructable, every member declared in the SDK package. Decided on resolved types: an alias, a
// namespace name and an inline import type are judged as the type written in place. Every case
// compares the whole list `<key>: <forms>`; on a tree without the rule the list is empty, so a refused
// form fails by assertion and an accepted form passes before and after (pinned).
describe("core/extension border — port-shape", () => {
  const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: [] } });
  const REGISTER = 'import type { ExtensionHostContext } from "./host-context";\nexport type ExtensionServerEntry = { register(ctx: ExtensionHostContext): void };\n';
  type Shapes = { portShapeFindings?: (input: { repoRoot?: string; contractFile?: string }) => Finding[] };
  const shapes = (files: Record<string, string>): string[] => {
    const run = (gate as unknown as Shapes).portShapeFindings;
    if (!run) return [];
    const dir = mkdtempSync(path.join(tmpdir(), "border-shape-"));
    try {
      for (const [name, text] of Object.entries({ "tsconfig.json": TSCONFIG, "register.ts": REGISTER, ...files })) {
        mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        writeFileSync(path.join(dir, name), text);
      }
      return run({ repoRoot: dir, contractFile: "register.ts" }).map((f) => `${f.detail}: ${f.message.replace(/^a host port is not a closed shape: /, "").replace(/; declare it .*$/, "")}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const ctx = (decls: string, props: string, extra: Record<string, string> = {}) => ({ ...extra, "host-context.ts": `${decls}export type ExtensionHostContext = ${props};\n` });
  const JOBS = "interface JobsPort { run(name: \"a\"): void }\n";
  const DEP = {
    "node_modules/@example-org/base-port/package.json": JSON.stringify({ name: "@example-org/base-port", version: "1.0.0", types: "index.d.ts" }),
    "node_modules/@example-org/base-port/index.d.ts": "export interface BasePort { ping(): void }\n",
  };

  describe("refused forms", () => {
    it("an index signature on a port is refused", () => {
      expect(shapes(ctx('interface JobsPort { run(name: "a"): void; [k: string]: unknown }\n', "{ jobs: JobsPort }"))).toEqual(["jobs: an index signature"]);
    });
    it("a union port is refused", () => {
      expect(shapes(ctx(`${JOBS}interface OtherPort { stop(): void }\n`, "{ jobs: JobsPort | OtherPort }"))).toEqual(["jobs: a union"]);
    });
    it("a callable port and a callable subtype are refused", () => {
      expect(shapes(ctx('interface JobsPort { (name: "a"): void; run(name: "a"): void }\n', "{ jobs: JobsPort; call: () => void }"))).toEqual([
        "jobs: a call signature",
        "call: a call signature",
      ]);
    });
    it("a constructable port is refused", () => {
      expect(shapes(ctx('interface JobsPort { new (): object; run(name: "a"): void }\n', "{ jobs: JobsPort }"))).toEqual(["jobs: a construct signature"]);
    });
    it("an inherited member whose base is declared outside the SDK package is refused", () => {
      const decls = 'import type { BasePort } from "@example-org/base-port";\ninterface JobsPort extends BasePort { run(name: "a"): void }\n';
      expect(shapes(ctx(decls, "{ jobs: JobsPort }", DEP))).toEqual(["jobs: members declared outside the SDK package (ping)"]);
    });
    it("the context itself: a union, an index signature and a member from outside the SDK package are refused", () => {
      expect(shapes(ctx(JOBS, "{ jobs: JobsPort } | { other: JobsPort }"))).toEqual(["(context): a union"]);
      expect(shapes(ctx(JOBS, "{ jobs: JobsPort; [port: string]: unknown }"))).toEqual(["(context): an index signature"]);
      const decls = 'import type { BasePort } from "@example-org/base-port";\ninterface Context extends BasePort { jobs: JobsPort }\n';
      // The inherited `ping` is also a property of the context that can be called: a port of its own.
      expect(shapes(ctx(`${decls}${JOBS}`, "Context", DEP))).toEqual(["(context): members declared outside the SDK package (ping)", "ping: a call signature"]);
    });
    it("every form of one port is named in its one finding", () => {
      expect(shapes(ctx('interface JobsPort { (name: "a"): void; [k: string]: unknown }\n', "{ jobs: JobsPort }"))).toEqual(["jobs: an index signature; a call signature"]);
    });
  });

  describe("an untyped port is refused", () => {
    const UNTYPED = "an untyped port (any, unknown or object)";
    it("a port typed any is refused", () => {
      expect(shapes(ctx("", "{ jobs: any }"))).toEqual([`jobs: ${UNTYPED}`]);
    });
    it("a port typed unknown is refused", () => {
      expect(shapes(ctx("", "{ jobs: unknown }"))).toEqual([`jobs: ${UNTYPED}`]);
    });
    it("an optional port typed any is refused", () => {
      expect(shapes(ctx("", "{ jobs?: any }"))).toEqual([`jobs: ${UNTYPED}`]);
    });
    it("a port that resolves to any through an intersection is refused", () => {
      expect(shapes(ctx(JOBS, "{ jobs: JobsPort & any }"))).toEqual([`jobs: ${UNTYPED}`]);
    });
    it("a port typed object is refused", () => {
      expect(shapes(ctx("", "{ jobs: object }"))).toEqual([`jobs: ${UNTYPED}`]);
    });
    it("a generic context read through its default is refused for its untyped port", () => {
      const register = 'import type { ExtensionHostContext as C } from "./host-context";\nexport type ExtensionServerEntry = { register<T extends object = C>(ctx: T): void };\n';
      expect(shapes({ ...ctx("", "{ jobs: any }"), "register.ts": register })).toEqual([`jobs: ${UNTYPED}`]);
    });
    it("a list of unknown is refused as untyped", () => {
      expect(shapes(ctx("", "{ jobs: unknown[] }"))).toEqual([`jobs: ${UNTYPED}`]);
    });
  });

  describe("a list", () => {
    // red-first-pin: a readonly list of strings is plain data and is not read
    it("a readonly list of strings is plain data and is not read", () => {
      expect(shapes(ctx(JOBS, "{ jobs: JobsPort; readonly names: readonly string[] }"))).toEqual([]);
    });
    // red-first-pin: a list of strings is plain data and is not read
    it("a list of strings is plain data and is not read", () => {
      expect(shapes(ctx(JOBS, "{ jobs: JobsPort; names: string[] }"))).toEqual([]);
    });
    // red-first-pin: a tuple of plain data is not read
    it("a tuple of plain data is not read", () => {
      expect(shapes(ctx(JOBS, "{ jobs: JobsPort; pair: [string, number]; flags: readonly [boolean, null] }"))).toEqual([]);
    });
    // red-first-pin: a list of a literal union is not read
    it("a list of a literal union is not read", () => {
      expect(shapes(ctx(JOBS, '{ jobs: JobsPort; modes: ("a" | "b")[] }'))).toEqual([]);
    });
    it("a list that holds an object is refused, also a list of a closed port type", () => {
      expect(shapes(ctx(JOBS, "{ ports: JobsPort[]; mixed: [string, JobsPort] }"))).toEqual(["ports: a list that holds an object", "mixed: a list that holds an object"]);
    });
  });

  describe("forms judged as the type written in place", () => {
    it("a named function alias is judged as the function type written in place", () => {
      const inPlace = shapes(ctx("", '{ jobs: (name: "a") => void }'));
      expect(inPlace).toEqual(["jobs: a call signature"]);
      expect(shapes(ctx('type Run = (name: "a") => void;\n', "{ jobs: Run }"))).toEqual(inPlace);
      expect(shapes(ctx('type Run = (name: "a") => void;\ninterface JobsPort { run: Run }\n', "{ jobs: JobsPort }"))).toEqual([]);
    });
    it("a namespace name is judged as the type written in place", () => {
      const open = 'run(name: "a"): void; [k: string]: unknown';
      const inPlace = shapes(ctx("", `{ jobs: { ${open} } }`));
      expect(inPlace).toEqual(["jobs: an index signature"]);
      expect(shapes(ctx(`namespace Ports { export interface Jobs { ${open} } }\n`, "{ jobs: Ports.Jobs }"))).toEqual(inPlace);
      expect(shapes(ctx(`namespace Ports { export ${JOBS} }\n`, "{ jobs: Ports.JobsPort }"))).toEqual([]);
    });
    it("an inline import type is judged as the type written in place", () => {
      const ports = { "ports.ts": 'export interface JobsPort { run(name: "a"): void; [k: string]: unknown }\nexport interface ClosedPort { run(name: "a"): void }\n' };
      expect(shapes(ctx("", '{ jobs: import("./ports").JobsPort }', ports))).toEqual(["jobs: an index signature"]);
      expect(shapes(ctx('import type { JobsPort } from "./ports";\n', "{ jobs: JobsPort }", ports))).toEqual(["jobs: an index signature"]);
      expect(shapes(ctx("", '{ jobs: import("./ports").ClosedPort }', ports))).toEqual([]);
    });
  });

  describe("accepted forms", () => {
    // red-first-pin: an alias that only adds null or undefined is accepted
    it("an alias that only adds null or undefined is accepted", () => {
      expect(shapes(ctx(`${JOBS}type MaybeJobs = JobsPort | null | undefined;\n`, "{ jobs: MaybeJobs; other?: JobsPort | null }"))).toEqual([]);
    });
    // red-first-pin: an inherited member whose base is declared in the SDK package is accepted
    it("an inherited member whose base is declared in the SDK package is accepted", () => {
      expect(shapes(ctx('interface BasePort { ping(): void }\ninterface JobsPort extends BasePort { run(name: "a"): void }\n', "{ jobs: JobsPort }"))).toEqual([]);
    });
    // red-first-pin: a context property of plain data is no port and is not read
    it("a context property of plain data is no port and is not read", () => {
      expect(shapes(ctx(JOBS, '{ jobs: JobsPort; abiVersion: string; mode: "a" | "b"; flag: boolean }'))).toEqual([]);
    });
    // red-first-pin: two real shapes of main pass: a port with a data member and a port with a generic method
    it("two real shapes of main pass: a port with a data member and a port with a generic method", () => {
      const decls =
        "interface DbPort { schema: string; query<T>(sql: string, params?: unknown[]): Promise<T[]> }\n" +
        "interface RuntimePort { mode: \"development\" | \"production\"; isolation(): { root: string } | null }\n";
      expect(shapes(ctx(decls, "{ db: DbPort; runtime: RuntimePort }"))).toEqual([]);
    });
  });

  describe("the ledger of this rule", () => {
    const RULE = "port-shape";
    const KEY = "packages/sdk-extensions/src/host-context.ts::jobs";
    const e = (key: string) => ({ rule: RULE, key, reason: "a port recorded in a fixture ledger" });
    it("the base guard refuses a new entry of the rule", () => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: [] } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: [e(KEY)] } },
      });
      try {
        const grew = gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
        expect(grew.ok).toBe(false);
        expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}`]);
      } finally {
        f.cleanup();
      }
    });
    // red-first-pin: an entry whose port is closed is stale and fails
    it("an entry whose port is closed is stale and fails", () => {
      const dir = mkdtempSync(path.join(tmpdir(), "border-shape-ledger-"));
      try {
        const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
        doc.entries.push(e(KEY));
        const baselinePath = path.join(dir, "ledger.json");
        writeFileSync(baselinePath, JSON.stringify(doc));
        let stale: string[];
        try {
          stale = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath }).stale;
        } catch (err) {
          stale = [`threw: ${(err as Error).message}`];
        }
        expect(stale).toEqual([`${RULE}::${KEY}`]);
        expect(gate.staleVerdict(stale).ok).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
    it("the real tree: no finding, no recorded entry, and the ledger ratchets the rule", () => {
      const run = (gate as unknown as Shapes).portShapeFindings;
      expect(run ? run({ repoRoot: REPO_ROOT }) : "not a function").toEqual([]);
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE)).toEqual([]);
      expect(doc.rules).toContain(RULE);
    }, 120_000);
  });
});

// cinatra#4531: `pack-slug-in-core`. A string literal token in core whose WHOLE value is a locked
// pack's leaf (the name without its scope) names that pack. The file is read with the TypeScript
// parser; only a leaf with a canonical kind suffix is read. Every case compares the whole list of
// details; a missing function or a throw shows as a line of the list, so on a tree without the rule
// a case fails by assertion.
describe("core/extension border — pack-slug-in-core", () => {
  const RULE = "pack-slug-in-core";
  type Leaves = { scanPackLeafLiterals?: (input: { file: string; text: string; packs: Set<string> }) => Finding[] };
  const LEAF_PACKS = new Set([
    "@example-org/quill-ledger-connector",
    "@example-org/tide-planner-agent",
    "@example-org/sample-assistant",
    "@example-org/report",
  ]);
  const leaves = (text: string, file = "src/lib/x.tsx"): string[] => {
    const run = (gate as unknown as Leaves).scanPackLeafLiterals;
    if (!run) return ["not a function"];
    try {
      return run({ file, text, packs: LEAF_PACKS }).filter((f) => f.rule === RULE).map((f) => `${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";

  it("reports a literal whose whole value is a leaf, in each quote form", () => {
    expect(leaves('const a = "quill-ledger-connector";\nconst b = \'quill-ledger-connector\';\nconst c = `quill-ledger-connector`;\n')).toEqual([
      `1 ${QUILL}`,
      `2 ${QUILL} (occurrence 2)`,
      `3 ${QUILL} (occurrence 3)`,
    ]);
  });

  it("does not read a comment, a regular expression or a template part glued to a substitution; a scoped name is read", () => {
    const text = [
      '// "quill-ledger-connector"',
      '/* "quill-ledger-connector" */',
      "const a = `${value /*",
      '  "quill-ledger-connector"',
      "*/}`;",
      "const b = /quill-ledger-connector/;",
      'const c = "/connectors/x/quill-ledger-connector/setup";',
      'const d = "?q=quill-ledger-connector";',
      "const e = `quill-ledger-connector${suffix}`;",
      'const f = "@example-org/quill-ledger-connector";',
      'const g = "quill-ledger-connector";',
    ].join("\n");
    // A path (line 7), a query value (line 8) and the leaf of a scoped name (line 10) are parts and are read.
    expect(leaves(text)).toEqual([`7 ${QUILL}`, `8 ${QUILL} (occurrence 2)`, `10 ${QUILL} (occurrence 3)`, `11 ${QUILL} (occurrence 4)`]);
  });

  it("reports a JSX attribute value equal to a leaf", () => {
    expect(leaves('export const C = () => <Card slug="tide-planner-agent" />;\n')).toEqual([
      "1 tide-planner-agent (@example-org/tide-planner-agent)",
    ]);
  });

  it("reports JSX text whose trimmed whole text is a leaf, and no leaf inside a sentence", () => {
    const text = [
      "export const C = () => (",
      "  <div>",
      "    <code>tide-planner-agent</code>",
      "    <p>install tide-planner-agent now</p>",
      "    <span>",
      "      quill-ledger-connector",
      "    </span>",
      "  </div>",
      ");",
    ].join("\n");
    expect(leaves(text)).toEqual(["3 tide-planner-agent (@example-org/tide-planner-agent)", `6 ${QUILL}`]);
  });

  it("reports a whole-value string in every place the tree holds one", () => {
    const text = [
      'const a = { "quill-ledger-connector": 1 };',
      'const b = { ["quill-ledger-connector"]: 1 };',
      'import x from "quill-ledger-connector";',
      'enum E { A = "quill-ledger-connector" }',
      'type T = "quill-ledger-connector";',
      "type U = `quill-ledger-connector`;",
      'export const C = () => <Card slug={"quill-ledger-connector"} />;',
    ].join("\n");
    expect(leaves(text).map((l) => l.split(" ")[0])).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  it("reports a leaf that is one part of a path or a query, also in the literal spans of a template", () => {
    const text = [
      'const a = "/connectors/example-org/quill-ledger-connector/setup";',
      'const b = "quill-ledger-connector/index";',
      'const c = "./quill-ledger-connector";',
      'const d = "?q=quill-ledger-connector";',
      'const e = "a=quill-ledger-connector&b=1";',
      'const f = "#quill-ledger-connector";',
      'const j = "/x/@example-org/tide-planner-agent";',
    ].join("\n");
    expect(leaves(text).map((l) => l.split(" ")[0])).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  });

  it("does not read a leaf joined to other characters or glued to a substitution; a leaf after a scope part is read", () => {
    const text = [
      "const a = `quill-ledger-connector-${n}`;",
      "const b = `/x/quill-ledger-connector${q}`;",
      "const c = `${p}quill-ledger-connector/y`;",
      'const d = "quill-ledger-connector.json";',
      'const e = "quill-ledger-connector:x";',
      'const f = "quill-ledger-connector-v2";',
      'const g = "use quill-ledger-connector now";',
      'const h = "@example-org/quill-ledger-connector";',
      'const i = "@example-org/quill-ledger-connector/sub";',
      'const j = "/x/tide-planner-agent";',
    ].join("\n");
    // `"<leaf>:x"` (line 5) is a type id's pack part since the `:` separator (cinatra#4531 review 1 of #4961).
    expect(leaves(text)).toEqual([`5 ${QUILL}`, `8 ${QUILL} (occurrence 2)`, `9 ${QUILL} (occurrence 3)`, "10 tide-planner-agent (@example-org/tide-planner-agent)"]);
  });

  it("reports a leaf before a version range, before a type id, in a comma list and after an at sign", () => {
    const text = [
      'const a = "@example-org/quill-ledger-connector@^1.2.0";',
      'const b = "quill-ledger-connector@1.2.0";',
      'const c = "someone@quill-ledger-connector";',
      'const d = "@example-org/quill-ledger-connector:invoice";',
      'const e = "@example-org/report, @example-org/quill-ledger-connector";',
      'const f = "@example-org/report@1.0.0";',
      'const g = "use quill-ledger-connector now";',
    ].join("\n");
    expect(leaves(text).map((l) => l.split(" ")[0])).toEqual(["1", "2", "3", "4", "5"]);
  });

  it("a test helper or stub under a tests folder is out of the scan", () => {
    const root = mkdtempSync(path.join(tmpdir(), "border-tests-tree-"));
    try {
      for (const f of ["packages/x/tests/__stubs__/server-only.ts", "packages/x/tests/setup.ts", "packages/x/src/a.ts", "src/app/x/test/route.ts"]) {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), 'export const A = "quill-ledger-connector";\n');
      }
      const files = ["packages", "src"].flatMap((r) => gate.walkProductFiles(path.join(root, r), [], root)).map((f) => path.relative(root, f).split(path.sep).join("/"));
      expect(files.sort()).toEqual(["packages/x/src/a.ts", "src/app/x/test/route.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reads the assistant suffix of an agent package, and no leaf without a kind suffix", () => {
    expect(leaves('const a = "report";\nconst b = "sample-assistant";\n')).toEqual(["2 sample-assistant (@example-org/sample-assistant)"]);
  });

  it("does not read a declaration file (.d.ts, .d.mts, .d.cts) or a template with a substitution", () => {
    const text = 'type Connector = "quill-ledger-connector";\nconst a = `/x/${b}/quill-ledger-connector`;\n';
    expect(["src/lib/x.mts", "src/lib/x.d.ts", "src/lib/x.d.mts", "src/lib/x.d.cts"].map((f) => leaves(text, f).join("|"))).toEqual([`1 ${QUILL}`, "", "", ""]);
  });

  it("a file the parser cannot read fails closed with its name", () => {
    expect(leaves('const a = "quill-ledger-connector";\nconst = ;\n', "src/lib/broken.ts")).toEqual([
      expect.stringMatching(/^threw: \[core-extension-border\] .*src\/lib\/broken\.ts/),
    ]);
  });

  it("a file under the design fixture tree is out of the scan, like every fixture", () => {
    const root = mkdtempSync(path.join(tmpdir(), "border-fixture-tree-"));
    try {
      for (const f of ["src/app/design-fixtures/conformance/seed-data.ts", "src/lib/a.ts"]) {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), 'export const A = "quill-ledger-connector";\n');
      }
      const files = gate.walkProductFiles(path.join(root, "src"), [], root).map((f) => path.relative(root, f).split(path.sep).join("/"));
      expect(files).toEqual(["src/lib/a.ts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a leaf that is one part of a path or a query in a real template literal without a substitution", () => {
    const text = [
      "const a = `/connectors/example-org/quill-ledger-connector/setup`;",
      "const b = `?q=quill-ledger-connector`;",
      "const c = `@example-org/quill-ledger-connector@^1.2.0`;",
      "const d = `quill-ledger-connector.json`;",
    ].join("\n");
    expect(leaves(text)).toEqual([`1 ${QUILL}`, `2 ${QUILL} (occurrence 2)`, `3 ${QUILL} (occurrence 3)`]);
  });

  it("a stub under a __stubs__ folder that is not under a tests folder is out of the scan of this rule", () => {
    const root = mkdtempSync(path.join(tmpdir(), "border-stubs-tree-"));
    try {
      for (const f of ["packages/x/src/__stubs__/server-only.ts", "packages/x/src/a.ts"]) {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), 'export const A = "quill-ledger-connector";\n');
      }
      const found = gate
        .walkProductFiles(path.join(root, "packages"), [], root)
        .map((f) => path.relative(root, f).split(path.sep).join("/"))
        .sort()
        .flatMap((file) => leaves(readFileSync(path.join(root, file), "utf8"), file).map((l) => `${file} ${l}`));
      expect(found).toEqual([`packages/x/src/a.ts 1 ${QUILL}`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not read a fixture module or a test helper module in a product folder; the SDK fixture contract is read", () => {
    const text = 'export const A = "quill-ledger-connector";\n';
    const files = [
      "packages/chat/src/renderable-views/fixtures.ts",
      "packages/agent-ui-protocol/src/conformance-fixtures.ts",
      "packages/org-write-kernel/src/testing.ts",
      "packages/sdk-extensions/src/dev-fixtures.ts",
      "src/lib/x.ts",
    ];
    expect(files.map((f) => leaves(text, f).join("|"))).toEqual(["", "", "", `1 ${QUILL}`, `1 ${QUILL}`]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `src/lib/example-module.ts::${QUILL}`;
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing leaf recorded in a fixture ledger" });
    const growth = (base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };
    it("the base guard refuses a new entry of the rule and lets a shrink pass", () => {
      const grew = growth([e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      expect(growth([e(KEY), e(`${KEY} (occurrence 2)`)], [e(KEY)]).ok).toBe(true);
    });
    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      expect(found.length).toBeGreaterThan(0);
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#4873, stage 1: `single-package-declaration-reader`. A module of core value-imports a
// per-primitive declaration array (an export whose name ends `PrimitiveMetadata`) of a workspace
// package from outside that package. The package of a specifier is decided from facts: a relative
// path, a tsconfig path alias, or a workspace package name. Every case compares the whole list of
// details; a missing function or a throw shows as a line of the list, so on a tree without the rule
// a case fails by assertion.
describe("core/extension border — single-package-declaration-reader", () => {
  const RULE = "single-package-declaration-reader";
  type Readers = {
    scanSinglePackageDeclarationReaders?: (input: {
      file: string;
      text: string;
      workspaceDirs: Map<string, string>;
      aliases: { pattern: string; target: string }[];
    }) => Finding[];
  };
  const DIRS = new Map([
    ["@example-org/quill-primitives", "packages/quill-primitives"],
    ["@example-org/tide-runtime", "packages/tide-runtime"],
  ]);
  const ALIASES = [
    { pattern: "@/*", target: "src/*" },
    { pattern: "@example-org/quill-primitives/declarations", target: "packages/quill-primitives/src/declarations.ts" },
  ];
  const readers = (text: string, file = "src/lib/reader.ts"): string[] => {
    const run = (gate as unknown as Readers).scanSinglePackageDeclarationReaders;
    if (!run) return ["not a function"];
    try {
      return run({ file, text, workspaceDirs: DIRS, aliases: ALIASES })
        .filter((f) => f.rule === RULE)
        .map((f) => `${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };
  const QUILL = "quillPrimitiveMetadata (@example-org/quill-primitives)";

  it("reports a value import of another workspace package's array from src/, also renamed", () => {
    const text = [
      'import { quillPrimitiveMetadata } from "@example-org/quill-primitives";',
      'import { quillPrimitiveMetadata as declared } from "@example-org/quill-primitives/sub";',
      'import { tidePrimitiveMetadata, runTide } from "@example-org/tide-runtime";',
    ].join("\n");
    expect(readers(text)).toEqual([`1 ${QUILL}`, `2 ${QUILL} (occurrence 2)`, "3 tidePrimitiveMetadata (@example-org/tide-runtime)"]);
  });

  it("reports the same import from a module of another core package", () => {
    expect(readers('import { quillPrimitiveMetadata } from "@example-org/quill-primitives";\n', "packages/tide-runtime/src/reader.ts")).toEqual([`1 ${QUILL}`]);
  });

  it("does not report a type-only import, neither `import type` nor an inline `type` specifier", () => {
    const text = [
      'import type { quillPrimitiveMetadata } from "@example-org/quill-primitives";',
      'import { type QuillPrimitiveMetadata, type quillPrimitiveMetadata as q } from "@example-org/quill-primitives";',
      'import { type QuillPrimitiveMetadata as Q, quillPrimitiveMetadata } from "@example-org/quill-primitives";',
    ].join("\n");
    expect(readers(text)).toEqual([`3 ${QUILL}`]);
  });

  it("allows an import inside the declaring package: relative or by the package's own name", () => {
    const file = "packages/quill-primitives/src/registry/register.ts";
    const text = [
      'import { quillPrimitiveMetadata } from "../declarations";',
      'import { quillPrimitiveMetadata as again } from "./local";',
      'import { quillPrimitiveMetadata as self } from "@example-org/quill-primitives";',
      'import { quillPrimitiveMetadata as aliased } from "@example-org/quill-primitives/declarations";',
    ].join("\n");
    expect(readers(text, file)).toEqual([]);
  });

  it("a relative path that leaves the package names the package it reaches", () => {
    const text = 'import { quillPrimitiveMetadata } from "../../../quill-primitives/src/declarations";\n';
    expect(readers(text, "packages/tide-runtime/src/x/reader.ts")).toEqual([`1 ${QUILL}`]);
  });

  it("resolves a path alias: inside src/ it is allowed, from a package it names src/, and an alias into a package names that package", () => {
    const text = 'import { appPrimitiveMetadata } from "@/lib/declarations";\n';
    expect(readers(text, "src/lib/reader.ts")).toEqual([]);
    expect(readers(text, "packages/tide-runtime/src/reader.ts")).toEqual(["1 appPrimitiveMetadata (src/)"]);
    expect(readers('import { quillPrimitiveMetadata } from "@example-org/quill-primitives/declarations";\n')).toEqual([`1 ${QUILL}`]);
  });

  // A package's own root directory is a path of that package: `..` from `packages/x/src/` is `packages/x`.
  const rootReaders = (text: string, file: string): string[] => {
    const run = (gate as unknown as Readers).scanSinglePackageDeclarationReaders;
    if (!run) return ["not a function"];
    const dirs = new Map([
      ["@example-org/x", "packages/x"],
      ["@example-org/y", "packages/y"],
    ]);
    const aliases = [{ pattern: "@example-org/x-root", target: "packages/x" }];
    try {
      return run({ file, text, workspaceDirs: dirs, aliases })
        .filter((f) => f.rule === RULE)
        .map((f) => `${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };

  it("allows an import of the package's own root directory: from `..` and from `../index`", () => {
    const file = "packages/x/src/reader.ts";
    expect(rootReaders('import { fooPrimitiveMetadata } from "..";\n', file)).toEqual([]);
    expect(rootReaders('import { fooPrimitiveMetadata } from "../index";\n', file)).toEqual([]);
  });

  it("reports an import of another package's root directory", () => {
    expect(rootReaders('import { fooPrimitiveMetadata } from "../../y";\n', "packages/x/src/reader.ts")).toEqual([
      "1 fooPrimitiveMetadata (@example-org/y)",
    ]);
  });

  it("an exact path alias that targets a package directory names that package", () => {
    const text = 'import { fooPrimitiveMetadata } from "@example-org/x-root";\n';
    expect(rootReaders(text, "packages/x/src/reader.ts")).toEqual([]);
    expect(rootReaders(text, "src/lib/reader.ts")).toEqual(["1 fooPrimitiveMetadata (@example-org/x)"]);
  });

  it("a bare specifier that is no workspace package is another package", () => {
    expect(readers('import { remotePrimitiveMetadata } from "@other-scope/remote/deep";\n')).toEqual([
      "1 remotePrimitiveMetadata (@other-scope/remote)",
    ]);
  });

  it("reads only an imported name that ends with PrimitiveMetadata, whatever the local name", () => {
    const text = [
      'import { quillPrimitiveMetadataList, quillMetadata } from "@example-org/quill-primitives";',
      'import { quillPrimitiveMetadata as list } from "@example-org/quill-primitives";',
      'import { list as quillPrimitiveMetadata } from "@example-org/quill-primitives";',
    ].join("\n");
    expect(readers(text)).toEqual([`2 ${QUILL}`]);
  });

  it("stage 1 does not read a re-export, a namespace or default import, a dynamic import or a require", () => {
    const text = [
      'export { quillPrimitiveMetadata } from "@example-org/quill-primitives";',
      'import * as quill from "@example-org/quill-primitives";',
      'import quillPrimitiveMetadata from "@example-org/quill-primitives";',
      'const m = await import("@example-org/quill-primitives");',
      'const r = require("@example-org/quill-primitives").quillPrimitiveMetadata;',
      "export const all = [quill.quillPrimitiveMetadata, m, r];",
    ].join("\n");
    expect(readers(text, "src/lib/reader.mts")).toEqual([]);
  });

  it("does not read a declaration file, and reads a TSX and a JS module", () => {
    const text = 'import { quillPrimitiveMetadata } from "@example-org/quill-primitives";\n';
    expect(["src/lib/x.d.ts", "src/lib/x.d.mts", "src/app/x.tsx", "src/lib/x.mjs"].map((f) => readers(text, f).join("|"))).toEqual(["", "", `1 ${QUILL}`, `1 ${QUILL}`]);
  });

  // The fixture and test helper modules are named as for `pack-slug-in-core` (one predicate for both
  // rules): `fixtures.<ext>`, `conformance-fixtures.<ext>`, `testing.<ext>`; `dev-fixtures.ts` is read.
  describe("a value import of another package's array inside a module named …", () => {
    const text = 'import { fooPrimitiveMetadata } from "@example-org/quill-primitives";\n';
    it.each(["fixtures.ts", "conformance-fixtures.ts", "testing.ts"])("%s is not reported", (name) => {
      expect(readers(text, `packages/tide-runtime/src/${name}`)).toEqual([]);
    });
    it.each(["dev-fixtures.ts", "reader.ts"])("%s is reported", (name) => {
      expect(readers(text, `packages/tide-runtime/src/${name}`)).toEqual(["1 fooPrimitiveMetadata (@example-org/quill-primitives)"]);
    });
  });

  it("a file the parser cannot read fails closed with its name", () => {
    expect(readers('import { quillPrimitiveMetadata } from "@example-org/quill-primitives";\nconst = ;\n', "src/lib/broken.ts")).toEqual([
      expect.stringMatching(/^threw: \[core-extension-border\] .*src\/lib\/broken\.ts/),
    ]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `src/lib/reader.ts::${QUILL}`;
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing declaration reader recorded in a fixture ledger" });
    const growth = (base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("the base guard refuses a new entry of the rule and lets a shrink pass", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const grew = growth([e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      expect(growth([e(KEY), e(`${KEY} (occurrence 2)`)], [e(KEY)]).ok).toBe(true);
    });

    it("a fixture tree: the reader in src/ is a violation, the registering module is not, and an entry whose import is gone is stale", () => {
      const root = mkdtempSync(path.join(tmpdir(), "declaration-reader-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      try {
        spawnSync("git", ["init", "-q"], { cwd: root });
        const lock = JSON.stringify({ packages: [{ packageName: "@example-org/sample-agent" }] });
        put("cinatra-required-extensions.lock.json", lock);
        put("cinatra-dev-extensions.lock.json", lock);
        put(
          "packages/agents/src/synthetic-kind-table.ts",
          'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
        );
        put("packages/quill-primitives/package.json", JSON.stringify({ name: "@example-org/quill-primitives" }));
        put("packages/quill-primitives/src/declarations.ts", "export const quillPrimitiveMetadata = [] as const;\n");
        put("packages/quill-primitives/src/register.ts", 'import { quillPrimitiveMetadata } from "./declarations";\nexport const n = quillPrimitiveMetadata.length;\n');
        put("src/lib/reader.ts", 'import { quillPrimitiveMetadata } from "@example-org/quill-primitives";\nexport const n = quillPrimitiveMetadata.length;\n');
        const baselinePath = path.join(root, "ledger.json");
        const STALE = `src/lib/gone.ts::${QUILL}`;
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [e(STALE)] }));
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
        expect(r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([`src/lib/reader.ts:1 ${QUILL}`]);
        expect(r.stale).toEqual([`${RULE}::${STALE}`]);
        expect(gate.staleVerdict(r.stale).ok).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
      expect(doc.rules).toContain(RULE);
    }, 120_000);
  });
});

// cinatra#4531, stage 2: `pack-slug-in-core-template-span`. The literal text spans of a template with
// a substitution (head, middle, tail; cooked) are read with the stage 1 test, under their own rule id so
// that the base guard seeds the wider reading once and stage 1's entries stay shrink-only. A span is a
// fragment: a part counts only when a separator of the rule or the outer end of the whole template
// bounds it on both sides, never a substitution. Every case compares the whole list of details; on a
// tree without the reading a case fails by assertion.
describe("core/extension border — pack-slug-in-core-template-span", () => {
  const RULE = "pack-slug-in-core-template-span";
  type Leaves = { scanPackLeafLiterals?: (input: { file: string; text: string; packs: Set<string> }) => Finding[] };
  const SPAN_PACKS = new Set(["@example-org/quill-ledger-connector", "@example-org/tide-planner-agent"]);
  const spans = (text: string, file = "src/lib/x.tsx"): string[] => {
    const run = (gate as unknown as Leaves).scanPackLeafLiterals;
    if (!run) return ["not a function"];
    try {
      return run({ file, text, packs: SPAN_PACKS }).filter((f) => f.rule === RULE).map((f) => `${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const TIDE = "tide-planner-agent (@example-org/tide-planner-agent)";

  it("reports a leaf bounded by separators in the head, a middle and the tail of a template", () => {
    const text = [
      "const a = `/api/${x}/quill-ledger-connector/run`;",
      "const b = `quill-ledger-connector/${x}`;",
      "const c = `/a/${x}/tide-planner-agent/${y}/b`;",
      "const d = `?q=quill-ledger-connector&n=${n}`;",
      "const e = `${x}/@example-org/quill-ledger-connector@^1.0.0`;",
    ].join("\n");
    expect(spans(text)).toEqual([`1 ${QUILL}`, `2 ${QUILL} (occurrence 2)`, `3 ${TIDE}`, `4 ${QUILL} (occurrence 3)`, `5 ${QUILL} (occurrence 4)`]);
  });

  it("does not read a part that touches a substitution (a stated limit); the bounded part beside it is read", () => {
    const text = [
      "const a = `${x}quill-ledger-connector`;",
      "const b = `quill-ledger-connector${x}`;",
      "const c = `/x/${a}quill-ledger-connector/y`;",
      "const d = `/x/quill-ledger-connector${b}`;",
      "const e = `${p}-quill-ledger-connector/x`;",
      "const f = `quill-ledger-connector-${n}`;",
      "const g = `/a/${x}tide-planner-agent${y}/b`;",
      "const h = `${x}/quill-ledger-connector/${y}`;",
    ].join("\n");
    expect(spans(text)).toEqual([`8 ${QUILL}`]);
  });

  it("reads a tagged template, a template literal type and the cooked text of an escape", () => {
    const text = [
      "const a = sql`/x/${id}/quill-ledger-connector/`;",
      "type T = `/x/${string}/tide-planner-agent`;",
      "const c = `/x/${id}/quill\\u002Dledger-connector`;",
    ].join("\n");
    expect(spans(text)).toEqual([`1 ${QUILL}`, `2 ${TIDE}`, `3 ${QUILL} (occurrence 2)`]);
  });

  it("does not report a span under the stage 1 rule, and reads no declaration file", () => {
    const text = "const a = `/x/${b}/quill-ledger-connector`;\n";
    const run = (gate as unknown as Leaves).scanPackLeafLiterals;
    const rules = run ? run({ file: "src/lib/x.ts", text, packs: SPAN_PACKS }).map((f) => f.rule) : ["not a function"];
    expect(rules).toEqual([RULE]);
    expect(["src/lib/x.ts", "src/lib/x.d.ts"].map((f) => spans(text, f).join("|"))).toEqual([`1 ${QUILL}`, ""]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `src/lib/example-module.ts::${QUILL}`;
    const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 1 never grows", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      expect(growth(withoutRule, [], [e(KEY, "pack-slug-in-core")]).growth).toEqual([`new entry: pack-slug-in-core::${KEY}`]);
    });

    it("a fixture tree: a span finding outside the ledger is a violation, and an entry whose span is gone is stale", () => {
      const root = mkdtempSync(path.join(tmpdir(), "border-template-span-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      try {
        spawnSync("git", ["init", "-q"], { cwd: root });
        const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
        put("cinatra-required-extensions.lock.json", lock);
        put("cinatra-dev-extensions.lock.json", lock);
        put(
          "packages/agents/src/synthetic-kind-table.ts",
          'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
        );
        put("src/lib/route.ts", "export const url = (id: string) => `/api/${id}/quill-ledger-connector/run`;\n");
        const baselinePath = path.join(root, "ledger.json");
        const STALE = `src/lib/gone.ts::${QUILL}`;
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [e(STALE)] }));
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
        expect(r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([`src/lib/route.ts:1 ${QUILL}`]);
        expect(r.stale).toEqual([`${RULE}::${STALE}`]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#4531, stage 3: `pack-slug-in-core-regex`. The pattern of a regular expression literal is read
// under its own rule id, so that the base guard seeds the reading once and the entries of stages 1 and 2
// stay shrink-only. A leaf counts where it stands as a whole name (no letter, digit, `-` or `_` beside
// it; a backslash before a `-` is removed first). Every case compares the whole list of details; on a
// tree without the reading a case fails by assertion.
describe("core/extension border — pack-slug-in-core-regex", () => {
  const RULE = "pack-slug-in-core-regex";
  type Leaves = { scanPackLeafLiterals?: (input: { file: string; text: string; packs: Set<string> }) => Finding[] };
  const REGEX_PACKS = new Set(["@example-org/quill-ledger-connector", "@example-org/tide-planner-agent"]);
  const regexes = (text: string, file = "src/lib/x.ts"): string[] => {
    const run = (gate as unknown as Leaves).scanPackLeafLiterals;
    if (!run) return ["not a function"];
    try {
      return run({ file, text, packs: REGEX_PACKS }).filter((f) => f.rule === RULE).map((f) => `${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const TIDE = "tide-planner-agent (@example-org/tide-planner-agent)";

  it("reports a leaf that stands as a whole name in the pattern, an escaped hyphen and a word-boundary escape included", () => {
    const text = [
      "const a = /^\\/api\\/quill-ledger-connector\\//;",
      "const b = /^quill\\-ledger\\-connector$/;",
      "const c = /\\btide-planner-agent\\b/i;",
      "const d = /^@example-org\\/quill-ledger-connector(?:@.+)?$/;",
      "if (/(tide-planner-agent|quill-ledger-connector)/.test(x)) run();",
    ].join("\n");
    expect(regexes(text)).toEqual([
      `1 ${QUILL}`,
      `2 ${QUILL} (occurrence 2)`,
      `3 ${TIDE}`,
      `4 ${QUILL} (occurrence 3)`,
      `5 ${TIDE} (occurrence 2)`,
      `5 ${QUILL} (occurrence 4)`,
    ]);
  });

  it("does not report a leaf joined to a name character or a name split by regular expression syntax (a stated limit); the bounded leaf beside them is read", () => {
    const text = [
      "const a = /xquill-ledger-connector/;",
      "const b = /quill-ledger-connector-v2/;",
      "const c = /quill-ledger-connector_x/;",
      "const d = /9tide-planner-agent/;",
      "const e = /quill-ledger-(connector|agent)/;",
      "const f = /quill[-]ledger-connector/;",
      "const g = /TIDE-PLANNER-AGENT/i;",
      "const h = /\\\\btide-planner-agent/;",
      "const i = n / 2 / 3;",
      "const j = /^\\/quill-ledger-connector\\/(?:quill-ledger-connector-v2)?$/;",
    ].join("\n");
    expect(regexes(text)).toEqual([`10 ${QUILL}`]);
  });

  it("treats any Unicode letter or digit as a name character on both sides of the leaf, and still reads a leaf bounded by a space or a regular expression escape", () => {
    const text = [
      "const a = /équill-ledger-connector/;",
      "const b = /quill-ledger-connectoré/;",
      "const c = /Ωquill-ledger-connector/;",
      "const d = /quill-ledger-connector\u0663/;",
      "const e = /\u{1D400}quill-ledger-connector/u;",
      "const f = / quill-ledger-connector /;",
      "const g = /\\bquill-ledger-connector\\b/;",
    ].join("\n");
    expect(regexes(text)).toEqual([`6 ${QUILL}`, `7 ${QUILL} (occurrence 2)`]);
  });

  it("leaves strings and `new RegExp(...)` to stage 1, and reads no declaration or fixture module", () => {
    const text = 'const a = new RegExp("quill-ledger-connector");\nconst b = /\\/quill-ledger-connector\\//;\n';
    const run = (gate as unknown as Leaves).scanPackLeafLiterals;
    const rules = run ? run({ file: "src/lib/x.ts", text, packs: REGEX_PACKS }).map((f) => `${f.line} ${f.rule}`) : ["not a function"];
    expect(rules).toEqual(["1 pack-slug-in-core", `2 ${RULE}`]);
    expect(["src/lib/x.ts", "src/lib/x.d.ts", "src/lib/fixtures.ts"].map((f) => regexes(text, f).join("|"))).toEqual([`2 ${QUILL}`, "", ""]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `src/lib/example-module.ts::${QUILL}`;
    const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stages 1 and 2 never grow", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      expect(growth(withoutRule, [], [e(KEY, "pack-slug-in-core")]).growth).toEqual([`new entry: pack-slug-in-core::${KEY}`]);
      expect(growth(withoutRule, [], [e(KEY, "pack-slug-in-core-template-span")]).growth).toEqual([
        `new entry: pack-slug-in-core-template-span::${KEY}`,
      ]);
    });

    it("a fixture tree: a regular expression finding outside the ledger is a violation, and an entry whose literal is gone is stale", () => {
      const root = mkdtempSync(path.join(tmpdir(), "border-regex-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      try {
        spawnSync("git", ["init", "-q"], { cwd: root });
        const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
        put("cinatra-required-extensions.lock.json", lock);
        put("cinatra-dev-extensions.lock.json", lock);
        put(
          "packages/agents/src/synthetic-kind-table.ts",
          'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
        );
        put("src/lib/route.ts", "export const isPack = (p: string) => /^\\/api\\/quill-ledger-connector\\//.test(p);\n");
        const baselinePath = path.join(root, "ledger.json");
        const STALE = `src/lib/gone.ts::${QUILL}`;
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [e(STALE)] }));
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
        expect(r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([`src/lib/route.ts:1 ${QUILL}`]);
        expect(r.stale).toEqual([`${RULE}::${STALE}`]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#4531, stage 4: `pack-slug-in-core-json`. Core's own `.json` files in src/ and packages/ are
// read with `JSON.parse` (a tsconfig through TypeScript's config reader); every string value and every
// object key is judged as stage 1 judges a string. A file that does not parse is a finding ("form not
// read yet"). Every case compares the whole list of details; on a tree without the reading a case fails
// by assertion.
describe("core/extension border — pack-slug-in-core-json", () => {
  const RULE = "pack-slug-in-core-json";
  type Json = { scanPackLeafJson?: (input: { file: string; text: string; packs: Set<string> }) => Finding[] };
  const JSON_PACKS = new Set(["@example-org/quill-ledger-connector", "@example-org/tide-planner-agent"]);
  const SCOPED = [...JSON_PACKS][0];
  const jsonLeaves = (text: string, file = "packages/x/package.json"): string[] => {
    const run = (gate as unknown as Json).scanPackLeafJson;
    if (!run) return ["not a function"];
    try {
      return run({ file, text, packs: JSON_PACKS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const TIDE = "tide-planner-agent (@example-org/tide-planner-agent)";

  it("reports a leaf in a string value or an object key at any depth, with the JSON Pointer of the token", () => {
    const text = JSON.stringify({
      name: "x",
      dependencies: { [SCOPED]: "workspace:*" },
      routes: [{ path: "/api/quill-ledger-connector/run" }, "tide-planner-agent"],
      nested: { a: { b: ["?q=quill-ledger-connector"] } },
    });
    expect(jsonLeaves(text)).toEqual([
      `${RULE} 1 ${QUILL} at /dependencies/@example-org~1quill-ledger-connector (key)`,
      `${RULE} 1 ${QUILL} at /routes/0/path`,
      `${RULE} 1 ${TIDE} at /routes/1`,
      `${RULE} 1 ${QUILL} at /nested/a/b/0`,
    ]);
  });

  it("does not report a leaf joined to other characters, a number, a boolean or an ordinary word", () => {
    const text = JSON.stringify({
      a: "quill-ledger-connector-v2",
      b: "use quill-ledger-connector now",
      c: 42,
      d: true,
      e: null,
      "quill-ledger-connector.json": "x",
    });
    expect(jsonLeaves(text)).toEqual([]);
  });

  it("reads a tsconfig with comments and trailing commas, a file with a byte order mark, and reports a file that does not parse", () => {
    const tsconfig = '{\n  // a comment\n  "compilerOptions": { "paths": { "x": ["../quill-ledger-connector/src"], }, },\n}\n';
    expect(jsonLeaves(tsconfig, "packages/x/tsconfig.build.json")).toEqual([
      `${RULE} 1 ${QUILL} at /compilerOptions/paths/x/0`,
    ]);
    expect(jsonLeaves('﻿{"a":"tide-planner-agent"}', "src/lib/x.json")).toEqual([`${RULE} 1 ${TIDE} at /a`]);
    const broken = jsonLeaves('{ "a": "quill-ledger-connector", }', "src/lib/x.json");
    expect(broken.length).toBe(1);
    expect(broken[0]).toMatch(new RegExp(`^${RULE} 1 form not read yet \\(the file does not parse as JSON: `));
  });

  it("names a JSON file of core's own by its name: no test, spec or fixture file", () => {
    const accept = (gate as unknown as { isProductJsonFile?: (n: string) => boolean }).isProductJsonFile;
    const names = ["package.json", "tsconfig.json", "x.schema.json", "x.test.json", "x.spec.json", "x.fixture.json", "x.stories.json", "fixtures.json", "conformance-fixtures.json", "testing.json", "vitest.aliases.json", "vite.config.json", "x.ts"];
    expect(accept ? names.filter((n) => accept(n)) : ["not a function"]).toEqual(["package.json", "tsconfig.json", "x.schema.json"]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `src/lib/example.json::${QUILL} at /a`;
    const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stages 1 to 3 never grow", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      for (const other of ["pack-slug-in-core", "pack-slug-in-core-template-span", "pack-slug-in-core-regex"]) {
        expect(growth(withoutRule, [], [e(KEY, other)]).growth).toEqual([`new entry: ${other}::${KEY}`]);
      }
    });

    it("a fixture tree: a JSON finding outside the ledger is a violation, a broken file is reported, the excluded places are not read, and an entry whose value is gone is stale", () => {
      const root = mkdtempSync(path.join(tmpdir(), "border-json-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      try {
        spawnSync("git", ["init", "-q"], { cwd: root });
        const lock = JSON.stringify({ packages: [{ packageName: SCOPED }] });
        put("cinatra-required-extensions.lock.json", lock);
        put("cinatra-dev-extensions.lock.json", lock);
        put(
          "packages/agents/src/synthetic-kind-table.ts",
          'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
        );
        const ref = JSON.stringify({ dependencies: { [SCOPED]: "^1.0.0" } });
        put("packages/agents/package.json", ref);
        put("src/lib/broken.json", "{ not json");
        put("src/lib/authz/__generated__/inventory.json", ref);
        put("src/lib/__tests__/x.json", ref);
        put("src/lib/x.fixture.json", ref);
        put("root-config.json", ref);
        const baselinePath = path.join(root, "ledger.json");
        const STALE = `src/lib/gone.json::${QUILL} at /a`;
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [e(STALE)] }));
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
        const v = r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`).sort();
        expect(v.length).toBe(2);
        expect(v[0]).toBe(`packages/agents/package.json:1 ${QUILL} at /dependencies/@example-org~1quill-ledger-connector (key)`);
        expect(v[1]).toMatch(/^src\/lib\/broken\.json:1 form not read yet \(the file does not parse as JSON: /);
        expect(r.stale).toEqual([`${RULE}::${STALE}`]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#4531, stage 5: `pack-slug-in-core-root-json`. Core's own `.json` files that are direct
// children of the repository root are read with stage 4's reading under their own rule id. The set
// read is the directory listing minus the exact names in ROOT_JSON_EXCLUDED_FILES; package.json's pack
// lists and tsconfig.json's generated alias map are left out by exact JSON Pointer. On a tree without
// the reading every case fails by assertion.
describe("core/extension border — pack-slug-in-core-root-json", () => {
  const RULE = "pack-slug-in-core-root-json";
  const SCOPED = "@example-org/quill-ledger-connector";
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  type Root = { ROOT_JSON_EXCLUDED_FILES?: Map<string, string>; ROOT_JSON_EXCLUDED_POINTERS?: Map<string, string[]> };
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });

  // A fixture tree with the pack named in a lock, a kind table (the gate fails closed without one)
  // and the given root files; returns the rule's findings as `file:line detail`, sorted.
  const rootFindings = (files: Record<string, string>): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-root-json-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      // Both locks name the pack (a key and a value would be findings if they were read).
      const lock = JSON.stringify({ packages: [{ packageName: SCOPED, repo: "example-org/quill-ledger-connector" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      return r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const ref = JSON.stringify({ dependencies: { [SCOPED]: "^1.0.0" }, routes: ["/api/quill-ledger-connector/run"] });
  const refFindings = (file: string) => [
    `${file}:1 ${QUILL} at /dependencies/@example-org~1quill-ledger-connector (key)`,
    `${file}:1 ${QUILL} at /routes/0`,
  ];

  it("reports a leaf in a root file's value or key, and nothing in a neutral root file", () => {
    const neutral = JSON.stringify({ extends: ["config:recommended"], labels: ["deps"] });
    expect(rootFindings({ "components.json": ref, "renovate.json": neutral })).toEqual(refFindings("components.json"));
  });

  it("does not read the exactly named excluded files, and reads a file whose name only resembles one", () => {
    const excluded = (gate as unknown as Root).ROOT_JSON_EXCLUDED_FILES;
    expect(excluded ? [...excluded.keys()].sort() : ["not a map"]).toEqual([
      "cinatra-dev-extensions.lock.json",
      "cinatra-required-extensions.lock.json",
      "design-select.json",
    ]);
    // The two locks are written by the fixture itself; they name the pack and are not read.
    const got = rootFindings({
      "design-select.json": ref,
      "old-cinatra-dev-extensions.lock.json": ref,
    });
    expect(got).toEqual(refFindings("old-cinatra-dev-extensions.lock.json"));
  });

  it("does not read package.json's three pack lists nor tsconfig.json's alias map, and reads the rest of both files", () => {
    const pointers = (gate as unknown as Root).ROOT_JSON_EXCLUDED_POINTERS;
    expect(pointers ? Object.fromEntries(pointers) : "not a map").toEqual({
      "package.json": ["/cinatra/extensions", "/cinatra/systemExtensions", "/cinatra/devExtensions"],
      "tsconfig.json": ["/compilerOptions/paths"],
    });
    const pkg = JSON.stringify({
      name: "host",
      dependencies: { [SCOPED]: "workspace:*" },
      cinatra: {
        extensions: [SCOPED],
        systemExtensions: [SCOPED],
        devExtensions: { [SCOPED]: { source: "quill-ledger-connector" } },
        installProfiles: { base: [SCOPED] },
      },
    });
    const tsconfig =
      '{\n  // comments, as tsc reads them\n  "compilerOptions": {\n' +
      '    "paths": { "@example-org/quill-ledger-connector": ["./extensions/quill-ledger-connector/src"] },\n' +
      '    "types": ["quill-ledger-connector"],\n  },\n}\n';
    expect(rootFindings({ "package.json": pkg, "tsconfig.json": tsconfig })).toEqual([
      `package.json:1 ${QUILL} at /cinatra/installProfiles/base/0`,
      `package.json:1 ${QUILL} at /dependencies/@example-org~1quill-ledger-connector (key)`,
      `tsconfig.json:1 ${QUILL} at /compilerOptions/types/0`,
    ]);
    // The pointers bind one file each: the same places in another root file are read.
    expect(rootFindings({ "tsconfig.build.json": tsconfig })).toEqual([
      `tsconfig.build.json:1 ${QUILL} at /compilerOptions/paths/@example-org~1quill-ledger-connector (key)`,
      `tsconfig.build.json:1 ${QUILL} at /compilerOptions/paths/@example-org~1quill-ledger-connector/0`,
      `tsconfig.build.json:1 ${QUILL} at /compilerOptions/types/0`,
    ]);
  });

  it("reports a root file that does not parse, and a root JSON file with comments that is not a tsconfig/jsconfig", () => {
    const got = rootFindings({ "knip.json": "{ not json", ".mcp.json": '{\n  // a comment\n  "a": "x"\n}\n' });
    expect(got.length).toBe(2);
    expect(got[0]).toMatch(/^\.mcp\.json:1 form not read yet \(the file does not parse as JSON: /);
    expect(got[1]).toMatch(/^knip\.json:1 form not read yet \(the file does not parse as JSON: /);
  });

  it("reads a new root file by default and no file in a subdirectory outside src/ and packages/", () => {
    const got = rootFindings({
      "brand-new-settings.json": ref,
      "config/x.json": ref,
      "scripts/x.json": ref,
      ".github/x.json": ref,
      "x.test.json": ref,
    });
    expect(got).toEqual(refFindings("brand-new-settings.json"));
  });

  describe("the ledger of this rule", () => {
    const KEY = `package.json::${QUILL} at /a`;
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 4 never grows", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const other = "pack-slug-in-core-json";
      expect(growth(withoutRule, [], [e(KEY, other)]).growth).toEqual([`new entry: ${other}::${KEY}`]);
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#4531, stage 6: `pack-slug-in-core-config-json`. Core's own `.json` files under the root
// directory config/, at any depth, are read with stage 4's reading under their own rule id. The set
// read is the directory walk at run time minus the exact paths in CONFIG_JSON_EXCLUDED_FILES (the build
// config manifest). On a tree without the reading every case fails by assertion.
describe("core/extension border — pack-slug-in-core-config-json", () => {
  const RULE = "pack-slug-in-core-config-json";
  const SCOPED = "@example-org/quill-ledger-connector";
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const MANIFEST = "config/build-config.manifest.json";
  type Config = { CONFIG_JSON_EXCLUDED_FILES?: Map<string, string> };
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });

  // A fixture tree with the pack named in a lock, a kind table (the gate fails closed without one)
  // and the given files; returns the rule's findings as `file:line detail`, sorted.
  const configFindings = (files: Record<string, string>): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-config-json-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: SCOPED }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      return r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const ref = JSON.stringify({ dependencies: { [SCOPED]: "^1.0.0" }, routes: ["/api/quill-ledger-connector/run"] });
  const refFindings = (file: string) => [
    `${file}:1 ${QUILL} at /dependencies/@example-org~1quill-ledger-connector (key)`,
    `${file}:1 ${QUILL} at /routes/0`,
  ];

  it("reports a leaf in a config file's value or key, and nothing in a neutral config file", () => {
    const neutral = JSON.stringify({ note: "core's own settings", callers: [{ file: "src/lib/x.ts", calls: 2 }] });
    expect(configFindings({ "config/ledger.json": ref, "config/neutral.json": neutral })).toEqual(refFindings("config/ledger.json"));
  });

  it("does not read the build config manifest by its exact path, and reads a file of the same name elsewhere under config/", () => {
    const excluded = (gate as unknown as Config).CONFIG_JSON_EXCLUDED_FILES;
    expect(excluded ? [...excluded.keys()] : ["not a map"]).toEqual([MANIFEST]);
    const manifest = JSON.stringify({
      "//": [`${SCOPED} is generated into tsconfig.json`],
      tsconfigPaths: [{ alias: SCOPED, target: "./extensions/example-org/quill-ledger-connector/src/index.ts" }],
      nextServerExternalPackages: [{ comment: SCOPED }, { package: SCOPED }],
    });
    expect(configFindings({ [MANIFEST]: manifest, "config/other/build-config.manifest.json": ref })).toEqual(
      refFindings("config/other/build-config.manifest.json"),
    );
  });

  it("reports a config file that does not parse", () => {
    const got = configFindings({ "config/broken.json": "{ not json" });
    expect(got.length).toBe(1);
    expect(got[0]).toMatch(/^config\/broken\.json:1 form not read yet \(the file does not parse as JSON: /);
  });

  it("reads a nested config subdirectory and a new config file by default, through the name filter and the directory skips", () => {
    const got = configFindings({
      "config/upgrade/deep/matrix.json": ref,
      "config/brand-new-settings.json": ref,
      "config/x.test.json": ref,
      "config/__fixtures__/x.json": ref,
    });
    expect(got).toEqual([...refFindings("config/brand-new-settings.json"), ...refFindings("config/upgrade/deep/matrix.json")]);
  });

  it("reads no other root subdirectory and no root file under this rule, only config/", () => {
    const got = configFindings({
      "config/x.json": ref,
      "scripts/x.json": ref,
      ".github/x.json": ref,
      "docker/x.json": ref,
      "configs/x.json": ref,
      "components.json": ref,
    });
    expect(got).toEqual(refFindings("config/x.json"));
  });

  describe("the ledger of this rule", () => {
    const KEY = `config/ledger.json::${QUILL} at /a`;
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 5 never grows", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const other = "pack-slug-in-core-root-json";
      expect(growth(withoutRule, [], [e(KEY, other)]).growth).toEqual([`new entry: ${other}::${KEY}`]);
    });

    it("the real tree: every finding of the rule is recorded, nothing else is, and the manifest is not read", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.every((k) => k.startsWith("config/") && !k.startsWith(`${MANIFEST}::`))).toBe(true);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#5356, stage 1: `pack-short-name-set-in-core`. A closed set in core that holds the short names
// (package leaf without its kind suffix) of two or more pinned extensions that are not artifacts.
describe("core/extension border — pack-short-name-set-in-core", () => {
  const RULE = "pack-short-name-set-in-core";
  const PACKS_HERE = [
    "@example-org/quill-connector",
    "@example-org/brisk-connector",
    "@example-org/orbit-desk-agent",
    "@example-org/note-connector",
    "@example-org/paper-artifact",
    "@example-org/glass-artifacts",
  ];
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing set recorded in a fixture ledger" });

  // A fixture tree with the packs in the locks, a kind table (the gate fails closed without one) and the
  // given files; returns the rule's findings as `file:line detail`, sorted.
  const setFindings = (files: Record<string, string>): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-short-name-set-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: PACKS_HERE.map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      return r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const one = (text: string) => setFindings({ "src/lib/x.ts": text });

  it("finds two short names in an array, a Set, a z.enum list, a union type, switch cases, one condition and object keys", () => {
    expect(one('export const A = ["quill", "brisk"];\n')).toEqual(["src/lib/x.ts:1 brisk, quill (array literal)"]);
    expect(one('export const S = new Set(["quill", "orbit-desk", "other"]);\n')).toEqual([
      "src/lib/x.ts:1 orbit-desk, quill (array literal)",
    ]);
    expect(one('import { z } from "zod";\nexport const Z = z.enum(["brisk", "quill"]);\n')).toEqual([
      "src/lib/x.ts:2 brisk, quill (array literal)",
    ]);
    expect(one('export type Site = "quill" | "brisk" | "custom";\n')).toEqual(["src/lib/x.ts:1 brisk, quill (union type)"]);
    expect(
      one('export function f(k: string) {\n  switch (k) {\n    case "quill":\n      return 1;\n    case "brisk":\n      return 2;\n  }\n  return 0;\n}\n'),
    ).toEqual(["src/lib/x.ts:2 brisk, quill (switch cases)"]);
    expect(one('export const ok = (k: string) => k === "quill" || (k !== "x" && "brisk" == k);\n')).toEqual([
      "src/lib/x.ts:1 brisk, quill (one condition)",
    ]);
    expect(one('export const T = {\n  quill: 1,\n  "brisk": 2,\n  other: 3,\n};\n')).toEqual(["src/lib/x.ts:1 brisk, quill (object keys)"]);
  });

  it("counts each set once, and a second equal set in the same file by its occurrence", () => {
    expect(one('export type A = "quill" | "brisk";\nexport type B = "brisk" | "quill";\n')).toEqual([
      "src/lib/x.ts:1 brisk, quill (union type)",
      "src/lib/x.ts:2 brisk, quill (union type) (occurrence 2)",
    ]);
  });

  it("does not find an everyday word in a single comparison or in a set with no second short name", () => {
    expect(
      one(
        'export const a = (k: string) => k === "note";\n' +
          'export const b = ["note", "draft", "note"];\n' +
          'export type C = "note" | "todo";\n' +
          'export const d = { note: 1, draft: 2 };\n' +
          'export const e = (k: string) => { switch (k) { case "note": return 1; default: return 0; } };\n',
      ),
    ).toEqual([]);
  });

  it("does not find artifact short names, which name a kind of content core may name too", () => {
    expect(one('export type Part = "paper" | "glass";\nexport const P = ["paper", "glass", "quill"];\n')).toEqual([]);
  });

  it("does not find a renamed variable, a destructuring pattern, a comment, a sentence or an import", () => {
    expect(
      one(
        'import quill from "quill";\nimport brisk from "brisk";\n' +
          "export const list = [quill, brisk];\n" +
          "export function g(x: { quill: number; brisk: number }) {\n" +
          "  const { quill: a, brisk: b } = x;\n" +
          "  let quill = 0, brisk = 0;\n" +
          "  ({ quill, brisk } = x);\n" +
          "  return a + b + quill + brisk;\n" +
          "}\n" +
          '// ["quill", "brisk"]\n' +
          'export const text = "quill and brisk";\n' +
          'export const joined = ["quill-x", "brisk-y"];\n',
      ),
    ).toEqual([]);
  });

  // The invariant: equivalent spellings of one set give exactly one finding with the same text, so a
  // refactor between them never changes the recorded list.
  const SPELLINGS: Record<string, string[]> = {
    "brisk, quill (array literal)": [
      'export const A = ["quill", "brisk"];',
      'export const A = [("quill"), ("brisk")];',
      'export const A = ["quill" as const, "brisk" as const];',
      'export const A = ["quill", "brisk"] as const;',
      'export const A = ["quill", "brisk"] satisfies readonly string[];',
      'export const A = [<const>"quill", `brisk`];',
      'export const A = new Set(["quill" as const, "brisk"]);',
      'export const A = (["quill", "brisk"] as string[])!;',
    ],
    "brisk, quill (object keys)": [
      "export const T = { quill: 1, brisk: 2 };",
      'export const T = { "quill": 1, "brisk": 2 };',
      'export const T = { ["quill"]: 1, ["brisk" as const]: 2 };',
      "export const T = { quill() { return 1; }, brisk() { return 2; } };",
      "export const T = { get quill() { return 1; }, set brisk(v: number) { void v; } };",
      "const quill = 1;\nconst brisk = 2;\nexport const T = { quill, brisk };",
      "export const T = { async quill() { return 1; }, *brisk() { yield 2; } };",
    ],
    "brisk, quill (one condition)": [
      'export const c = (p: string) => p === "quill" || p === "brisk";',
      'export const c = (p: string) => (p === "quill") || ((p === "brisk"));',
      'export const c = (p: string) => !(p === "quill") && !(p === "brisk");',
      'export const c = (p: string) => !(p === "quill" || p === "brisk");',
      'export const c = (p: string) => p !== "quill" && p !== "brisk";',
      'export const c = (p: string, flag: boolean) => flag && ((p === "quill" || p === "brisk") as boolean);',
      'export const c = (p: string | null) => p! === ("quill" as const) || !!(p === "brisk")!;',
      'export const c = (p: string, f: boolean) => !(f && !(p === "quill")) || (p === "brisk" satisfies boolean);',
    ],
    "brisk, quill (union type)": [
      'export type U = "quill" | "brisk";',
      'export type U = ("quill") | ("brisk");',
      'export type U = "quill" | ("brisk" | "other");',
      'export type U = | "quill" | "brisk";',
    ],
    "brisk, quill (switch cases)": [
      'export const s = (k: string) => { switch (k) { case "quill": return 1; case "brisk": return 2; } return 0; };',
      'export const s = (k: string) => { switch (k) { case ("quill"): return 1; case "brisk" as const: return 2; } return 0; };',
    ],
  };
  for (const [detail, texts] of Object.entries(SPELLINGS)) {
    it(`every equivalent spelling of one set gives exactly one finding: ${detail}`, () => {
      for (const text of texts) {
        expect({ text, got: one(`${text}\n`).map((f) => f.replace(/^src\/lib\/x\.ts:\d+ /, "")) }).toEqual({ text, got: [detail] });
      }
    });
  }

  // The invariant at a condition's border: an operand of `&&`, `||`, `??` or `!` that is not a
  // comparison is read exactly as if it stood alone, so a set placed there gives the same one finding.
  const OPERAND_SETS: Record<string, string> = {
    '["quill", "brisk"]': "brisk, quill (array literal)",
    'new Set(["quill", "brisk"])': "brisk, quill (array literal)",
    'z.enum(["quill", "brisk"])': "brisk, quill (array literal)",
    "({ quill: 1, brisk: 2 })": "brisk, quill (object keys)",
    '(() => { switch (k) { case "quill": return 1; case "brisk": return 2; } return 0; })': "brisk, quill (switch cases)",
    'ok(k === "quill" || k === "brisk")': "brisk, quill (one condition)",
  };
  const PLACEMENTS = [
    (x: string) => x,
    (x: string) => `flag && ${x}`,
    (x: string) => `${x} && flag`,
    (x: string) => `flag || ${x}`,
    (x: string) => `${x} || flag`,
    (x: string) => `flag ?? ${x}`,
    (x: string) => `${x} ?? flag`,
    (x: string) => `!${x}`,
    (x: string) => `!(${x})`,
    (x: string) => `flag && (${x} as unknown)`,
    (x: string) => `(flag || (${x})!) && other`,
    (x: string) => `!(flag && !(${x} satisfies unknown))`,
  ];
  const PRELUDE = "declare const flag: any, other: any, k: string, z: any;\ndeclare function ok(b: unknown): boolean;\n";
  for (const [set, detail] of Object.entries(OPERAND_SETS)) {
    it(`a set as an operand of a condition gives the same one finding as alone: ${detail} from ${set.slice(0, 24)}`, () => {
      for (const place of PLACEMENTS) {
        const text = `${PRELUDE}export const v = ${place(set)};\n`;
        expect({ text, got: one(text) }).toEqual({ text, got: [`src/lib/x.ts:3 ${detail}`] });
      }
    });
  }

  it("a condition whose comparisons form a set, plus a set as an operand, gives exactly two findings", () => {
    const others: Record<string, string> = {
      '["orbit-desk", "note"]': "note, orbit-desk (array literal)",
      "({ note: 1, 'orbit-desk': 2 })": "note, orbit-desk (object keys)",
      'ok(k === "orbit-desk" || k === "note")': "note, orbit-desk (one condition)",
    };
    for (const [set, detail] of Object.entries(others)) {
      for (const text of [
        `${PRELUDE}export const v = (k === "quill" || k === "brisk") && ${set};\n`,
        `${PRELUDE}export const v = ${set} || !(k !== "quill" && k !== "brisk");\n`,
      ]) {
        expect({ text, got: one(text) }).toEqual({
          text,
          got: ["src/lib/x.ts:3 brisk, quill (one condition)", `src/lib/x.ts:3 ${detail}`].sort(),
        });
      }
    }
  });

  it("a condition ends at a call argument, a ternary branch and a statement border", () => {
    expect(one('export const a = (p: string) => ok(p === "quill") || ok(p === "brisk");\ndeclare function ok(b: boolean): boolean;\n')).toEqual([]);
    expect(one('export const b = (p: string) => (p === "quill" ? 1 : p === "brisk" ? 2 : 0);\n')).toEqual([]);
    expect(one('export function c(p: string) {\n  if (p === "quill") return 1;\n  if (p === "brisk") return 2;\n  return 0;\n}\n')).toEqual([]);
    expect(one('export const d = (p: string) => ok(p === "quill" || p === "brisk") && p === "x";\ndeclare function ok(b: boolean): boolean;\n')).toEqual([
      "src/lib/x.ts:1 brisk, quill (one condition)",
    ]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::brisk, quill (union type)";
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#5354, stage 1: `pack-named-core-tool`. A tool that core registers itself by
// `server.registerTool("<name>", ...)` under a name that STARTS with two or more leading words of one
// pinned package's name is a finding, one per name and file. The candidates are the `mcp` rows of the
// authz inventory; a row counts only when the parsed file holds such a call with that name. Made-up
// names only. A missing function or a throw shows as a line of the compared list, so on a tree
// without the rule a case fails by assertion.
// cinatra#5354: a pack-named tool that core registers as a key of a tool table. Every case runs the
// whole check (scanRepository) on a made-up tree with made-up packages under the scope `example-org`.
// The tables are found from the tree's own registration loop, never from inventory rows: the only rows
// passed are those of explicit `server.registerTool("<name>", ...)` calls, as the inventory has them.
describe("core/extension border — pack-named-core-tool-table", () => {
  const RULE = "pack-named-core-tool-table";
  const PACKS = ["@example-org/quill-ledger-agent", "@example-org/maple-notes-agent"];
  const REGISTRY = "packages/acme/src/mcp/registry.ts";
  const SCHEMAS = "packages/acme/src/mcp/schemas.ts";
  const entry = (key: string) => `  ${key}: {\n    description: "A tool.",\n    inputSchema: z.object({}),\n  },`;
  const table = (entries: string[], name = "TOOL_META") => [`const ${name}: Record<string, ToolMeta> = {`, ...entries, "};"].join("\n");
  /** The product's registration loop: each handler name is looked up in `meta` and registered. */
  const loop = (meta = "TOOL_META") =>
    [
      "export function registerAcme(server: McpServer) {",
      "  const handlers = createAcmeHandlers();",
      "  for (const [name, handler] of Object.entries(handlers)) {",
      `    const meta = ${meta}[name] ?? { description: name };`,
      "    server.registerTool(name, { title: name, description: meta.description }, handler);",
      "  }",
      "}",
    ].join("\n");
  type Row = { primitiveName: string; file: string; road: string; line: number };
  /** The rule's findings on a made-up tree (as `rule file:line detail`, with the call rule's findings), or the error. */
  const findingsOf = (files: Record<string, string>, rows: Row[] = []): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-tool-tables-"));
    const put = (f: string, t: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), t);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: PACKS.map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      // The compiler options the table imports are resolved with (TypeScript's own resolution).
      put("tsconfig.json", JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", allowImportingTsExtensions: true, noEmit: true } }));
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, t] of Object.entries(files)) put(f, t);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const run = gate.scanRepository as unknown as (o: Record<string, unknown>) => { findings: Finding[] };
      return run({ repoRoot: root, baselinePath, ports: false, declaredTypeIds: new Map(), singleFamilyKinds: new Map(), coreToolRegistrations: rows })
        .findings.filter((f) => f.rule === RULE || f.rule === "pack-named-core-tool")
        .map((f) => `${f.rule} ${f.file}:${f.line} ${f.detail}`)
        .sort();
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("is a known rule of the check", () => {
    expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
  });

  it("finds a single-quoted, a double-quoted and an unquoted pack-named key of the table the loop registers from; a general key passes", () => {
    const text = [
      table([entry("objects_list"), entry("'quill_ledger_single'"), entry('"quill_ledger_double"'), entry("maple_notes_bare")]),
      loop(),
      "",
    ].join("\n");
    expect(findingsOf({ [REGISTRY]: text })).toEqual([
      `${RULE} ${REGISTRY}:6 quill_ledger_single`,
      `${RULE} ${REGISTRY}:10 quill_ledger_double`,
      `${RULE} ${REGISTRY}:14 maple_notes_bare`,
    ].sort());
  });

  it("follows the loop's table through a local merge to the tables imported from a relative module, and reports at the table's file", () => {
    const schemas = ["export " + table([entry("maple_notes_sync")], "A_TOOL_META"), "export " + table([entry("objects_get")], "B_TOOL_META"), ""].join("\n");
    const registry = [
      'import { A_TOOL_META, B_TOOL_META as RENAMED } from "./schemas";',
      "export function registerAcme(server: McpServer) {",
      "  const all = { ...A_TOOL_META, ...RENAMED };",
      "  for (const [name, handler] of Object.entries(createAcmeHandlers())) {",
      "    server.registerTool(name, { description: (all[name as keyof typeof all] ?? {}).description }, handler);",
      "  }",
      "}",
      "",
    ].join("\n");
    expect(findingsOf({ [REGISTRY]: registry, [SCHEMAS]: schemas })).toEqual([`${RULE} ${SCHEMAS}:2 maple_notes_sync`]);
  });

  it("follows an import as TypeScript resolves it: without an extension, with `.ts` written out, and a directory's index file", () => {
    const schemas = ["export " + table([entry("maple_notes_sync")]), ""].join("\n");
    const registry = (spec: string) => [`import { TOOL_META } from "${spec}";`, loop(), ""].join("\n");
    expect(findingsOf({ [REGISTRY]: registry("./schemas"), [SCHEMAS]: schemas })).toEqual([`${RULE} ${SCHEMAS}:2 maple_notes_sync`]);
    expect(findingsOf({ [REGISTRY]: registry("./schemas.ts"), [SCHEMAS]: schemas })).toEqual([`${RULE} ${SCHEMAS}:2 maple_notes_sync`]);
    const INDEX = "packages/acme/src/mcp/tables/index.ts";
    expect(findingsOf({ [REGISTRY]: registry("./tables"), [INDEX]: schemas })).toEqual([`${RULE} ${INDEX}:2 maple_notes_sync`]);
  });

  it("fails closed, naming the file and the specifier, when the table's module does not resolve", () => {
    const out = findingsOf({ [REGISTRY]: ['import { TOOL_META } from "./missing";', loop(), ""].join("\n") });
    expect(out).toHaveLength(1);
    expect(out[0].startsWith("threw: ")).toBe(true);
    expect(out[0]).toContain(`${REGISTRY}:`);
    expect(out[0]).toContain("the module ./missing of the tool table name TOOL_META does not resolve");
  });

  it("does not read a lookup in a callback nested in the registration's function, even with a parameter of the same name", () => {
    const text = [
      'const LABELS = { objects_list: "List" };',
      table([entry("objects_list")]),
      "export function registerAcme(server: McpServer) {",
      "  for (const [name, handler] of Object.entries(createAcmeHandlers())) {",
      "    const meta = TOOL_META[name];",
      "    server.registerTool(name, { description: meta.description }, async (input: { name: string }) => {",
      "      const label = ((name: string) => LABELS[name])(input.name);",
      "      return handler({ input, label });",
      "    });",
      "  }",
      "}",
      "",
    ].join("\n");
    expect(findingsOf({ [REGISTRY]: text })).toEqual([]);
  });

  it("leaves a key that the table's file also registers by an explicit call to the call rule", () => {
    const text = [
      table([entry("quill_ledger_send")]),
      loop(),
      'export function more(server: McpServer) { server.registerTool("quill_ledger_send", {}, async () => ({})); }',
      "",
    ].join("\n");
    const rows = [{ primitiveName: "quill_ledger_send", file: REGISTRY, road: "mcp", line: 14 }];
    expect(findingsOf({ [REGISTRY]: text }, rows)).toEqual([`pack-named-core-tool ${REGISTRY}:14 quill_ledger_send`]);
  });

  it("does not read an object the product does not register from, whatever it holds, and does not fail on it", () => {
    const text = [
      'export const CARD = { heading: "Tools", card: { description: "Shows the tools." } };',
      table([entry("quill_ledger_unregistered")], "SPARE_TOOL_META"),
      table([entry("objects_list")]),
      loop(),
      'export function ping(server: McpServer) { server.registerTool("objects_ping", {}, async () => ({})); }',
      "",
    ].join("\n");
    const rows = [{ primitiveName: "objects_ping", file: REGISTRY, road: "mcp", line: 20 }];
    expect(findingsOf({ [REGISTRY]: text }, rows)).toEqual([]);
  });

  it("fails closed, naming the file, the line and the member, on a spread, a computed key or a value that is not an object literal in a registered table", () => {
    for (const odd of ["  ...BASE_TOOL_META,", '  [NAME]: { description: "x" },', "  quill_ledger_ref: SHARED_CONFIG,"]) {
      const out = findingsOf({ [REGISTRY]: [table([entry("objects_list"), odd]), loop(), ""].join("\n") });
      expect(out).toHaveLength(1);
      expect(out[0].startsWith("threw: ")).toBe(true);
      expect(out[0]).toContain(`${REGISTRY}:6 — the tool table TOOL_META holds a member`);
    }
  });

  it("fails closed when the loop's table name is not a const it can read", () => {
    const text = [
      "export function registerAcme(server: McpServer, meta: Record<string, ToolMeta>) {",
      "  for (const [name, handler] of Object.entries(createAcmeHandlers())) {",
      "    server.registerTool(name, { description: meta[name].description }, handler);",
      "  }",
      "}",
      "",
    ].join("\n");
    const out = findingsOf({ [REGISTRY]: text });
    expect(out).toHaveLength(1);
    expect(out[0].startsWith("threw: ")).toBe(true);
    expect(out[0]).toContain(`${REGISTRY}:3 — the tool table name meta is a parameter`);
  });

  it("is a rule of its own: seeded once against a base that does not list it, then a new entry is refused", () => {
    const e = (key: string) => ({ rule: RULE, key: `${SCHEMAS}::${key}`, reason: "a standing crossing recorded in a fixture ledger" });
    const all = [...gate.KNOWN_RULES];
    const without = all.filter((r) => r !== RULE);
    expect(all).toContain(RULE);
    expect(gate.baselineGrowth({ rules: without, entries: [] }, { rules: all, entries: [e("quill_ledger_a")] })).toEqual([]);
    expect(gate.baselineGrowth({ rules: all, entries: [] }, { rules: all, entries: [e("quill_ledger_a")] })).toEqual([`new entry: ${RULE}::${SCHEMAS}::quill_ledger_a`]);
  });
});

describe("core/extension border — pack-named-core-tool", () => {
  const RULE = "pack-named-core-tool";
  type Row = { primitiveName: string; file: string; road: string; line: number };
  type Tools = {
    scanCoreToolRegistrations?: (input: { rows: Row[]; packs: Set<string>; readText: (file: string) => string | null }) => Finding[];
    readCoreToolRegistrations?: (repoRoot: string) => Row[];
  };
  const tools = gate as unknown as Tools;
  const PACKS = new Set(["@example-org/quill-ledger-agent", "@example-org/quill-notes-connector"]);
  const FILE = "src/lib/acme/mcp.ts";
  const row = (primitiveName: string, file = FILE, road = "mcp", line = 1): Row => ({ primitiveName, file, road, line });
  const reg = (name: string, object = "server") => `${object}.registerTool("${name}", {}, async () => ({}));`;
  /** Rows plus the text of each file (a missing file maps to null). */
  const scan = (rows: Row[], texts: Record<string, string | null>): string[] => {
    if (!tools.scanCoreToolRegistrations) return ["not a function"];
    try {
      return tools
        .scanCoreToolRegistrations({ rows, packs: PACKS, readText: (f) => (f in texts ? texts[f] : null) })
        .map((f) => `${f.rule} ${f.file}:${f.line} ${f.detail}`);
    } catch (e) {
      const m = (e as Error).message;
      return [m.includes("stale") ? "threw: stale" : `threw: ${m}`];
    }
  };

  it("finds a registration whose name starts with two words of one pinned package, once per name and file", () => {
    const text = [reg("quill_ledger_invoice_send"), reg("quill_ledger_invoice_send"), reg("quill_ledger_agent", "this.server")].join("\n");
    expect(scan([row("quill_ledger_invoice_send"), row("quill_ledger_agent")], { [FILE]: text })).toEqual([
      `${RULE} ${FILE}:1 quill_ledger_invoice_send`,
      `${RULE} ${FILE}:3 quill_ledger_agent`,
    ]);
  });

  it("does not find a name that starts with one shared word, holds the words later, or carries no package's words", () => {
    const names = ["quill_invoice_send", "invoice_quill_ledger_send", "objects_get", "quill_ledgers_list"];
    expect(scan(names.map((n) => row(n)), { [FILE]: names.map((n) => reg(n)).join("\n") })).toEqual([]);
  });

  it("a row is only a candidate: a comment, a string, a template or a constant is no registration", () => {
    const text = [
      'const legacyName = "quill_ledger_old";',
      '// server.registerTool("quill_ledger_old", {});',
      '/* server.registerTool("quill_ledger_block", {}); */',
      "const help = \"call server.registerTool('quill_ledger_in_string', {})\";",
      'const tpl = `server.registerTool("quill_ledger_in_template", {})`;',
      "export { legacyName, help, tpl };",
    ].join("\n");
    const names = ["quill_ledger_old", "quill_ledger_block", "quill_ledger_in_string", "quill_ledger_in_template"];
    expect(scan(names.map((n) => row(n)), { [FILE]: text })).toEqual([]);
  });

  it("a regular expression holding `/*` does not hide a registration after it; a commented one beside a real one counts once", () => {
    const text = [
      "export function slashOrStar() {",
      "  return /[/*]/;",
      "}",
      '// server.registerTool("quill_ledger_after", {});',
      reg("quill_ledger_after"),
    ].join("\n");
    expect(scan([row("quill_ledger_after")], { [FILE]: text })).toEqual([`${RULE} ${FILE}:5 quill_ledger_after`]);
  });

  it("reads the name in the first argument only, as a literal or a template without a substitution", () => {
    const text = [
      "server.registerTool(`quill_ledger_tpl`, {});",
      "server.registerTool(NAME, { title: \"quill_ledger_second\" });",
      "server.registerTool(`quill_${part}`, {});",
    ].join("\n");
    expect(scan([row("quill_ledger_tpl"), row("quill_ledger_second")], { [FILE]: text })).toEqual([`${RULE} ${FILE}:1 quill_ledger_tpl`]);
  });

  it("reads only a callee `<...server>.registerTool`; another object's method of the same name is not read", () => {
    const text = [reg("quill_ledger_client", "client"), reg("quill_ledger_mine", "mcpserver"), "server.register(\"quill_ledger_other\");"].join("\n");
    expect(scan([row("quill_ledger_client"), row("quill_ledger_mine"), row("quill_ledger_other")], { [FILE]: text })).toEqual([
      `${RULE} ${FILE}:2 quill_ledger_mine`,
    ]);
  });

  it("an optional link anywhere in the call gives no finding, also with a row from a same-name table key; the plain call gives one", () => {
    const table = 'export const TOOL_META: Record<string, object> = {\n  "quill_ledger_send": {},\n};';
    const withCall = (call: string) => scan([row("quill_ledger_send")], { [FILE]: `${table}\n${call}\n` });
    expect([
      withCall('server?.registerTool("quill_ledger_send", {});'),
      withCall('server.registerTool?.("quill_ledger_send", {});'),
      withCall('this?.server.registerTool("quill_ledger_send", {});'),
      withCall('this.server?.registerTool("quill_ledger_send", {});'),
      withCall('server.registerTool("quill_ledger_send", {});'),
    ]).toEqual([[], [], [], [], [`${RULE} ${FILE}:4 quill_ledger_send`]]);
  });

  it("reads only the closed callee shape: any other node kind in the object, type arguments or an asserted name are not read", () => {
    const one = (call: string) => scan([row("quill_ledger_send")], { [FILE]: `${call}\n` });
    const rejected = [
      'registries?.[kind].mcpserver.registerTool("quill_ledger_send", {});',
      'registries[kind].server.registerTool("quill_ledger_send", {});',
      'getApp().server.registerTool("quill_ledger_send", {});',
      '(server).registerTool("quill_ledger_send", {});',
      '(app).server.registerTool("quill_ledger_send", {});',
      '(app as App).server.registerTool("quill_ledger_send", {});',
      'app!.server.registerTool("quill_ledger_send", {});',
      'server!.registerTool("quill_ledger_send", {});',
      'server.registerTool<Shape>("quill_ledger_send", {});',
      'server.registerTool("quill_ledger_send" as const, {});',
    ];
    expect(rejected.map(one)).toEqual(rejected.map(() => []));
    const accepted = [
      'server.registerTool("quill_ledger_send", {});',
      'this.server.registerTool("quill_ledger_send", {});',
      'app.mcpserver.registerTool("quill_ledger_send", {});',
      'this.app.host.server.registerTool("quill_ledger_send", {});',
    ];
    expect(accepted.map(one)).toEqual(accepted.map(() => [`${RULE} ${FILE}:1 quill_ledger_send`]));
  });

  it("reads only the packages the locks pin now: a package that only an old recorded entry names is not read", () => {
    const OLD = "@cinatra-ai/zephyr-ledger-agent";
    const root = makeTree({ [FILE]: `${reg("zephyr_ledger_send")}\n${reg("quill_ledger_send")}\n` });
    try {
      const baselinePath = path.join(root, "ledger.json");
      const old = { rule: "pack-package-name-branch", key: `src/lib/old.ts::${OLD}`, reason: "an older crossing recorded in a fixture ledger" };
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [old] }));
      const rows = [row("zephyr_ledger_send"), row("quill_ledger_send")];
      const r = run({ repoRoot: root, baselinePath, ports: false, declaredTypeIds: new Map(), singleFamilyKinds: new Map(), coreToolRegistrations: rows });
      expect(gate.loadPackUniverse(root, [old]).packs.has(OLD)).toBe(true);
      expect(r.findings.filter((f) => f.rule === RULE).map((f) => f.detail)).toEqual(["quill_ledger_send"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not read a table key, a passthrough row or a register_ctx row", () => {
    const text = ['export const TOOL_META: Record<string, object> = {\n  "quill_ledger_key": {},\n};', reg("quill_ledger_road")].join("\n");
    expect(scan([row("quill_ledger_key"), row("quill_ledger_road", FILE, "passthrough"), row("quill_ledger_road", FILE, "register_ctx")], { [FILE]: text })).toEqual([]);
  });

  it("fails closed on any row whose file is not in the tree (a stale inventory), a generic name included", () => {
    expect(scan([row("objects_get", "src/lib/gone.ts", "passthrough")], {})).toEqual(["threw: stale"]);
  });

  it("reads core's rows of the inventory and fails closed on a missing inventory or one without a core row", () => {
    const root = mkdtempSync(path.join(tmpdir(), "border-core-tools-"));
    const read = (): string[] => {
      if (!tools.readCoreToolRegistrations) return ["not a function"];
      try {
        return tools.readCoreToolRegistrations(root).map((r) => `${r.file}::${r.primitiveName}`);
      } catch (e) {
        return [(e as Error).message.includes("fails closed") ? "threw: fails closed" : `threw: ${(e as Error).message}`];
      }
    };
    const put = (rows: Row[]) => {
      mkdirSync(path.join(root, "src/lib/authz/__generated__"), { recursive: true });
      writeFileSync(path.join(root, "src/lib/authz/__generated__/inventory.json"), JSON.stringify({ primitives: rows }));
    };
    const EXT = "extensions/example-org/quill-ledger-agent/src/index.ts";
    try {
      expect(read()).toEqual(["threw: fails closed"]);
      put([row("quill_ledger_x", EXT, "register_ctx")]);
      expect(read()).toEqual(["threw: fails closed"]);
      put([row("quill_ledger_x", EXT, "register_ctx"), row("quill_ledger_y")]);
      expect(read()).toEqual([`${FILE}::quill_ledger_y`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /** A made-up tree the whole gate runs on: two locks, the kind table it needs, the given files. */
  const makeTree = (files: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), "border-core-tools-repo-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    spawnSync("git", ["init", "-q"], { cwd: root });
    const lock = JSON.stringify({ packages: [...PACKS].map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put(
      "packages/agents/src/synthetic-kind-table.ts",
      'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
    );
    for (const [f, text] of Object.entries(files)) put(f, text);
    return root;
  };
  const run = gate.scanRepository as unknown as (o: Record<string, unknown>) => { findings: Finding[]; violations: Finding[] };

  it("a registration beside a recorded passthrough admission of the same name in the SAME file is still reported", () => {
    const root = makeTree({ [FILE]: ['const ALLOWED_TOOLS = new Set(["quill_ledger_invoice_send"]);', reg("quill_ledger_invoice_send")].join("\n") + "\n" });
    try {
      const baselinePath = path.join(root, "ledger.json");
      const recorded = { rule: "pack-named-passthrough", key: `${FILE}::quill_ledger_invoice_send`, reason: "a standing admission recorded in a fixture ledger" };
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [recorded] }));
      const r = run({ repoRoot: root, baselinePath, ports: false, declaredTypeIds: new Map(), singleFamilyKinds: new Map(), coreToolRegistrations: [row("quill_ledger_invoice_send")] });
      expect(r.violations.map((f) => `${f.rule} ${f.file}::${f.detail}`)).toEqual([`${RULE} ${FILE}::quill_ledger_invoice_send`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the real inventory builder on a made-up tree: a call is found; a comment, a constant and a table key are not", () => {
    const root = makeTree({
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler" } }),
      "src/app/api/agents/passthrough/route.ts": 'const ALLOWED_TOOLS = new Set(["objects_get"]);\n',
      [FILE]: [
        "export function registerAcme(server: { registerTool: (n: string, o: object) => void }) {",
        '  // server.registerTool("quill_ledger_comment_only", {});',
        '  server.registerTool("quill_ledger_invoice_send", {});',
        "}",
        'export const legacyName = "quill_ledger_old";',
        '// server.registerTool("quill_ledger_old", {});',
        "export const TOOL_META: Record<string, object> = {",
        '  "quill_ledger_key": {},',
        "};",
      ].join("\n") + "\n",
    });
    try {
      mkdirSync(path.join(root, "src/lib/authz/__generated__"), { recursive: true });
      const built = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts/build-authz-inventory.mjs"), "--root", root], { encoding: "utf8" });
      expect(built.status, built.stderr).toBe(0);
      const inventory = readFileSync(path.join(root, "src/lib/authz/__generated__/inventory.json"), "utf8");
      for (const n of ["quill_ledger_comment_only", "quill_ledger_old", "quill_ledger_key", "quill_ledger_invoice_send"]) expect(inventory).toContain(n);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const found = run({ repoRoot: root, baselinePath, ports: false, declaredTypeIds: new Map(), singleFamilyKinds: new Map() })
        .findings.filter((f) => f.rule === RULE)
        .map((f) => `${f.file}:${f.line} ${f.detail}`);
      expect(found).toEqual([`${FILE}:3 quill_ledger_invoice_send`]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("is a rule of its own: seeded once against a base that does not list it, then a new entry is refused", () => {
    const e = (key: string) => ({ rule: RULE, key: `${FILE}::${key}`, reason: "a standing crossing recorded in a fixture ledger" });
    const all = [...new Set([...gate.KNOWN_RULES, RULE])];
    const without = all.filter((r) => r !== RULE);
    expect(gate.baselineGrowth({ rules: without, entries: [] }, { rules: all, entries: [] })).toEqual([]);
    expect(gate.baselineGrowth({ rules: all, entries: [] }, { rules: all, entries: [e("quill_ledger_a")] })).toEqual([`new entry: ${RULE}::${FILE}::quill_ledger_a`]);
  });

  it("the real tree: every finding of the rule is recorded with the issue that removes it, and nothing else is", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
    expect(doc.rules).toContain(RULE);
    expect(entries.map((x) => x.key).sort()).toEqual(found);
    expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5354")).map((x) => x.key)).toEqual([]);
  }, 120_000);

  it("the real tree: every finding of the tool-name set rule is recorded with the issue that removes it, and nothing else is", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    for (const rule of ["pack-named-tool-name-set"]) {
      const found = r.findings.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === rule) as { key: string; reason: string }[];
      expect(doc.rules).toContain(rule);
      // The last recorded names went with the campaign send (cinatra#4860). The
      // fixtures below show that the rule reads a set.
      expect(found).toEqual([]);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5364")).map((x) => x.key)).toEqual([]);
    }
  }, 120_000);
});

// cinatra#5364: a set named `*TOOL_NAMES` or `*ToolNames` is read as the passthrough sets are, by the
// same word rule, under its own rule id. Other `*NAMES` sets (host names, header names, folder names)
// are not tool-name sets and are not read.
describe("core/extension border — pack-named-tool-name-set", () => {
  const PACKS_HERE = new Set(["@example-org/quill-ledger-agent", "@example-org/quill-notes-connector"]);
  const FILE = "src/lib/acme/boundary.ts";
  const read = (text: string) =>
    gate.scanScopedToolAdmissions({ file: FILE, text, packs: PACKS_HERE }).map((f) => `${f.rule} ${f.line} ${f.detail}`);

  it("reads a `*TOOL_NAMES` or `*ToolNames` set by the passthrough word rule, under its own rule id", () => {
    const text = [
      'const HIDDEN_TOOL_NAMES = new Set(["quill_ledger_send", "objects_get"]);',
      "export const OUTWARD_EFFECT_TOOL_NAMES: ReadonlySet<string> = new Set([",
      '  "quill_notes_publish",',
      "]);",
      'const extraToolNames = new Set<string>(["quill_ledger_x", "quill_ledger_send"]);',
      'const ALLOWED_TOOLS = new Set(["quill_ledger_send"]);',
    ].join("\n");
    expect(read(text)).toEqual([
      "pack-named-tool-name-set 1 quill_ledger_send",
      "pack-named-tool-name-set 3 quill_notes_publish",
      "pack-named-tool-name-set 5 quill_ledger_x",
      "pack-named-tool-name-set 5 quill_ledger_send (occurrence 2)",
      "pack-named-passthrough 6 quill_ledger_send",
    ]);
  });

  it("reads a tool-name set by syntax: trailing commas, type arguments, wrappers and a same-file constant", () => {
    const text = [
      'const QUILL_TOOL = "quill_ledger_const";',
      'const A_TOOL_NAMES = new Set(["quill_ledger_send",],);',
      'const B_TOOL_NAMES = (new Set<string>([`quill_ledger_tpl`, QUILL_TOOL]) as ReadonlySet<string>);',
      'const C_TOOL_NAMES = new Set(["quill_notes_publish"] as const) satisfies ReadonlySet<string>;',
    ].join("\n");
    expect(read(text)).toEqual([
      "pack-named-tool-name-set 2 quill_ledger_send",
      "pack-named-tool-name-set 3 quill_ledger_tpl",
      "pack-named-tool-name-set 3 quill_ledger_const",
      "pack-named-tool-name-set 4 quill_notes_publish",
    ]);
  });

  it("reads a plain-array tool-name list by the same name rule, with the same wrappers", () => {
    const text = [
      'export const RUN_TOOL_NAMES: readonly string[] = ["quill_ledger_start", "agent_run",];',
      'const SLOT_TOOL_NAMES = ["quill_notes_publish"] as const;',
      'const hostToolNames = (["quill_ledger_send"] satisfies readonly string[]);',
      'const NOT_A_TOOL_LIST = ["quill_ledger_other"];',
    ].join("\n");
    expect(read(text)).toEqual([
      "pack-named-tool-name-set 1 quill_ledger_start",
      "pack-named-tool-name-set 2 quill_notes_publish",
      "pack-named-tool-name-set 3 quill_ledger_send",
    ]);
  });

  it("does not read declaration text inside a string or a comment as a tool-name set", () => {
    const text = [
      'export const HELP = \'const X_TOOL_NAMES = new Set(["quill_ledger_send"])\';',
      'export const DOC = `const Y_TOOL_NAMES = new Set(["quill_ledger_send"])`;',
      '// const Z_TOOL_NAMES = new Set(["quill_ledger_send"]);',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("does not read a set whose name does not end in TOOL_NAMES or ToolNames", () => {
    const text = [
      'const BLOCKED_HOSTNAMES = new Set(["quill_ledger_host"]);',
      'const SKIP_DIR_NAMES = new Set(["quill_ledger_dir"]);',
      'const TOOL_NAMES_SEEN = new Set(["quill_ledger_prefix"]);',
      'const registeredNames = new Set(["quill_ledger_registered"]);',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });
});

const submitFile = "packages/agents/src/hitl-gate-submit.ts";
const decisionFiles = {
  [submitFile]: "",
  "packages/agents/src/review-task-actions.ts": "",
  "packages/agents/src/run-resume-under-claim.ts": "",
  "packages/agents/src/wayflow-user-response-envelope.ts": "",
  "packages/agents/src/mcp/resume-message.ts": "",
  "src/app/api/agents/passthrough/route.ts": "",
  "src/app/api/lifecycle-views/decide/route.ts": "",
};

// cinatra#5354, `pack-flow-shape-in-core`: a string literal in core that equals a shape value that
// only one extension family's flows name. Every case runs the whole check (scanRepository) on a
// made-up tree with made-up packages under the made-up scope `example-org`.
describe("core/extension border — pack-flow-shape-in-core", () => {
  const RULE = "pack-flow-shape-in-core";
  const CORE = "src/lib/acme/shaper.ts";
  type Step = { input?: Record<string, unknown>; result_shape?: unknown };
  type Pkg = { kind?: string; deps?: string[]; steps?: Step[]; flow?: string | null };
  const flowOf = (steps: Step[]) =>
    JSON.stringify({
      component_type: "Flow",
      $referenced_components: Object.fromEntries(
        steps.map((s, i) => [
          `step_${i}`,
          {
            component_type: "ApiNode",
            id: `step_${i}`,
            url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
            data: { tool: "objects_save", input: s.input ?? {}, ...(s.result_shape === undefined ? {} : { result_shape: s.result_shape }) },
          },
        ]),
      ),
    });
  /** The rule's findings on a made-up tree (as `file:line detail`), or the error the check threw. */
  const findingsOf = (pkgs: Record<string, Pkg>, core: string, fields = false, missing = ""): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-flow-shapes-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: Object.keys(pkgs).map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      for (const [name, p] of Object.entries(pkgs)) {
        const dir = `extensions/${name.replace(/^@/, "")}`;
        const cinatra = { kind: p.kind ?? "agent", dependencies: (p.deps ?? []).map((packageName) => ({ packageName, kind: "agent" })) };
        put(`${dir}/package.json`, JSON.stringify({ name, cinatra }));
        const flow = p.flow === undefined ? flowOf(p.steps ?? []) : p.flow;
        if (flow !== null) put(`${dir}/cinatra/oas.json`, flow);
      }
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      if (fields) {
        put("tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
        put("src/types/paper.d.ts", "interface Paper { ink: number }\n");
        for (const file of Object.keys(decisionFiles)) if (file !== missing) put(file, file === submitFile ? core : "");
      } else put(CORE, core);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const run = gate.scanRepository as unknown as (o: Record<string, unknown>) => { findings: Finding[] };
      return run({
        repoRoot: root,
        baselinePath,
        ports: false,
        declaredTypeIds: new Map(),
        singleFamilyKinds: new Map(),
        coreToolRegistrations: [],
        flowShapeRule: !fields,
        fieldNameRule: fields,
      })
        .findings.filter((f) => f.rule === (fields ? "single-family-field-name-in-core" : RULE))
        .map((f) => `${f.file}:${f.line} ${f.detail}`);
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const QUILL = "@example-org/quill-agent";
  const MAPLE = "@example-org/maple-agent";
  describe("single-family-field-name-in-core", () => {
    const flow = JSON.stringify({ inputs: [{ title: "ink" }, { title: "length" }] });
    const read = (core: string, missing = "", source: string | null = flow) =>
      findingsOf({ [QUILL]: { flow: source } }, core, true, missing);

    it.each([
      ["property access", "bag.ink;", "note.ink;"],
      ["optional access", "x?.ink;", "maybe?.ink;"],
      ["compound assignment", "x.ink += 1;", "note.ink += 1;"],
      ["increment", "++x.ink;", "note.ink--;"],
      ["plain write", "", "bag.ink = 1;"],
      ["delete", "", "delete x.ink;"],
      ["inline receiver type", "(raw as { ink: number }).ink;", "(raw as Note).ink;"],
      ["variable binding", "{ const { ink } = x; }", "{ const { ink } = note; }"],
      ["parameter binding", "function f({ ink: n }: any) {}", "function g({ ink: n }: Note) {}"],
      ["initializer type", "{ const { ink } = raw as { ink: number }; }", "{ const { ink } = raw as Note; }"],
      ["for-of binding", "for (const { ink } of rows) {}", "for (const { ink } of notes) {}"],
      ["for-of list type", "for (const { ink } of raw as { ink: number }[]) {}", "for (const { ink } of raw as Note[]) {}"],
      ["parenthesized write", "", "(bag.ink) = 1;"],
      ["parenthesized delete", "", "delete (bag.ink);"],
      ["for-of target", "", "for (bag.ink of rows) {}"],
      ["for-in target", "", "for (bag.ink in x) {}"],
      ["array pattern target", "", "[bag.ink] = rows;"],
      ["object pattern target", "", "({ key: bag.ink } = x);"],
      ["pattern target with default", "", "[bag.ink = 1] = rows;"],
      ["type wrapped write", "(bag.ink as any) = 1;", ""],
      ["non-null write", "bag.ink! = 1;", ""],
      ["rest target", "[...bag.ink] = rows;", ""],
      ["inline method type", "(raw as { ink(): number }).ink();", "(raw as Writer).ink();"],
    ])("%s", (_, refused, accepted) => {
      expect(read([
        "interface Note { ink: number } interface Writer { ink(): number }",
        "declare const x: any, raw: unknown, bag: Record<string, unknown>, note: Note, maybe: Note | null, rows: any[], notes: Note[];",
        refused,
        accepted,
      ].join("\n"))).toEqual(refused ? [`${submitFile}:3 ink`] : []);
    });

    // One row per position a string is read in: refused, then accepted.
    const strings = (refused: string, accepted: string) =>
      read([
        'interface Note { ink: number } type Part = "ink" | "lid"; type Kind = { part: "ink" } | { part: "lid" };',
        "declare const x: any, raw: unknown, bag: Record<string, unknown>, note: Note, maybe: Note | null, either: Note | { lid: number }, name: string, part: Part | null, kind: Kind, flag: boolean;",
        "declare function own(key: string): unknown; declare function pick(part: Part): unknown; declare function free<K extends string>(key: K): unknown; declare function keyed<K extends keyof Note>(key: K): unknown; declare function take<T, K extends keyof T>(value: T, key: K): unknown;",
        refused,
        accepted,
      ].join("\n"));
    it.each([
      ["element access", 'bag["ink"];', 'note["ink"];'],
      ["optional element access", 'x?.["ink"];', 'maybe?.["ink"];'],
      ["compound assignment to an element", 'x["ink"] += 1;', 'note["ink"] += 1;'],
      ["plain write to an element", "", 'bag["ink"] = 1;'],
      ["delete of an element", "", 'delete bag["ink"];'],
      ["inline type under an element access", '(x as { ink: number })["ink"];', '(x as Note)["ink"];'],
      ["in", '"ink" in bag;', '"ink" in note;'],
      ["in on a union", '"ink" in (x as { ink: number } | { lid: number });', '"ink" in either;'],
      ["quoted key of a binding", '{ const { "ink": n } = x; }', '{ const { "ink": n } = note; }'],
      ["call argument", 'own("ink");', 'pick("ink");'],
      ["argument of a generic call", 'free("ink");', 'keyed("ink");'],
      ["list element", '["ink", "lid"];', '["ink", "lid"] satisfies Part[];'],
      ["list element of a set", 'new Set(["ink"]);', 'new Set<Part>(["ink"]);'],
      ["list under a const assertion", '["ink"] as const;', '["ink"] as const satisfies readonly Part[];'],
      ["initializer", '{ const field = "ink"; }', '{ const field: Part = "ink"; }'],
      ["parameter default", 'function f(field = "ink") {}', 'function g(field: Part = "ink") {}'],
      ["binding default", '{ const { field = "ink" } = x; }', '{ const { field = "ink" } = x as { field?: Part }; }'],
      ["comparison", 'name === "ink";', 'part === "ink";'],
      ["comparison with the string on the left", '"ink" !== name;', '"ink" !== part;'],
      ["loose comparison", 'name == "ink";', 'part != "ink";'],
      ["comparison with the tag of a union", 'x.part === "ink";', 'kind.part === "ink";'],
      ["case", 'switch (name) { case "ink": }', 'switch (part) { case "ink": }'],
      ["fallback", 'own(name || "ink");', 'pick(part ?? "ink");'],
      ["logical and", 'own((flag && "ink") || name);', 'pick((flag && "ink") || "lid");'],
      ["conditional", '{ const field = flag ? "ink" : name; }', '{ const field: Part = flag ? "ink" : "lid"; }'],
      ["parentheses and a type wrapper", 'own(("ink" as string));', 'own(("ink" as Part));'],
      ["template without a placeholder", "own(`ink`);", "pick(`ink`);"],
      ["comparison with a value of the type any", 'x === "ink";', ""],
      ["comparison with a value of the type unknown", 'raw === "ink";', ""],
      ["in on a value of the type any", '"ink" in x;', ""],
      ["key of a generic call, written as a key of its value", "", 'take(note, "ink");'],
      ["in on a type parameter", "", 'function a<T extends Note | { lid: number }>(v: T) { return "ink" in v; }'],
      ["in on a type parameter with another type", "", 'function b<T extends object>(v: T & { lid: number }) { return "ink" in v; }'],
      ["element access on a type parameter", "", 'function c<T extends Record<string, unknown>>(v: T) { return v["ink"]; }'],
      ["element access on an indexed type", "", 'function d<T extends Record<string, Record<string, unknown>>>(v: T[keyof T]) { return v["ink"]; }'],
      ["quoted key of a binding of a type parameter", "", 'function e<T extends Record<string, unknown>>(v: T) { const { "ink": n } = v; return n; }'],
      ["comparison with a type parameter", "", 'function h<K extends string>(key: K) { return key === "ink"; }'],
      ["comparison with a key of a type parameter", "", 'function i<T extends Note>(v: T, key: keyof T) { return key === "ink"; }'],
      ["argument typed by a type parameter in scope", "", 'function j<T extends Note>(v: T, get: (key: keyof T) => unknown) { return get("ink"); }'],
      ["element access on a type parameter with a union as its constraint", 'function p<T extends Record<string, unknown> | undefined>(v: T) { return v?.["ink"]; }', ""],
      ["quoted key of a binding of a type parameter with a union as its constraint", 'function q<T extends Record<string, unknown> | Record<string, number>>(v: T) { const { "ink": n } = v; return n; }', ""],
      ["element access on an indexed type with a union as its constraint", 'function r<T extends Record<string, Record<string, unknown> | Record<string, number>>>(v: T[keyof T]) { return v["ink"]; }', ""],
      ["in on a type parameter with a union of dictionaries as its constraint", "", 'function u<T extends Record<string, unknown> | Record<string, number>>(v: T) { return "ink" in v; }'],
      ["quoted key of a parameter typed by a type parameter with a union as its constraint", "", 'function w<T extends Record<string, unknown> | Record<string, number>>({ "ink": n }: T) { return n; }'],
      ["comparison with a type parameter with a union as its constraint", "", 'function y<K extends string | undefined>(v: K) { return v === "ink"; }'],
      ["property value", "", '({ code: "ink" });'],
      ["return value", "", 'function h() { return "ink"; }'],
      ["constructor argument", "", 'new Error("ink");'],
      ["assignment", "", 'x.name = "ink";'],
      ["quoted key of an object", "", '({ "ink": 1 });'],
      ["bracketed key of an object", "", '({ ["ink"]: 1 });'],
      ["key of a type", "", 'type Drawn = { "ink": number };'],
      ["part of a longer string", "", 'own("ink pot");'],
      ["template with a placeholder", "", "own(`ink${name}`);"],
    ])("a string in the position: %s", (_, refused, accepted) => {
      expect(strings(refused, accepted)).toEqual(refused ? [`${submitFile}:4 ink`] : []);
    });

    // One row per form of type that core writes at these positions: the form, the type of `v`, and
    // whether the string is refused. `T` and `K` are type parameters around the string.
    const typed = (type: string, use: string) =>
      read([
        'interface Note { ink: number } interface Lid { lid: number } type Part = "ink" | "lid"; type Names = "ink"[]; interface Tool { get<Q>(value: Q): Q } interface Row<A> { value: A }',
        "type Props<A> = { value: A }; type Chain = { next: Chain | null }; type Json = string | Json[] | { [key: string]: Json };",
        `function around<T, K extends string>(first: T, kind: K) { interface Inner { value: T } type Local = { value: T }; type Plain = { lid: number }; class Held { value!: T }`,
        `const use = (v: ${type}) => ${use}; return use; }`,
      ].join("\n"));
    it.each<[string, string, boolean]>([
      ["any", "any", true],
      ["object", "object", true],
      ["a dictionary", "Record<string, unknown>", true],
      ["a dictionary written as an index signature", "{ [key: string]: unknown }", true],
      ["a dictionary of dictionaries", "Record<string, Record<string, unknown>>", true],
      ["an interface that names it", "Note", false],
      ["an interface that does not name it", "Lid", true],
      ["an object type of its own", "{ lid: number }", true],
      ["a union with one member that names it", "Note | Lid", false],
      ["a union with a dictionary", "Lid | Record<string, unknown>", true],
      ["an intersection that names it", "Lid & Note", false],
      ["an intersection that does not name it", "Lid & Record<string, unknown>", true],
      ["a mapped type over an interface that names it", "Partial<Note>", false],
      ["a mapped type over an interface that does not name it", "Partial<Lid>", true],
      ["a mapped type over names that hold it", "Record<Part, number>", true],
      ["a mapped type over other names", 'Record<"lid", number>', true],
      ["a list", "Lid[]", true],
      ["a list with members by name", 'Lid[] & Record<"lid", unknown>', true],
      ["a generic interface with a known type", "Row<any>", true],
      ["an object with a generic method", "{ get<Q>(value: Q): Q }", true],
      ["an interface with a generic method", "Tool", true],
      ["a type that holds itself", "Chain", true],
      ["a function", "(value: number) => void", true],
      ["a type parameter in an intersection", "T & Lid", false],
      ["a type parameter in a union", "(T & object) | Lid", false],
      ["a dictionary of a type parameter", "Record<string, T>", false],
      ["a dictionary by a type parameter", "Record<K, unknown>", false],
      ["an index signature of a type parameter", "{ [key: string]: T }", false],
      ["a mapped type over a type parameter", "{ [P in K]: 1 }", false],
      ["a list of a type parameter", "T[]", false],
      ["a tuple with a type parameter", "[T, number]", false],
      ["a generic interface of a type parameter", "Row<T>", false],
      ["a generic alias of a type parameter", "Props<T>", false],
      ["a property typed by a type parameter", "{ lid: { value: T } }", false],
      ["a function that takes a type parameter", "(value: T) => void", false],
      ["a generic method that returns a type parameter from outside", "{ get<Q>(value: Q): T }", false],
      ["an interface of a generic function", "Inner", false],
      ["an alias of a generic function", "Local", false],
      ["an alias of a generic function without its parameter", "Plain", true],
      ["a class of a generic function", "Held", false],
    ])("judges `in` on %s", (_, type, refused) => {
      expect(typed(type, '"ink" in v')).toEqual(refused ? [`${submitFile}:4 ink`] : []);
    });

    it.each<[string, string, boolean]>([
      ["a dictionary", "Record<string, unknown>", true],
      ["a dictionary or nothing", "Record<string, unknown> | null | undefined", true],
      ["an interface that names it", "Note", false],
      ["a mapped type over names that hold it", "Record<Part, number>", true],
      ["a dictionary of a type parameter", "Record<string, T>", false],
      ["a dictionary of a type parameter or nothing", "Record<string, T> | undefined", false],
      ["an indexed type over dictionaries", "Record<K, Record<string, unknown>>[K]", false],
    ])("judges an element access and a quoted binding key on %s", (_, type, refused) => {
      const found = refused ? [`${submitFile}:4 ink`] : [];
      expect(typed(type, 'v?.["ink"]')).toEqual(found);
      expect(typed(type, '{ const { "ink": n } = v!; return n; }')).toEqual(found);
    });

    it.each<[string, string, boolean]>([
      ["any", "any", true],
      ["unknown", "unknown", true],
      ["string", "string", true],
      ["string or nothing", "string | null | undefined", true],
      ["string and other kinds of key", "string | number | symbol", true],
      ["string and an object", "string | Lid", true],
      ["string and a list", "string | string[] | undefined", true],
      ["a type that holds itself", "Json", true],
      ["an open list of names that holds it", '"ink" | (string & {})', false],
      ["an open list of names that does not hold it", '"lid" | (string & {})', true],
      ["names that hold it", "Part", false],
      ["names that hold it, or nothing", "Part | null | undefined", false],
      ["names that hold it, or a number", "Part | number", false],
      ["names that hold it, or a function", "Part | ((before: Part) => Part)", false],
      ["an element of a list of names", "Names[number]", false],
      ["a template type", "`${string}k`", true],
      ["a template type with a number", "`in${number}` | `${string}k`", true],
      ["a template type beside names that do not hold it", '`${string}k` | "lid"', true],
      ["a template type beside names that hold it", '`${string}_run` | "ink"', false],
      ["a changed spelling of any string", "Lowercase<string>", true],
      ["a type parameter", "K", false],
      ["a type parameter or nothing", "K | null", false],
      ["a key of a type parameter", "keyof T", false],
      ["a template type with a type parameter", "`${K}k`", false],
      ["a changed spelling of a type parameter", "Lowercase<K>", false],
      ["a conditional type", 'T extends string ? "lid" : string', false],
      ["a member by a type parameter", "Record<Part, string>[K & Part]", false],
    ])("judges a comparison and an argument by %s", (_, type, refused) => {
      const found = refused ? [`${submitFile}:4 ink`] : [];
      expect(typed(type, 'v === "ink"')).toEqual(found);
      expect(typed(`(key: ${type}) => void`, 'v("ink")')).toEqual(found);
    });

    it("does not judge a string by the type of `this`", () => {
      expect(read('class Held { lid = 1; has() { return "ink" in this; } }')).toEqual([]);
    });

    it("accepts a string that no flow declares as a field", () => {
      expect(strings('own("lid");', "")).toEqual([]);
    });

    it("counts a string and a property read of one name together", () => {
      expect(strings('bag["ink"];', "bag.ink;")).toEqual([`${submitFile}:4 ink`, `${submitFile}:5 ink (occurrence 2)`]);
    });

    it("accepts a quoted key in a named interface", () => {
      expect(read('interface Note { "ink": number } declare const note: Note; note.ink;')).toEqual([]);
    });

    const object = (properties: object) => ({ type: "object", properties });
    const ink = { ink: { type: "string" } };
    const list = { type: "array", items: object(ink) };
    it.each<[string, object]>([
      ["an input title", { inputs: [{ title: "ink" }] }],
      ["an output title", { outputs: [{ title: "ink" }] }],
      ["an input's properties", { inputs: [{ title: "card", ...object(ink) }] }],
      ["an input's items", { inputs: [{ title: "card", ...list }] }],
      ["an input's JSON schema", { inputs: [{ title: "card", json_schema: object(ink) }] }],
      ["an input's schema", { inputs: [{ title: "card", schema: object(ink) }] }],
      ["an output's JSON schema", { outputs: [{ title: "card", json_schema: object(ink) }] }],
      ["an input message schema", { metadata: { cinatra: { inputMessageSchema: object(ink) } } }],
      ["a deeper property", { inputs: [{ title: "card", json_schema: object({ lid: object(ink) }) }] }],
      ["the items of a deeper list", { inputs: [{ title: "card", json_schema: object({ rows: list }) }] }],
      ["a referenced component", { $referenced_components: { step: { inputs: [{ title: "ink" }] } } }],
      ["a subflow", { $referenced_components: { step: { subflow: { $referenced_components: { leaf: { outputs: [{ title: "ink" }] } } } } } }],
      ["an inline node", { nodes: [{ inputs: [{ title: "ink" }] }] }],
    ])("takes a field name from %s", (_, source) => {
      expect(read("declare const x: any; x.ink;", "", JSON.stringify(source))).toEqual([`${submitFile}:1 ink`]);
    });

    // One row per place where the compiler walks into a nested component (its own list).
    it.each(NESTING_KEYS.map((key) => [key]))("takes a field name from a component held under %s", (key) => {
      const step = { inputs: [{ title: "ink" }] };
      const source = { [key]: key === "$referenced_components" ? { step } : step };
      expect(read("declare const x: any; x.ink;", "", JSON.stringify(source))).toEqual([`${submitFile}:1 ink`]);
    });

    it.each<[string, object]>([
      ["a list of parallel subflows", { nodes: [{ component_type: "ParallelFlowNode", subflows: [{ inputs: [{ title: "ink" }] }] }] }],
      ["a list inside a list", { subflows: [[{ outputs: [{ title: "ink" }] }]] }],
    ])("takes a field name from %s", (_, source) => {
      expect(read("declare const x: any; x.ink;", "", JSON.stringify(source))).toEqual([`${submitFile}:1 ink`]);
    });

    it("takes no field name from a component inside a step's payload", () => {
      const source = { nodes: [{ data: { inputs: [{ title: "ink" }] } }], inputs: [{ title: "length" }] };
      expect(read("declare const x: any; x.ink;", "", JSON.stringify(source))).toEqual([]);
    });

    it.each<[string, object]>([
      ["additional properties", { type: "object", additionalProperties: object(ink) }],
      ["a combined schema", { allOf: [object(ink)] }],
      ["a definition", { $defs: { lid: object(ink) } }],
    ])("takes no field name from %s", (_, schema) => {
      const source = { inputs: [{ title: "card", json_schema: schema }] };
      expect(read("declare const x: any; x.ink;", "", JSON.stringify(source))).toEqual([]);
    });

    it("takes no field name from a map of the same name elsewhere", () => {
      const source = { data: { properties: ink, inputs: [{ title: "ink" }] } };
      expect(read("declare const x: any; x.ink;", "", JSON.stringify(source))).toEqual([]);
    });

    const named = { properties: { type: "string", minLength: 1 } };
    it.each<[string, object]>([
      ["the first level", object(named)],
      ["a deeper level", object({ lid: object(named) })],
    ])("takes no field name from the keywords of a field called properties at %s", (_, schema) => {
      const source = { inputs: [{ title: "card", json_schema: schema }] };
      expect(read("declare const x: any; x.minLength;", "", JSON.stringify(source))).toEqual([]);
    });

    it("accepts a property of a global declaration file that nothing imports", () => {
      expect(read("declare const sheet: Paper; sheet.ink;")).toEqual([]);
    });

    it("accepts a class property", () => {
      expect(read("class Note { ink = 1 } new Note().ink;")).toEqual([]);
    });

    it("refuses a mapped property without a declaration", () => {
      expect(read('declare const raw: unknown; (raw as Record<"ink", number>).ink;')).toEqual([`${submitFile}:1 ink`]);
    });

    it("accepts a library property", () => {
      expect(read("[1].length;")).toEqual([]);
    });

    it("fails closed on unreadable flows, missing sources and unresolved imports", () => {
      expect(read("", "", "{")[0]).toContain("quill-agent/cinatra/oas.json does not parse");
      expect(read("", "", null)[0]).toContain("the agent @example-org/quill-agent has no flow file");
      expect(read("", submitFile)[0]).toMatch(/^threw: .*hitl-gate-submit\.ts/);
      expect(read('import { x } from "./missing";')[0]).toMatch(/hitl-gate-submit\.ts.*\.\/missing/);
    });
  });
  const compare = ['export function shapeOf(raw: { _shape?: string; result_shape?: string }) {', '  if (raw._shape === "ledger_rows") return 1;', '  if (raw.result_shape === "row_summary") return 2;', "  return 0;", "}", ""].join("\n");

  it("is a known rule of the check", () => {
    expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
  });

  it("finds a shape value that one made-up agent's flow names and core compares, for both shape fields", () => {
    const pkgs = { [QUILL]: { steps: [{ input: { _shape: "ledger_rows" } }, { result_shape: "row_summary" }] }, [MAPLE]: {} };
    expect(findingsOf(pkgs, compare)).toEqual([`${CORE}:2 ledger_rows`, `${CORE}:3 row_summary`]);
  });

  it("finds a shape value that one extension and the package it depends on name together", () => {
    const pkgs = { [QUILL]: { deps: ["@example-org/quill-drafts-agent"], steps: [{ input: { _shape: "ledger_rows" } }] }, "@example-org/quill-drafts-agent": { steps: [{ input: { _shape: "ledger_rows" } }] } };
    expect(findingsOf(pkgs, compare)).toEqual([`${CORE}:2 ledger_rows`]);
  });

  it("passes a shape value that two unrelated made-up packs name", () => {
    const pkgs = { [QUILL]: { steps: [{ input: { _shape: "ledger_rows" } }, { result_shape: "row_summary" }] }, [MAPLE]: { steps: [{ input: { _shape: "ledger_rows" } }] } };
    expect(findingsOf(pkgs, compare)).toEqual([`${CORE}:3 row_summary`]);
  });

  it("passes a core literal that no flow names, and a flow value that core does not spell", () => {
    const pkgs = { [QUILL]: { steps: [{ input: { _shape: "row_summary" } }, { result_shape: "unspelled_shape" }] }, [MAPLE]: {} };
    expect(findingsOf(pkgs, compare)).toEqual([`${CORE}:3 row_summary`]);
  });

  it("does not read a shape value in a comment, and reports a second literal in the same file as its own occurrence", () => {
    const text = `${compare}// "ledger_rows" in a comment\nexport const again = "ledger_rows";\n`;
    const pkgs = { [QUILL]: { steps: [{ input: { _shape: "ledger_rows" } }] }, [MAPLE]: {} };
    expect(findingsOf(pkgs, text)).toEqual([`${CORE}:2 ledger_rows`, `${CORE}:7 ledger_rows (occurrence 2)`]);
  });

  it("fails closed, naming the node, on a flow shape that is not a plain string (an object, a template)", () => {
    for (const step of [{ input: { _shape: { name: "ledger_rows" } } }, { result_shape: "{{ shapeName }}" }]) {
      const out = findingsOf({ [QUILL]: { steps: [step] }, [MAPLE]: {} }, compare);
      expect(out).toHaveLength(1);
      expect(out[0]).toMatch(/^threw: .*quill-agent\/cinatra\/oas\.json: node "step_0" has data\.(input\._shape|result_shape) .*not a plain string value/);
    }
  });

  // The review's case: a step's payload may hold any object, also one that looks like a step.
  const lookalike = {
    component_type: "ApiNode",
    id: "inner",
    url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
    data: { tool: "objects_save", input: { _shape: "ledger_rows" }, result_shape: { not: "a string" } },
  };
  const passthrough = (id: string, data: Record<string, unknown>) => ({
    component_type: "ApiNode",
    id,
    url: "{{CINATRA_BASE_URL}}/api/agents/passthrough",
    data,
  });
  /** A flow whose root holds a FlowNode with a subflow, and that subflow one passthrough step. */
  const nestedFlow = (data: Record<string, unknown>) =>
    JSON.stringify({
      component_type: "Flow",
      $referenced_components: {
        outer: { component_type: "FlowNode", id: "outer", subflow: { component_type: "Flow", $referenced_components: { inner_step: passthrough("inner_step", data) } } },
      },
    });

  it("does not enter a step's payload: an object in `data.input.rawData` that looks like a step is no step", () => {
    const flow = JSON.stringify({
      component_type: "Flow",
      $referenced_components: { save: passthrough("save", { tool: "objects_save", input: { rawData: { nested: lookalike } }, result_shape: "row_summary" }) },
    });
    expect(findingsOf({ [QUILL]: { flow }, [MAPLE]: {} }, compare)).toEqual([`${CORE}:3 row_summary`]);
  });

  it("reads a step in a nested subflow", () => {
    const flow = nestedFlow({ tool: "objects_save", input: { _shape: "ledger_rows" } });
    expect(findingsOf({ [QUILL]: { flow }, [MAPLE]: {} }, compare)).toEqual([`${CORE}:2 ledger_rows`]);
  });

  // The URL forms the product's publish check compares (checkPublishingCallRoutes, oas-compiler.ts).
  const URL_FORMS = [
    "{{CINATRA_BASE_URL}}/api/agents/passthrough",
    "{{CINATRA_BASE_URL}}/api/agents/passthrough/",
    "{{CINATRA_BASE_URL}}/api/agents/passthrough?x=1",
    "https://other.example/api/agents/passthrough",
    "/api/agents/passthrough",
    "{{CINATRA_BASE_URL}}/API/AGENTS/PASSTHROUGH",
    "{{cinatra_base_url}}/api/agents/passthrough",
    "{{CINATRA_BASE_URL}}/api/agents/passthrough/status",
  ];
  const stepAt = (url: string, data: unknown) =>
    JSON.stringify({ component_type: "Flow", $referenced_components: { s: { component_type: "ApiNode", id: "s", url, data } } });

  it("counts a step as the host passthrough exactly when the product's publish check does, for every URL form", async () => {
    const lib = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts", "ci", "lib", "passthrough-steps.mjs")).href)) as {
      collectPassthroughSteps: (flow: unknown) => { nodeId: string }[];
    };
    const product = (await import(path.join(REPO_ROOT, "packages", "agents", "src", "oas-compiler.ts"))) as {
      checkPublishingCallRoutes: (parsed: Record<string, unknown>, steps: readonly string[], registry: Record<string, unknown>) => { ok: boolean };
    };
    const ours = URL_FORMS.map((url) => lib.collectPassthroughSteps(JSON.parse(stepAt(url, {}))).length === 1);
    const theirs = URL_FORMS.map((url) => product.checkPublishingCallRoutes(JSON.parse(stepAt(url, {})), ["s"], {}).ok);
    expect(ours).toEqual(theirs);
    expect(ours.filter(Boolean)).toHaveLength(1);
  });

  it("gives no finding for a step at another origin ending in the passthrough path, even with an equal core literal", () => {
    const flow = stepAt("https://other.example/api/agents/passthrough", { tool: "objects_save", input: { _shape: "ledger_rows" } });
    expect(findingsOf({ [QUILL]: { flow }, [MAPLE]: {} }, compare)).toEqual([]);
    const host = stepAt("{{CINATRA_BASE_URL}}/api/agents/passthrough", { tool: "objects_save", input: { _shape: "ledger_rows" } });
    expect(findingsOf({ [QUILL]: { flow: host }, [MAPLE]: {} }, compare)).toEqual([`${CORE}:2 ledger_rows`]);
  });

  it("skips a step whose `data` is text that is not a JSON object before rendering; a JSON text is read", () => {
    const text = stepAt("{{CINATRA_BASE_URL}}/api/agents/passthrough", '{ "tool": "objects_save", "input": {{ input }} }');
    expect(findingsOf({ [QUILL]: { flow: text }, [MAPLE]: {} }, compare)).toEqual([]);
    const json = stepAt("{{CINATRA_BASE_URL}}/api/agents/passthrough", JSON.stringify({ tool: "objects_save", input: { _shape: "ledger_rows" } }));
    expect(findingsOf({ [QUILL]: { flow: json }, [MAPLE]: {} }, compare)).toEqual([`${CORE}:2 ledger_rows`]);
  });

  it("reaches the same components as the product's own traversal (forEachRunStep, which walkFlowComponents serves)", async () => {
    const lib = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts", "ci", "lib", "passthrough-steps.mjs")).href)) as {
      flowComponents: (flow: unknown) => Record<string, unknown>[];
    };
    const product = (await import(path.join(REPO_ROOT, "packages", "agents", "src", "validate-oas-runtime-invariants.ts"))) as {
      forEachRunStep: (doc: unknown, visit: (s: { node: Record<string, unknown> }) => void) => void;
    };
    const flows = [
      JSON.parse(flowOf([{ input: { _shape: "ledger_rows", rawData: { nested: lookalike } } }, { result_shape: "row_summary" }])),
      JSON.parse(nestedFlow({ tool: "objects_save", input: { rawData: [lookalike] } })),
      {
        component_type: "Flow",
        $referenced_components: {
          par: { component_type: "ParallelFlowNode", id: "par", subflows: [{ component_type: "Flow", $referenced_components: { a: passthrough("a", {}) } }], metadata: { x: lookalike } },
        },
      },
    ];
    for (const flow of flows) {
      const mine = lib.flowComponents(flow);
      const theirs: Record<string, unknown>[] = [];
      product.forEachRunStep(flow, ({ node }) => theirs.push(node));
      expect(mine).toEqual(theirs);
      expect(mine.every((n) => mine.indexOf(n) === theirs.indexOf(n))).toBe(true);
      expect(mine).not.toContain(lookalike);
    }
  });

  it("fails closed, naming the file, on a flow file that does not parse and on an agent without a flow file", () => {
    const bad = findingsOf({ [QUILL]: { flow: "{ not json" }, [MAPLE]: {} }, compare);
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatch(/^threw: .*extensions\/example-org\/quill-agent\/cinatra\/oas\.json does not parse/);
    const none = findingsOf({ [QUILL]: { flow: null }, [MAPLE]: { steps: [{ input: { _shape: "ledger_rows" } }] } }, compare);
    expect(none).toHaveLength(1);
    expect(none[0]).toMatch(/^threw: .*the agent @example-org\/quill-agent has no flow file/);
  });

  it("is a rule of its own: seeded once against a base that does not list it, then a new entry is refused", () => {
    const e = (key: string) => ({ rule: RULE, key: `${CORE}::${key}`, reason: "a standing crossing recorded in a fixture ledger" });
    const all = [...gate.KNOWN_RULES];
    const without = all.filter((r) => r !== RULE);
    expect(all).toContain(RULE);
    expect(gate.baselineGrowth({ rules: without, entries: [] }, { rules: all, entries: [e("ledger_rows")] })).toEqual([]);
    expect(gate.baselineGrowth({ rules: all, entries: [] }, { rules: all, entries: [e("ledger_rows")] })).toEqual([`new entry: ${RULE}::${CORE}::ledger_rows`]);
  });
});

// cinatra#5357, stage 1: core file, folder and route names that carry a vendor extension's short name.
const { symlinkSync } = await import("node:fs");

describe("core/extension border — vendor-short-name-in-core-name", () => {
  const RULE = "vendor-short-name-in-core-name";
  type Vendor = { packages: string[]; host: string };
  type VendorGate = {
    deriveVendorShortNames?: (repoRoot: string, pinnedPacks: Iterable<string>) => Map<string, Vendor>;
    loadPackUniverse?: (repoRoot: string) => { pinnedPacks: Set<string> };
    scanRepository: (input: {
      repoRoot: string;
      baselinePath?: string;
      ports?: boolean;
      declaredTypeIds?: Map<string, string[]>;
      singleFamilyKinds?: Map<string, string[]>;
      coreToolRegistrations?: { primitiveName: string; file: string; road: string; line: number }[];
      vendorShortNames?: Map<string, Vendor> | null;
    }) => { findings: Finding[]; violations: Finding[]; stale: string[] };
  };
  const vgate = gate as unknown as VendorGate;
  // The rule is called with the pinned packages it is given; by default the four made-up ones below.
  const derive = (root: string, pinned: Iterable<string> = PACKAGES) => vgate.deriveVendorShortNames?.(root, pinned) ?? new Map<string, Vendor>();
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing name recorded in a fixture ledger" });

  // Made-up extensions: one calls a host that carries its short name (a vendor), one calls a host
  // that does not, one names only a placeholder host, and one everyday word names no host at all.
  // The derivation reads plain `http:` and `https:` endpoint literals only; a template with a
  // substitution and other schemes (`wss:`, `ws:` and others) are a named next stage of the rule.
  const EXTENSIONS: Record<string, string> = {
    "extensions/example-org/zorblax-connector/src/client.ts":
      'export const call = (p: string) => fetch("https://api.zorblax.dev/x/" + p);\n',
    "extensions/example-org/plinth-connector/src/client.ts":
      'export const call = () => fetch("https://api.other-host.io/x");\n// https://api.plinth.io is only a comment\n',
    "extensions/example-org/quokka-connector/src/client.ts": 'export const base = "https://quokka.example.com";\n',
    "extensions/example-org/quokka-connector/src/__tests__/client.test.ts": 'fetch("https://api.quokka.io");\n',
    "extensions/example-org/lantern-artifact/src/index.ts": 'export const kind = "lantern";\n',
  };
  const PACKAGES = ["zorblax-connector", "plinth-connector", "quokka-connector", "lantern-artifact"].map((n) => `@example-org/${n}`);

  // A fixture tree with the four extensions locked and materialized, the source roots the rule
  // requires, a kind table (the gate fails closed without one) and the given files. `links` maps a
  // symlink path to its target, both relative to the tree.
  const withTree = <T,>(files: Record<string, string>, read: (root: string) => T, links: Record<string, string> = {}): T => {
    const root = mkdtempSync(path.join(tmpdir(), "border-vendor-names-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: PACKAGES.map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put("src/app/page.tsx", "export default function P() { return null; }\n");
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries({ ...EXTENSIONS, ...files })) put(f, text);
      for (const [link, target] of Object.entries(links)) {
        mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
        symlinkSync(path.join(root, target), path.join(root, link));
      }
      return read(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  // This rule's findings in a fixture tree, as `file detail`, sorted.
  const vendorFindings = (files: Record<string, string>, links: Record<string, string> = {}): string[] =>
    withTree(
      files,
      (root) => {
        const baselinePath = path.join(root, "ledger.json");
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
        const r = vgate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(), vendorShortNames: derive(root) });
        return r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file} ${f.detail}`).sort();
      },
      links,
    );

  it("derives a vendor only from an extension whose own code names an http: or https: host that carries its short name", () => {
    const derived = withTree({}, (root) => [...derive(root).entries()]);
    expect(derived).toEqual([["zorblax", { packages: ["@example-org/zorblax-connector"], host: "api.zorblax.dev" }]]);
  });

  it("reports a file of any extension, a folder and a route that carry the vendor's short name, one finding per name", () => {
    const got = vendorFindings({
      "src/lib/zorblax-sync.ts": "export const a = 1;\n",
      "packages/chat/src/zorblax-theme.css": ".a {}\n",
      "src/components/zorblax-mark.svg": "<svg/>\n",
      "src/lib/zorblax/index.ts": "export const b = 1;\n",
      "src/app/api/zorblax/route.ts": "export const c = 1;\n",
      "src/.zorblax-rc": "x\n",
    });
    expect(got).toEqual([
      "packages/chat/src/zorblax-theme.css file zorblax-theme carries zorblax",
      "src/.zorblax-rc file .zorblax-rc carries zorblax",
      "src/app/api/zorblax route zorblax carries zorblax",
      "src/components/zorblax-mark.svg file zorblax-mark carries zorblax",
      "src/lib/zorblax folder zorblax carries zorblax",
      "src/lib/zorblax-sync.ts file zorblax-sync carries zorblax",
    ]);
  });

  it("reads no everyday-word short name without a host, no host that does not carry the name, no placeholder and no partial word", () => {
    const got = vendorFindings({
      "src/lib/lantern-utils.ts": "export const a = 1;\n",
      "src/lib/plinth-client.ts": "export const b = 1;\n",
      "src/lib/quokka-store.ts": "export const c = 1;\n",
      "src/lib/zorblaxes.ts": "export const d = 1;\n",
      "packages/chat/README-zorblax.md": "outside the package's src\n",
    });
    expect(got).toEqual([]);
  });

  // One word splitter for all three kinds: the same vendor word in each spelling is found in each.
  // Each spelling stands under its own parent folder, because a file system that ignores case would
  // merge `ZorblaxSync` with `zorblaxSync` in one folder.
  it("finds the vendor word in every spelling for every kind of name", () => {
    const spellings: Record<string, string> = {
      kebab: "zorblax-sync",
      snake: "zorblax_sync",
      camel: "zorblaxSync",
      pascal: "ZorblaxSync",
      constant: "ZORBLAX_SYNC",
      dots: "zorblax.sync",
      digits: "zorblax2sync",
    };
    const files: Record<string, string> = {};
    for (const [form, sp] of Object.entries(spellings)) {
      files[`src/lib/spell-${form}/${sp}.ts`] = "export const a = 1;\n";
      files[`src/lib/dir-${form}/${sp}/x.ts`] = "export const b = 1;\n";
      files[`src/app/route-${form}/${sp}/page.tsx`] = "export default function P() { return null; }\n";
    }
    const got = vendorFindings(files).map((l) => l.replace(/^\S+ /, ""));
    const missing: string[] = [];
    for (const [form, sp] of Object.entries(spellings)) {
      for (const kind of ["file", "folder", "route"]) if (!got.includes(`${kind} ${sp} carries zorblax`)) missing.push(`${kind} ${form}`);
    }
    expect(missing).toEqual([]);
  });

  it("never follows a symlink: a symlinked root or a symlinked child file or folder fails the check", () => {
    const real = { "elsewhere/zorblax-a.ts": "export const a = 1;\n", "elsewhere/dir/zorblax-b.ts": "export const b = 1;\n" };
    expect(() => vendorFindings({ ...real, "packages/linked/package.json": "{}\n" }, { "packages/linked/src": "elsewhere" })).toThrow(
      /packages\/linked\/src is a symlink; a symlink is never followed/,
    );
    expect(() => vendorFindings(real, { "src/lib/zorblax-link.ts": "elsewhere/zorblax-a.ts" })).toThrow(
      /src\/lib\/zorblax-link\.ts is a symlink; a symlink is never followed/,
    );
    expect(() => vendorFindings(real, { "src/lib/linked-dir": "elsewhere/dir" })).toThrow(/src\/lib\/linked-dir is a symlink; a symlink is never followed/);
    expect(() => vendorFindings(real, { "packages/linked": "elsewhere" })).toThrow(/packages\/linked is a symlink; a symlink is never followed/);
  });

  it("a dangling symlink at packages/<name>/src fails the check like any other symlink", () => {
    expect(() => vendorFindings({ "packages/linked/package.json": "{}\n" }, { "packages/linked/src": "nowhere" })).toThrow(
      /packages\/linked\/src is a symlink; a symlink is never followed/,
    );
  });

  it("reads an endpoint only from a string literal without whitespace that is a whole http(s) URL", () => {
    const CLIENT = "extensions/example-org/quokka-connector/src/client.ts";
    const derivesQuokka = (literal: string) =>
      withTree({ [CLIENT]: `export const value = ${JSON.stringify(literal)};\n` }, (root) => derive(root).has("quokka"));
    expect([
      derivesQuokka("https://quokka.test (placeholder)"),
      derivesQuokka("https://api.quokka.io is the endpoint"),
      derivesQuokka("https://api.quokka.io/ is the endpoint"),
      derivesQuokka("https://api.quokka.io/\tv1"),
      derivesQuokka("https://api.quokka.io/\nv1"),
      derivesQuokka("https://api.quokka.io/v1"),
    ]).toEqual([false, false, false, false, false, true]);
  });

  // The three cases where an earlier reading decided with one piece of code and took the host with
  // another (cinatra#5357 reviews). The host now comes from the URL parser alone.
  it("the review cases: text after an origin derives nothing, and a URL without slashes derives its host", () => {
    const CLIENT = "extensions/example-org/quokka-connector/src/client.ts";
    const derivesQuokka = (literal: string) =>
      withTree({ [CLIENT]: `export const value = ${JSON.stringify(literal)};\n` }, (root) => derive(root).get("quokka")?.host ?? null);
    expect([
      derivesQuokka("https://api.quokka.io (placeholder)"),
      derivesQuokka("https://api.quokka.io/ is the endpoint"),
      derivesQuokka("https:quokka.io/v1"),
      derivesQuokka("https:api.quokka.io/v1"),
    ]).toEqual([null, null, "quokka.io", "api.quokka.io"]);
  });

  it("an IP address, localhost or a single-label host is no outside host and derives no vendor", () => {
    const CLIENT = "extensions/example-org/quokka-connector/src/client.ts";
    const literals = [
      "http://2130706433/quokka",
      "http://3405803781/quokka",
      "http://0x7f.1/quokka",
      "http://[::1]/quokka",
      "http://[2001:db8::1]/quokka",
      "http://localhost:3000/quokka",
      "http://quokka/v1",
      "http://quokka.localhost/v1",
    ];
    const g = gate as unknown as { extensionOutsideHosts?: (dir: string) => Map<string, string> };
    for (const literal of literals) {
      const got = withTree({ [CLIENT]: `export const value = ${JSON.stringify(literal)};\n` }, (root) => ({
        hosts: [...(g.extensionOutsideHosts?.(path.join(root, "extensions/example-org/quokka-connector")) ?? new Map([["not a function", ""]])).keys()],
        vendor: derive(root).has("quokka"),
      }));
      expect({ literal, ...got }).toEqual({ literal, hosts: [], vendor: false });
    }
  });

  // One source for the host: for every literal the rule accepts, the host it reads is the URL
  // parser's hostname of that literal, whatever spelling the literal uses; nothing else is read.
  it("one source: the host of an accepted literal is exactly the URL parser's hostname of it", () => {
    const CLIENT = "extensions/example-org/quokka-connector/src/client.ts";
    const g = gate as unknown as {
      endpointHostOf?: (text: string) => string | null;
      extensionOutsideHosts?: (dir: string) => Map<string, string>;
    };
    const literals = [
      "https://api.quokka.io/v1",
      "https:api.quokka.io/v1",
      "https:/api.quokka.io/v1",
      "HTTPS://API.Quokka.IO:443/v1",
      "https://reader@api.quokka.io/v1",
      "https://api.quokka.io\\v1",
      "https://api.quokka.io./v1",
      "http://xn--bcher-kva.quokka.io/",
      "http://bücher.quokka.io/",
    ];
    for (const literal of literals) {
      const parsed = new URL(literal).hostname;
      const read = withTree({ [CLIENT]: `export const value = ${JSON.stringify(literal)};\n` }, (root) => [
        ...(g.extensionOutsideHosts?.(path.join(root, "extensions/example-org/quokka-connector")) ?? new Map()).keys(),
      ]);
      expect({ literal, host: g.endpointHostOf?.(literal) ?? "not a function", read }).toEqual({ literal, host: parsed, read: [parsed] });
    }
    // A literal the parser refuses, or reads with another scheme or without a host, gives no host.
    for (const literal of ["https://", "https://api.quokka.io/ x", "wss://api.quokka.io/v1", "mailto:a@quokka.io", "file:///quokka.io/x", "api.quokka.io/v1"]) {
      expect({ literal, host: g.endpointHostOf ? g.endpointHostOf(literal) : "not a function" }).toEqual({ literal, host: null });
    }
  });

  it("scope: an endpoint written as a template with a substitution is not read, so it derives no vendor in this stage", () => {
    const CLIENT = "extensions/example-org/quokka-connector/src/client.ts";
    const text = "export const call = (t: string, p: string) => fetch(`https://${t}.quokka.io/v1/${p}`, { base: `https://api.quokka.io/${p}` });\n";
    expect(withTree({ [CLIENT]: text }, (root) => derive(root).has("quokka"))).toBe(false);
  });

  it("compares a short name with `.` or `_` the same way as one with `-`, on both sides", () => {
    const g = gate as unknown as {
      nameWordParts?: (n: string) => string[];
      carriesShortName?: (parts: string[], s: string) => boolean;
      vendorShortNameFindings?: (i: { names: { kind: string; name: string; file: string }[]; vendors: Map<string, Vendor> }) => Finding[];
    };
    const carries = (name: string, short: string) => g.carriesShortName?.(g.nameWordParts?.(name) ?? [], short) ?? "not a function";
    expect([carries("acme-cloud", "acme_cloud"), carries("acme-cloud-client", "acme.cloud")]).toEqual([true, true]);
    const vendors = new Map<string, Vendor>([["acme_cloud", { packages: ["@cinatra-ai/acme_cloud-agent"], host: "api.acme-cloud.io" }]]);
    const names = [{ kind: "file", name: "acme-cloud-client", file: "src/lib/acme-cloud-client.ts" }];
    expect((g.vendorShortNameFindings?.({ names, vendors }) ?? []).map((f) => f.detail)).toEqual(["file acme-cloud-client carries acme_cloud"]);
  });

  it("fails when a required anchor is missing instead of reading nothing", () => {
    const scan = (root: string) => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      return vgate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(), vendorShortNames: derive(root) });
    };
    expect(() => withTree({}, (root) => (rmSync(path.join(root, "src/app"), { recursive: true }), scan(root)))).toThrow(/src\/app\/ is missing/);
    expect(() => withTree({}, (root) => (rmSync(path.join(root, "extensions/example-org/lantern-artifact"), { recursive: true }), derive(root)))).toThrow(
      /lantern-artifact is not a real directory/,
    );
  });

  // The production path: the whole check run as the CLI runs it (`scanRepository` with no reading
  // passed in), so the pinned packages come from the check's own lock reading and the rule runs with
  // every other rule. The made-up tree holds what the other readings need: a manifest for each pinned
  // package (one declares an object type), core's tool inventory with one registration, a
  // registration contract and the SDK's host port names.
  it("runs in the whole check: a core file named after a pinned vendor extension is a violation of the real run", () => {
    const manifests = Object.fromEntries(
      PACKAGES.map((n) => [
        `extensions/${n.slice(1)}/package.json`,
        JSON.stringify({
          name: n,
          cinatra: {
            // The synthetic table's one kind is shared by unrelated packages.
            fieldRenderers: [{ id: `${n}:pick`, kind: "list-picker" }],
            ...(n.endsWith("-artifact") ? { artifact: { objectTypes: [{ type: `${n}:note` }] } } : {}),
          },
        }),
      ]),
    );
    const got = withTree(
      {
        ...manifests,
        ...decisionFiles,
        "src/lib/zorblax-sync.ts": "export const a = 1;\n",
        "packages/sdk-extensions/src/host-context.ts": 'export const HOST_PORT_NAMES = ["settings"] as const;\n',
        "src/lib/tools.ts": 'export function reg(server: { registerTool(n: string, o: object, f: () => null): void }) {\n  server.registerTool("list_notes", {}, () => null);\n}\n',
        "src/lib/authz/__generated__/inventory.json": JSON.stringify({ primitives: [{ primitiveName: "list_notes", file: "src/lib/tools.ts", road: "mcp", line: 2 }] }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: [] } }),
        "packages/sdk-extensions/src/host-connector-services-contract.ts": "export interface HostNotesService {}\n",
        "packages/sdk-extensions/src/register.ts":
          "export interface ExtensionServerContext {\n  readonly logger: { info(message: string): void };\n}\nexport interface ExtensionServerEntry {\n  register(ctx: ExtensionServerContext): void | Promise<void>;\n}\n",
      },
      (root) => {
        const baselinePath = path.join(root, "ledger.json");
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
        return vgate.scanRepository({ repoRoot: root, baselinePath }).violations.map((f) => `${f.rule} ${f.file} ${f.detail}`).sort();
      },
    );
    expect(got).toEqual([`${RULE} src/lib/zorblax-sync.ts file zorblax-sync carries zorblax`]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/zorblax-sync.ts::file zorblax-sync carries zorblax";
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const other = "src/lib/zorblax-other.ts::file zorblax-other carries zorblax";
      expect(growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(other)]).growth).toEqual([`new entry: ${RULE}::${other}`]);
    });

    it("the real tree: every finding of the rule is recorded with its removing issue, and nothing else is", () => {
      const r = vgate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      const recorded = doc.entries.filter((x: { rule: string }) => x.rule === RULE);
      expect(recorded.map((x: { key: string }) => x.key).sort()).toEqual(found);
      expect(recorded.filter((x: { key: string; reason: string }) => !SKILLS_ROAD_PLACES.has(x.key) && !/cinatra#\d+ removes it\.$/.test(x.reason))).toEqual([]);
      expect(derive(REPO_ROOT, vgate.loadPackUniverse?.(REPO_ROOT).pinnedPacks ?? []).size).toBeGreaterThan(0);
    }, 120_000);
  });

  // cinatra#5361, stage 1: a route entry file under src/app that imports a core module whose own
  // path the rule above reports. The made-up tree maps `@/*` to `./src/*` as the product does.
  describe("core-page-imports-vendor-named-module", () => {
    const PAGE_RULE = "core-page-imports-vendor-named-module";
    const TSCONFIG = { "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }) };
    // A made-up vendor-named module and one page that imports it: each fixture below carries it, so
    // a fixture without the rule reports nothing and fails by assertion.
    const VENDOR_PAGE = {
      "src/lib/zorblax-sync.ts": "export const a = 1;\n",
      "src/app/dash/page.tsx": 'import { a } from "@/lib/zorblax-sync";\nexport default function P() { return a; }\n',
    };
    const VENDOR_PAGE_FINDING = "src/app/dash/page.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)";
    const pageFindings = (files: Record<string, string>, links: Record<string, string> = {}): string[] =>
      withTree(
        { ...TSCONFIG, ...VENDOR_PAGE, ...files },
        (root) => {
          const baselinePath = path.join(root, "ledger.json");
          writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
          const r = vgate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(), vendorShortNames: derive(root) });
          return r.violations.filter((f) => f.rule === PAGE_RULE).map((f) => `${f.file} ${f.detail}`).sort();
        },
        links,
      );
    // The findings, or the message the check fails with, so a failure is asserted on, not thrown.
    const pageFindingsOrFailure = (files: Record<string, string>, links: Record<string, string> = {}): string[] => {
      try {
        return pageFindings(files, links);
      } catch (err) {
        return [`threw: ${(err as Error).message}`];
      }
    };

    // Symlinks are judged only among the shared route reader's subjects: a symlinked helper, or a
    // symlinked test double folder, is not a route entry file and is left alone.
    it("leaves a symlinked helper under a `tests` folder and a symlinked test double folder alone: no failure, no finding", () => {
      const got = pageFindingsOrFailure(
        { "src/lib/plain-utils.ts": "export const b = 1;\n" },
        { "src/app/x/tests/helper.ts": "src/lib/plain-utils.ts", "src/app/x/__tests__": "src/lib" },
      );
      expect(got).toEqual([VENDOR_PAGE_FINDING]);
    });

    it("still fails closed on a symlinked route entry file in a folder it walks", () => {
      const got = pageFindingsOrFailure({ "src/lib/plain-utils.ts": "export const b = 1;\n" }, { "src/app/x/dist/page.tsx": "src/lib/plain-utils.ts" });
      expect(got).toEqual(["threw: [core-extension-border] src/app/x/dist/page.tsx is a symlink; a symlink is never followed — the vendor-short-name-in-core-name rule fails closed rather than read nothing"]);
    });

    // A call of a function named `require` is not module syntax: a local binding can shadow it.
    it("reads no call of a function named `require`: a route that calls its own `require` parameter with a vendor-named path is no finding", () => {
      const got = pageFindings({
        "src/app/req/route.ts":
          'export function GET(require: (id: string) => string) { return new Response(require("@/lib/zorblax-sync")); }\n',
      });
      expect(got).toEqual([VENDOR_PAGE_FINDING]);
    });

    it("finds route entry files that import a made-up vendor-named core module or a file in a vendor-named folder, and no other file", () => {
      const got = pageFindings({
        "src/lib/zorblax/client.ts": "export type T = number;\n",
        "src/app/dash/layout.tsx": 'export { a } from "../../lib/zorblax-sync";\n',
        "src/app/dash/loading.tsx": 'export default async function L() { return (await import("@/lib/zorblax-sync")).a; }\n',
        "src/app/api/dash/route.ts": 'import type { T } from "@/lib/zorblax/client";\nexport const GET = (): T => 1;\n',
        "src/app/dash/panel.tsx": 'import { a } from "@/lib/zorblax-sync";\nexport const Panel = () => a;\n',
      });
      expect(got).toEqual([
        "src/app/api/dash/route.ts imports src/lib/zorblax/client.ts (folder zorblax carries zorblax)",
        "src/app/dash/layout.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)",
        "src/app/dash/loading.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)",
        VENDOR_PAGE_FINDING,
      ]);
    });

    // One test per import form the rule reads, each in a page of its own.
    const FORM_FINDING = "src/app/form/page.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)";
    it.each([
      ["a static import", 'import { a } from "@/lib/zorblax-sync";\nexport default function P() { return a; }\n'],
      ["a side-effect import", 'import "@/lib/zorblax-sync";\nexport default function P() { return null; }\n'],
      ["an export … from", 'export { a } from "@/lib/zorblax-sync";\nexport default function P() { return null; }\n'],
      ["an import … = require()", 'import z = require("@/lib/zorblax-sync");\nexport default function P() { return z.a; }\n'],
      ["a dynamic import()", 'export default async function P() { return (await import("@/lib/zorblax-sync")).a; }\n'],
      ["an import() type", 'export type M = typeof import("@/lib/zorblax-sync");\nexport default function P() { return null; }\n'],
      ["a type-only import", 'import type { a } from "@/lib/zorblax-sync";\nexport default function P(): typeof a | null { return null; }\n'],
      [
        "a type-only import with a resolution-mode attribute",
        'import type { a } from "@/lib/zorblax-sync" with { "resolution-mode": "import" };\nexport default function P(): typeof a | null { return null; }\n',
      ],
      ["an export * as … from", 'export * as z from "@/lib/zorblax-sync";\nexport default function P() { return null; }\n'],
      ["an exported import … = require()", 'export import z = require("@/lib/zorblax-sync");\nexport default function P() { return z.a; }\n'],
      ["a dynamic import() of a template without a substitution", "export default async function P() { return (await import(`@/lib/zorblax-sync`)).a; }\n"],
    ])("reads %s", (_form, text) => {
      expect(pageFindings({ "src/app/form/page.tsx": text })).toEqual([VENDOR_PAGE_FINDING, FORM_FINDING]);
    });

    it("stated limit: a type named only inside a JSDoc comment of a JavaScript route file is not read", () => {
      const got = pageFindings({
        "src/app/jsdoc/page.js":
          '// @ts-check\n/** @type {import("@/lib/zorblax-sync").T} */\nconst t = null;\nexport default function P() { return <div>{String(t)}</div>; }\n',
      });
      expect(got).toEqual([VENDOR_PAGE_FINDING]);
    });

    it("resolves a `.js` specifier to the TypeScript source it names (`.ts`, then `.tsx`), as the application's module reading does", () => {
      const got = pageFindings({
        "src/lib/zorblax-view.tsx": "export const V = () => null;\n",
        "src/app/js/page.tsx": 'import { a } from "@/lib/zorblax-sync.js";\nimport { V } from "../../lib/zorblax-view.js";\nexport default function P() { return a ? V() : null; }\n',
      });
      expect(got).toEqual([
        VENDOR_PAGE_FINDING,
        "src/app/js/page.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)",
        "src/app/js/page.tsx imports src/lib/zorblax-view.tsx (file zorblax-view carries zorblax)",
      ]);
    });

    it("reads a `page.js` that holds JSX: its own import of a vendor-named module is a finding, a second one without a crossing is none", () => {
      const read = () => {
        try {
          return pageFindings({
            "src/lib/plain-utils.ts": "export const b = 1;\n",
            "src/app/jsx/page.js": 'import { a } from "@/lib/zorblax-sync";\nexport default function P() { return <div className="x">{a}</div>; }\n',
            "src/app/jsx-plain/page.js": 'import { b } from "@/lib/plain-utils";\nexport default function P() { return <div className="x">{b}</div>; }\n',
          });
        } catch (err) {
          return [`threw: ${(err as Error).message}`];
        }
      };
      expect(read()).toEqual([VENDOR_PAGE_FINDING, "src/app/jsx/page.js imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)"]);
    });

    // The route entry files are the shared route reader's (scripts/audit/lib/app-entry-file.mjs):
    // a page under a folder this gate's walk skips (`dist`, `tests`) is served and read; a test
    // double folder is not; `page.mts` is no entry file, because the framework serves only ts, tsx,
    // js and jsx.
    it("reads a route entry file under a folder named `dist` or `tests`, and not one in a test double folder", () => {
      const got = pageFindings({
        "src/app/x/dist/page.tsx": 'import { a } from "@/lib/zorblax-sync";\nexport default function P() { return a; }\n',
        "src/app/x/tests/route.ts": 'import { a } from "@/lib/zorblax-sync";\nexport const GET = () => a;\n',
        "src/app/x/__mocks__/page.tsx": 'import { a } from "@/lib/zorblax-sync";\nexport default function P() { return a; }\n',
      });
      expect(got).toEqual([
        VENDOR_PAGE_FINDING,
        "src/app/x/dist/page.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)",
        "src/app/x/tests/route.ts imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)",
      ]);
    });

    it("a `page.mts` or `route.mjs` is a helper, not a route entry file, so its import of a vendor-named module is no finding", () => {
      const got = pageFindings({
        "src/app/x/dist/page.tsx": 'import { a } from "@/lib/zorblax-sync";\nexport default function P() { return a; }\n',
        "src/app/helper/page.mts": 'import { a } from "@/lib/zorblax-sync";\nexport const h = a;\n',
        "src/app/helper/route.mjs": 'import { a } from "@/lib/zorblax-sync";\nexport const h = a;\n',
      });
      expect(got).toEqual([VENDOR_PAGE_FINDING, "src/app/x/dist/page.tsx imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)"]);
    });

    it("a page that imports a core module whose name carries no vendor name is no finding", () => {
      const got = pageFindings({
        "src/lib/plain-utils.ts": "export const b = 1;\n",
        "src/lib/lantern-utils.ts": "export const c = 1;\n",
        "src/app/neutral/page.tsx": 'import { b } from "@/lib/plain-utils";\nimport { c } from "@/lib/lantern-utils";\nexport default function P() { return b + c; }\n',
        // A page inside a vendor-named route folder that imports its own neighbour: the folder is
        // the page's own name, which the vendor-name rule reports.
        "src/app/zorblax/panel.tsx": "export const Panel = () => null;\n",
        "src/app/zorblax/page.tsx": 'import { Panel } from "./panel";\nexport default Panel;\n',
      });
      expect(got).toEqual([VENDOR_PAGE_FINDING]);
    });

    it("scope: one hop only, so a page that imports a neutral module re-exporting a vendor-named one is not read", () => {
      const got = pageFindings({
        "src/lib/neutral-index.ts": 'export * from "./zorblax-sync";\n',
        "src/app/hop/page.tsx": 'import { a } from "@/lib/neutral-index";\nexport default function P() { return a; }\n',
      });
      expect(got).toEqual([VENDOR_PAGE_FINDING]);
    });

    it("is a rule of its own, and on the real tree every finding is recorded with its removing issue, and nothing else is", () => {
      expect(gate.KNOWN_RULES.has(PAGE_RULE)).toBe(true);
      const r = vgate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === PAGE_RULE).map((f) => `${f.file}::${f.detail}`).sort();
      // cinatra#5500: the setup secrets page reads its connection provider through a port now.
      expect(found).not.toContain("src/app/setup/secrets/page.tsx::imports src/lib/nango-system.ts (file nango-system carries nango)");
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(PAGE_RULE);
      const recorded = doc.entries.filter((x: { rule: string }) => x.rule === PAGE_RULE);
      expect(recorded.map((x: { key: string }) => x.key).sort()).toEqual(found);
      expect(recorded.filter((x: { key: string; reason: string }) => !SKILLS_ROAD_PLACES.has(x.key) && !/cinatra#\d+ removes it\.$/.test(x.reason))).toEqual([]);
    }, 120_000);

    // cinatra#5361, stage 2 (rule `core-page-imports-vendor-named-package-export`): a bare import of a
    // made-up workspace package with an `exports` map. Two export forms are read, under an exact key:
    // a string target, and a one-level conditions object of strings up to and including `default`.
    // Every other form is not judged: no finding. Each tree also holds a control page that reaches a vendor-named file
    // through the map, so a check without this reading fails by assertion.
    describe("core-page-imports-vendor-named-package-export", () => {
      const EXPORTS_RULE = "core-page-imports-vendor-named-package-export";
      const PKG_FILES = {
        "packages/x/src/zorblax-bridge.ts": "export const z = 1;\n",
        "packages/x/src/zorblax-types.d.ts": "export type T = number;\n",
        "packages/x/src/zorblax-theme.css": ".a { color: red; }\n",
        "packages/x/src/plain.ts": "export const p = 1;\n",
        "packages/x/src/plain.d.ts": "export type T = number;\n",
        "src/app/ctl/page.tsx": 'import "@example-org/x/ctl";\nexport default function P() { return null; }\n',
      };
      const STAGE_ONE = `${PAGE_RULE} ${VENDOR_PAGE_FINDING}`;
      const CONTROL = `${EXPORTS_RULE} src/app/ctl/page.tsx imports packages/x/src/zorblax-bridge.ts (file zorblax-bridge carries zorblax)`;
      const X = (target: string, name: string) => `${EXPORTS_RULE} src/app/x/page.tsx imports packages/x/src/${target} (file ${name} carries zorblax)`;
      const BRIDGE = X("zorblax-bridge.ts", "zorblax-bridge");
      // The findings of both page rules as `rule file detail`, sorted, or the message the check fails
      // with. `exportsValue` is the package's `exports` (the control key is added to a subpath map);
      // `pages` maps a page folder under src/app to the specifier it imports.
      const run = (exportsValue: unknown, pages: Record<string, string>, extra: Record<string, string> = {}): string[] => {
        const isMap = exportsValue !== null && typeof exportsValue === "object" && !Array.isArray(exportsValue) && Object.keys(exportsValue as object).some((k) => k.startsWith("."));
        const value = isMap ? { "./ctl": "./src/zorblax-bridge.ts", ...(exportsValue as object) } : exportsValue;
        const files: Record<string, string> = {
          ...PKG_FILES,
          ...extra,
          "packages/x/package.json": JSON.stringify({ name: "@example-org/x", exports: value }),
        };
        // A sugar `exports` value exports only the root: the control page then imports a second package.
        if (!isMap) {
          files["packages/ctl/package.json"] = JSON.stringify({ name: "@example-org/ctl", exports: { ".": "./src/zorblax-bridge.ts" } });
          files["packages/ctl/src/zorblax-bridge.ts"] = "export const z = 1;\n";
          files["src/app/ctl/page.tsx"] = 'import "@example-org/ctl";\nexport default function P() { return null; }\n';
        }
        for (const [page, spec] of Object.entries(pages)) files[`src/app/${page}/page.tsx`] = `import "${spec}";\nexport default function P() { return null; }\n`;
        try {
          return withTree({ ...TSCONFIG, ...VENDOR_PAGE, ...files }, (root) => {
            const baselinePath = path.join(root, "ledger.json");
            writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
            const r = vgate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(), vendorShortNames: derive(root) });
            return r.violations
              .filter((f) => f.rule === PAGE_RULE || f.rule === EXPORTS_RULE)
              .map((f) => `${f.rule} ${f.file} ${f.detail}`)
              .sort();
          });
        } catch (err) {
          return [`threw: ${(err as Error).message}`];
        }
      };
      const SUGAR_CONTROL = `${EXPORTS_RULE} src/app/ctl/page.tsx imports packages/ctl/src/zorblax-bridge.ts (file zorblax-bridge carries zorblax)`;

      // Read form 1: an exact key with a string target.
      it("1. a plain string target that is vendor-named is a finding", () => {
        expect(run({ "./a": "./src/zorblax-bridge.ts" }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL, BRIDGE]);
      });

      // Read form 2: an exact key with a one-level conditions object of strings, up to `default`.
      it("2. a neutral `types` declaration beside a vendor-named `import` target is a finding", () => {
        expect(run({ "./a": { types: "./src/plain.d.ts", import: "./src/zorblax-bridge.ts" } }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL, BRIDGE]);
      });

      it("3. a vendor-named `types` declaration beside a neutral `import` target is a finding", () => {
        expect(run({ "./a": { types: "./src/zorblax-types.d.ts", import: "./src/plain.ts" } }, { x: "@example-org/x/a" })).toEqual([
          STAGE_ONE,
          CONTROL,
          X("zorblax-types.d.ts", "zorblax-types.d"),
        ]);
      });

      it("3b. a neutral `types` declaration beside a vendor-named `default` target is a finding", () => {
        expect(run({ "./a": { types: "./src/plain.d.ts", default: "./src/zorblax-bridge.ts" } }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL, BRIDGE]);
      });

      it("10. an entry whose every target is neutral is no finding", () => {
        expect(run({ "./a": { types: "./src/plain.d.ts", default: "./src/plain.ts" } }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL]);
      });

      it("11. an asset target (a stylesheet) is judged by its path like any other target", () => {
        expect(run({ "./theme.css": "./src/zorblax-theme.css" }, { x: "@example-org/x/theme.css" })).toEqual([STAGE_ONE, CONTROL, X("zorblax-theme.css", "zorblax-theme")]);
      });

      it("12. the root through an exact `.` key is read", () => {
        expect(run({ ".": "./src/zorblax-bridge.ts" }, { x: "@example-org/x" })).toEqual([STAGE_ONE, CONTROL, BRIDGE]);
      });

      it("13. the same file imported by a relative path is a finding of the stage 1 rule only, so an import is reported once", () => {
        expect(run({ "./a": "./src/zorblax-bridge.ts" }, { x: "@example-org/x/a" }, {
          "src/app/direct/page.tsx": 'import "../../../packages/x/src/zorblax-bridge";\nexport default function P() { return null; }\n',
        })).toEqual([STAGE_ONE, `${PAGE_RULE} src/app/direct/page.tsx imports packages/x/src/zorblax-bridge.ts (file zorblax-bridge carries zorblax)`, CONTROL, BRIDGE].sort());
      });

      it("17. a key after `default` is never reached: a vendor-named target there is no finding", () => {
        expect(run({ "./a": { import: "./src/plain.ts", default: "./src/plain.ts", later: "./src/zorblax-bridge.ts" } }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL]);
      });

      it("18. a vendor-named `import` target between a neutral `types` and a neutral `default` is a finding", () => {
        expect(run({ "./a": { types: "./src/plain.d.ts", import: "./src/zorblax-bridge.ts", default: "./src/plain.ts" } }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL, BRIDGE]);
      });

      it("22. condition names are not interpreted: a vendor-named target under a key \"4294967296\" before a neutral `default` is a finding", () => {
        expect(run({ "./a": { "4294967296": "./src/zorblax-bridge.ts", default: "./src/plain.ts" } }, { x: "@example-org/x/a" })).toEqual([STAGE_ONE, CONTROL, BRIDGE]);
      });

      // Every other form is not judged: no finding.
      it.each([
        ["a nested conditions object", { "./a": { node: { import: "./src/zorblax-bridge.ts" }, default: "./src/plain.ts" } }, "@example-org/x/a"],
        ["an array target", { "./a": ["./src/zorblax-bridge.ts", "./src/plain.ts"] }, "@example-org/x/a"],
        ["an array whose first member is a conditions object", { "./a": [{ import: "./src/plain.ts" }, "./src/zorblax-bridge.ts"] }, "@example-org/x/a"],
        ["an array with an invalid member", { "./a": ["../outside.ts", "./src/zorblax-bridge.ts"] }, "@example-org/x/a"],
        ["the review's array under `default`", { "./a": { default: ["../invalid.ts", { import: "./src/zorblax-bridge.ts" }] } }, "@example-org/x/a"],
        ["a `null` target", { "./a": null }, "@example-org/x/a"],
        ["a `null` condition branch", { "./a": { types: null, default: "./src/zorblax-bridge.ts" } }, "@example-org/x/a"],
        ["a value that is not a string", { "./a": { import: "./src/zorblax-bridge.ts", default: 7 } }, "@example-org/x/a"],
        ["a `./*` pattern key", { "./w/*": "./src/*.ts" }, "@example-org/x/w/zorblax-bridge"],
        // The file the capture reaches exists, so a reading of patterns would report it.
        ["the review's pattern capture with a slash", { "./feature*": "./src/feature*.ts" }, "@example-org/x/feature/zorblax-bridge", { "packages/x/src/feature/zorblax-bridge.ts": "export const z = 1;\n" }],
        ["a folder key", { "./w/": "./src/" }, "@example-org/x/w/zorblax-bridge.ts"],
        ["a subpath no key matches", { "./a": "./src/zorblax-bridge.ts" }, "@example-org/x/missing"],
        ["a target that does not start with ./", { "./a": "src/zorblax-bridge.ts" }, "@example-org/x/a"],
      ])("not judged: %s gives no finding", (_form, map, spec, extra?: Record<string, string>) => {
        expect(run(map, { x: spec }, extra ?? {})).toEqual([STAGE_ONE, CONTROL]);
      });

      it.each([
        ["a string", "./src/zorblax-bridge.ts"],
        ["an array", ["./src/zorblax-bridge.ts"]],
        ["a conditions object", { import: "./src/zorblax-bridge.ts", default: "./src/plain.ts" }],
      ])("not judged: an exports value that is %s (the root sugar) gives no finding", (_form, value) => {
        expect(run(value, { x: "@example-org/x" })).toEqual([STAGE_ONE, SUGAR_CONTROL]);
      });

      // The recorded list follows the check's ordinary rule: a recorded entry whose import no longer
      // yields a finding, here because the package's entry changed to a form that is not judged, is
      // stale and must be removed.
      it("23. a recorded entry whose export entry changes to a form that is not judged is stale; after its removal the check passes", () => {
        const KEY_ONE = `${PAGE_RULE}::src/app/dash/page.tsx::imports src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)`;
        const KEY_CTL = `${EXPORTS_RULE}::src/app/ctl/page.tsx::imports packages/x/src/zorblax-bridge.ts (file zorblax-bridge carries zorblax)`;
        const KEY_X = `${EXPORTS_RULE}::src/app/x/page.tsx::imports packages/x/src/zorblax-bridge.ts (file zorblax-bridge carries zorblax)`;
        const entry = (k: string) => {
          const [rule, ...rest] = k.split("::");
          return { rule, key: rest.join("::"), reason: "A made-up crossing. cinatra#1 removes it." };
        };
        const check = (target: unknown, keys: string[]) => {
          try {
            return withTree(
              {
                ...TSCONFIG,
                ...VENDOR_PAGE,
                ...PKG_FILES,
                "packages/x/package.json": JSON.stringify({ name: "@example-org/x", exports: { "./ctl": "./src/zorblax-bridge.ts", "./a": target } }),
                "src/app/x/page.tsx": 'import "@example-org/x/a";\nexport default function P() { return null; }\n',
              },
              (root) => {
                const baselinePath = path.join(root, "ledger.json");
                writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: keys.map(entry) }));
                const r = vgate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(), vendorShortNames: derive(root) });
                const page = r.violations.filter((f) => f.rule === PAGE_RULE || f.rule === EXPORTS_RULE).map((f) => `${f.rule} ${f.file} ${f.detail}`);
                return { violations: page, verdict: gate.staleVerdict(r.stale) };
              },
            );
          } catch (err) {
            return { threw: (err as Error).message };
          }
        };
        // Recorded and found: the check passes.
        expect(check("./src/zorblax-bridge.ts", [KEY_ONE, KEY_CTL, KEY_X])).toEqual({ violations: [], verdict: { ok: true, lines: [] } });
        // The entry becomes an array, a form that is not judged: the recorded entry is stale, the check fails.
        expect(check(["./src/zorblax-bridge.ts"], [KEY_ONE, KEY_CTL, KEY_X])).toEqual({
          violations: [],
          verdict: { ok: false, lines: ["[core-extension-border] FAIL — 1 baseline entry is gone; run --write-baseline to shrink the ratchet:", `  - ${KEY_X}`] },
        });
        // The entry removed: the check passes with no finding.
        expect(check(["./src/zorblax-bridge.ts"], [KEY_ONE, KEY_CTL])).toEqual({ violations: [], verdict: { ok: true, lines: [] } });
      });

      it("14. is a rule of its own, and on the real tree every finding is recorded with its removing issue, and nothing else is", () => {
        expect(gate.KNOWN_RULES.has(EXPORTS_RULE)).toBe(true);
        const r = vgate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
        const found = r.findings.filter((f) => f.rule === EXPORTS_RULE).map((f) => `${f.file}::${f.detail}`).sort();
        const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
        expect(doc.rules).toContain(EXPORTS_RULE);
        const recorded = doc.entries.filter((x: { rule: string }) => x.rule === EXPORTS_RULE);
        expect(recorded.map((x: { key: string }) => x.key).sort()).toEqual(found);
        // The last page on this list now imports the neutral connect names (cinatra#7254).
        expect(found).toEqual([]);
        expect(recorded.filter((x: { reason: string }) => !/cinatra#\d+ removes it\.$/.test(x.reason))).toEqual([]);
      }, 120_000);
    });
  });
});

// cinatra#5356, stage 2: one short name of the derived vendor set (vendor-short-name-in-core-name,
// cinatra#5357) compared with a value of connector or provider identity (rule
// `vendor-short-name-decision-in-core`).
describe("core/extension border — vendor-short-name-decision-in-core", () => {
  const RULE = "vendor-short-name-decision-in-core";
  type Vendor = { packages: string[]; host: string };
  type Decide = (input: { file: string; text: string; vendors: Map<string, Vendor> }) => Finding[];
  const decide = (gate as unknown as { scanVendorIdentityDecisions?: Decide }).scanVendorIdentityDecisions;
  const VENDORS = new Map<string, Vendor>([["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }]]);
  const read = (text: string): string[] => {
    if (!decide) return ["not a function"];
    return decide({ file: "src/lib/x.ts", text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("reads a vendor short name compared with an identity value, and a case label of a switch over one", () => {
    const text = [
      'export const a = (provider: string) => provider === "quill";',
      'export const b = (row: { executionProvider: string }) => "quill" !== row.executionProvider;',
      'export const c = (input: { connectorKey: string }) => input.connectorKey == "quill";',
      'export const d = (cfg: { vendor: unknown }) => (cfg.vendor as string) === "quill";',
      "export function e(slug: string) {",
      "  switch (slug) {",
      '    case "quill":',
      "      return 1;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs provider (comparison)`,
      `${RULE} 2 quill vs row.executionProvider (comparison)`,
      `${RULE} 3 quill vs input.connectorKey (comparison)`,
      `${RULE} 4 quill vs cfg.vendor (comparison)`,
      `${RULE} 7 quill vs slug (switch case)`,
    ]);
  });

  it("does not read another operand, a non-decision string, a name outside the vendor set, a call, an optional chain or a comment", () => {
    const text = [
      'export const a = (kind: string) => kind === "quill";',
      'export const b = (source: { type: string }) => source.type === "quill";',
      'export const label = "quill";',
      'export const c = (provider: string) => provider === "notes";',
      'export const d = (getProvider: () => string) => getProvider() === "quill";',
      'export const e = (x?: { provider: string }) => x?.provider === "quill";',
      '// provider === "quill"',
      'export function f(kind: string) { switch (kind) { case "quill": return 1; } return 0; }',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("the real tree: every finding is recorded with the issue that removes it, and nothing else is", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
    expect(doc.rules).toContain(RULE);
    expect(found.length).toBeGreaterThan(0);
    expect(entries.map((x) => x.key).sort()).toEqual(found);
    expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5356")).map((x) => x.key)).toEqual([]);
  }, 120_000);
});

// cinatra#5481, stage 1: `vendor-short-name-decision-in-core-screen`. In a core `.tsx` file, a vendor
// short name compared with ANY value, or a `case` label of one in a switch over any expression. A
// made-up vendor only; a missing function shows as a line of the compared list, so on a tree without
// the reading every case fails by assertion.
describe("core/extension border — vendor-short-name-decision-in-core-screen", () => {
  const RULE = "vendor-short-name-decision-in-core-screen";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: { file: string; text: string; vendors: Map<string, Vendor> }) => Finding[];
  const scan = (gate as unknown as { scanVendorScreenDecisions?: Scan }).scanVendorScreenDecisions;
  const identity = (gate as unknown as { scanVendorIdentityDecisions: Scan }).scanVendorIdentityDecisions;
  const VENDORS = new Map<string, Vendor>([["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }]]);
  const read = (text: string, file = "src/app/x/page.tsx"): string[] => {
    if (!scan) return ["not a function"];
    return scan({ file, text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("reads a vendor short name compared with any value, and a case label of a switch over any expression", () => {
    const text = [
      'export const a = (selected: string) => selected === "quill";',
      'export const b = (event: { source: string }) => "quill" !== event.source;',
      'export const c = (read: (k: string) => string) => read("provider") == "quill";',
      'export const d = (x?: { modal: string }) => x?.modal != ("quill" as const);',
      "export function e(v: string) {",
      "  switch (v) {",
      '    case "quill":',
      "      return 1;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs selected (comparison)`,
      `${RULE} 2 quill vs event.source (comparison)`,
      `${RULE} 3 quill vs read("provider") (comparison)`,
      `${RULE} 4 quill vs x?.modal (comparison)`,
      `${RULE} 7 quill vs v (switch case)`,
    ]);
  });

  it("does not read a name outside the vendor set, a .ts file, .includes, element access, object keys or a place of the identity rule", () => {
    const outside = 'export const a = (selected: string) => selected === "notes";';
    expect(read(outside)).toEqual([]);
    const tsFile = 'export const a = (source: { type: string }) => source.type === "quill";';
    expect(read(tsFile, "src/lib/x.ts")).toEqual([]);
    const forms = [
      'export const a = (list: string[]) => list.includes("quill");',
      'export const b = (table: Record<string, number>) => table["quill"];',
      "export const c = { quill: 1 };",
      'export const d = "quill";',
    ].join("\n");
    expect(read(forms)).toEqual([]);
    const identityPlace = 'export const a = (provider: string) => provider === "quill";';
    expect(read(identityPlace)).toEqual([]);
    expect(identity({ file: "src/app/x/page.tsx", text: identityPlace, vendors: VENDORS }).map((f) => f.rule)).toEqual([
      "vendor-short-name-decision-in-core",
    ]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/app/x/page.tsx::quill vs selected (comparison)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing comparison recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
    });

    it("the real tree: every finding is recorded with the issue that removes it, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5481")).map((x) => x.key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5481, stage 2: `vendor-short-name-decision-in-core-code`. The reading of stage 1 in a core
// `.ts` file, with one position check more: a comparison with a TAG operand (last name `type` or
// `kind`, or ending in `Type` or `Kind`) reads the install source kind, core's own value, and is not
// read. A made-up vendor only; a missing function shows as a line of the compared list, so on a tree
// without the reading every case fails by assertion.
// RED-FIRST (main c7c2f0de2, the gate of main with these tests): 7 failed, each by assertion, e.g.
// "AssertionError: expected [ 'not a function' ] to deeply equal [ …(5) ]",
// "AssertionError: expected false to be true // Object.is equality" (KNOWN_RULES) and
// "AssertionError: expected 0 to be greater than 0" (the real tree).
describe("core/extension border — vendor-short-name-decision-in-core-code", () => {
  const RULE = "vendor-short-name-decision-in-core-code";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: { file: string; text: string; vendors: Map<string, Vendor> }) => Finding[];
  const scan = (gate as unknown as { scanVendorCodeDecisions?: Scan }).scanVendorCodeDecisions;
  const screen = (gate as unknown as { scanVendorScreenDecisions: Scan }).scanVendorScreenDecisions;
  const identity = (gate as unknown as { scanVendorIdentityDecisions: Scan }).scanVendorIdentityDecisions;
  const VENDORS = new Map<string, Vendor>([["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }]]);
  const read = (text: string, file = "src/lib/x.ts"): string[] => {
    if (!scan) return ["not a function"];
    return scan({ file, text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("refuses a .ts comparison of a pinned vendor's short name with any value: ===, ==, !==, !=", () => {
    const text = [
      'export const a = (stored: string) => stored === "quill";',
      'export const b = (event: { source: string }) => "quill" !== event.source;',
      'export const c = (read: (k: string) => string) => read("provider") == "quill";',
      'export const d = (providerRaw?: string) => providerRaw != ("quill" as const);',
      "export const e = (bound: string) => (bound === `quill` ? 1 : 0);",
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs stored (comparison)`,
      `${RULE} 2 quill vs event.source (comparison)`,
      `${RULE} 3 quill vs read("provider") (comparison)`,
      `${RULE} 4 quill vs providerRaw (comparison)`,
      `${RULE} 5 quill vs bound (comparison)`,
    ]);
  });

  it("refuses a case label of a pinned vendor's short name in a switch over any expression", () => {
    const text = [
      "export function f(v: string) {",
      "  switch (v) {",
      '    case "quill":',
      "      return 1;",
      '    case "local":',
      "      return 2;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");
    expect(read(text)).toEqual([`${RULE} 3 quill vs v (switch case)`]);
  });

  it("passes the install source kind in the same positions: a tag operand (.type, .kind, *Type, *Kind)", () => {
    const text = [
      'export const a = (source: { type: string }) => source.type === "quill";',
      'export const b = (row: { source: { type: string } }) => "quill" !== row.source.type;',
      'export const c = (p?: { provenance: { kind: string } }) => p?.provenance.kind == "quill";',
      'export const d = (sourceType: string) => sourceType === "quill";',
      'export const e = (declaredKind: string) => declaredKind !== "quill";',
      'export const f = (type: string) => type === "quill";',
      "export function g(v: { type: string }) {",
      "  switch (v.type) {",
      '    case "quill":',
      "      return 1;",
      "  }",
      "  return 0;",
      "}",
    ].join("\n");
    expect(read(text)).toEqual([]);
    // The tag check is a whole last word part: a name that only CONTAINS `type` is no tag.
    expect(read('export const a = (typed: string, prototype: string) => typed === "quill" || prototype === "quill";')).toEqual([
      `${RULE} 1 quill vs typed (comparison)`,
      `${RULE} 1 quill vs prototype (comparison)`,
    ]);
  });

  it("does not read a name outside the vendor set, a .tsx or .d.ts file, .includes, element access or object keys", () => {
    expect(read('export const a = (stored: string) => stored === "notes";')).toEqual([]);
    const compared = 'export const a = (stored: string) => stored === "quill";';
    expect(read(compared, "src/app/x/page.tsx")).toEqual([]);
    expect(read(compared, "src/lib/x.d.ts")).toEqual([]);
    const forms = [
      'export const a = (list: string[]) => ["quill", "local"].includes(list[0]);',
      'export const b = (table: Record<string, number>) => table["quill"];',
      "export const c = { quill: 1 };",
      'export const d = "quill";',
    ].join("\n");
    expect(read(forms)).toEqual([]);
  });

  it("leaves a place of the identity rule to that rule, and a .tsx place to the screen rule", () => {
    const identityPlace = 'export const a = (provider: string) => provider === "quill";';
    expect(read(identityPlace)).toEqual([]);
    expect(identity({ file: "src/lib/x.ts", text: identityPlace, vendors: VENDORS }).map((f) => f.rule)).toEqual([
      "vendor-short-name-decision-in-core",
    ]);
    const screenPlace = 'export const a = (stored: string) => stored === "quill";';
    expect(screen({ file: "src/lib/x.ts", text: screenPlace, vendors: VENDORS })).toEqual([]);
    expect(screen({ file: "src/app/x/page.tsx", text: screenPlace, vendors: VENDORS }).map((f) => f.rule)).toEqual([
      "vendor-short-name-decision-in-core-screen",
    ]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::quill vs stored (comparison)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing comparison recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
    });

    it("the real tree: every finding is recorded with the issue that removes it, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5481")).map((x) => x.key)).toEqual([]);
      // No install source kind is recorded: no finding compares with a tag operand.
      expect(found.filter((k) => /vs [\w.?]*(?:\.type|\.kind|Type|Kind) \(/.test(k))).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5481, stage 3: `vendor-short-name-lookup-in-core` (a vendor short name in `.includes` on an
// array literal, or as the key of an element access, in a core file of any source kind), and the two
// decision rules of stages 1 and 2 in the other source kinds (`.jsx` with the screen rule; `.mts`,
// `.cts`, `.js`, `.mjs`, `.cjs` with the code rule). A made-up vendor only; a missing function shows as
// a line of the compared list, so on a tree without the reading every case fails by assertion.
describe("core/extension border — vendor-short-name-lookup-in-core", () => {
  const RULE = "vendor-short-name-lookup-in-core";
  const CODE_RULE = "vendor-short-name-decision-in-core-code";
  const SCREEN_RULE = "vendor-short-name-decision-in-core-screen";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: {
    file: string;
    text: string;
    vendors: Map<string, Vendor>;
    shortNames?: Map<string, string[]>;
    packs?: string[];
  }) => Finding[];
  const g = gate as unknown as {
    scanVendorLookups?: Scan;
    scanVendorCodeDecisions: Scan;
    scanVendorScreenDecisions: Scan;
    scanPackShortNameSets: Scan;
    packShortNames: (packs: Iterable<string>) => Map<string, string[]>;
  };
  const PACKS_HERE = ["@example-org/quill-connector", "@example-org/brisk-connector"];
  const VENDORS = new Map<string, Vendor>([["quill", { packages: [PACKS_HERE[0]], host: "api.quill.dev" }]]);
  const SHORT_NAMES = g.packShortNames(PACKS_HERE);
  const read = (text: string, file = "src/lib/x.ts"): string[] => {
    if (!g.scanVendorLookups) return ["not a function"];
    return g.scanVendorLookups({ file, text, vendors: VENDORS, shortNames: SHORT_NAMES }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("refuses .includes on an array literal that holds a pinned vendor's short name, in every source kind", () => {
    // Plain JavaScript, so the same text parses in every kind; `as const` is read in the .ts case below.
    const text = [
      'export const a = (stored) => ["quill", "local"].includes(stored);',
      "export const b = (event) => ([\"notes\", `quill`]).includes(event.source);",
      'export const c = (read) => ["quill"]?.includes(read());',
    ].join("\n");
    const lines = [
      `${RULE} 1 quill vs stored (includes)`,
      `${RULE} 2 quill vs event.source (includes)`,
      `${RULE} 3 quill vs read() (includes)`,
    ];
    for (const file of ["src/lib/x.ts", "src/app/x/page.tsx", "src/lib/x.mts", "src/lib/x.cts", "src/lib/x.js", "src/lib/x.mjs", "src/lib/x.cjs", "src/app/x/page.jsx"]) {
      expect([file, ...read(text, file)]).toEqual([file, ...lines]);
    }
    expect(read('export const d = (s: string) => (["quill", "local"] as const satisfies readonly string[]).includes(s as never);')).toEqual([
      `${RULE} 1 quill vs s (includes)`,
    ]);
  });

  it("refuses an element access whose key is a pinned vendor's short name", () => {
    const text = [
      'export const a = (table: Record<string, number>) => table["quill"];',
      "export const b = (prices?: Record<string, number>) => prices?.[`quill`];",
      'export const c = (o: { rates: Record<string, number> }) => o.rates[("quill" as const)];',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs table (element access)`,
      `${RULE} 2 quill vs prices (element access)`,
      `${RULE} 3 quill vs o.rates (element access)`,
    ]);
  });

  it("passes the neighbours: a tag argument, an array without a vendor name, comments and strings, other forms", () => {
    const text = [
      'export const a = (source: { type: string }) => ["quill", "local"].includes(source.type);',
      'export const b = (sourceKind: string) => ["quill", "bundled"].includes(sourceKind);',
      'export const c = (stored: string) => ["notes", "local"].includes(stored);',
      '// ["quill"].includes(stored) and table["quill"] in a comment',
      'export const d = \'["quill"].includes(stored) or table["quill"] in a string\';',
      'export const e = (list: string[]) => list.includes("quill");',
      "export const f = (k: string) => ({ quill: 1 } as Record<string, number>)[k];",
      'export const g = (table: Record<string, number>) => table["notes"] + table[0];',
      'export const h = (stored: string) => ["quill", "local"].indexOf(stored) >= 0;',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("reads the callee of .includes through every wrapper and optional chaining", () => {
    const text = [
      'export const a1 = (stored: string) => ["quill", "local"].includes!(stored);',
      'export const a2 = (picked: string) => (["quill", "local"].includes)(picked);',
      'export const a3 = (chosen: string) => (["quill", "local"].includes as (s: string) => boolean)(chosen);',
      'export const a4 = (held: string) => (["quill", "local"].includes satisfies (s: string) => boolean)(held);',
      'export const a5 = (given: string) => (<(s: string) => boolean>["quill", "local"].includes)(given);',
      'export const a6 = (value: string) => ["quill", "local"]?.includes!(value);',
      'export const a7 = (taken: string) => (((["quill", "local"].includes!)))(taken);',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs stored (includes)`,
      `${RULE} 2 quill vs picked (includes)`,
      `${RULE} 3 quill vs chosen (includes)`,
      `${RULE} 4 quill vs held (includes)`,
      `${RULE} 5 quill vs given (includes)`,
      `${RULE} 6 quill vs value (includes)`,
      `${RULE} 7 quill vs taken (includes)`,
    ]);
  });

  it("still passes the wrapped look-alikes: no vendor name, a tag argument, a named list, other calls", () => {
    const text = [
      'export const a1 = (stored: string) => ["notes", "local"].includes!(stored) || (["notes", "local"].includes)(stored);',
      'export const a2 = (sourceKind: string) => ["quill", "local"].includes!(sourceKind) || (["quill", "local"].includes)(sourceKind);',
      'export const a3 = (stored: string, list: string[]) => list.includes!(stored) || (list.includes)(stored);',
      'export const a4 = (stored: string) => ["quill", "local"].indexOf!(stored) >= 0 || (["quill", "local"].indexOf)(stored) >= 0;',
      'export const a5 = (o: { includes: (s: string) => boolean }, stored: string) => o.includes!(stored) || (o.includes as (s: string) => boolean)(stored);',
      'export const a6 = (pick: (s: string) => boolean) => (pick)("quill") || pick!("quill");',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("leaves an array of two packs' short names to pack-short-name-set-in-core, which reports it", () => {
    const set = 'export const a = (stored: string) => ["quill", "brisk"].includes(stored);';
    expect(read(set)).toEqual([]);
    expect(g.scanPackShortNameSets({ file: "src/lib/x.ts", text: set, vendors: VENDORS, packs: PACKS_HERE }).map((f) => f.rule)).toEqual([
      "pack-short-name-set-in-core",
    ]);
    // One pack's short name beside a word that no pack carries is no closed set: the lookup is read.
    expect(read('export const b = (stored: string) => ["quill", "notes"].includes(stored);')).toEqual([`${RULE} 1 quill vs stored (includes)`]);
  });

  it("reads the comparisons of stages 1 and 2 in the other source kinds: .jsx as a screen, .mts .cts .js .mjs .cjs as code", () => {
    const text = [
      'export const a = (stored) => stored === "quill";',
      "export function f(v) {",
      "  switch (v) {",
      '    case "quill":',
      "      return 1;",
      "  }",
      "  return 0;",
      "}",
      'export const b = (source) => source.type === "quill";',
    ].join("\n");
    const lines = (rule: string) => [`${rule} 1 quill vs stored (comparison)`, `${rule} 4 quill vs v (switch case)`];
    const code = (file: string) => g.scanVendorCodeDecisions({ file, text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
    const screen = (file: string) => g.scanVendorScreenDecisions({ file, text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
    for (const file of ["src/lib/x.mts", "src/lib/x.cts", "src/lib/x.js", "src/lib/x.mjs", "src/lib/x.cjs"]) {
      expect([file, ...code(file)]).toEqual([file, ...lines(CODE_RULE)]);
      expect([file, ...screen(file)]).toEqual([file]);
    }
    expect(screen("src/app/x/page.jsx")).toEqual([...lines(SCREEN_RULE), `${SCREEN_RULE} 9 quill vs source.type (comparison)`]);
    expect(code("src/app/x/page.jsx")).toEqual([]);
    expect(code("src/lib/x.d.mts")).toEqual([]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::quill vs stored (includes)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing lookup recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then a new row is refused", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [], [e(KEY)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}`]);
    });

    it("the real tree: the ledger lists the rule and records exactly its findings; the other source kinds add no comparison", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const key = (f: Finding) => `${f.file}::${f.detail}`;
      const found = r.findings.filter((f) => f.rule === RULE).map(key).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5481")).map((x) => x.key)).toEqual([]);
      const otherKinds = r.findings.filter((f) => (f.rule === CODE_RULE || f.rule === SCREEN_RULE) && !/\.tsx?$/.test(f.file));
      expect(otherKinds.map(key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5481, stage 4: `vendor-short-name-includes-in-core` (a vendor short name as the argument of
// `.includes` on any receiver, in a core file of any source kind). A made-up vendor only; a missing
// function shows as a line of the compared list, so on a tree without the reading every case fails by
// assertion.
describe("core/extension border — vendor-short-name-includes-in-core", () => {
  const RULE = "vendor-short-name-includes-in-core";
  const LOOKUP_RULE = "vendor-short-name-lookup-in-core";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: { file: string; text: string; vendors: Map<string, Vendor>; shortNames?: Map<string, string[]> }) => Finding[];
  const g = gate as unknown as { scanVendorIncludesArguments?: Scan; scanVendorLookups: Scan };
  const VENDORS = new Map<string, Vendor>([["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }]]);
  const read = (text: string, file = "src/lib/x.ts"): string[] => {
    if (!g.scanVendorIncludesArguments) return ["not a function"];
    return g.scanVendorIncludesArguments({ file, text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("refuses a pinned vendor's short name as the argument of .includes on a named list, a string or a call, in every source kind", () => {
    // Plain JavaScript, so the same text parses in every kind; `as const` is read in the .ts case below.
    const text = [
      'export const a = (providers) => providers.includes("quill");',
      "export const b = (handle) => handle.toLowerCase().includes(`quill`);",
      'export const c = (o) => o.enabled?.includes("quill");',
    ].join("\n");
    const lines = [
      `${RULE} 1 quill vs providers (includes argument)`,
      `${RULE} 2 quill vs handle.toLowerCase() (includes argument)`,
      `${RULE} 3 quill vs o.enabled (includes argument)`,
    ];
    for (const file of ["src/lib/x.ts", "src/app/x/page.tsx", "src/lib/x.mts", "src/lib/x.cts", "src/lib/x.js", "src/lib/x.mjs", "src/lib/x.cjs", "src/app/x/page.jsx"]) {
      expect([file, ...read(text, file)]).toEqual([file, ...lines]);
    }
    expect(read('export const d = (h: string) => (h as string).includes(("quill" as const));\nexport const e = (h: string) => h.includes("quill") || h.includes("quill");')).toEqual([
      `${RULE} 1 quill vs h (includes argument)`,
      `${RULE} 2 quill vs h (includes argument) (occurrence 2)`,
      `${RULE} 2 quill vs h (includes argument) (occurrence 3)`,
    ]);
  });

  it("passes the neighbours: a tag receiver, a word that is no vendor name, comments and strings, other calls and positions", () => {
    const text = [
      'export const a = (source: { type: string }) => source.type.includes("quill");',
      'export const b = (sourceKind: string) => sourceKind.includes("quill");',
      'export const c = (handle: string) => handle.includes("notes") || handle.includes("quillish");',
      '// providers.includes("quill") in a comment',
      'export const d = \'providers.includes("quill") in a string\';',
      'export const e = (granted: Set<string>) => granted.has("quill");',
      'export const f = (list: string[]) => list.indexOf("quill") >= 0 || list.includes(name);',
      'export type G = { quill: number }["quill"];',
      'export const h = (find: (n: string) => unknown) => find("quill");',
      'const name = "x";',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("reads the callee of .includes through every wrapper and optional chaining", () => {
    const text = [
      'export const a1 = (providers: string[]) => providers.includes!("quill");',
      'export const a2 = (enabled: string[]) => (enabled.includes)("quill");',
      'export const a3 = (names: string[]) => (names.includes as (s: string) => boolean)("quill");',
      'export const a4 = (active: string[]) => (active.includes satisfies (s: string) => boolean)("quill");',
      'export const a5 = (chosen: string[]) => (<(s: string) => boolean>chosen.includes)("quill");',
      'export const a6 = (o: { enabled?: string[] }) => o.enabled?.includes!("quill");',
      'export const a7 = (h: string) => (h.toLowerCase().includes)(`quill`);',
      'export const a8 = (held: string[]) => (((held.includes!)))(("quill" as const));',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs providers (includes argument)`,
      `${RULE} 2 quill vs enabled (includes argument)`,
      `${RULE} 3 quill vs names (includes argument)`,
      `${RULE} 4 quill vs active (includes argument)`,
      `${RULE} 5 quill vs chosen (includes argument)`,
      `${RULE} 6 quill vs o.enabled (includes argument)`,
      `${RULE} 7 quill vs h.toLowerCase() (includes argument)`,
      `${RULE} 8 quill vs held (includes argument)`,
    ]);
  });

  it("still passes the wrapped look-alikes: a word that is no vendor name, a tag receiver, other calls", () => {
    const text = [
      'export const a1 = (names: string[]) => names.includes!("notes") || (names.includes)("quillish");',
      'export const a2 = (source: { type: string }) => source.type.includes!("quill") || (source.type.includes)("quill");',
      'export const a3 = (sourceKind: string) => (sourceKind as string).includes!("quill") || (sourceKind.includes)("quill");',
      'export const a4 = (granted: Set<string>) => granted.has!("quill") || (granted.has)("quill");',
      'export const a5 = (list: string[]) => (list.indexOf as (s: string) => number)("quill") >= 0;',
      'export const a6 = (find: (n: string) => unknown) => (find)("quill") ?? find!("quill");',
      'export const a7 = (names: string[], name: string) => names.includes!(name) || (names.includes)(name);',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("leaves the short names inside an array literal to vendor-short-name-lookup-in-core, as before", () => {
    const text = 'export const a = (stored: string) => ["quill", "local"].includes(stored);';
    expect(read(text)).toEqual([]);
    expect(g.scanVendorLookups({ file: "src/lib/x.ts", text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`)).toEqual([
      `${LOOKUP_RULE} 1 quill vs stored (includes)`,
    ]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::quill vs providers (includes argument)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing test recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then a new row is refused", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [], [e(KEY)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}`]);
    });

    it("the real tree: the ledger lists the rule and records exactly its findings, each with its removing issue", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const key = (f: Finding) => `${f.file}::${f.detail}`;
      const found = r.findings.filter((f) => f.rule === RULE).map(key).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5481")).map((x) => x.key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5481, stage 5: `vendor-short-name-call-in-core` (a vendor short name in a `.has`, `.indexOf`
// or `.some` lookup, in a core file of any source kind). Made-up vendors and ports only; a missing
// function shows as a line of the compared list, so on a tree without the reading every case fails by
// assertion.
describe("core/extension border — vendor-short-name-call-in-core", () => {
  const RULE = "vendor-short-name-call-in-core";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: {
    file: string;
    text: string;
    vendors: Map<string, Vendor>;
    portNames?: Set<string>;
    shortNames?: Map<string, string[]>;
  }) => Finding[];
  const g = gate as unknown as { scanVendorCallLookups?: Scan; loadHostPortNames?: (root: string) => Set<string> };
  const VENDORS = new Map<string, Vendor>([
    ["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }],
    ["relay", { packages: ["@example-org/relay-connector"], host: "api.relay.dev" }],
  ]);
  // "relay" is a short name and, here, a host port name too.
  const PORTS = new Set(["relay", "settings"]);
  const read = (text: string, file = "src/lib/x.ts", shortNames?: Map<string, string[]>): string[] => {
    if (!g.scanVendorCallLookups) return ["not a function"];
    return g
      .scanVendorCallLookups({ file, text, vendors: VENDORS, portNames: PORTS, ...(shortNames ? { shortNames } : {}) })
      .map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("refuses a pinned vendor's short name as the argument of .has and .indexOf, in every source kind", () => {
    // Plain JavaScript, so the same text parses in every kind.
    const text = [
      'export const a = (enabled) => enabled.has("quill");',
      "export const b = (list) => list.indexOf(`quill`) >= 0;",
      'export const c = (o) => o.providers?.indexOf("quill") !== -1;',
      'export const d = (list) => list.indexOf("relay") >= 0;',
    ].join("\n");
    const lines = [
      `${RULE} 1 quill vs enabled (has argument)`,
      `${RULE} 2 quill vs list (indexOf argument)`,
      `${RULE} 3 quill vs o.providers (indexOf argument)`,
      `${RULE} 4 relay vs list (indexOf argument)`,
    ];
    for (const file of ["src/lib/x.ts", "src/app/x/page.tsx", "src/lib/x.mts", "src/lib/x.cts", "src/lib/x.js", "src/lib/x.mjs", "src/lib/x.cjs", "src/app/x/page.jsx"]) {
      expect([file, ...read(text, file)]).toEqual([file, ...lines]);
    }
  });

  it("refuses a short name in a literal list that is the receiver of .has, .indexOf or .some", () => {
    const text = [
      'export const a = (stored: string) => new Set(["quill", "local"]).has(stored);',
      'export const b = (stored: string) => ["quill"].indexOf(stored) >= 0;',
      'export const c = (url: string) => (["quill", "local"] as const).some((n) => url.startsWith(n));',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs stored (has)`,
      `${RULE} 2 quill vs stored (indexOf)`,
      `${RULE} 3 quill vs (n)=>url.startsWith(n) (some)`,
    ]);
  });

  it("passes the neighbours: a port grant, other maps and strings, a predicate without a short name, tags, comments, named lists", () => {
    const text = [
      'export const a = (granted: Set<string>) => granted.has("relay") && granted.has("settings");',
      'export const b = (byId: Map<string, number>) => byId.has("notes");',
      'export const c = (s: string) => s.indexOf("notes") >= 0 || s.indexOf("quillish") >= 0;',
      "export const d = (list: string[]) => list.some((n) => n.length > 2);",
      'export const e = (list: string[]) => ["notes", "local"].some((n) => list.includes(n));',
      'export const f = (source: { type: string }) => source.type.indexOf("quill") === 0;',
      'export const g = (sourceKind: Set<string>) => sourceKind.has("quill");',
      'export const h = (sourceType: string) => ["quill"].indexOf(sourceType) >= 0;',
      '// enabled.has("quill") in a comment',
      'export const i = \'enabled.has("quill") in a string\';',
      "const PROVIDERS = new Set<string>();",
      "export const j = (x: string) => PROVIDERS.has(x);",
      'export const k = (url: string) => url.startsWith("quill");',
      'export const l = (handle: string) => handle.includes("quill");',
    ].join("\n");
    expect(read(text)).toEqual([]);
  });

  it("reads the receiver and the argument of one call independently: a name in both is one finding, a tag in either skips the other", () => {
    const text = [
      'export const a1 = new Set(["local"]).has("quill");',
      'export const a2 = new Set(["quill"]).has("local");',
      'export const a3 = new Set(["quill"]).has("quill");',
      'export const a4 = new Set(["quill"]).has("relay");',
      'export const a5 = new Set(["local"]).has("relay");',
      'export const a6 = (sourceKind: string) => new Set(["quill"]).has(sourceKind);',
      'export const b1 = ["local"].indexOf("quill");',
      'export const b2 = ["quill"].indexOf("local");',
      'export const b3 = ["quill"].indexOf("quill");',
      'export const b4 = (sourceType: string) => ["quill"].indexOf(sourceType);',
      'export const b5 = (sourceKind: string) => sourceKind.indexOf("quill");',
      "export const c1 = [\"local\"].some((n) => n.length > 1);",
      'export const c2 = (s: string) => ["quill"].some((n) => s.endsWith(n));',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs newSet(["local"]) (has argument)`,
      `${RULE} 2 quill vs "local" (has)`,
      `${RULE} 3 quill vs "quill" (has)`,
      `${RULE} 4 quill vs "relay" (has)`,
      // "relay" is a port name here, but a literal set is no port grant.
      `${RULE} 4 relay vs newSet(["quill"]) (has argument)`,
      `${RULE} 5 relay vs newSet(["local"]) (has argument)`,
      `${RULE} 7 quill vs ["local"] (indexOf argument)`,
      `${RULE} 8 quill vs "local" (indexOf)`,
      `${RULE} 9 quill vs "quill" (indexOf)`,
      `${RULE} 13 quill vs (n)=>s.endsWith(n) (some)`,
    ]);
    // A closed set stays with its rule; a short name as the argument of its lookup is still read.
    const shortNames = new Map([["quill", ["@example-org/quill-connector"]], ["relay", ["@example-org/relay-connector"]]]);
    expect(read('export const d = new Set(["quill", "relay"]).has("quill");', "src/lib/x.ts", shortNames)).toEqual([
      `${RULE} 1 quill vs newSet(["quill","relay"]) (has argument)`,
    ]);
  });

  it("reads the callee, the receiver and the argument through every wrapper and optional chaining; wrapped look-alikes still pass", () => {
    const text = [
      'export const a1 = (enabled: Set<string>) => enabled.has!("quill");',
      'export const a2 = (enabled: Set<string>) => (enabled.has)("quill");',
      'export const a3 = (list: string[]) => (list.indexOf as (s: string) => number)("quill");',
      'export const b1 = (enabled: Set<string> | null) => (enabled)!.has("quill");',
      'export const b2 = (enabled: unknown) => (<Set<string>>enabled).has("quill");',
      'export const b3 = (x: string) => (new Set(["quill"])).has(x);',
      'export const b4 = (x: string) => (["quill"] satisfies string[]).indexOf(x);',
      'export const c1 = (enabled: Set<string>) => enabled.has(("quill"));',
      'export const c2 = (enabled: Set<string>) => enabled.has("quill" as const);',
      'export const c3 = (enabled: Set<string>) => enabled.has("quill"!);',
      'export const d1 = (enabled?: Set<string>) => enabled?.has("quill");',
      'export const d2 = (enabled: { has?: (s: string) => boolean }) => enabled.has?.("quill");',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 1 quill vs enabled (has argument)`,
      `${RULE} 2 quill vs enabled (has argument) (occurrence 2)`,
      `${RULE} 3 quill vs list (indexOf argument)`,
      `${RULE} 4 quill vs enabled (has argument) (occurrence 3)`,
      `${RULE} 5 quill vs enabled (has argument) (occurrence 4)`,
      `${RULE} 6 quill vs x (has)`,
      `${RULE} 7 quill vs x (indexOf)`,
      `${RULE} 8 quill vs enabled (has argument) (occurrence 5)`,
      `${RULE} 9 quill vs enabled (has argument) (occurrence 6)`,
      `${RULE} 10 quill vs enabled (has argument) (occurrence 7)`,
      `${RULE} 11 quill vs enabled (has argument) (occurrence 8)`,
      `${RULE} 12 quill vs enabled (has argument) (occurrence 9)`,
    ]);
    const lookAlikes = [
      'export const a1 = (byId: Map<string, number>) => byId.has!("notes") || (byId.has)("notes");',
      'export const a2 = (granted: Set<string>) => granted.has!("relay") || (granted.has)(("relay" as const));',
      'export const b1 = (byId: Map<string, number> | null) => (byId)!.has(("notes"));',
      'export const b2 = (x: string) => (["local"] as const).indexOf(x as "local") + (new Set(["local"])).size;',
      'export const b3 = (sourceKind: string) => (sourceKind as string).indexOf("quill"!);',
      'export const d1 = (byId?: Map<string, number>) => byId?.has("notes") || byId?.has?.("notes");',
    ].join("\n");
    expect(read(lookAlikes)).toEqual([]);
  });

  it("leaves a comparison inside a .some predicate to the comparison rules, and a closed set to its rule", () => {
    expect(read('export const a = (list: string[]) => list.some((n) => n === "quill");')).toEqual([]);
    const shortNames = new Map([["quill", ["@example-org/quill-connector"]], ["relay", ["@example-org/relay-connector"]]]);
    expect(read('export const b = (v: string) => new Set(["quill", "relay"]).has(v);', "src/lib/x.ts", shortNames)).toEqual([]);
  });

  it("reads the host port names from the SDK's declaration, and fails closed without it", async () => {
    const { HOST_PORT_NAMES } = await import("@cinatra-ai/sdk-extensions");
    expect([...(g.loadHostPortNames?.(REPO_ROOT) ?? ["not a function"])].sort()).toEqual([...HOST_PORT_NAMES].sort());
    const root = mkdtempSync(path.join(tmpdir(), "port-names-"));
    try {
      expect(() => g.loadHostPortNames!(root)).toThrow(/host port names/);
      mkdirSync(path.join(root, "packages", "sdk-extensions", "src"), { recursive: true });
      writeFileSync(path.join(root, "packages", "sdk-extensions", "src", "host-context.ts"), "export const OTHER = [];\n");
      expect(() => g.loadHostPortNames!(root)).toThrow(/declares no HOST_PORT_NAMES/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::quill vs enabled (has argument)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing test recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then a new row is refused", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [], [e(KEY)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}`]);
    });

    it("the real tree: the ledger lists the rule and records exactly its findings (none today)", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const key = (f: Finding) => `${f.file}::${f.detail}`;
      const found = r.findings.filter((f) => f.rule === RULE).map(key).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string }[];
      expect(doc.rules).toContain(RULE);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#5481, stage 6: `vendor-short-name-key-in-core` (a vendor short name as a key of an object
// literal that is a lookup table, in a core file of any source kind). Made-up vendors and ports only; a
// missing function shows as a line of the compared list, so on a tree without the reading every case
// fails by assertion.
describe("core/extension border — vendor-short-name-key-in-core", () => {
  const RULE = "vendor-short-name-key-in-core";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: {
    file: string;
    text: string;
    vendors: Map<string, Vendor>;
    portNames?: Set<string>;
    shortNames?: Map<string, string[]>;
  }) => Finding[];
  const g = gate as unknown as { scanVendorObjectKeys?: Scan };
  const VENDORS = new Map<string, Vendor>([
    ["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }],
    ["relay", { packages: ["@example-org/relay-connector"], host: "api.relay.dev" }],
  ]);
  // "relay" is a short name and, here, a host port name too.
  const PORTS = new Set(["relay", "settings"]);
  const read = (text: string, file = "src/lib/x.ts", shortNames?: Map<string, string[]>): string[] => {
    if (!g.scanVendorObjectKeys) return ["not a function"];
    return g
      .scanVendorObjectKeys({ file, text, vendors: VENDORS, portNames: PORTS, ...(shortNames ? { shortNames } : {}) })
      .map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("refuses a short name as a key of a table whose declared key type is string or an identity type", () => {
    const text = [
      "type LlmProvider = string;",
      'export const A: Record<string, string[]> = { quill: ["secretKey"] };',
      "export const B: Partial<Record<LlmProvider, number>> = { quill: 1 };",
      'export const C: Readonly<Record<string, string>> = Object.freeze({ quill: "container" });',
      "export const D: { [connectorId: string]: number } = { quill: 1 };",
      "export const E = { quill: 1 } as Record<string, number>;",
      "export const F = { quill: 1 } satisfies Partial<Record<string, number>>;",
      "export class G { private readonly table: Record<string, number> = { quill: 1 }; }",
      "export const H = (): unknown => ({ quill: 1 }) as Record<string, number>;",
      "export const I: Record<string | number, number> = { quill: 1 };",
      "export const J: Required<Record<string, number>> = { quill: 1 };",
      "export const K = <Record<string, number>>{ quill: 1 };",
      "export const L: { [n: number]: number; [provider: string]: number } = { quill: 1 };",
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 2 quill vs A (object key)`,
      `${RULE} 3 quill vs B (object key)`,
      `${RULE} 4 quill vs C (object key)`,
      `${RULE} 5 quill vs D (object key)`,
      `${RULE} 6 quill vs E (object key)`,
      `${RULE} 7 quill vs F (object key)`,
      `${RULE} 8 quill vs table (object key)`,
      `${RULE} 9 quill vs Record<string,number> (object key)`,
      `${RULE} 10 quill vs I (object key)`,
      `${RULE} 11 quill vs J (object key)`,
      `${RULE} 12 quill vs K (object key)`,
      `${RULE} 13 quill vs L (object key)`,
    ]);
    // The same in every typed source kind.
    for (const file of ["src/app/x/page.tsx", "src/lib/x.mts", "src/lib/x.cts"]) {
      expect([file, ...read("export const A: Record<string, number> = { quill: 1 };", file)]).toEqual([file, `${RULE} 1 quill vs A (object key)`]);
    }
  });

  it("reads every written key spelling, one finding per key", () => {
    const text = [
      "const quill = 1;",
      "export const A: Record<string, unknown> = {",
      "  quill,",
      '  "relay": 2,',
      '  ["quill"]: 3,',
      "  quill() { return 4; },",
      "  get relay() { return 5; },",
      "  set quill(v: number) { void v; },",
      "  other: 6,",
      "};",
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 3 quill vs A (object key)`,
      `${RULE} 4 relay vs A (object key)`,
      `${RULE} 5 quill vs A (object key) (occurrence 2)`,
      `${RULE} 6 quill vs A (object key) (occurrence 3)`,
      `${RULE} 7 relay vs A (object key) (occurrence 2)`,
      `${RULE} 8 quill vs A (object key) (occurrence 4)`,
    ]);
  });

  it("refuses a short name as a key of an object without a declared table type that its file looks up by a computed key, in every source kind", () => {
    // Plain JavaScript, so the same text parses in every kind.
    const text = [
      "const LABELS = { quill: 1, local: 2 };",
      "export const a = (id) => LABELS[id];",
      "const ICONS = Object.freeze({ quill: 1 });",
      "export const b = (o) => ICONS?.[o.connectorId];",
      "export class C { table = { quill: 1 }; get(id) { return this.table[id]; } }",
      "export class D { #table = { quill: 1 }; get(id) { return (() => this.#table?.[id])(); } }",
    ].join("\n");
    const lines = [
      `${RULE} 1 quill vs LABELS (object key)`,
      `${RULE} 3 quill vs ICONS (object key)`,
      `${RULE} 5 quill vs table (object key)`,
      `${RULE} 6 quill vs #table (object key)`,
    ];
    for (const file of ["src/lib/x.ts", "src/app/x/page.tsx", "src/lib/x.mts", "src/lib/x.cts", "src/lib/x.js", "src/lib/x.mjs", "src/lib/x.cjs", "src/app/x/page.jsx"]) {
      expect([file, ...read(text, file)]).toEqual([file, ...lines]);
    }
  });

  it("reads a plain literal one level deep, by dot or quoted name, and exempts port keys", () => {
    expect(read([
      'const registry = { senders: { "quill": 1, relay: 2 }, icons: { quill: 3 }, "mail-icons": { quill: 4 } };',
      'registry.senders[id]; registry.icons?.[id]; registry["mail-icons"][id];',
    ].join("\n"))).toEqual([
      `${RULE} 1 quill vs registry.senders (object key)`,
      `${RULE} 1 quill vs registry.icons (object key)`,
      `${RULE} 1 quill vs registry.mail-icons (object key)`,
    ]);
  });

  it("skips unread members and keys written as one literal beside a computed lookup", () => {
    expect(read([
      "const registry = { unused: { quill: 1 }, labels: { quill: 2 }, slots: { quill: 3 }, icons: { quill: 4 } };",
      'registry.labels["local"]; registry.slots[0]; registry.icons[id];',
    ].join("\n"))).toEqual([`${RULE} 1 quill vs registry.icons (object key)`]);
  });

  it("resolves a member on its own object across parameter and local shadows", () => {
    expect(read([
      "const other = { inner: { quill: 1 } };",
      "function f(other) { return other.inner[id]; }",
      "function g() { const other = load(); return other.inner[id]; }",
      "const registry = { inner: { quill: 2 } }; registry.inner[id];",
    ].join("\n"))).toEqual([`${RULE} 4 quill vs registry.inner (object key)`]);
  });

  it.each([
    ["a string literal", 'const r = { inner: { quill: 1 } }; r.inner["local"];'],
    ["a number literal", "const r = { inner: { 0: 1, quill: 2 } }; r.inner[0];"],
    ["a template without a substitution", "const r = { inner: { quill: 1 } }; r.inner[`local`];"],
  ])("takes %s written at the place as a fixed key", (_label, text) => {
    expect(read(text)).toEqual([]);
  });

  it.each([
    ["a union of literal keys", "const r = { inner: { quill: 1, relay: 2 } }; function f(k: keyof typeof r.inner) { return r.inner[k]; }"],
    ["a calculation", "const r = { inner: { quill: 1 } }; r.inner[Math.floor(n)];"],
    ["a name of type number", "const r = { inner: { quill: 1 } }; function f(n: number) { return r.inner[n]; }"],
    ["a const holding a literal", 'const r = { inner: { quill: 1 } }; const k = "local"; r.inner[k];'],
    ["a tag operand", "const r = { inner: { quill: 1 } }; r.inner[source.type];"],
    ["an asserted literal", 'const r = { inner: { quill: 1, relay: 2 } }; r.inner["quill" as keyof typeof r.inner];'],
    ["a compound write", "const r = { inner: { quill: 1 } }; r.inner[id] += 1;"],
    ["an increment", "const r = { inner: { quill: 1 } }; r.inner[id]++;"],
    ["an element access behind an asserted receiver", "const r = { inner: { quill: 1 } }; (r.inner as Table)[id];"],
    ["an element access behind a non-null receiver", "const r = { inner: { quill: 1 } }; r!.inner![id];"],
    ["a negative number", "const r = { inner: { quill: 1 } }; r.inner[-1];"],
    ["a called member", "const r = { inner: { quill: 1 } }; r.inner[id]();"],
  ])("reports a read by %s", (_label, text) => {
    expect(read(text)).toEqual([`${RULE} 1 quill vs r.inner (object key)`]);
  });

  it.each([
    ["a plain write", "const r = { inner: { quill: 1 } }; r.inner[id] = 2;"],
    ["a destructuring target", "const r = { inner: { quill: 1 } }; [r.inner[id]] = next;"],
    ["a delete", "const r = { inner: { quill: 1 } }; delete r.inner[id];"],
  ])("does not take %s for a read", (_label, text) => {
    expect(read(text)).toEqual([]);
  });

  it.each([
    ["before the literal", "var r; var r = { inner: { quill: 1 } }; r.inner[id];"],
    ["after the literal", "var r = { inner: { quill: 1 } }; var r; r.inner[id];"],
  ])("reads every declaration of the name, one without a value %s", (_label, text) => {
    expect(read(text)).toEqual([`${RULE} 1 quill vs r.inner (object key)`]);
  });

  it("reads each declaration that writes a literal", () => {
    expect(read([
      "var r = { inner: { quill: 1 } };",
      "var r = { inner: { quill: 2 } };",
      "r.inner[id];",
    ].join("\n"))).toEqual([
      `${RULE} 1 quill vs r.inner (object key)`,
      `${RULE} 2 quill vs r.inner (object key) (occurrence 2)`,
    ]);
  });

  it.each([
    ["number", "r[0]"],
    ["quoted number", 'r["0"]'],
  ])("reads a member with a number name, selected by %s", (_label, member) => {
    expect(read(`const r = { 0: { quill: 1 } }; ${member}[id];`)).toEqual([`${RULE} 1 quill vs r.0 (object key)`]);
  });

  // Next stage (cinatra#7325): none of these is read yet.
  it.each([
    ["a declared type on the outer object", "const r: { inner: { quill: number } } = { inner: { quill: 1 } }; r.inner[id];"],
    ["a wrapper on the outer object", "const r = { inner: { quill: 1 } } as const; r.inner[id];"],
    ["a wrapper on the inner object", "const r = { inner: { quill: 1 } as const }; r.inner[id];"],
    ["a second level", "const r = { a: { b: { quill: 1 } } }; r.a.b[id];"],
    ["a spread object", "const base = { inner: { quill: 1 } }; const r = { ...base }; r.inner[id];"],
    ["an imported object", 'import { r } from "./r"; r.inner[id];'],
    ["an alias", "const r = { inner: { quill: 1 } }; const a = r.inner; a[id];"],
    ["a get or find call", "const r = { inner: { quill: 1 } }; r.inner.get(id); r.inner.find(id);"],
    ["an assignment after the declaration", "let r; r = { inner: { quill: 1 } }; r.inner[id];"],
    ["computed destructuring", "const r = { inner: { quill: 1 } }; const { [id]: value } = r.inner;"],
    ["a computed member name", 'const r = { ["inner"]: { quill: 1 } }; r.inner[id];'],
    ["a computed number name", "const r = { [0]: { quill: 1 } }; r[0][id];"],
    ["a negative member name", "const r = { [-1]: { quill: 1 } }; r[-1][id];"],
  ])("does not yet read through %s", (_label, text) => {
    expect(read(text)).toEqual([]);
  });

  it("passes the neighbours: core's own key types, values in place, objects not looked up, literal and tag lookups, port tables, closed sets", () => {
    const text = [
      'type ShareNetwork = "quill" | "mail";',
      "type HostPortName = string;",
      'export const a: Record<ShareNetwork, string> = { quill: "q", mail: "m" };',
      "export const b: Readonly<Record<HostPortName, number>> = { relay: 1, settings: 2 };",
      "export const c = { quill: 1 };",
      "export const d = { quill: 1 } as const;",
      "const e = { quill: 1 };",
      'export const e1 = e["local"];',
      "const f = { quill: 1, local: 2 };",
      "export const f1 = (source: { type: string }) => f[source.type];",
      "const ports = { relay: () => 1, settings: () => 2 };",
      "export const p = (port: string) => ports[port];",
      "export const g = (register: (o: object) => void) => register({ quill: 1 });",
      "export const h = () => ({ quill: 1 });",
      "export const i: Record<string, number> = { local: 1 };",
      "export const j: Record<string, { quill: number }> = { local: { quill: 1 } };",
      "export const k = (o: Record<string, number>) => { const { quill } = o; return quill; };",
      "// export const l: Record<string, number> = { quill: 1 };",
      "export const m = 'export const n: Record<string, number> = { quill: 1 };';",
      "export const n: Record<string, number> = { [String(1)]: 1, [`quill${1}`]: 2 };",
      // A name that a parameter or a local shadows reads that parameter or local, not the table.
      "export const q = { quill: 1 };",
      "export const q1 = (q: Record<string, number>, id: string) => q[id];",
      "export const q2 = (id: string) => { const q = {} as Record<string, number>; return q[id]; };",
      // A class property is read through `this` of its own class only.
      "export class R { table = { quill: 1 }; get(id: string) { const table: Record<string, number> = {}; return table[id]; } }",
      "export class S { table = { quill: 1 }; get(o: { table: Record<string, number> }, id: string) { return o.table[id]; } }",
      "export class T { table = { quill: 1 }; get(id: string) { return function (this: { table: Record<string, number> }) { return this.table[id]; }; } }",
      "export class U { table = { quill: 1 }; other = { local: 1 }; get(id: string) { return this.other[id as 'local']; } }",
    ].join("\n");
    expect(read(text)).toEqual([]);
    // A closed set of two or more short names of two or more packs stays with its rule.
    const shortNames = new Map([["quill", ["@example-org/quill-connector"]], ["relay", ["@example-org/relay-connector"]]]);
    expect(read("export const s: Record<string, number> = { quill: 1, relay: 2 };", "src/lib/x.ts", shortNames)).toEqual([]);
    // A port name is a key of a looked-up table only where no table type is declared.
    expect(read("export const t: Record<string, number> = { relay: 1 };")).toEqual([`${RULE} 1 relay vs t (object key)`]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::quill vs A (object key)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing test recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then a new row is refused", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [], [e(KEY)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}`]);
    });

    it("the real tree: the ledger lists the rule and records exactly its findings, each with its removing issue", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const key = (f: Finding) => `${f.file}::${f.detail}`;
      const found = r.findings.filter((f) => f.rule === RULE).map(key).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+ removes it\.$/.test(x.reason) || x.reason.includes("cinatra#5481")).map((x) => x.key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5481, stage 7, the next stage of the object-key reading: a table type declared through a
// name the file declares, `PropertyKey` as a key type, and an inner table that is the value of a
// table's member. Made-up vendors only; on a tree without the reading every case fails by assertion.
describe("core/extension border — vendor-short-name-key-in-core, stage 7", () => {
  const RULE = "vendor-short-name-key-in-core";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: { file: string; text: string; vendors: Map<string, Vendor>; portNames?: Set<string> }) => Finding[];
  const g = gate as unknown as { scanVendorObjectKeys?: Scan };
  const VENDORS = new Map<string, Vendor>([["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }]]);
  const read = (text: string): string[] => {
    if (!g.scanVendorObjectKeys) return ["not a function"];
    return g.scanVendorObjectKeys({ file: "src/lib/x.ts", text, vendors: VENDORS }).map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("reads a table type through a name the file declares, PropertyKey, and an inner table", () => {
    const text = [
      'type ShareNetwork = "quill" | "mail";',
      "type Table = Readonly<Record<string, number>>;",
      "interface ById { [connectorId: string]: number }",
      "type Core = Record<ShareNetwork, number>;",
      "type Generic<K extends string> = Record<K, number>;",
      "export const A: Table = { quill: 1 };",
      "export const B: ById = { quill: 1 };",
      "export const C: Record<PropertyKey, number> = { quill: 1 };",
      "export const D: Record<string, Record<string, number>> = { local: { quill: 1 } };",
      "export const E: Record<string, Table> = { local: { quill: 1 } };",
      "export const F = { local: { quill: 1 } } satisfies Record<string, Record<string, number>>;",
      "export const G: Core = { quill: 1, mail: 2 };",
      "export const H: Generic<string> = { quill: 1 };",
      "export const I: Record<string, Record<ShareNetwork, number>> = { local: { quill: 1 } };",
      "export const J: Record<string, { quill: number }> = { local: { quill: 1 } };",
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 6 quill vs A (object key)`,
      `${RULE} 7 quill vs B (object key)`,
      `${RULE} 8 quill vs C (object key)`,
      `${RULE} 9 quill vs D (object key)`,
      `${RULE} 10 quill vs E (object key)`,
      `${RULE} 11 quill vs F (object key)`,
    ]);
  });

  // After the first review: a type name is resolved to its own declaration in scope, and an imported
  // name is no same-file table.
  it("resolves a table type name in its own scope; an imported name is no same-file table", () => {
    const text = [
      'import type { Table } from "./elsewhere";',
      "export const K: Table = { quill: 1 };",
      "export function f() { type Table = Record<string, number>; const inner: Table = { quill: 1 }; return inner; }",
      "type Dup = Record<string, number>;",
      'namespace N { type ShareNetwork = "quill"; export type Dup = Record<ShareNetwork, number>; export const M: Dup = { quill: 1 }; }',
      "export const L: Dup = { quill: 1 };",
    ].join("\n");
    expect(read(text)).toEqual([`${RULE} 3 quill vs inner (object key)`, `${RULE} 6 quill vs L (object key)`]);
  });

  // After the first review: each member of a table takes the value type of the index signature that
  // matches its key kind (a number key the number signature, any other key the string one).
  it("pairs each member with the index signature of its key kind", () => {
    const text = [
      "export const P: { [n: number]: Record<string, number>; [id: string]: { quill: number } } = {",
      "  0: { quill: 1 },",
      "  local: { quill: 2 },",
      "};",
      "export const Q: { [id: string]: Record<string, number>; [n: number]: { quill: number } } = {",
      '  "0": { quill: 3 },',
      "  local: { quill: 4 },",
      "};",
    ].join("\n");
    expect(read(text)).toEqual([`${RULE} 2 quill vs P (object key)`, `${RULE} 7 quill vs Q (object key)`]);
  });
});

// cinatra#5481, stage 7: `vendor-short-name-type-in-core` (a vendor short name in a type position that
// picks or names one extension's entry, in a core file of any source kind). Made-up vendors and ports
// only; on a tree without the reading every case fails by assertion.
describe("core/extension border — vendor-short-name-type-in-core", () => {
  const RULE = "vendor-short-name-type-in-core";
  type Vendor = { packages: string[]; host: string };
  type Scan = (input: {
    file: string;
    text: string;
    vendors: Map<string, Vendor>;
    portNames?: Set<string>;
    shortNames?: Map<string, string[]>;
  }) => Finding[];
  const g = gate as unknown as { scanVendorTypePositions?: Scan };
  const VENDORS = new Map<string, Vendor>([
    ["quill", { packages: ["@example-org/quill-connector"], host: "api.quill.dev" }],
    ["relay", { packages: ["@example-org/relay-connector"], host: "api.relay.dev" }],
  ]);
  // "relay" is a short name and, here, a host port name too.
  const PORTS = new Set(["relay", "settings"]);
  const read = (text: string, file = "src/lib/x.ts", shortNames?: Map<string, string[]>): string[] => {
    if (!g.scanVendorTypePositions) return ["not a function"];
    return g
      .scanVendorTypePositions({ file, text, vendors: VENDORS, portNames: PORTS, ...(shortNames ? { shortNames } : {}) })
      .map((f) => `${f.rule} ${f.line} ${f.detail}`);
  };

  it("refuses a short name that picks or names one extension's entry in a type position", () => {
    const text = [
      "type Ctx = { quill: number; relay: number; local: number };",
      'export type A = Ctx["quill"];',
      "export type B = Ctx[`quill`];",
      'export type C = Ctx[("quill" | "local")];',
      'export type D<P extends string> = P extends "quill" ? 1 : 0;',
      'export type E = Pick<Ctx, "quill">;',
      'export type F = Omit<Ctx, "quill" | "local">;',
      'export type G = Extract<keyof Ctx, "quill">;',
      'export type H = Exclude<keyof Ctx, "quill">;',
      'export type Event = { provider: "quill"; source: string };',
      'export class I { connectorId: "quill" | null = "quill"; }',
      'export const j = (vendor: "quill") => vendor;',
      'export const packageName: "quill" | undefined = undefined;',
      'export type QuillProvider = "quill";',
      'export type K = Ctx["quill"]["toFixed"];',
    ].join("\n");
    expect(read(text)).toEqual([
      `${RULE} 2 quill vs Ctx (indexed access type)`,
      `${RULE} 3 quill vs Ctx (indexed access type) (occurrence 2)`,
      `${RULE} 4 quill vs Ctx (indexed access type) (occurrence 3)`,
      `${RULE} 5 quill vs P (conditional type)`,
      `${RULE} 6 quill vs Ctx (Pick type argument)`,
      `${RULE} 7 quill vs Ctx (Omit type argument)`,
      `${RULE} 8 quill vs keyofCtx (Extract type argument)`,
      `${RULE} 9 quill vs keyofCtx (Exclude type argument)`,
      `${RULE} 10 quill vs provider (identity type)`,
      `${RULE} 11 quill vs connectorId (identity type)`,
      `${RULE} 12 quill vs vendor (identity type)`,
      `${RULE} 13 quill vs packageName (identity type)`,
      `${RULE} 14 quill vs QuillProvider (identity type)`,
      `${RULE} 15 quill vs Ctx (indexed access type) (occurrence 4)`,
    ]);
    // The same in every typed source kind.
    for (const file of ["src/app/x/page.tsx", "src/lib/x.mts", "src/lib/x.cts"]) {
      expect([file, ...read('export type A = { quill: 1 }["quill"];', file)]).toEqual([file, `${RULE} 1 quill vs {quill:1} (indexed access type)`]);
    }
  });

  // After the first review: in a JavaScript file the types are JSDoc type expressions, read at the same
  // four positions; a JSDoc comment in a TypeScript file declares no type and is not read.
  it("reads the same positions in the JSDoc type expressions of a JavaScript file", () => {
    const text = [
      "/** @typedef {{ quill: number, relay: number, local: number }} Ctx */",
      '/** @type {Ctx["quill"]} */',
      "export const a = 1;",
      '/** @type {Pick<Ctx, "quill">} */',
      "export const b = { quill: 1 };",
      '/** @param {"quill"} provider */',
      "export function c(provider) { return provider; }",
      '/** @typedef {"quill"} QuillVendor */',
      "/**",
      " * @typedef {Object} Event",
      ' * @property {"quill"} connectorId',
      ' * @property {"quill"} source',
      " */",
      '/** @type {"quill" | null} */',
      "export const packageName = null;",
      '/** @type {Ctx["relay"]} */',
      "export const d = 1;",
    ].join("\n");
    const lines = [
      `${RULE} 2 quill vs Ctx (indexed access type)`,
      `${RULE} 4 quill vs Ctx (Pick type argument)`,
      `${RULE} 6 quill vs provider (identity type)`,
      `${RULE} 8 quill vs QuillVendor (identity type)`,
      `${RULE} 11 quill vs connectorId (identity type)`,
      `${RULE} 14 quill vs packageName (identity type)`,
    ];
    for (const file of ["src/lib/x.js", "src/lib/x.mjs", "src/lib/x.cjs", "src/app/x/page.jsx"]) {
      expect([file, ...read(text, file)]).toEqual([file, ...lines]);
    }
    expect(read(text, "src/lib/x.ts")).toEqual([]);
  });

  it("passes the neighbours: port names, set members, tags, other generic types, comments and strings, closed sets", () => {
    const text = [
      "type Ctx = { quill: number; relay: number; local: number };",
      'export type A = Ctx["relay"];',
      'export type B<P extends string> = P extends "relay" ? 1 : 0;',
      'export type C = Ctx["local"];',
      'export type S = "quill" | "zip";',
      'export type T = { source: "quill"; provider: "quill" | "local"; kind: "quill" };',
      'export type U = Record<"quill", number>;',
      'export type V = Set<"quill">;',
      'export const w = (x: unknown): x is "quill" => typeof x === "string";',
      '// export type X = Ctx["quill"];',
      "export const y = 'export type Y = Ctx[\"quill\"];';",
      "export type Z<N extends string> = Ctx[`${N}quill` & keyof Ctx];",
      'export const provider = "quill";',
      "export type M = { [K in \"quill\"]: number };",
    ].join("\n");
    expect(read(text)).toEqual([]);
    // A union of two or more short names of two or more packs stays with its rule.
    const shortNames = new Map([["quill", ["@example-org/quill-connector"]], ["relay", ["@example-org/relay-connector"]]]);
    const set = 'export type P = { provider: "quill" | "relay" };\nexport type Q = Ctx["quill" | "relay"];';
    expect(read(set, "src/lib/x.ts", shortNames)).toEqual([]);
    // Without that rule's reading, the port name is still left out and the other name is read.
    expect(read(set)).toEqual([`${RULE} 1 quill vs provider (identity type)`, `${RULE} 2 quill vs Ctx (indexed access type)`]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/x.ts::quill vs Ctx (indexed access type)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing test recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then a new row is refused", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [], [e(KEY)]);
      expect(grew.ok).toBe(false);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY}`]);
    });

    it("the real tree: the ledger lists the rule and records exactly its findings, each with its removing issue", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const key = (f: Finding) => `${f.file}::${f.detail}`;
      const found = r.findings.filter((f) => f.rule === RULE).map(key).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+ removes it\.$/.test(x.reason) || x.reason.includes("cinatra#5481")).map((x) => x.key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5360, stage 1: `pack-identity-outside-product-roots`. The identity readings, unchanged, also
// read the root code files (next.config.*, vitest.config.* and the rest), the code files under
// migrations/core/ and the JSON files under docker/. On a tree without the reading every case fails by
// assertion.
describe("core/extension border — pack-identity-outside-product-roots", () => {
  const RULE = "pack-identity-outside-product-roots";
  const SCOPED = "@cinatra-ai/quill-ledger-connector";
  const QUILL = "quill-ledger-connector (@cinatra-ai/quill-ledger-connector)";
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing name recorded in a fixture ledger" });

  // A fixture tree with the pack named in a lock, a kind table (the gate fails closed without one)
  // and the given files; returns the findings of `rules` as `rule file detail`, sorted.
  const findingsOf = (files: Record<string, string>, rules = [RULE]): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-outside-roots-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: SCOPED }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      return r.violations.filter((f) => rules.includes(f.rule)).map((f) => `${f.rule} ${f.file} ${f.detail}`).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const code = `export const PACKAGE = "${SCOPED}";\n`;
  const codeFindings = (file: string) => [
    `${RULE} ${file} pack-package-name-branch: ${SCOPED}`,
    `${RULE} ${file} pack-slug-in-core: ${QUILL}`,
  ];
  const json = JSON.stringify({ renderer: `${SCOPED}:picker` });

  it("finds a made-up pack name in a migration file, a root config file and a JSON file under docker/ or config/", () => {
    const got = findingsOf(
      {
        "migrations/core/core__9001_made-up.mjs": code,
        "next.config.ts": code,
        "vitest.config.ts": code,
        "docker/made-up/template.json": json,
        "config/made-up.json": json,
      },
      [RULE, "pack-slug-in-core-config-json"],
    );
    expect(got).toEqual(
      [
        ...codeFindings("migrations/core/core__9001_made-up.mjs"),
        ...codeFindings("next.config.ts"),
        ...codeFindings("vitest.config.ts"),
        `${RULE} docker/made-up/template.json pack-slug-in-core-json: ${QUILL} at /renderer`,
        `pack-slug-in-core-config-json config/made-up.json ${QUILL} at /renderer`,
      ].sort(),
    );
  });

  it("does not read the same name in a file kind or place outside the stated set", () => {
    const got = findingsOf({
      "next.config.ts": code,
      "migrations/core/core__9002_made-up.sql": `SELECT '${SCOPED}';\n`,
      "migrations/manifest.d/core__9002.json": json,
      "migrations/manifest-reader.mjs": code,
      "docker-compose.yml": `services:\n  x:\n    image: ${SCOPED}\n`,
      "docker/made-up/config.yaml": `renderer: ${SCOPED}\n`,
      "docker/wayflow/tests/fixtures/made-up.json": json,
      "scripts/made-up.mjs": code,
      "made-up.test.ts": code,
      "made-up.d.ts": `declare const x: "${SCOPED}";\n`,
    });
    expect(got).toEqual(codeFindings("next.config.ts"));
  });

  // The comments are found by the TypeScript parser: a comment inside a template's substitution, in a
  // nested template, after a regular expression or between JSX attributes is masked; a `//` inside a
  // string or a template is no comment.
  describe("comments, as the TypeScript parser finds them", () => {
    const MIGRATION = "migrations/core/core__9003_made-up.mjs";
    const q = `"${SCOPED}"`;

    it("does not report a pinned name that stands only in a comment inside a template's substitution", () => {
      expect(findingsOf({ [MIGRATION]: "const value = 1;\nexport const S = `${/* " + q + " documents history */ value}`;\n" })).toEqual([]);
    });

    it("does not report a pinned name in a comment inside a nested template's substitution", () => {
      expect(findingsOf({ [MIGRATION]: "const x = 1;\nexport const S = `a${`b${/* " + q + " */ x}`}`;\n" })).toEqual([]);
    });

    it("reports the same name written as a string inside a template's substitution", () => {
      expect(findingsOf({ [MIGRATION]: "export const S = `${" + q + "}`;\n" })).toEqual(codeFindings(MIGRATION));
    });

    it("does not report a pinned name in a comment after a regular expression that holds a quote and `//`", () => {
      const text = 'export function f(s) {\n  return /"\\/\\//.test(s); // ' + q + " was the old form\n}\n";
      expect(findingsOf({ [MIGRATION]: text })).toEqual([]);
    });

    it("reads a `//` inside a string as text: the name after it on the line is still found", () => {
      expect(findingsOf({ [MIGRATION]: `export const U = "https://example.invalid/"; export const P = ${q};\n` })).toEqual(codeFindings(MIGRATION));
    });

    it("does not report a pinned name in a comment between JSX attributes", () => {
      const text = 'export const A = () => <a b="1" /* ' + q + ' */ c="2" />;\n';
      expect(findingsOf({ "made-up.tsx": text })).toEqual([]);
    });
  });

  describe("the ledger of this rule", () => {
    const KEY = `next.config.ts::pack-slug-in-core: ${QUILL}`;
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const other = "pack-slug-in-core";
      expect(growth(withoutRule, [], [e(KEY, other)]).growth).toEqual([`new entry: ${other}::${KEY}`]);
    });

    it("the real tree: every finding of the rule is recorded, nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#5360, stage 2: `pack-slug-in-core-manifest-json`. The JSON leaf reading also reads the build
// config manifest (config/build-config.manifest.json) and the migration ledger fragments
// (migrations/manifest.d/*.json), minus their comment places; an array index is `[]` in the key. On a
// tree without the reading every case fails by assertion.
describe("core/extension border — pack-slug-in-core-manifest-json", () => {
  const RULE = "pack-slug-in-core-manifest-json";
  const SCOPED = "@example-org/quill-ledger-connector";
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const MANIFEST = "config/build-config.manifest.json";
  const FRAGMENT = "migrations/manifest.d/core__9101_made-up.json";
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });

  // A fixture tree with the pack named in a lock, a kind table (the gate fails closed without one)
  // and the given files; returns the rule's findings as `file detail`, sorted.
  const manifestFindings = (files: Record<string, string>): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-manifest-json-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: SCOPED }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      return r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file} ${f.detail}`).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const TARGET = "./extensions/example-org/quill-ledger-connector/src/index.ts";
  const manifest = (aliases: { alias: string; target: string }[]) =>
    JSON.stringify({
      "//": [`${SCOPED} is generated into tsconfig.json`],
      tsconfigPaths: aliases,
      nextServerExternalPackages: [{ comment: `${SCOPED} stays external` }, { package: "made-up-native-lib" }],
      nextTranspilePackages: [{ comment: SCOPED }, { package: SCOPED }],
    });
  const fragment = (tables: string[]) =>
    JSON.stringify({
      seq: "9101",
      file: "core/core__9101_made-up.mjs",
      summary: `Drops the rows ${SCOPED} left behind.`,
      destructive: true,
      tables,
    });

  it("reports a pack in the manifest's aliases, targets and package entries and in a ledger fragment's tables, not in their comment places", () => {
    const got = manifestFindings({
      [MANIFEST]: manifest([
        { alias: "@/*", target: "./src/*" },
        { alias: SCOPED, target: TARGET },
      ]),
      [FRAGMENT]: fragment(["core_rows", "quill-ledger-connector"]),
    });
    expect(got).toEqual(
      [
        `${MANIFEST} ${QUILL} at /tsconfigPaths/[]/alias`,
        `${MANIFEST} ${QUILL} at /tsconfigPaths/[]/target`,
        `${MANIFEST} ${QUILL} at /nextTranspilePackages/[]/package`,
        `${FRAGMENT} ${QUILL} at /tables/[]`,
      ].sort(),
    );
  });

  it("keeps a recorded key when a neutral line is inserted above it, and numbers a second pack line as a new occurrence", () => {
    const one = manifestFindings({ [MANIFEST]: manifest([{ alias: SCOPED, target: TARGET }]) });
    const shifted = manifestFindings({
      [MANIFEST]: manifest([
        { alias: "@/*", target: "./src/*" },
        { alias: "@made-up/core-lib", target: "./packages/core-lib/src/index.ts" },
        { alias: SCOPED, target: TARGET },
      ]),
    });
    expect(shifted).toEqual(one);
    const two = manifestFindings({
      [MANIFEST]: manifest([
        { alias: SCOPED, target: TARGET },
        { alias: `${SCOPED}/sub`, target: TARGET },
      ]),
    });
    expect(two.filter((x) => x.includes("(occurrence 2)"))).toEqual([
      `${MANIFEST} ${QUILL} at /tsconfigPaths/[]/alias (occurrence 2)`,
      `${MANIFEST} ${QUILL} at /tsconfigPaths/[]/target (occurrence 2)`,
    ]);
  });

  it("reports a manifest or a ledger fragment that does not parse", () => {
    const got = manifestFindings({ [MANIFEST]: "{ not json", [FRAGMENT]: "[" });
    expect(got.length).toBe(2);
    expect(got[0]).toMatch(/^config\/build-config\.manifest\.json form not read yet \(the file does not parse as JSON: /);
    expect(got[1]).toMatch(/^migrations\/manifest\.d\/core__9101_made-up\.json form not read yet \(the file does not parse as JSON: /);
  });

  it("does not read the same name outside the stated files: the frozen legacy ledger, a subfolder or a non-JSON file of manifest.d, a manifest of the same name elsewhere", () => {
    const pinned = fragment([`${SCOPED}`]);
    const got = manifestFindings({
      "migrations/manifest.json": JSON.stringify({ migrations: [JSON.parse(pinned)] }),
      "migrations/manifest.d/nested/core__9102_made-up.json": pinned,
      "migrations/manifest.d/core__9103_made-up.txt": pinned,
      "config/other/build-config.manifest.json": manifest([{ alias: SCOPED, target: TARGET }]),
      [FRAGMENT]: pinned,
    });
    expect(got).toEqual([`${FRAGMENT} ${QUILL} at /tables/[]`]);
  });

  // The manifest rule judges a value as the config JSON rule (`pack-slug-in-core-config-json`) does: a
  // type id's package part, a URL, a path and a version range are reported by both; a leaf joined to
  // other characters, a number and a boolean by neither.
  it("judges each kind of value as the config JSON rule does, a whole type id included", () => {
    const values: unknown[] = [
      `${SCOPED}:invoice`,
      SCOPED,
      "https://example.invalid/quill-ledger-connector/run",
      "./extensions/example-org/quill-ledger-connector/src/index.ts",
      `${SCOPED}@^1.0.0`,
      "quill-ledger-connector_rows",
      "core-lib",
      7,
      true,
    ];
    const both = (value: unknown) => {
      const doc = JSON.stringify({ tsconfigPaths: [{ alias: value, target: "./src/x.ts" }] });
      const root = mkdtempSync(path.join(tmpdir(), "border-manifest-parity-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      try {
        spawnSync("git", ["init", "-q"], { cwd: root });
        const lock = JSON.stringify({ packages: [{ packageName: SCOPED }] });
        put("cinatra-required-extensions.lock.json", lock);
        put("cinatra-dev-extensions.lock.json", lock);
        put(
          "packages/agents/src/synthetic-kind-table.ts",
          'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
        );
        put(MANIFEST, doc);
        put("config/made-up.json", doc);
        const baselinePath = path.join(root, "ledger.json");
        writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
        const count = (rule: string) => r.violations.filter((f) => f.rule === rule).length;
        return [count(RULE), count("pack-slug-in-core-config-json")];
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    expect(values.map(both)).toEqual([[1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [0, 0], [0, 0], [0, 0], [0, 0]]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `${MANIFEST}::${QUILL} at /tsconfigPaths/[]/alias`;
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
    });

    it("the real tree: every finding of the rule is recorded with the issue that removes it, nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      // The last findings left with the hand-kept extension lists of the build config manifest (cinatra#5367).
      // The rule stays, and a rule the base ledger lists gains no new entry.
      expect(found).toEqual([]);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#(5367|5318) removes it/.test(x.reason)).map((x) => x.key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5360, stage 3: `pack-slug-in-core-yaml`. The leaf reading also reads core's own YAML files at
// the repository root (minus pnpm-lock.yaml) and under docker/, through the `yaml` parser; a comment is
// no part of the parsed data; an array index is `[]` in the key. On a tree without the reading every
// case fails by assertion.
describe("core/extension border — pack-slug-in-core-yaml", () => {
  const RULE = "pack-slug-in-core-yaml";
  const SCOPED = "@example-org/quill-ledger-connector";
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const COMPOSE = "docker-compose.yml";
  const e = (key: string, rule = RULE) => ({ rule, key, reason: "a standing leaf recorded in a fixture ledger" });

  // A fixture tree with the pack named in a lock, a kind table (the gate fails closed without one)
  // and the given files; returns the findings of `rules` as `rule file detail` (or `file detail` for
  // this rule alone), sorted.
  const findingsOf = (files: Record<string, string>, rules?: string[]): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-yaml-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: SCOPED }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      const wanted = rules ?? [RULE];
      return r.violations
        .filter((f) => wanted.includes(f.rule))
        .map((f) => (rules ? `${f.rule} ${f.file} ${f.detail}` : `${f.file} ${f.detail}`))
        .sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const compose = [
    "# quill-ledger-connector is named only in this comment",
    "services:",
    "  app:",
    "    image: ghcr.io/example-org/app:1",
    "    environment:",
    `      - EXTENSIONS=${SCOPED}`,
    "      - NODE_ENV=production # quill-ledger-connector in a trailing comment",
    "  quill-ledger-connector:",
    "    image: busybox",
    "",
  ].join("\n");

  it("reports a pack in a compose file's value and key, in YAML under docker/ and in a new root YAML file, never in a comment", () => {
    const got = findingsOf({
      [COMPOSE]: compose,
      "docker/made-up/config.yaml": `renderer: "${SCOPED}:picker"\n`,
      "made-up-settings.yml": `---\nname: core\n---\npackages: ["${SCOPED}"]\n`,
    });
    expect(got).toEqual(
      [
        `${COMPOSE} ${QUILL} at /services/app/environment/[]`,
        `${COMPOSE} ${QUILL} at /services/quill-ledger-connector (key)`,
        `docker/made-up/config.yaml ${QUILL} at /renderer`,
        `made-up-settings.yml ${QUILL} at /packages/[]`,
      ].sort(),
    );
  });

  it("keeps a recorded key when a neutral item is inserted above it, and numbers a second pack item as a new occurrence", () => {
    const list = (items: string[]) => `services:\n  app:\n    environment:\n${items.map((i) => `      - ${i}\n`).join("")}`;
    const one = findingsOf({ [COMPOSE]: list([`A=${SCOPED}`]) });
    const shifted = findingsOf({ [COMPOSE]: list(["X=1", "Y=2", `A=${SCOPED}`]) });
    expect(shifted).toEqual(one);
    const two = findingsOf({ [COMPOSE]: list([`A=${SCOPED}`, `B=${SCOPED}`]) });
    expect(two).toEqual([
      `${COMPOSE} ${QUILL} at /services/app/environment/[]`,
      `${COMPOSE} ${QUILL} at /services/app/environment/[] (occurrence 2)`,
    ]);
  });

  it("reports a YAML file that does not parse", () => {
    const got = findingsOf({ "docker/made-up/broken.yaml": "a: [1, 2\nb: {\n" });
    expect(got.length).toBe(1);
    expect(got[0]).toMatch(/^docker\/made-up\/broken\.yaml form not read yet \(the file does not parse as YAML: /);
  });

  it("reads an anchored node once, where it is written: an alias and a merge key add no place", () => {
    const text = `base: &b\n  pkg: "${SCOPED}"\none: *b\nmerged:\n  <<: *b\n  own: x\n`;
    expect(findingsOf({ "docker/made-up/anchors.yml": text })).toEqual([`docker/made-up/anchors.yml ${QUILL} at /base/pkg`]);
  });

  it("never expands an alias: a neutral anchor referenced thousands of times is no finding and no failure, and is read fast", () => {
    const refs = (n: number) => Array.from({ length: n }, (_, i) => `  s${i}: *x\n`).join("");
    const neutral = `shared: &x\n  image: busybox\nservices:\n${refs(5000)}`;
    const pinned = `shared: &x\n  image: "${SCOPED}"\nservices:\n${refs(5000)}`;
    const started = Date.now();
    const scanYaml = (gate as unknown as { scanYamlFile: (input: { file: string; text: string; packs: Set<string> }) => unknown[] }).scanYamlFile;
    const got = scanYaml({ file: "docker-compose.yml", text: neutral, packs: new Set([SCOPED]) });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(got).toEqual([]);
    expect(findingsOf({ [COMPOSE]: pinned })).toEqual([`${COMPOSE} ${QUILL} at /shared/image`]);
  });

  it("reads every root and docker/ YAML file whatever its name or folder, and nothing else: not pnpm-lock.yaml, workflows, scripts, node_modules", () => {
    const pinned = `pkg: "${SCOPED}"\n`;
    const got = findingsOf({
      "pnpm-lock.yaml": `importers:\n  .:\n    dependencies:\n      '${SCOPED}':\n        version: link:x\n`,
      ".github/workflows/made-up.yml": pinned,
      "scripts/made-up.yml": pinned,
      "docker/made-up/node_modules/x/config.yml": pinned,
      "docker-compose.test.yml": pinned,
      "docker/made-up/tests/fixture.yml": pinned,
      "docker/build/config.yaml": pinned,
      "docker/made-up/config.test.yml": pinned,
    });
    expect(got).toEqual(
      [
        `docker-compose.test.yml ${QUILL} at /pkg`,
        `docker/build/config.yaml ${QUILL} at /pkg`,
        `docker/made-up/config.test.yml ${QUILL} at /pkg`,
        `docker/made-up/tests/fixture.yml ${QUILL} at /pkg`,
      ].sort(),
    );
  });

  // The YAML rule judges a value as the config JSON rule (`pack-slug-in-core-config-json`) does.
  it("judges each kind of value as the config JSON rule does", () => {
    const values: unknown[] = [
      `${SCOPED}:invoice`,
      SCOPED,
      "https://example.invalid/quill-ledger-connector/run",
      "./extensions/example-org/quill-ledger-connector/src/index.ts",
      `${SCOPED}@^1.0.0`,
      "quill-ledger-connector_rows",
      "core-lib",
      7,
      true,
    ];
    const pairs = values.map((value) => {
      const got = findingsOf(
        { "docker/made-up/v.yml": `v: ${JSON.stringify(value)}\n`, "config/made-up.json": JSON.stringify({ v: value }) },
        [RULE, "pack-slug-in-core-config-json"],
      );
      return [got.filter((x) => x.startsWith(`${RULE} `)).length, got.filter((x) => x.startsWith("pack-slug-in-core-config-json ")).length];
    });
    expect(pairs).toEqual([[1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [0, 0], [0, 0], [0, 0], [0, 0]]);
  });

  describe("the ledger of this rule", () => {
    const KEY = `${COMPOSE}::${QUILL} at /services/app/environment/[]`;
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
    });

    it("the real tree: the rule is listed, reads the YAML files, and every finding is recorded (none today)", () => {
      const files = (gate as unknown as { yamlFiles?: (root: string) => string[] }).yamlFiles?.(REPO_ROOT) ?? [];
      expect(files).toContain("docker-compose.yml");
      expect(files).not.toContain("pnpm-lock.yaml");
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 120_000);
  });
});

// cinatra#5360, stage 4: `pack-slug-in-core-build-text`. The Dockerfiles and .dockerignore files (root
// and docker/), the Python under docker/ and the root Makefile are read whole, comments included, for
// the exact package names the two lock files pin, with or without the leading `@`, bounded on both
// sides. The rule reads the locks itself: no filter, nothing added. On a tree without the reading every
// case fails by assertion.
describe("core/extension border — pack-slug-in-core-build-text", () => {
  const RULE = "pack-slug-in-core-build-text";
  const SCOPED = "@example-org/quill-ledger-connector";
  type LedgerEntry = { rule: string; key: string; reason: string };
  const e = (key: string, rule = RULE): LedgerEntry => ({ rule, key, reason: "a standing name recorded in a fixture ledger" });
  const lockNamesOf = (loadedGate as unknown as { buildTextLockNames?: (root: string) => Set<string> }).buildTextLockNames ?? (() => new Set<string>());

  const put = (root: string, f: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  const lockText = (names: string[]) => JSON.stringify({ packages: names.map((packageName) => ({ packageName })) });

  // A fixture tree with the names pinned in both locks, a kind table (the gate fails closed without one)
  // and the given files; returns the rule's violations as `file:line detail`, sorted.
  const findingsOf = (files: Record<string, string>, lockNames: string[] = [SCOPED], ledger: LedgerEntry[] = []): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-build-text-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      put(root, "cinatra-required-extensions.lock.json", lockText(lockNames));
      put(root, "cinatra-dev-extensions.lock.json", lockText(lockNames));
      put(
        root,
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(root, f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: ledger }));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map() });
      return r.violations.filter((f) => f.rule === RULE).map((f) => `${f.file}:${f.line} ${f.detail}`).sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const kinds: [string, string, string][] = [
    ["the root Dockerfile, as a path", "Dockerfile", `FROM node:22\nCOPY extensions/example-org/quill-ledger-connector ./ext\n`],
    ["a Dockerfile.* at the root", "Dockerfile.dev", `FROM node:22\nARG PACK=${SCOPED}\n`],
    ["a file named Dockerfile.", "Dockerfile.", `FROM node:22\nARG PACK=${SCOPED}\n`],
    ["a Dockerfile under docker/", "docker/made-up/Dockerfile", `FROM python:3.12\nRUN pip install x && echo "${SCOPED}"\n`],
    ["the root .dockerignore", ".dockerignore", `node_modules\n!extensions/example-org/quill-ledger-connector\n`],
    ["a .dockerignore under docker/", "docker/made-up/.dockerignore", `*.log\n!extensions/example-org/quill-ledger-connector/\n`],
    ["Python under docker/", "docker/made-up/loader.py", `REQUIRED = (\n    "${SCOPED}",\n)\n`],
    ["Python in a node_modules folder under docker/", "docker/made-up/node_modules/x/run.py", `import os\nPACK = "${SCOPED}"\n`],
    ["the root Makefile", "Makefile", `build:\n\tpnpm --filter ${SCOPED} build\n`],
  ];
  for (const [kind, file, text] of kinds) {
    it(`reads the exact package name in ${kind}, and nothing once the name is gone`, () => {
      expect(findingsOf({ [file]: text })).toEqual([`${file}:2 ${SCOPED}`]);
      expect(findingsOf({ [file]: text.split("quill-ledger-connector").join("ledger-core") })).toEqual([]);
    });
  }

  // The third review of pull request 5635: a lock pin that a workspace package also carries is looked for.
  it("reads a pinned name that a workspace package manifest of the tree also carries", () => {
    const DEMO = "@example-org/demo-agent";
    const got = findingsOf(
      { "packages/demo/package.json": JSON.stringify({ name: DEMO, version: "0.0.0" }), Dockerfile: `FROM node:22\nRUN pnpm --filter ${DEMO} build\n` },
      [SCOPED, DEMO],
    );
    expect(got).toEqual([`Dockerfile:2 ${DEMO}`]);
  });

  // The second review of pull request 5635, both directions: a pinned name without a kind suffix is looked
  // for; a name only a recorded-list key carries, and no lock pins, is not. The check adds ledger names of
  // the @cinatra-ai scope to its other rules' set, so the retired name takes that scope; it is made up.
  it("reads a pinned name without a kind suffix", () => {
    const BARE_PIN = "@example-org/ledger-core";
    const got = findingsOf({ "docker/made-up/loader.py": `A = "${BARE_PIN}"\n`, Makefile: `x:\n\tcp -r extensions/example-org/ledger-core out\n` }, [SCOPED, BARE_PIN]);
    expect(got).toEqual([`Makefile:2 ${BARE_PIN}`, `docker/made-up/loader.py:1 ${BARE_PIN}`]);
  });

  it("does not read a package that only a recorded-list key names and no lock pins", () => {
    const RETIRED = "@cinatra-ai/made-up-retired-agent";
    const ledger = [e(`src/lib/x.ts::made-up-retired-agent (${RETIRED})`, "pack-slug-in-core")];
    const got = findingsOf({ "docker/made-up/loader.py": `A = "${RETIRED}"\nB = "${SCOPED}"\n` }, [SCOPED], ledger);
    expect(got).toEqual([`docker/made-up/loader.py:2 ${SCOPED}`]);
  });

  // The first review of pull request 5635: the text is read whole; a comment is text, and shell or
  // arithmetic syntax around a name is never taken apart.
  it("reads a comment as text: a name in a comment is a finding, also right after code with no space", () => {
    const got = findingsOf({
      "docker/made-up/loader.py": `x=1# ${SCOPED}\n`,
      Dockerfile: `# built from example-org/quill-ledger-connector once\nFROM node:22\n`,
      Makefile: `all: ; @true # ${SCOPED}\n`,
    });
    expect(got).toEqual([`Dockerfile:1 ${SCOPED}`, `Makefile:1 ${SCOPED}`, `docker/made-up/loader.py:1 ${SCOPED}`]);
  });

  it("matches no shell default or subtraction built around a pinned name, and still reads the plain name", () => {
    const got = findingsOf({
      "docker/made-up/Dockerfile": "FROM node:22\nRUN echo ${example-org/quill-ledger-connector-x} ${quill-ledger-connector}\n",
      "docker/made-up/calc.py": "x = base-example-org/quill-ledger-connector\ny = example-org/quill-ledger-connector-1\n",
      "docker/made-up/plain.py": `A = "${SCOPED}"\n`,
    });
    expect(got).toEqual([`docker/made-up/plain.py:1 ${SCOPED}`]);
  });

  it("does not read a name that is a prefix or a longer form of a pinned name", () => {
    const got = findingsOf({
      "docker/made-up/names.py": `A = "@example-org/quill-ledger"\nB = "@example-org/quill-ledger-connector-v2"\nC = "@example-org/xquill-ledger-connector"\nD = "example-org/quill-ledger-connector.json"\nE = "${SCOPED}"\n`,
    });
    expect(got).toEqual([`docker/made-up/names.py:5 ${SCOPED}`]);
  });

  it("keeps a recorded key when a line is inserted above it, and numbers a second mention as a new occurrence", () => {
    const one = findingsOf({ "docker/made-up/loader.py": `A = "${SCOPED}"\n` }).map((x) => x.replace(/:\d+ /, " "));
    const shifted = findingsOf({ "docker/made-up/loader.py": `import os\n\nA = "${SCOPED}"\n` }).map((x) => x.replace(/:\d+ /, " "));
    expect(one).toEqual([`docker/made-up/loader.py ${SCOPED}`]);
    expect(shifted).toEqual(one);
    const two = findingsOf({ "docker/made-up/loader.py": `A = "${SCOPED}"\nB = "example-org/quill-ledger-connector"\n` });
    expect(two).toEqual([`docker/made-up/loader.py:1 ${SCOPED}`, `docker/made-up/loader.py:2 ${SCOPED} (occurrence 2)`]);
  });

  it("does not read other files: Python outside docker/, a shell script, a PHP file, a Makefile in a subfolder", () => {
    const text = `X = "${SCOPED}"\n`;
    const got = findingsOf({
      "scripts/made-up.py": text,
      "docker/made-up/run.sh": text,
      "docker/made-up/plugin.php": text,
      "docker/made-up/Makefile": text,
      "docker/made-up/loader.py": text,
    });
    expect(got).toEqual([`docker/made-up/loader.py:1 ${SCOPED}`]);
  });

  describe("the rule's own lock reader", () => {
    const withLocks = (required: string | null, dev: string | null, run: (root: string) => void) => {
      const root = mkdtempSync(path.join(tmpdir(), "border-build-text-locks-"));
      try {
        if (required !== null) put(root, "cinatra-required-extensions.lock.json", required);
        if (dev !== null) put(root, "cinatra-dev-extensions.lock.json", dev);
        run(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };

    it("returns every non-empty packageName of both locks as it stands, a workspace package's name included", () => {
      withLocks(lockText(["@example-org/a-connector", "@example-org/ledger-core", ""]), lockText(["@example-org/demo-agent"]), (root) => {
        put(root, "packages/demo/package.json", JSON.stringify({ name: "@example-org/demo-agent" }));
        expect([...lockNamesOf(root)].sort()).toEqual(["@example-org/a-connector", "@example-org/demo-agent", "@example-org/ledger-core"]);
      });
    });

    it("fails closed by name on a missing lock file", () => {
      withLocks(lockText([SCOPED]), null, (root) => {
        expect(() => lockNamesOf(root)).toThrow(/pack-slug-in-core-build-text: the lock file cinatra-dev-extensions\.lock\.json is missing/);
      });
    });

    it("fails closed by name on a lock file that is not valid JSON", () => {
      withLocks("{ not json", lockText([SCOPED]), (root) => {
        expect(() => lockNamesOf(root)).toThrow(/pack-slug-in-core-build-text: the lock file cinatra-required-extensions\.lock\.json is not valid JSON/);
      });
    });
  });

  describe("the ledger of this rule", () => {
    const KEY = `docker/wayflow/tests/test_made_up.py::${SCOPED}`;
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(KEY)], [e(KEY), e(`${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
    });

    it("the real tree: every finding of the rule is recorded with the issue that removes it, nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+ removes it/.test(x.reason)).map((x) => x.key)).toEqual([]);
    }, 120_000);
  });
});

// cinatra#5364: a pinned connector's reversed slug `connector-<stem>` (rule `pack-slug-reversed-in-core`)
// and a core module that imports the hand catalog of connectors (rule `hand-catalog-reader-in-core`).
describe("core/extension border — reversed connector slugs and hand catalog readers", () => {
  type Reader = (input: { file: string; text: string; workspaceDirs?: Map<string, string>; aliases?: unknown[] }) => Finding[];
  const more = gate as unknown as {
    scanHandCatalogReaders?: Reader;
    scanPackLeafLiterals: (input: { file: string; text: string; packs: Set<string> }) => Finding[];
  };
  const PACKS_HERE = new Set(["@example-org/quill-connector", "@example-org/brisk-agent", "@example-org/paper-artifact"]);
  const REVERSED = "pack-slug-reversed-in-core";
  const READER = "hand-catalog-reader-in-core";
  const reversed = (text: string, file = "src/lib/x.ts") =>
    more
      .scanPackLeafLiterals({ file, text, packs: PACKS_HERE })
      .filter((f) => f.rule === REVERSED)
      .map((f) => `${f.line} ${f.detail}`);

  it("reads a connector's reversed slug as a whole part of a string, a template without a substitution and JSX text", () => {
    const text = [
      "export const A = [",
      '  "connector-quill",',
      '  "/setup/connector-quill?x=1",',
      "  `connector-quill`,",
      "];",
    ].join("\n");
    expect(reversed(text)).toEqual([
      "2 connector-quill (@example-org/quill-connector)",
      "3 connector-quill (@example-org/quill-connector) (occurrence 2)",
      "4 connector-quill (@example-org/quill-connector) (occurrence 3)",
    ]);
    expect(reversed("export const C = () => <p>connector-quill</p>;\n", "src/lib/x.tsx")).toEqual(["1 connector-quill (@example-org/quill-connector)"]);
  });

  it("does not read the reversed form of another kind, a longer word, a comment or a template with a substitution", () => {
    const text = [
      'export const B = ["agent-brisk", "artifact-paper", "connector-quills", "my-connector-quill", "quill-connector-x"];',
      "// connector-quill",
      "export const T = `connector-quill/${id}`;",
    ].join("\n");
    expect(reversed(text)).toEqual([]);
  });

  const DIRS = new Map([["@cinatra-ai/connectors-catalog", "packages/connectors-catalog"]]);
  const CATALOG_DETAIL = "reads the hand catalog";
  const readers = (file: string, text: string): string[] => {
    if (!more.scanHandCatalogReaders) return ["not a function"];
    return more.scanHandCatalogReaders({ file, text, workspaceDirs: DIRS, aliases: [] }).map((f) => `${f.rule} ${f.file}:${f.line} ${f.detail}`);
  };

  it("reads one finding per core file at its first value import, re-export or dynamic import of the catalog package", () => {
    expect(
      readers(
        "src/lib/a.ts",
        [
          'import type { Descriptor } from "@cinatra-ai/connectors-catalog";',
          'import { getConnectorDescriptorBySlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";',
          'export const later = () => import("@cinatra-ai/connectors-catalog");',
        ].join("\n"),
      ),
    ).toEqual([`${READER} src/lib/a.ts:2 ${CATALOG_DETAIL}`]);
    expect(readers("src/lib/c.ts", 'export { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog";\n')).toEqual([
      `${READER} src/lib/c.ts:1 ${CATALOG_DETAIL}`,
    ]);
    expect(readers("src/lib/d.ts", "export const load = () => import(`@cinatra-ai/connectors-catalog/descriptors.mjs`);\n")).toEqual([
      `${READER} src/lib/d.ts:1 ${CATALOG_DETAIL}`,
    ]);
    expect(readers("packages/foo/src/x.ts", 'import "../../connectors-catalog/src/descriptors.mjs";\n')).toEqual([
      `${READER} packages/foo/src/x.ts:1 ${CATALOG_DETAIL}`,
    ]);
  });

  it("does not read a type-only import, a comment, a string, a computed import, another package or the catalog's own files", () => {
    const text = [
      'import type { Descriptor } from "@cinatra-ai/connectors-catalog";',
      'export type { Descriptor as D } from "@cinatra-ai/connectors-catalog";',
      '// import { x } from "@cinatra-ai/connectors-catalog";',
      'export const NAME = "@cinatra-ai/connectors-catalog";',
      "export const load = () => import(NAME);",
      'import { y } from "@cinatra-ai/connectors";',
    ].join("\n");
    expect(readers("src/lib/b.ts", text)).toEqual([]);
    expect(readers("packages/connectors-catalog/src/index.ts", 'export * from "./descriptors.mjs";\n')).toEqual([]);
  });

  it("reads an import or re-export only when one of its specifiers is a value: inline `type` specifiers are not reads", () => {
    const C = '"@cinatra-ai/connectors-catalog"';
    expect(readers("src/lib/t1.ts", `import { type Descriptor } from ${C};\n`)).toEqual([]);
    expect(readers("src/lib/t2.ts", `export { type Descriptor } from ${C};\n`)).toEqual([]);
    expect(readers("src/lib/t3.ts", `import { type Descriptor as D, type Other } from ${C};\n`)).toEqual([]);
    expect(readers("src/lib/t4.ts", `import type Descriptor = require(${C});\n`)).toEqual([]);
    expect(readers("src/lib/t5.ts", `import {} from ${C};\n`)).toEqual([]);
    expect(readers("src/lib/v1.ts", `import { type Descriptor, listConnectorDescriptors } from ${C};\n`)).toEqual([`${READER} src/lib/v1.ts:1 ${CATALOG_DETAIL}`]);
    expect(readers("src/lib/v2.ts", `export { type Descriptor, listConnectorDescriptors } from ${C};\n`)).toEqual([`${READER} src/lib/v2.ts:1 ${CATALOG_DETAIL}`]);
  });

  it("reads a default, namespace, side-effect, require and dynamic import of the catalog, and `export *`", () => {
    const C = '"@cinatra-ai/connectors-catalog"';
    const one = (file: string) => [`${READER} ${file}:1 ${CATALOG_DETAIL}`];
    expect(readers("src/lib/f1.ts", `import catalog from ${C};\n`)).toEqual(one("src/lib/f1.ts"));
    expect(readers("src/lib/f2.ts", `import * as catalog from ${C};\n`)).toEqual(one("src/lib/f2.ts"));
    expect(readers("src/lib/f3.ts", `import ${C};\n`)).toEqual(one("src/lib/f3.ts"));
    expect(readers("src/lib/f4.ts", `import catalog = require(${C});\n`)).toEqual(one("src/lib/f4.ts"));
    expect(readers("src/lib/f5.ts", `export const load = () => import(${C});\n`)).toEqual(one("src/lib/f5.ts"));
    expect(readers("src/lib/f6.ts", `export * from ${C};\n`)).toEqual(one("src/lib/f6.ts"));
    expect(readers("src/lib/f7.ts", `export * as catalog from ${C};\n`)).toEqual(one("src/lib/f7.ts"));
  });

  it.each([
    ["package name", 'require("@cinatra-ai/connectors-catalog");', true],
    ["template without substitutions", "require(`@cinatra-ai/connectors-catalog`);", true],
    ["exported subpath", 'require("@cinatra-ai/connectors-catalog/descriptors.mjs");', true],
    ["local function", 'function require(name: string) { return name; } require("@cinatra-ai/connectors-catalog");', true],
    ["computed argument", 'const name = "@cinatra-ai/connectors-catalog"; require(name);', false],
    ["renamed createRequire result", 'const load = createRequire(import.meta.url); load("@cinatra-ai/connectors-catalog");', false],
    ["alias of require", 'const load = require; load("@cinatra-ai/connectors-catalog");', false],
    ["module.require", 'module.require("@cinatra-ai/connectors-catalog");', false],
    ["require.resolve", 'require.resolve("@cinatra-ai/connectors-catalog");', false],
    ["another package", 'require("@cinatra-ai/extensions");', false],
  ] as const)("catalog require calls — %s", (_label, text, flagged) => {
    const file = "src/lib/reader.ts";
    expect(readers(file, text)).toEqual(flagged ? [`${READER} ${file}:1 ${CATALOG_DETAIL}`] : []);
  });

  it("skips Playwright configuration but reads a product module named playwright.ts", () => {
    const text = 'import "@cinatra-ai/connectors-catalog";\n';
    expect(readers("packages/foo/playwright.config.ts", text)).toEqual([]);
    expect(readers("packages/foo/src/playwright.ts", text)).toEqual([`${READER} packages/foo/src/playwright.ts:1 ${CATALOG_DETAIL}`]);
  });

  it("skips .mock. files but reads a product module named mock.ts", () => {
    const text = 'require("@cinatra-ai/connectors-catalog");\n';
    expect(readers("packages/foo/src/catalog.mock.ts", text)).toEqual([]);
    expect(readers("packages/foo/src/mock.ts", text)).toEqual([`${READER} packages/foo/src/mock.ts:1 ${CATALOG_DETAIL}`]);
  });

  it("keys a file that imports the catalog root and a subpath by the file alone, in either import order", () => {
    const keysOf = (text: string) =>
      !more.scanHandCatalogReaders
        ? ["not a function"]
        : more.scanHandCatalogReaders({ file: "src/lib/both.ts", text, workspaceDirs: DIRS, aliases: [] }).map((f) => gate.keyOf(f));
    const root = 'import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog";';
    const sub = 'import { getConnectorDescriptorBySlug } from "@cinatra-ai/connectors-catalog/descriptors.mjs";';
    const rootFirst = keysOf([root, sub].join("\n"));
    const subFirst = keysOf([sub, root].join("\n"));
    expect(rootFirst).toHaveLength(1);
    expect(subFirst).toEqual(rootFirst);
    expect(keysOf(root)).toEqual(rootFirst);
    expect(rootFirst).toEqual([`${READER}::src/lib/both.ts::${CATALOG_DETAIL}`]);
  });

  it("the real tree: every finding of both rules is recorded with the issue that removes it, and nothing else is", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    for (const rule of [REVERSED, READER]) {
      const found = r.findings.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort();
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === rule) as { key: string; reason: string }[];
      expect(doc.rules).toContain(rule);
      // The reversed-slug rule's last item, the schema enricher's legacy data-source id, left with
      // the enricher (cinatra#6461): its list is empty and stays empty. The reader rule still has items.
      if (rule === READER) expect(found.length).toBeGreaterThan(0);
      else expect(found).toEqual([]);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason) || x.reason.includes("cinatra#5364")).map((x) => x.key)).toEqual([]);
    }
  }, 120_000);
});

// cinatra#5357, stage 2: the tables and background jobs core declares, read with the vendor set of
// `vendor-short-name-in-core-name`.
describe("core/extension border — vendor-short-name-in-core-table and vendor-short-name-in-core-job", () => {
  const TABLE_RULE = "vendor-short-name-in-core-table";
  const JOB_RULE = "vendor-short-name-in-core-job";
  type Vendor = { packages: string[]; host: string };
  type StageTwoGate = {
    deriveVendorShortNames?: (repoRoot: string, pinnedPacks: Iterable<string>) => Map<string, Vendor>;
    scanRepository: (input: {
      repoRoot: string;
      baselinePath?: string;
      ports?: boolean;
      declaredTypeIds?: Map<string, string[]>;
      singleFamilyKinds?: Map<string, string[]>;
      coreToolRegistrations?: { primitiveName: string; file: string; road: string; line: number }[];
      vendorShortNames?: Map<string, Vendor> | null;
    }) => { findings: Finding[]; violations: Finding[] };
  };
  const sgate = gate as unknown as StageTwoGate;
  // One made-up vendor (its code calls a host carrying its short name) and one artifact named after
  // an everyday word that names no host.
  const PACKAGES = ["@example-org/zorblax-connector", "@example-org/lantern-artifact"];
  const EXTENSIONS: Record<string, string> = {
    "extensions/example-org/zorblax-connector/src/client.ts": 'export const call = (p: string) => fetch("https://api.zorblax.dev/x/" + p);\n',
    "extensions/example-org/lantern-artifact/src/index.ts": 'export const kind = "lantern";\n',
  };
  const withTree = <T,>(files: Record<string, string>, read: (root: string) => T): T => {
    const root = mkdtempSync(path.join(tmpdir(), "border-vendor-declared-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: PACKAGES.map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put("src/app/page.tsx", "export default function P() { return null; }\n");
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries({ ...EXTENSIONS, ...files })) put(f, text);
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      return read(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  // The findings of the two rules in a fixture tree, as `rule file detail`, sorted.
  const declaredFindings = (files: Record<string, string>): string[] =>
    withTree(files, (root) => {
      const vendors = sgate.deriveVendorShortNames?.(root, PACKAGES) ?? new Map<string, Vendor>();
      const r = sgate.scanRepository({
        repoRoot: root,
        baselinePath: path.join(root, "ledger.json"),
        ports: false,
        coreToolRegistrations: [],
        declaredTypeIds: new Map(),
        singleFamilyKinds: new Map(),
        vendorShortNames: vendors,
      });
      return r.violations
        .filter((f) => f.rule === TABLE_RULE || f.rule === JOB_RULE)
        .map((f) => `${f.rule} ${f.file} ${f.detail}`)
        .sort();
    });

  it("a table declared through drizzle after the made-up vendor is a finding, in every declaration form", () => {
    const got = declaredFindings({
      "src/lib/sync-store.ts": [
        'import { pgSchema, pgTable as table } from "drizzle-orm/pg-core";',
        'const s = pgSchema("cinatra");',
        'export const a = s.table("zorblax_sync", {});',
        'export const b = table("ZorblaxLease", {});',
        'export const c = pgSchema("cinatra").table("zorblax-cache", {});',
        'export const d = s.table("sync_runs", {});',
        "",
      ].join("\n"),
      "packages/chat/src/store.ts": 'import { pgTable } from "drizzle-orm/pg-core";\nexport const t = pgTable("zorblax_tokens", {});\n',
    });
    expect(got).toEqual([
      `${TABLE_RULE} packages/chat/src/store.ts table zorblax_tokens carries zorblax`,
      `${TABLE_RULE} src/lib/sync-store.ts table ZorblaxLease carries zorblax`,
      `${TABLE_RULE} src/lib/sync-store.ts table zorblax-cache carries zorblax`,
      `${TABLE_RULE} src/lib/sync-store.ts table zorblax_sync carries zorblax`,
    ]);
  });

  it("a background job name or job id declared after the made-up vendor is a finding", () => {
    const got = declaredFindings({
      "src/lib/background-jobs-names.ts": [
        "export const BACKGROUND_JOB_NAMES = {",
        '  ZORBLAX_SYNC: "zorblax-sync",',
        '  REGISTRY_POLL: "registry-poll",',
        "} as const;",
        'export const ZORBLAX_SYNC_LOOP_JOB_ID = "zorblax-sync-loop";',
        'export const REGISTRY_POLL_LOOP_JOB_ID = "registry-poll-loop";',
        "",
      ].join("\n"),
    });
    expect(got).toEqual([
      `${JOB_RULE} src/lib/background-jobs-names.ts job id zorblax-sync-loop carries zorblax`,
      `${JOB_RULE} src/lib/background-jobs-names.ts job zorblax-sync carries zorblax`,
    ]);
  });

  it("a neutral name, an everyday-word extension, a partial word and the stated limits give no finding", () => {
    const got = declaredFindings({
      "src/lib/neutral-store.ts": [
        'import { pgSchema, pgTable } from "drizzle-orm/pg-core";',
        'const s = pgSchema("cinatra");',
        'export const a = s.table("lantern_items", {});',
        'export const b = pgTable("zorblaxes", {});',
        'const NAME = "zorblax_runtime";',
        "export const c = pgTable(NAME, {});",
        "",
      ].join("\n"),
      // Not drizzle's pgTable, and not a pgSchema value: not a table declaration.
      "src/lib/other-store.ts": 'function pgTable(n: string) { return n; }\nconst other = { table: pgTable };\nexport const a = pgTable("zorblax_x");\nexport const b = other.table("zorblax_y");\n',
      "src/lib/background-jobs-names.ts": 'export const BACKGROUND_JOB_NAMES = { LANTERN_SWEEP: "lantern-sweep" } as const;\nconst LOCAL_JOB = "zorblax-local";\nexport const USE = LOCAL_JOB;\n',
      // Job names outside the job names module, and a package's files outside its src/, are not read.
      "src/lib/other-jobs.ts": 'export const JOBS = { RUN: "zorblax-run" } as const;\n',
      "packages/chat/scripts/seed.ts": 'import { pgTable } from "drizzle-orm/pg-core";\nexport const t = pgTable("zorblax_seed", {});\n',
    });
    expect(got).toEqual([]);
  });

  // The review of a853b01bd (cinatra#5357): each reader reads exactly its stated declarations.
  it("tables: a name counts only when the file declares it once, as the drizzle import; a parameter or local of the same name drops it", () => {
    const got = declaredFindings({
      // The reviewer's collision: the file imports pgTable, a nested function has a parameter of the same name.
      "src/lib/collision.ts": [
        'import { pgTable } from "drizzle-orm/pg-core";',
        "export function build(pgTable: (n: string) => string) {",
        '  return pgTable("zorblax_runtime");',
        "}",
        "export function local() {",
        "  const pgTable = (n: string) => n;",
        '  return pgTable("zorblax_local");',
        "}",
        "",
      ].join("\n"),
      // An aliased import and a module-level schema const: declarations.
      "src/lib/aliased.ts": [
        'import { pgSchema as ps, pgTable as t } from "drizzle-orm/pg-core";',
        'const app = ps("cinatra");',
        'export const a = t("zorblax_alias", {});',
        'export const b = app.table("zorblax_schema", {});',
        "",
      ].join("\n"),
      // A same-named function that is not imported from drizzle, at module level.
      "src/lib/not-drizzle.ts": [
        'import { pgSchema } from "drizzle-orm/pg-core";',
        "const pgTable = (n: string, o: object) => ({ n, o });",
        'export const a = pgTable("zorblax_fake", {});',
        "",
      ].join("\n"),
    });
    expect(got).toEqual([
      `${TABLE_RULE} src/lib/aliased.ts table zorblax_alias carries zorblax`,
      `${TABLE_RULE} src/lib/aliased.ts table zorblax_schema carries zorblax`,
    ]);
  });

  it("tables: a table declared inside a function is read at any depth when its names are drizzle's", () => {
    const got = declaredFindings({
      // The form of the main store: a factory with a local schema const.
      "src/lib/store-factory.ts": [
        'import { pgSchema, text } from "drizzle-orm/pg-core";',
        "export function createTables(schemaName: string) {",
        "  const schema = pgSchema(schemaName);",
        '  return { sync: schema.table("zorblax_factory", { id: text("id") }), runs: schema.table("sync_runs", {}) };',
        "}",
        "",
      ].join("\n"),
      // An aliased import used inside a function, and a direct pgSchema call inside one.
      "src/lib/alias-inside.ts": [
        'import { pgSchema as ps, pgTable as t } from "drizzle-orm/pg-core";',
        "export function build() {",
        '  const a = t("zorblax_inner", {});',
        '  return [a, ps("x").table("zorblax_direct", {})];',
        "}",
        "",
      ].join("\n"),
      // Shadowing: a local const and a local schema-like object of the same names inside a function.
      "src/lib/shadowed.ts": [
        'import { pgSchema, pgTable } from "drizzle-orm/pg-core";',
        "export function inner() {",
        "  const pgTable = (n: string, o: object) => ({ n, o });",
        '  const schema = { table: (n: string, o: object) => ({ n, o }) };',
        '  return [pgTable("zorblax_shadow", {}), schema.table("zorblax_object", {})];',
        "}",
        'export const outer = pgSchema("x");',
        "",
      ].join("\n"),
    });
    expect(got).toEqual([
      `${TABLE_RULE} src/lib/alias-inside.ts table zorblax_direct carries zorblax`,
      `${TABLE_RULE} src/lib/alias-inside.ts table zorblax_inner carries zorblax`,
      `${TABLE_RULE} src/lib/store-factory.ts table zorblax_factory carries zorblax`,
    ]);
  });

  // The second review of the cure (cinatra#5357): fixture modules, a second declaration in any
  // block, and type-only export lists.
  it("tables: a fixture module is not read, and a second declaration of the name in a namespace or static block drops it", () => {
    const got = declaredFindings({
      "src/lib/fixtures.ts": 'import { pgTable } from "drizzle-orm/pg-core";\nexport const t = pgTable("zorblax_fixture", {});\n',
      "src/lib/in-namespace.ts": [
        'import { pgTable as table } from "drizzle-orm/pg-core";',
        "const localFactory = (n: string) => n;",
        "export namespace Local {",
        "  var table = localFactory;",
        '  export const r = table("zorblax_records");',
        "}",
        "",
      ].join("\n"),
      "src/lib/in-static-block.ts": [
        'import { pgTable as table } from "drizzle-orm/pg-core";',
        "const localFactory = (n: string) => n;",
        "export class Holder {",
        "  static r: string;",
        "  static {",
        "    var table = localFactory;",
        '    Holder.r = table("zorblax_static");',
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/lib/factory.ts": [
        'import { pgSchema } from "drizzle-orm/pg-core";',
        "export function createTables(schemaName: string) {",
        "  const schema = pgSchema(schemaName);",
        '  return { a: schema.table("zorblax_factory", {}) };',
        "}",
        "",
      ].join("\n"),
    });
    expect(got).toEqual([`${TABLE_RULE} src/lib/factory.ts table zorblax_factory carries zorblax`]);
  });

  // Review of pull request 5522: names inside type syntax are no value declarations.
  it("tables: the value names a file declares, one row per form; type syntax is not entered", () => {
    const g = gate as unknown as { valueDeclarationNames?: (i: { file: string; text: string }) => string[] };
    const rows: [string, string, string[]][] = [
      ["function type parameter", "type F = (pgTable: unknown) => void;", []],
      ["interface method parameter", "interface I { m(pgTable: string): void }", []],
      ["overload signature (no) and implementation (yes)", "function f(pgTable: string): void;\nfunction f(other: unknown) { return other; }", ["f", "other"]],
      ["declare function", "declare function f(pgTable: string): void;", []],
      ["abstract method without body", "abstract class A { abstract m(pgTable: string): void }", ["A"]],
      ["type predicate: the parameter is a value", "function isT(pgTable: unknown): pgTable is string { return true; }", ["isT", "pgTable"]],
      ["arrow function parameter", "const g = (pgTable: number) => pgTable;", ["g", "pgTable"]],
      ["destructured parameter", "function h({ pgTable }: { pgTable: number }) { return pgTable; }", ["h", "pgTable"]],
      ["catch variable", "try { x(); } catch (pgTable) { y(); }", ["pgTable"]],
      ["class property and method names are no bindings", "class C { pgTable = 1; m() { return 1; } pgSchema() { return 2; } }", ["C"]],
      ["enum member is no binding; the enum's own name is", "enum E { pgTable }", ["E"]],
      ["label", "pgTable: for (;;) { break pgTable; }", []],
      ["namespace", "namespace pgTable { export const a = 1; }", ["a", "pgTable"]],
      ["type parameter and index signature", "function k<pgTable>(v: pgTable) { return v; }\ntype M = { [pgTable: string]: number };", ["k", "v"]],
      [
        "declare const, import type and a type-marked specifier",
        'declare const pgTable: number;\nimport type { pgSchema } from "drizzle-orm/pg-core";\nimport { type pgView } from "drizzle-orm/pg-core";',
        [],
      ],
      // Review two of pull request 5522: the parser's generic predicates decide every signature form.
      ["abstract get accessor", "abstract class A { abstract get pgTable(): number }", ["A"]],
      ["abstract set accessor", "abstract class A { abstract set v(pgTable: number) }", ["A"]],
      ["set accessor with a body: the parameter is a value", "class B { set v(pgTable: number) { this.x = pgTable; } x = 0 }", ["B", "pgTable"]],
      ["interface accessor signatures", "interface I { get v(): number; set v(pgTable: number) }", []],
      ["call and construct signatures in an interface", "interface I { (pgTable: string): void; new (pgSchema: string): I }", []],
      ["call and construct signatures in a type literal", "type T = { (pgTable: string): void; new (pgSchema: string): T };", []],
      ["function type and constructor type", "type F = (pgTable: string) => void;\ntype C = new (pgSchema: string) => object;", []],
      ["a variable inside declare namespace", "declare namespace N { const pgTable: number; }", []],
      ["a variable inside declare global", "declare global { var pgTable: number; }\nexport {};", []],
      ["object literal method with a body: the parameter is a value", "const o = { m(pgTable: number) { return pgTable; } };", ["o", "pgTable"]],
    ];
    const got = rows.map(([label, text]) => [label, g.valueDeclarationNames?.({ file: "src/lib/x.ts", text }) ?? "not a function"]);
    expect(got).toEqual(rows.map(([label, , want]) => [label, want]));
  });

  it("tables: a parameter inside a type does not hide the drizzle import (the reviewer's case)", () => {
    const got = declaredFindings({
      "src/lib/typed.ts": [
        'import { pgTable } from "drizzle-orm/pg-core";',
        "type F = (pgTable: unknown) => void;",
        "export const use: F = () => undefined;",
        'export const rows = pgTable("zorblax_rows", {});',
        "",
      ].join("\n"),
    });
    expect(got).toEqual([`${TABLE_RULE} src/lib/typed.ts table zorblax_rows carries zorblax`]);
  });

  it("tables: an abstract setter's parameter does not hide the drizzle import (review two's case)", () => {
    const got = declaredFindings({
      "src/lib/abstract-setter.ts": [
        'import { pgTable } from "drizzle-orm/pg-core";',
        "export abstract class Holder {",
        "  abstract set rows(pgTable: unknown);",
        "}",
        'export const rows = pgTable("zorblax_abstract", {});',
        "",
      ].join("\n"),
    });
    expect(got).toEqual([`${TABLE_RULE} src/lib/abstract-setter.ts table zorblax_abstract carries zorblax`]);
  });

  it("jobs: a type-only export list exports no loop job id; a value export list does", () => {
    const got = declaredFindings({
      "src/lib/background-jobs-names.ts": [
        'export const BACKGROUND_JOB_NAMES = { REGISTRY_POLL: "registry-poll" } as const;',
        'const ZORBLAX_A_LOOP_JOB_ID = "zorblax-a-loop";',
        "type ZORBLAX_A_LOOP_JOB_ID = typeof ZORBLAX_A_LOOP_JOB_ID;",
        "export type { ZORBLAX_A_LOOP_JOB_ID };",
        'const ZORBLAX_B_LOOP_JOB_ID = "zorblax-b-loop";',
        "type ZORBLAX_B_LOOP_JOB_ID = typeof ZORBLAX_B_LOOP_JOB_ID;",
        "export { type ZORBLAX_B_LOOP_JOB_ID };",
        'const ZORBLAX_C_LOOP_JOB_ID = "zorblax-c-loop";',
        "export { ZORBLAX_C_LOOP_JOB_ID };",
        'export declare const ZORBLAX_D_LOOP_JOB_ID = "zorblax-d-loop";',
        "export const USE = ZORBLAX_A_LOOP_JOB_ID + ZORBLAX_B_LOOP_JOB_ID;",
        "",
      ].join("\n"),
    });
    expect(got).toEqual([`${JOB_RULE} src/lib/background-jobs-names.ts job id zorblax-c-loop carries zorblax`]);
  });

  it("jobs: an exported loop job id is read also through an export list; nothing else in the module is read", () => {
    const got = declaredFindings({
      "src/lib/background-jobs-names.ts": [
        'export const BACKGROUND_JOB_NAMES = { REGISTRY_POLL: "registry-poll" } as const;',
        'const ZORBLAX_SYNC_LOOP_JOB_ID = "zorblax-sync-loop";',
        'const ZORBLAX_GC_LOOP_JOB_ID = "zorblax-gc-loop";',
        "export { ZORBLAX_SYNC_LOOP_JOB_ID, ZORBLAX_GC_LOOP_JOB_ID as GC_LOOP };",
        'const ZORBLAX_UNEXPORTED_LOOP_JOB_ID = "zorblax-unexported-loop";',
        'export const ZORBLAX_LABEL = "zorblax-label";',
        'export const ZORBLAX_META = { title: "zorblax-meta" } as const;',
        'export let ZORBLAX_LET_LOOP_JOB_ID = "zorblax-let-loop";',
        "export const USE = ZORBLAX_UNEXPORTED_LOOP_JOB_ID + ZORBLAX_LET_LOOP_JOB_ID;",
        "",
      ].join("\n"),
    });
    expect(got).toEqual([
      `${JOB_RULE} src/lib/background-jobs-names.ts job id zorblax-gc-loop carries zorblax`,
      `${JOB_RULE} src/lib/background-jobs-names.ts job id zorblax-sync-loop carries zorblax`,
    ]);
  });

  // The production path: the whole check run as the CLI runs it, with every other rule (see the
  // same test of vendor-short-name-in-core-name).
  it("runs in the whole check: a core table and a core job named after a pinned vendor extension are violations of the real run", () => {
    const manifests = Object.fromEntries(
      PACKAGES.map((n) => [
        `extensions/${n.slice(1)}/package.json`,
        JSON.stringify({
          name: n,
          cinatra: {
            // The synthetic table's one kind is shared by unrelated packages.
            fieldRenderers: [{ id: `${n}:pick`, kind: "list-picker" }],
            ...(n.endsWith("-artifact") ? { artifact: { objectTypes: [{ type: `${n}:note` }] } } : {}),
          },
        }),
      ]),
    );
    const got = withTree(
      {
        ...manifests,
        ...decisionFiles,
        "src/lib/sync-store.ts": 'import { pgTable } from "drizzle-orm/pg-core";\nexport const t = pgTable("zorblax_sync", {});\n',
        "src/lib/background-jobs-names.ts": 'export const BACKGROUND_JOB_NAMES = { ZORBLAX_SYNC: "zorblax-sync" } as const;\n',
        "packages/sdk-extensions/src/host-context.ts": 'export const HOST_PORT_NAMES = ["settings"] as const;\n',
        "src/lib/tools.ts": 'export function reg(server: { registerTool(n: string, o: object, f: () => null): void }) {\n  server.registerTool("list_notes", {}, () => null);\n}\n',
        "src/lib/authz/__generated__/inventory.json": JSON.stringify({ primitives: [{ primitiveName: "list_notes", file: "src/lib/tools.ts", road: "mcp", line: 2 }] }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: [] } }),
        "packages/sdk-extensions/src/host-connector-services-contract.ts": "export interface HostNotesService {}\n",
        "packages/sdk-extensions/src/register.ts":
          "export interface ExtensionServerContext {\n  readonly logger: { info(message: string): void };\n}\nexport interface ExtensionServerEntry {\n  register(ctx: ExtensionServerContext): void | Promise<void>;\n}\n",
      },
      (root) => sgate.scanRepository({ repoRoot: root, baselinePath: path.join(root, "ledger.json") }).violations.map((f) => `${f.rule} ${f.file} ${f.detail}`).sort(),
    );
    expect(got).toEqual([
      "vendor-name-in-call-argument src/lib/sync-store.ts argument zorblax_sync of pgTable carries zorblax",
      `${JOB_RULE} src/lib/background-jobs-names.ts job zorblax-sync carries zorblax`,
      `${TABLE_RULE} src/lib/sync-store.ts table zorblax_sync carries zorblax`,
    ]);
  });

  // cinatra#5357, stage 3: the names core exports.
  const EXPORT_RULE = "vendor-short-name-in-core-export";
  const exportScan = (files: Record<string, string>, entries: { rule: string; key: string; reason: string }[] = []): string[] =>
    withTree(files, (root) => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
      const r = sgate.scanRepository({
        repoRoot: root,
        baselinePath,
        ports: false,
        coreToolRegistrations: [],
        declaredTypeIds: new Map(),
        singleFamilyKinds: new Map(),
        vendorShortNames: sgate.deriveVendorShortNames?.(root, PACKAGES) ?? new Map<string, Vendor>(),
      });
      return r.violations.filter((f) => f.rule === EXPORT_RULE).map((f) => `${f.file} ${f.detail}`).sort();
    });
  const API = [
    "export function zorblaxSync() { return 1; }",
    'export const ZORBLAX_KEY = "k";',
    "export type ZorblaxClient = { id: string };",
    "export interface ZorblaxOptions { a: number }",
    "const zorblaxLocal = 1;",
    "export { zorblaxLocal };",
    "const inner = 2;",
    "export { inner as ZorblaxInner };",
    "export default function zorblaxDefault() { return 0; }",
    "",
  ].join("\n");

  it("an exported function, const, type, interface, `export { X }`, `export { X as Y }` and a re-export named after the made-up vendor are findings", () => {
    const got = exportScan({
      "src/lib/api.ts": API,
      "packages/chat/src/index.ts": 'export { zorblaxSync } from "../../../src/lib/api";\nexport * from "../../../src/lib/api";\nexport { ZORBLAX_KEY as key } from "../../../src/lib/api";\n',
    });
    expect(got).toEqual(
      [
        "packages/chat/src/index.ts export zorblaxSync carries zorblax",
        "src/lib/api.ts export ZORBLAX_KEY carries zorblax",
        "src/lib/api.ts export ZorblaxClient carries zorblax",
        "src/lib/api.ts export ZorblaxInner carries zorblax",
        "src/lib/api.ts export ZorblaxOptions carries zorblax",
        "src/lib/api.ts export zorblaxLocal carries zorblax",
        "src/lib/api.ts export zorblaxSync carries zorblax",
      ].sort(),
    );
  });

  it("a neutral export, an everyday-word extension, a partial word, a local name, `export default` and `export *` give no finding", () => {
    const got = exportScan({
      "src/lib/neutral.ts": [
        "export const lanternCount = 1;",
        "export function syncRuns() { return 1; }",
        "export const zorblaxes = 1;",
        "const zorblaxHidden = 1;",
        "export default zorblaxHidden;",
        'export * from "./other";',
        "",
      ].join("\n"),
      "src/lib/other.ts": "export const plain = 1;\n",
    });
    expect(got).toEqual([]);
  });

  it("a type-only export list names an export; a fixture module is not read", () => {
    const got = exportScan({
      "src/lib/types-only.ts": 'type A = { id: string };\ntype B = { id: number };\nexport type { A as ZorblaxA };\nexport { type B as ZorblaxB };\n',
      "src/lib/fixtures.ts": "export const zorblaxFixture = 1;\n",
    });
    expect(got).toEqual(["src/lib/types-only.ts export ZorblaxA carries zorblax", "src/lib/types-only.ts export ZorblaxB carries zorblax"]);
  });

  it("a new vendor-named export in a file that already has recorded entries is a violation; the recorded ones are not", () => {
    const recorded = (name: string) => ({ rule: EXPORT_RULE, key: `src/lib/api.ts::export ${name} carries zorblax`, reason: "a standing name recorded in a fixture ledger" });
    const got = exportScan(
      { "src/lib/api.ts": "export function zorblaxSync() { return 1; }\nexport function zorblaxGc() { return 2; }\n" },
      [recorded("zorblaxSync")],
    );
    expect(got).toEqual(["src/lib/api.ts export zorblaxGc carries zorblax"]);
  });

  it("the real tree: every export finding is recorded with its removing issue, and nothing else is", () => {
    const r = sgate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    expect({ known: gate.KNOWN_RULES.has(EXPORT_RULE), listed: doc.rules.includes(EXPORT_RULE) }).toEqual({ known: true, listed: true });
    const found = r.findings.filter((f) => f.rule === EXPORT_RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const recorded = doc.entries.filter((x: { rule: string }) => x.rule === EXPORT_RULE);
    expect(recorded.map((x: { key: string }) => x.key).sort()).toEqual(found);
    expect(recorded.filter((x: { key: string; reason: string }) => !SKILLS_ROAD_PLACES.has(x.key) && !/cinatra#\d+ removes it\.$/.test(x.reason)).map((x: { key: string }) => x.key)).toEqual([]);
  }, 120_000);

  // The list only shrinks: once the last vendor-named export is gone, the rule stands with no entry.
  it("a tree without any such export passes with no entry", () => {
    const got = withTree({ "src/lib/api.ts": "export function syncRuns() { return 1; }\nexport type RunId = string;\n" }, (root) => {
      const baselinePath = path.join(root, "ledger.json");
      const r = sgate.scanRepository({
        repoRoot: root,
        baselinePath,
        ports: false,
        coreToolRegistrations: [],
        declaredTypeIds: new Map(),
        singleFamilyKinds: new Map(),
        vendorShortNames: sgate.deriveVendorShortNames?.(root, PACKAGES) ?? new Map<string, Vendor>(),
      });
      const doc = JSON.parse(readFileSync(baselinePath, "utf8"));
      return {
        found: r.findings.filter((f) => f.rule === EXPORT_RULE).map((f) => `${f.file}::${f.detail}`),
        recorded: doc.entries.filter((x: { rule: string }) => x.rule === EXPORT_RULE).map((x: { key: string }) => x.key),
        stale: (r as unknown as { stale: string[] }).stale.filter((k) => k.startsWith(`${EXPORT_RULE}::`)),
      };
    });
    expect(got).toEqual({ found: [], recorded: [], stale: [] });
  });

  describe("the ledger of these rules", () => {
    const e = (rule: string, key: string) => ({ rule, key, reason: "a standing name recorded in a fixture ledger" });
    const growth = (baseRules: string[], base: unknown[], head: unknown[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: base } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: head } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };

    it("each is a rule of its own: seeded once against a base that does not list it, then shrink-only", () => {
      for (const [rule, key, other] of [
        [TABLE_RULE, "src/lib/sync-store.ts::table zorblax_sync carries zorblax", "src/lib/sync-store.ts::table zorblax_lease carries zorblax"],
        [JOB_RULE, "src/lib/background-jobs-names.ts::job zorblax-sync carries zorblax", "src/lib/background-jobs-names.ts::job zorblax-gc carries zorblax"],
      ]) {
        expect({ rule, known: gate.KNOWN_RULES.has(rule) }).toEqual({ rule, known: true });
        const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== rule);
        expect(growth(withoutRule, [], [e(rule, key)]).ok).toBe(true);
        expect(growth([...gate.KNOWN_RULES], [e(rule, key)], [e(rule, key), e(rule, other)]).growth).toEqual([`new entry: ${rule}::${other}`]);
      }
    });

    it("the real tree: every finding of each rule is recorded with its removing issue, and nothing else is", () => {
      const r = sgate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      for (const rule of [TABLE_RULE, JOB_RULE]) {
        expect({ rule, known: gate.KNOWN_RULES.has(rule), listed: doc.rules.includes(rule) }).toEqual({ rule, known: true, listed: true });
        const found = r.findings.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort();
        const recorded = doc.entries.filter((x: { rule: string }) => x.rule === rule);
        expect(recorded.map((x: { key: string }) => x.key).sort()).toEqual(found);
        expect(recorded.filter((x: { reason: string }) => !/cinatra#\d+ removes it\.$/.test(x.reason))).toEqual([]);
      }
    }, 120_000);

    // The list only shrinks: once the last crossing of a rule is gone, the rule stands with no entry.
    it("a tree without any such name passes with no entry", () => {
      const got = withTree(
        {
          "src/lib/store.ts": 'import { pgTable } from "drizzle-orm/pg-core";\nexport const t = pgTable("sync_runs", {});\n',
          "src/lib/background-jobs-names.ts": 'export const BACKGROUND_JOB_NAMES = { REGISTRY_POLL: "registry-poll" } as const;\nexport const REGISTRY_POLL_LOOP_JOB_ID = "registry-poll-loop";\n',
        },
        (root) => {
          const baselinePath = path.join(root, "ledger.json");
          const r = sgate.scanRepository({
            repoRoot: root,
            baselinePath,
            ports: false,
            coreToolRegistrations: [],
            declaredTypeIds: new Map(),
            singleFamilyKinds: new Map(),
            vendorShortNames: sgate.deriveVendorShortNames?.(root, PACKAGES) ?? new Map<string, Vendor>(),
          });
          const doc = JSON.parse(readFileSync(baselinePath, "utf8"));
          return [TABLE_RULE, JOB_RULE].map((rule) => ({
            rule,
            found: r.findings.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort(),
            recorded: doc.entries.filter((x: { rule: string }) => x.rule === rule).map((x: { key: string }) => x.key).sort(),
            violations: r.violations.filter((f) => f.rule === rule).length,
            stale: (r as unknown as { stale: string[] }).stale.filter((k) => k.startsWith(`${rule}::`)),
          }));
        },
      );
      expect(got).toEqual([
        { rule: TABLE_RULE, found: [], recorded: [], violations: 0, stale: [] },
        { rule: JOB_RULE, found: [], recorded: [], violations: 0, stale: [] },
      ]);
    });
  });
});

// cinatra#5361, stage 3 (rule `core-app-file-imports-vendor-named-module`): a product code file under
// src/app that is no route entry file is read as the two page rules read a route entry file. Each
// made-up tree holds one locked extension whose code calls a host that carries its short name
// (`zorblax`), a vendor-named core module, a workspace package whose `exports` entry names a
// vendor-named file, and the files of the test. The findings of the two page rules and of this rule
// are compared together, so a report under the wrong rule fails by assertion.
describe("core/extension border — core-app-file-imports-vendor-named-module", () => {
  const APP_RULE = "core-app-file-imports-vendor-named-module";
  const PAGE_RULE = "core-page-imports-vendor-named-module";
  const EXPORTS_RULE = "core-page-imports-vendor-named-package-export";
  type Vendor = { packages: string[]; host: string };
  type AppGate = {
    deriveVendorShortNames: (repoRoot: string, pinnedPacks: Iterable<string>) => Map<string, Vendor>;
    scanRepository: (input: {
      repoRoot: string;
      baselinePath?: string;
      ports?: boolean;
      declaredTypeIds?: Map<string, string[]>;
      singleFamilyKinds?: Map<string, string[]>;
      coreToolRegistrations?: { primitiveName: string; file: string; road: string; line: number }[];
      vendorShortNames?: Map<string, Vendor> | null;
    }) => { findings: Finding[]; violations: Finding[] };
  };
  const agate = gate as unknown as AppGate;
  const PACKAGE = "@example-org/zorblax-connector";
  const BASE: Record<string, string> = {
    "cinatra-required-extensions.lock.json": JSON.stringify({ packages: [{ packageName: PACKAGE }] }),
    "cinatra-dev-extensions.lock.json": JSON.stringify({ packages: [{ packageName: PACKAGE }] }),
    "extensions/example-org/zorblax-connector/src/client.ts": 'export const call = (p: string) => fetch("https://api.zorblax.dev/x/" + p);\n',
    "packages/agents/src/synthetic-kind-table.ts":
      'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "src/lib/zorblax-sync.ts": "export const a = 1;\n",
    "src/lib/plain-utils.ts": "export const b = 1;\n",
    "packages/x/package.json": JSON.stringify({ name: "@example-org/x", exports: { "./a": "./src/zorblax-bridge.ts" } }),
    "packages/x/src/zorblax-bridge.ts": "export const z = 1;\n",
    "src/app/page.tsx": "export default function P() { return null; }\n",
  };
  // The findings of the three rules as `rule file detail`, sorted.
  const run = (files: Record<string, string>): string[] => {
    const root = mkdtempSync(path.join(tmpdir(), "border-app-files-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      for (const [f, text] of Object.entries({ ...BASE, ...files })) {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      }
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const vendors = agate.deriveVendorShortNames(root, [PACKAGE]);
      const r = agate.scanRepository({ repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [], declaredTypeIds: new Map(), singleFamilyKinds: new Map(), vendorShortNames: vendors });
      return r.violations
        .filter((f) => [APP_RULE, PAGE_RULE, EXPORTS_RULE].includes(f.rule))
        .map((f) => `${f.rule} ${f.file} ${f.detail}`)
        .sort();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const SYNC = "src/lib/zorblax-sync.ts (file zorblax-sync carries zorblax)";
  const BRIDGE = "packages/x/src/zorblax-bridge.ts (file zorblax-bridge carries zorblax)";
  // A helper that imports the vendor-named module: the control finding of the trees below.
  const CONTROL = { "src/app/ctl/panel.tsx": 'import { a } from "../../lib/zorblax-sync";\nexport const Panel = () => a;\n' };
  const CONTROL_FINDING = `${APP_RULE} src/app/ctl/panel.tsx imports ${SYNC}`;

  it("a helper beside a page that imports a vendor-named module by a relative specifier is a finding", () => {
    expect(run({ "src/app/dash/panel.tsx": 'import { a } from "../../lib/zorblax-sync";\nexport const Panel = () => a;\n' })).toEqual([
      `${APP_RULE} src/app/dash/panel.tsx imports ${SYNC}`,
    ]);
  });

  it('a server action file ("use server") that imports a vendor-named module by a tsconfig alias is a finding', () => {
    expect(run({ "src/app/dash/actions.ts": '"use server";\nimport { a } from "@/lib/zorblax-sync";\nexport async function save() { return a; }\n' })).toEqual([
      `${APP_RULE} src/app/dash/actions.ts imports ${SYNC}`,
    ]);
  });

  it("a helper that imports a vendor-named file through a workspace package's `exports` entry is a finding of this rule", () => {
    expect(run({ "src/app/dash/apis.tsx": 'import { z } from "@example-org/x/a";\nexport const Apis = () => z;\n' })).toEqual([
      `${APP_RULE} src/app/dash/apis.tsx imports ${BRIDGE}`,
    ]);
  });

  it("one import, one report: a page entry stays with the two page rules, a file that is no page entry is reported under this rule only", () => {
    expect(
      run({
        "src/app/dash/page.tsx": 'import { a } from "@/lib/zorblax-sync";\nimport { z } from "@example-org/x/a";\nexport default function P() { return a + z; }\n',
        "src/app/dash/view.tsx": 'import { a } from "@/lib/zorblax-sync";\nimport { z } from "@example-org/x/a";\nexport const V = () => a + z;\n',
      }),
    ).toEqual([
      `${APP_RULE} src/app/dash/view.tsx imports ${BRIDGE}`,
      `${APP_RULE} src/app/dash/view.tsx imports ${SYNC}`,
      `${PAGE_RULE} src/app/dash/page.tsx imports ${SYNC}`,
      `${EXPORTS_RULE} src/app/dash/page.tsx imports ${BRIDGE}`,
    ]);
  });

  it("a helper that imports a core module whose name carries no vendor name is no finding", () => {
    expect(run({ ...CONTROL, "src/app/dash/panel.tsx": 'import { b } from "@/lib/plain-utils";\nexport const Panel = () => b;\n' })).toEqual([CONTROL_FINDING]);
  });

  it.each([
    ["a type-only import", 'import type { a } from "@/lib/zorblax-sync";\nexport const h = (x: typeof a) => x;\n'],
    ["an export … from", 'export { a } from "@/lib/zorblax-sync";\n'],
    ["a dynamic import() of a string literal", 'export const h = async () => (await import("@/lib/zorblax-sync")).a;\n'],
  ])("reads %s in a file that is no page entry", (_form, text) => {
    expect(run({ "src/app/form/helper.ts": text })).toEqual([`${APP_RULE} src/app/form/helper.ts imports ${SYNC}`]);
  });

  it("does not read a file under `__tests__` or under a test double folder", () => {
    expect(
      run({
        ...CONTROL,
        "src/app/dash/__tests__/helper.ts": 'import { a } from "@/lib/zorblax-sync";\nexport const h = a;\n',
        "src/app/dash/__mocks__/helper.ts": 'import { a } from "@/lib/zorblax-sync";\nexport const h = a;\n',
      }),
    ).toEqual([CONTROL_FINDING]);
  });

  it("stated limit: one hop, so a helper that imports a neutral module re-exporting a vendor-named one is no finding", () => {
    expect(
      run({
        ...CONTROL,
        "src/lib/neutral-index.ts": 'export * from "./zorblax-sync";\n',
        "src/app/hop/panel.tsx": 'import { a } from "@/lib/neutral-index";\nexport const Panel = () => a;\n',
      }),
    ).toEqual([CONTROL_FINDING]);
  });

  it("stated limit: a folder the file itself stands in is left to the vendor-name rule, so a helper importing its neighbour there is no finding", () => {
    expect(
      run({
        ...CONTROL,
        "src/app/zorblax/neighbour.ts": "export const n = 1;\n",
        "src/app/zorblax/panel.tsx": 'import { n } from "./neighbour";\nexport const Panel = () => n;\n',
      }),
    ).toEqual([CONTROL_FINDING]);
  });

  it("is a rule of its own, and on the real tree every finding is recorded with its removing issue, and nothing else is", () => {
    expect(gate.KNOWN_RULES.has(APP_RULE)).toBe(true);
    const r = agate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const found = r.findings.filter((f) => f.rule === APP_RULE).map((f) => `${f.file}::${f.detail}`).sort();
    expect(found).toContain("src/app/setup/model/actions.ts::imports src/lib/nango-system.ts (file nango-system carries nango)");
    expect(found).toContain("src/app/configuration/llm/apis-page.tsx::imports src/lib/nango-system.ts (file nango-system carries nango)");
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    expect(doc.rules).toContain(APP_RULE);
    const recorded = doc.entries.filter((x: { rule: string }) => x.rule === APP_RULE);
    expect(recorded.map((x: { key: string }) => x.key).sort()).toEqual(found);
    expect(recorded.filter((x: { reason: string }) => !/cinatra#\d+ removes it\.$/.test(x.reason))).toEqual([]);
  }, 120_000);
});

// cinatra#4517: a provider connector need not name an outside host in its own code, so its name was
// read nowhere. The rule `vendor-provider-name-in-core` runs every vendor short-name reading with the
// provider names that only a pinned manifest declares. Made-up providers only; every case first
// asserts that the rule exists, so on a tree without it a case fails by assertion.
describe("core/extension border — vendor-provider-name-in-core", () => {
  const RULE = "vendor-provider-name-in-core";
  const INCLUDES = "vendor-short-name-includes-in-core";
  type Vendor = { packages: string[]; host: string };
  type ProviderGate = {
    deriveProviderShortNames: (repoRoot: string, pinnedPacks: Iterable<string>, vendors: Map<string, Vendor>) => Map<string, Vendor>;
    scanRepository: (input: Record<string, unknown>) => { findings: Finding[]; violations: Finding[] };
  };
  const pgate = gate as unknown as ProviderGate;
  const PACKAGES = ["quill-connector", "sable-connector", "ledger-connector", "page-artifact"].map((n) => `@example-org/${n}`);
  const VENDORS = new Map<string, Vendor>([["sable", { packages: ["@example-org/sable-connector"], host: "api.sable.dev" }]]);
  const manifest = (cinatra: Record<string, unknown>) => JSON.stringify({ cinatra });
  const MANIFESTS: Record<string, string> = {
    "extensions/example-org/quill-connector/package.json": manifest({ kind: "connector", llmProvider: { provider: "quill" } }),
    "extensions/example-org/sable-connector/package.json": manifest({ kind: "connector", llmProvider: { provider: "sable" } }),
    "extensions/example-org/ledger-connector/package.json": manifest({ kind: "connector" }),
    "extensions/example-org/page-artifact/package.json": manifest({ kind: "artifact", llmProvider: { provider: "page" } }),
  };
  const withTree = <T,>(files: Record<string, string>, read: (root: string) => T): T => {
    const root = mkdtempSync(path.join(tmpdir(), "border-provider-names-"));
    const put = (f: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), text);
    };
    try {
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: PACKAGES.map((packageName) => ({ packageName })) });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put("src/app/page.tsx", "export default function P() { return null; }\n");
      put("packages/agents/src/synthetic-kind-table.ts", 'const RENDERER_KIND_TABLE = { "list-picker": { renderer: "x" } };\n');
      for (const [f, text] of Object.entries(files)) put(f, text);
      return read(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const scan = (text: string) =>
    withTree({ ...MANIFESTS, "src/lib/mark.ts": text }, (root) => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const r = pgate.scanRepository({
        repoRoot: root,
        baselinePath,
        ports: false,
        coreToolRegistrations: [],
        declaredTypeIds: new Map(),
        singleFamilyKinds: new Map(),
        vendorShortNames: VENDORS,
        providerShortNames: pgate.deriveProviderShortNames(root, PACKAGES, new Map()),
      });
      return r.violations
        .filter((f) => f.rule === RULE || f.rule.startsWith("vendor-short-name-"))
        .map((f) => `${f.rule} ${f.file} ${f.detail}`)
        .sort();
    });

  beforeEach(() => {
    expect(gate.KNOWN_RULES.has(RULE), `the gate has the rule ${RULE}`).toBe(true);
  });

  it("derives the declared providers that no host gives, and fails closed on an unreadable manifest", () => {
    withTree(MANIFESTS, (root) => {
      expect([...pgate.deriveProviderShortNames(root, PACKAGES, VENDORS)]).toEqual([
        ["quill", { packages: ["@example-org/quill-connector"], host: "the provider id it declares" }],
      ]);
      expect(() => pgate.deriveProviderShortNames(root, [...PACKAGES, "@example-org/gone-connector"], VENDORS)).toThrow(/gone-connector/);
    });
  });

  it("refuses a handle test, a comparison and an export of a declared provider under its own rule", () => {
    const text = [
      'export const mark = (h: string) => h.includes("sable") || h.includes("quill");',
      'export const pick = (provider: string) => (provider === "quill" ? 1 : 0);',
      "export const quillParts = () => [];",
    ].join("\n");
    expect(scan(text)).toEqual([
      `${RULE} src/lib/mark.ts export quillParts carries quill [vendor-short-name-in-core-export]`,
      `${RULE} src/lib/mark.ts quill vs h (includes argument) [${INCLUDES}]`,
      `${RULE} src/lib/mark.ts quill vs provider (comparison) [vendor-short-name-decision-in-core]`,
      `${INCLUDES} src/lib/mark.ts sable vs h (includes argument)`,
    ]);
  });

  it("reads a value named Kind or Type when the literal is a declared provider name", () => {
    const text = [
      'export const a = (providerKind: string) => providerKind === "quill";',
      'export const b = (source: { type: string }) => source.type === "sable";',
      'export const c = (docType: string) => docType.includes("quill");',
      'export const d = (provider: string) => provider === "sable";',
      'export const e = (sourceKind: string) => sourceKind === "ledger";',
    ].join("\n");
    expect(scan(text)).toEqual([
      `${RULE} src/lib/mark.ts quill vs docType (includes argument) [${INCLUDES}]`,
      `${RULE} src/lib/mark.ts quill vs providerKind (comparison) [vendor-short-name-decision-in-core-code]`,
      `${RULE} src/lib/mark.ts sable vs source.type (comparison) [vendor-short-name-decision-in-core-code]`,
      "vendor-short-name-decision-in-core src/lib/mark.ts sable vs provider (comparison)",
    ]);
  });

  it("passes a word no manifest declares and an artifact's declaration", () => {
    expect(scan('export const mark = (h: string) => h.includes("page") || h.includes("ledger") || h.includes("quillish");\n')).toEqual([]);
  });

  describe("the ledger of this rule", () => {
    it("the real tree: holds the chat view's third handle test and exactly the other findings, each with its removing issue", () => {
      const found = gate
        .scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH })
        .findings.filter((f) => f.rule === RULE)
        .map((f) => `${f.file}::${f.detail}`)
        .sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
      expect(found).toContain(`packages/chat/src/chat-messages-view.tsx::gemini vs h (includes argument) [${INCLUDES}]`);
      expect(entries.map((x) => x.key).sort()).toEqual(found);
      expect(entries.filter((x) => !/cinatra#\d+/.test(x.reason)).map((x) => x.key)).toEqual([]);
    }, 120_000);

    it("is seeded once against a base that does not list the rule, then a new row is refused", () => {
      const row = { rule: RULE, key: `src/lib/x.ts::quill vs h (includes argument) [${INCLUDES}]`, reason: "a standing test recorded in a fixture ledger" };
      const growth = (baseRules: string[]) => {
        const f = floorFixture.makeFloorRepo({
          base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: [] } },
          head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: [row] } },
        });
        try {
          return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
        } finally {
          f.cleanup();
        }
      };
      expect(growth([...gate.KNOWN_RULES].filter((r) => r !== RULE)).ok).toBe(true);
      expect(growth([...gate.KNOWN_RULES]).growth).toEqual([`new entry: ${RULE}::${row.key}`]);
    });
  });
});

const withDeclaredTree = <T,>(packages: string[], files: Record<string, string>, read: (root: string) => T): T => {
  const root = mkdtempSync(path.join(tmpdir(), "border-declared-names-"));
  const put = (f: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), text);
  };
  try {
    spawnSync("git", ["init", "-q"], { cwd: root });
    const lock = JSON.stringify({ packages: packages.map((packageName) => ({ packageName })) });
    put("cinatra-required-extensions.lock.json", lock);
    put("cinatra-dev-extensions.lock.json", lock);
    put("src/app/page.tsx", "export default function P() { return null; }\n");
    put("packages/agents/src/synthetic-kind-table.ts",
      'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = { "list-picker": { renderer: "x" } };\n');
    for (const [f, text] of Object.entries(files)) put(f, text);
    return read(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("core/extension border — vendor-connection-key-name-in-core", () => {
  const RULE = "vendor-connection-key-name-in-core";
  const PROVIDER = "vendor-provider-name-in-core";
  const INCLUDES = "vendor-short-name-includes-in-core";
  const PACKAGES = ["@example-org/nib-connector", "@example-org/leaf-artifact"];
  type Names = Map<string, { packages: string[]; host: string }>;
  const keysGate = gate as unknown as {
    deriveConnectionKeyShortNames: (root: string, pinned: string[], known: Names, workspace: Set<string>) => Names;
    scanRepository: (input: Record<string, unknown>) => { violations: Finding[] };
  };
  const names = (...keys: string[]): Names => new Map(keys.map((key) => [key, { packages: [PACKAGES[0]], host: "fixture" }]));

  const manifest = (connectionKeys: string[]) => JSON.stringify({ cinatra: { kind: "connector", connectionKeys } });
  const connector = "extensions/example-org/nib-connector/package.json";
  const artifact = "extensions/example-org/leaf-artifact/package.json";

  it("omits whole workspace prefixes, artifacts and unpinned declarations", () => {
    const files = {
      [connector]: manifest(["relay", "relayServer", "relayed", "a2aClient", "a2able", "inkPad", "quill",
        "quillLogin", "skyBlue", "sky-blue-sync", "sable", "brisk_cloud", "plume"]),
      [artifact]: JSON.stringify({ cinatra: { kind: "artifact", connectionKeys: ["leaf"] } }),
      "extensions/example-org/loose/package.json": manifest(["loose"]),
    };
    withDeclaredTree(PACKAGES, files, (root) => {
      const workspace = new Set(["@x/relay", "@x/a2a", "@x/ink-pad-connection"]);
      const known = names("quill", "sky-blue", "sable", "briskCloud");
      const derived = keysGate.deriveConnectionKeyShortNames(root, PACKAGES, known, workspace);
      expect([...derived.keys()].sort()).toEqual([
        "a2able", "brisk_cloud", "inkPad", "plume", "quill", "quillLogin", "relayed", "sable", "sky-blue-sync", "skyBlue",
      ]);
      expect(derived.get("plume")).toEqual({ packages: [PACKAGES[0]], host: "the connection key it declares" });
      writeFileSync(path.join(root, connector), "{");
      expect(() => keysGate.deriveConnectionKeyShortNames(root, PACKAGES, known, workspace)).toThrow(/nib-connector/);
    });
  });

  const scan = (files: Record<string, string>, providers = names(), vendors = names(), keys = ["quill"]) =>
    withDeclaredTree(PACKAGES, { ...files, [connector]: manifest(keys), [artifact]: "{}" }, (root) => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const known = new Map([...vendors, ...providers]);
      return keysGate.scanRepository({
        repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [],
        declaredTypeIds: new Map(), singleFamilyKinds: new Map(),
        vendorShortNames: vendors, providerShortNames: providers,
        connectionKeyShortNames: keysGate.deriveConnectionKeyShortNames(root, PACKAGES, known, new Set()),
      }).violations.filter((f) =>
        f.rule === RULE || f.rule === PROVIDER || f.rule.startsWith("vendor-short-name-") || f.rule.includes("-imports-vendor-"));
    });

  const code = (text: string) => ({ "src/lib/mark.ts": text });
  const moduleFiles = (key: string) => ({ [`src/lib/${key}-sync.ts`]: "export const value = 1;" });
  const readings: [string, string, (key: string) => Record<string, string>][] = [
    ["identity", "vendor-short-name-decision-in-core", (k) => code(`const a = provider === "${k}";`)],
    ["screen", "vendor-short-name-decision-in-core-screen", (k) => ({ "src/app/view.tsx": `const a = selected === "${k}";` })],
    ["code", "vendor-short-name-decision-in-core-code", (k) => code(`const a = stored === "${k}";`)],
    ["tag", "vendor-short-name-decision-in-core-code", (k) => code(`const a = providerKind === "${k}";`)],
    ["lookup", "vendor-short-name-lookup-in-core", (k) => code(`const a = ["${k}"].includes(stored);`)],
    ["includes", INCLUDES, (k) => code(`const a = h.includes("${k}");`)],
    ["call", "vendor-short-name-call-in-core", (k) => code(`const a = enabled.has("${k}");`)],
    ["object key", "vendor-short-name-key-in-core", (k) => code(`const A: Record<string, number> = { ${k}: 1 };`)],
    ["type", "vendor-short-name-type-in-core", (k) => code(`type A = Ctx["${k}"];`)],
    ["file", "vendor-short-name-in-core-name", moduleFiles],
    ["folder", "vendor-short-name-in-core-name", (k) => ({ [`src/lib/${k}/index.ts`]: "export {};" })],
    ["route", "vendor-short-name-in-core-name", (k) => ({ [`src/app/${k}/page.tsx`]: "export default function P() { return null; }" })],
    ["page import", "core-page-imports-vendor-named-module", (k) => ({
      ...moduleFiles(k), "src/app/page.tsx": `import "../lib/${k}-sync";`,
    })],
    ["page package import", "core-page-imports-vendor-named-package-export", (k) => ({
      "packages/x/package.json": JSON.stringify({ name: "@example-org/x", exports: { ".": `./src/${k}-sync.ts` } }),
      [`packages/x/src/${k}-sync.ts`]: "export const value = 1;",
      "src/app/page.tsx": 'import "@example-org/x";',
    })],
    ["app file import", "core-app-file-imports-vendor-named-module", (k) => ({
      ...moduleFiles(k), "src/app/panel.tsx": `import "../lib/${k}-sync";`,
    })],
    ["table", "vendor-short-name-in-core-table", (k) => code(`import { pgTable } from "drizzle-orm/pg-core"; export const t = pgTable("${k}_rows", {});`)],
    ["job", "vendor-short-name-in-core-job", (k) => ({
      "src/lib/background-jobs-names.ts": `export const BACKGROUND_JOB_NAMES = { RUN: "${k}-sync" } as const;`,
    })],
    ["export", "vendor-short-name-in-core-export", (k) => code(`export const ${k}Parts = () => [];`)],
  ];

  it.each(readings)("refuses a connection key and accepts a neutral name in a %s", (_, reading, files) => {
    const hits = scan(files("quill")).filter((f) => f.rule === RULE && f.detail.endsWith(`[${reading}]`));
    expect(hits).toHaveLength(1);
    expect(hits[0].detail).toContain("quill");
    expect(scan(files("local"))).toEqual([]);
  });

  it("reports a connection key in a property read by computed key", () => {
    expect(scan(code('const registry = { senders: { "quill": 1 } }; registry.senders[id];'))).toMatchObject([
      { rule: RULE, detail: "quill vs registry.senders (object key) [vendor-short-name-key-in-core]" },
    ]);
  });

  it("reports only the key in a mixed identity union and ignores an open vocabulary", () => {
    for (const [providers, vendors] of [[names("plume"), names()], [names(), names("plume")]]) {
      const read = (extra: string) => scan(code(`type ConnectorKey = "quill" | "plume"${extra};`), providers, vendors);
      expect(read("")).toMatchObject([{ rule: RULE, detail: expect.stringMatching(/^quill vs ConnectorKey /) }]);
      expect(read(' | "unknown"')).toEqual([]);
    }
  });

  it.each(["host", "provider"])("keeps the existing %s findings for shared places", (source) => {
    const vendors = source === "host" ? names("plume") : names();
    const providers = source === "provider" ? names("plume") : names();
    const files = {
      "src/lib/plume-quill.ts": "export const PlumeQuill = 1;",
      "src/app/page.tsx": 'import "../lib/plume-quill";',
    };
    const existing = scan(files, providers, vendors, []);
    expect(existing).toHaveLength(3);
    expect(scan(files, providers, vendors)).toEqual(existing);

    // The existing import can also come from a parent folder of the key-named module.
    const nested = scan({
      "src/lib/plume/quill.ts": "export {};",
      "src/app/page.tsx": 'import "../lib/plume/quill";',
    }, providers, vendors);
    expect(nested.filter((f) => f.file === "src/app/page.tsx").map((f) => f.rule))
      .toEqual([source === "host" ? "core-page-imports-vendor-named-module" : PROVIDER]);
  });

  it("adds a connector tag comparison and keeps existing host findings", () => {
    const read = (value: string) => scan(code(value), names(), names("quill"));
    expect(read('row.connectorKind === "quill"')).toMatchObject([{ rule: RULE }]);
    expect(read('row /* source */.connectorKind === "quill"')).toMatchObject([{ rule: RULE }]);
    expect(read('source.type === "quill"')).toEqual([]);
    expect(read('source /* connector metadata */.type === "quill"')).toEqual([]);
    expect(read('row.source /* connection metadata */.type === "quill"')).toEqual([]);
    expect(read('slug === "quill"')).toMatchObject([{ rule: "vendor-short-name-decision-in-core" }]);
  });

  it.each([
    'switch (connection.kind) { case "quill": break; }',
    '["quill"].includes(connector.type)',
    'activeConnectionKind.includes("quill")',
    'new Set(["quill"]).has(connectorKind)',
    'connection.kind.indexOf("quill")',
    '["quill"].some(connectorKind)',
    'const table = { quill: 1 }; table[connection.kind]',
  ])("reads a host key only at a connector or connection tag in %s", (text) => {
    const read = (value: string) => scan(code(value), names(), names("quill"));
    expect(read(text)).toMatchObject([{ rule: RULE }]);
    expect(read(text.replace(/connector|connection/i, "source"))).toEqual([]);
  });

  it.each(["host", "provider"])("reads a longer key literally and keeps the %s name findings", (source) => {
    const vendors = source === "host" ? names("quill") : names();
    const providers = source === "provider" ? names("quill") : names();
    const read = (files: Record<string, string>) => scan(files, providers, vendors, ["quillLogin"]);
    expect(read(code('slug === "quillLogin"'))).toMatchObject([{ rule: RULE }]);
    expect(read(code('slug === "heron"'))).toEqual([]);
    const table = (member: string) => read(code(`const quillLogin = 1; const labels: Record<string, unknown> = { ${member} };`));
    expect(table("quillLogin: 1")).toEqual([]);
    expect(table("quillLogin")).toEqual([]);
    expect(table("quillLogin() { return 1; }")).toEqual([]);
    expect(table("get quillLogin() { return 1; }")).toEqual([]);
    expect(table('"quillLogin": 1')).toMatchObject([{ rule: RULE }]);
    expect(table('["quillLogin"]: 1')).toMatchObject([{ rule: RULE }]);
    const files = { "src/lib/quillLogin.ts": "export const quillLoginClient = 1;" };
    const existing = scan(files, providers, vendors, []);
    expect(existing).toHaveLength(2);
    expect(read(files)).toEqual(existing);
  });

  it("leaves a provider key with the provider reading while reading a host key", () => {
    const files = code('row.connectorKind === "quill" || row.connectorKind === "plume"');
    const read = (keys: string[]) => scan(files, names("plume"), names("quill", "plume"), keys);
    expect(read(["quill", "plume"])).toMatchObject([{ rule: PROVIDER }, { rule: RULE }]);
    expect(read(["plume"])).toEqual(read([]));
  });

  const EXPORT = "vendor-short-name-in-core-export";
  it("lists all remaining keys on one finding", () => {
    expect(scan(code("export const QuillPlume = 1;"), names(), names(), ["quill", "plume"])).toMatchObject([
      { rule: RULE, detail: `export QuillPlume carries plume, quill [${EXPORT}]` },
    ]);
  });

  it("records each word place once across all three groups in the real ledger", () => {
    const stackRules = new Set([
      "vendor-name-in-stack-file", "vendor-name-in-docker-and-config-file", "vendor-name-in-docker-lock-file",
    ]);
    const readings = new Set([
      "vendor-short-name-in-core-name", "vendor-short-name-in-core-table", "vendor-short-name-in-core-job", EXPORT,
      "core-page-imports-vendor-named-module", "core-page-imports-vendor-named-package-export",
      "core-app-file-imports-vendor-named-module",
      "vendor-name-in-sdk-member", "vendor-name-in-host-service-id",
      "vendor-name-in-package-folder", "vendor-named-module-import", "vendor-name-in-module-constant",
      ...stackRules,
    ]);
    const places = new Set<string>();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    for (const { rule, key } of doc.entries as { rule: string; key: string }[]) {
      const declared = rule === RULE || rule === PROVIDER;
      const reading = declared ? key.match(/ \[([^\]]+)\]$/)?.[1] : rule;
      if (!reading || !readings.has(reading)) continue;
      const detail = key.replace(/ \[[^\]]+\]$/, "");
      const occurrence = detail.match(/ \(occurrence \d+\)$/)?.[0] ?? "";
      const isImport = reading.includes("-imports-") || reading === "vendor-named-module-import";
      const subject = isImport ? detail.split(/ \((?:file|folder|route|package folder) /)[0] : detail.split(" carries ")[0];
      // Separate strings in one stack entry can name different systems.
      const place = stackRules.has(reading) ? `${reading}::${detail}` : `${reading}::${subject}${occurrence}`;
      expect(places.has(place), place).toBe(false);
      places.add(place);
    }
  });

  it("matches the real tree exactly and records a removing issue for each entry", () => {
    const found = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH })
      .findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
    const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    const entries = doc.entries.filter((x: { rule: string }) => x.rule === RULE) as { key: string; reason: string }[];
    expect(entries.map((x) => x.key).sort()).toEqual(found);
    for (const entry of entries) expect(entry.reason).toMatch(/cinatra#\d+ removes it\.$/);
  }, 120_000);

  it("is seeded once against a base that does not list the rule, then a new row is refused", () => {
    const row = { rule: RULE, key: `src/lib/x.ts::quill vs h (includes argument) [${INCLUDES}]`, reason: "a standing test recorded in a fixture ledger" };
    const growth = (baseRules: string[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: [] } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: [row] } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };
    expect(growth([...gate.KNOWN_RULES].filter((r) => r !== RULE)).ok).toBe(true);
    expect(growth([...gate.KNOWN_RULES]).growth).toEqual([`new entry: ${RULE}::${row.key}`]);
  });
});

describe("core/extension border — settings-id-key-in-core", () => {
  const packages = ["@example-org/nib-connector", "@example-org/quill-ink-connector", "@example-org/leaf-artifact",
    "@example-org/lamp-post-connector", "@example-org/wren-connectors", "@example-org/moss-pad-connector",
    "@example-org/fern-box-connector"];
  const names = new Map(["relay_vault", "quill_ink"].map((id, i) => [id, { packages: [packages[i]] }]));
  const scan = (code: string, file = "src/table.ts", derive = false) =>
    withDeclaredTree(packages, {
      [file]: code,
      "tsconfig.json": JSON.stringify({ compilerOptions: {
        strict: true, skipLibCheck: true, lib: ["esnext"], module: "esnext", moduleResolution: "bundler", types: [],
      } }),
      "extensions/example-org/nib-connector/package.json": JSON.stringify({
        name: packages[0], cinatra: { secretSettingsFields: Object.fromEntries(
          ["relay_vault", "token", "_default", "-x", "a_", "__"].map((id) => [id, ["token"]])) },
      }),
      "extensions/example-org/quill-ink-connector/package.json": JSON.stringify({ name: packages[1] }),
      "extensions/example-org/quill-ink-connector/src/index.ts": 'export const API = "https://api.quill-works.dev/v1";',
      "extensions/example-org/lamp-post-connector/package.json": JSON.stringify({ name: packages[3] }),
      // One word, with its outside host; the plural suffix gives it no vendor name.
      "extensions/example-org/wren-connectors/package.json": JSON.stringify({ name: packages[4] }),
      "extensions/example-org/wren-connectors/src/index.ts": 'export const API = "https://api.wren-works.dev/v1";',
      "extensions/example-org/moss-pad-connector/package.json": JSON.stringify({ name: packages[5] }),
      "extensions/example-org/moss-pad-connector/src/index.ts": "export const item = (id: string) => `https://api.moss-works.dev/items/${id}`;",
      "extensions/example-org/fern-box-connector/package.json": JSON.stringify({ name: packages[6] }),
      "extensions/example-org/fern-box-connector/src/index.ts": "export const item = (path: string) => `https://api.fern-works.dev${path}`;",
      "extensions/example-org/leaf-artifact/package.json": JSON.stringify({
        name: packages[2], cinatra: { artifact: { objectTypes: [{ type: `${packages[2]}:note` }] } },
      }),
      "packages/sdk-extensions/src/host-context.ts": 'export const HOST_PORT_NAMES = ["settings"] as const;',
      "packages/sdk-extensions/src/host-connector-services-contract.ts": "export interface HostNotesService {}",
      "packages/sdk-extensions/src/register.ts": "export interface ExtensionServerEntry { register(ctx: { logger: { info(): void } }): void }",
    }, (repoRoot) => {
      const baselinePath = path.join(repoRoot, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: [] }));
      const input = {
        repoRoot, baselinePath, coreToolRegistrations: [], singleFamilyKinds: new Map(), fieldNameRule: false,
        ...(derive ? {} : { ports: false, declaredTypeIds: new Map(), vendorShortNames: new Map(), settingsIdShortNames: names }),
      };
      return gate.scanRepository(input).violations.filter((f) => f.rule === "settings-id-key-in-core").map((f) => f.detail);
    });

  const value = "{ relay_vault: true }";
  const detail = "relay_vault vs flags (object key)";
  it.each([
    ["variable", `const flags = ${value};`],
    ["class property", `class Sheet { flags = ${value}; }`],
    ["variable of an interface type", `interface Flags { [key: string]: boolean } const flags: Flags = ${value};`],
    ["variable with a type in parentheses", `const flags: (Record<string, boolean>) = ${value};`],
    ["quoted key", `const flags = { "relay_vault": true };`],
    ["shorthand key", `const relay_vault = true; const flags = { relay_vault };`],
  ])("reads the own key of a %s", (_, code) => {
    // red-first-expect: relay_vault vs flags (object key)
    expect(scan(code)).toEqual([detail]);
  });

  it.each([
    ["nested object", `const flags = { local: ${value} };`],
    ["spread object", `const flags = { ...${value} };`],
    ["computed name", `const flags = { ["relay_vault"]: true };`],
    ["literal with as const", `const flags = ${value} as const;`],
    ["literal with satisfies", `const flags = ${value} satisfies object;`],
    ["literal in parentheses", `const flags = (${value});`],
    ["literal in a call", `const flags = Object.freeze(${value});`],
    ["literal as an argument", `register(${value});`],
    ["literal assigned later", `let flags; flags = ${value};`],
    ["literal in an array", `const flags = [${value}];`],
  ])("skips a %s", (_, code) => {
    expect(scan(code)).toEqual([]);
  });

  it("skips JavaScript", () => {
    expect(scan(`const flags = ${value};`, "src/table.js")).toEqual([]);
  });

  it.each(["_default", "-x", "a_", "__"])("skips the declared key %s, whose sign joins no words", (id) => {
    expect(scan(`const flags = { ${JSON.stringify(id)}: true };`, "src/table.ts", true)).toEqual([]);
  });

  it("derives ids of several words: a declared key, and a connector name that carries its outside host", () => {
    const code = "const flags = { relay_vault: true, quill_ink: true, token: true, nib: true, lamp_post: true, wren: true, moss_pad: true, fern_box: true };";
    // moss_pad comes from a template whose fixed start holds the host; fern_box has no slash after it.
    expect(scan(code, "src/table.ts", true)).toEqual([detail, "quill_ink vs flags (object key)", "moss_pad vs flags (object key)"]);
  });
});

function inspectVendorPositions(
  files: Record<string, string>, entries: { rule: string; key: string }[] = [], packages = ["@example-org/nib-connector"],
  links: Record<string, string> = {},
) {
  const names = (...keys: string[]) => new Map(keys.map((key) => [key, { packages, host: "fixture" }]));
  return withDeclaredTree(packages, files, (root) => {
    for (const [link, target] of Object.entries(links)) {
      mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
      symlinkSync(path.join(root, target), path.join(root, link), "dir");
    }
    const baselinePath = path.join(root, "ledger.json");
    writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries }));
    const input = {
      repoRoot: root, baselinePath, ports: false, coreToolRegistrations: [],
      declaredTypeIds: new Map(), singleFamilyKinds: new Map(),
      vendorShortNames: names("quill"), providerShortNames: names("quillLogin", "sable"), connectionKeyShortNames: names("brisk"),
    };
    return gate.scanRepository(input);
  });
}

describe("core/extension border — more vendor name positions", () => {
  const MEMBER = "vendor-name-in-sdk-member";
  const HOST = "vendor-name-in-host-service-id";
  const FOLDER = "vendor-name-in-package-folder";
  const IMPORT = "vendor-named-module-import";
  const CONSTANT = "vendor-name-in-module-constant";
  const FUNCTION = "vendor-name-in-local-function";
  const VALUE = "vendor-name-in-permitted-value";
  const ARGUMENT = "vendor-name-in-call-argument";
  const rules = [MEMBER, HOST, FOLDER, IMPORT, CONSTANT, FUNCTION, VALUE, ARGUMENT];
  const inspect = inspectVendorPositions;
  const scan = (rule: string, files: Record<string, string>) =>
    inspect(files).violations.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort();

  beforeEach(() => {
    for (const rule of rules) expect(gate.KNOWN_RULES.has(rule), rule).toBe(true);
  });

  it("counts a nested SDK member once per declaration and reads only member names", () => {
    const file = "packages/sdk-sample/src/types.ts";
    const text = [
      "interface Port { data: { quillId: string }; other: { quillId: number }; sendSable(): void }",
      'type Options = { "brisk-id": string; local: boolean };',
      "class Client { quillId = 1; sendSable() {} get briskId() { return 1 } set briskId(v: number) {} }",
      "enum Mode { QuillSableBrisk, Local }",
    ].join("\n");
    expect(scan(MEMBER, { [file]: text })).toEqual([
      "Port.quillId carries quill", "Port.sendSable carries sable", "Options.brisk-id carries brisk",
      "Client.quillId carries quill", "Client.sendSable carries sable", "Client.briskId carries brisk",
      "Mode.QuillSableBrisk carries brisk",
    ].map((detail) => `${file}::member ${detail}`).sort());
    expect(scan(MEMBER, { [file]: 'interface Quill { local: "quill" } class View { value = { quill() {} } }', "packages/sample/src/types.ts": text })).toEqual([]);
  });

  const memberFile = "packages/sdk-sample/src/types.ts";
  const memberFiles = { [memberFile]: "interface Port { quillLoginId: string }" };

  it("chooses the longer of two names once for an SDK member", () => {
    expect(scan(MEMBER, memberFiles)).toEqual([`${memberFile}::member Port.quillLoginId carries quillLogin`]);
  });

  it("keeps a recorded shorter member name when a longer provider name is declared", () => {
    const key = `${memberFile}::member Port.quillLoginId carries quill`;
    const result = inspect(memberFiles, [{ rule: MEMBER, key }]);
    expect(result.violations).toEqual([]);
    expect(result.stale).toEqual([]);
  });

  it("attributes SDK signature members to the top-level function or constant", () => {
    const file = "packages/sdk-sample/src/functions.ts";
    const text = [
      "export function connect<T extends { briskId: string }>(opts: T & { quillConfig?: string }): { sableId: T } { throw 0 }",
      "declare const options: { quillId: string };",
      "const open = (opts: { sableConfig: string }) => opts;",
      "const close = function done(): { briskId: number } { return { briskId: 1 } };",
    ].join("\n");
    expect(scan(MEMBER, { [file]: text })).toEqual([
      "connect.briskId carries brisk", "connect.quillConfig carries quill", "connect.sableId carries sable",
      "options.quillId carries quill", "open.sableConfig carries sable", "close.briskId carries brisk",
    ].map((detail) => `${file}::member ${detail}`).sort());
  });

  const local = "type Local = { quillId: string };";
  const memberCases: [string, string[]][] = [
    ['interface Port { ["quill-id"]: string }', ["Port.quill-id"]],
    ['type T = { "quill-id": string }', ["T.quill-id"]],
    ["class C { quillId = 1; quillRun() {} }", ["C.quillId", "C.quillRun"]],
    ["enum E { Quill }", ["E.Quill"]],
    ["function run(p: { quillId: number }) {}", ["run.quillId"]],
    ["export default class { quillId = 1 }", ["default.quillId"]],
    ["export default function(): { quillId: number } { throw 0 }", ["default.quillId"]],
    ["const C = class Inner { quillId = 1 }", ["C.quillId"]],
    ["let a: { quillA: string }, b = (p: { quillB: string }) => p", ["a.quillA", "b.quillB"]],
    ["var f = function(): { quillId: number } { throw 0 }", ["f.quillId"]],
    ["export default (((p: { quillId: string }) => p) as F) satisfies F", ["default.quillId"]],
    ["const run = ((x) => x) as (x: { quillId: string }) => unknown", ["run.quillId"]],
    ["const run = function(x: { quillId: string }) {}!", ["run.quillId"]],
    ["const run = ((x: { quillId: string }) => x)", ["run.quillId"]],
    ["class C { x = {} as { quillId: string } }", ["C.quillId"]],
    ["export default {} as { quillId: string }", ["default.quillId"]],
    ["const x = ((<{ quillA: A }>value) as { quillB: B })! satisfies { quillC: C }",
      ["x.quillA", "x.quillB", "x.quillC"]],
    ["namespace A.B { export interface T { quillId: string } }", ["A.B.T.quillId"]],
    ["module A { class C { quillId = 1 } }", ["A.C.quillId"]],
    ['declare module "lib" { type T = { quillId: string } }', ["lib.T.quillId"]],
    ["declare global { interface T { quillId: string } }", ["global.T.quillId"]],
    ["interface T { quillRun<U extends { quillA: string }>(x: { quillB: U }): { quillC: U } }",
      ["T.quillRun", "T.quillA", "T.quillB", "T.quillC"]],
    ["class C { get quillA(): { quillB: number } { throw 0 } }", ["C.quillA", "C.quillB"]],
    ["class C { set quillA(x: { quillB: number }) {} }", ["C.quillA", "C.quillB"]],
    ["class C { constructor(public quillA: A, private quillB: B, protected quillC: C) {} }",
      ["C.quillA", "C.quillB", "C.quillC"]],
    ["class C extends B { constructor(readonly quillA: A, override quillB: B, quillC: { quillD: D }) { super() } }",
      ["C.quillA", "C.quillB", "C.quillD"]],
    ["interface T { (x: { quillId: string }): void }", ["T.quillId"]],
    ["interface T { new(): { quillId: string } }", ["T.quillId"]],
    ["interface T { [quillKey: string]: { quillId: string } }", ["T.quillId"]],
    ["class C { f = (x: { quillId: string }) => x }", ["C.quillId"]],
    ["class C extends B<{ quillA: A }> implements I<{ quillB: B }> {}", ["C.quillA", "C.quillB"]],
    ["type T = Box<(() => { quillId: string } | null)[]>", ["T.quillId"]],
    ["type T<U> = U extends A ? { [K in 'quillKey']: { quillId: U } } : never", ["T.quillId"]],
    [`class C { static { ${local} } }`, []],
    [`function run() { ${local} }`, []],
    [`const run = function() { ${local} }`, []],
    [`const start = () => { ${local} }`, []],
    ["const start = () => make<{ quillId: string }>", []],
    [`class Client { send() { ${local} } }`, []],
    [`class C { constructor() { ${local} } }`, []],
    [`class C { get value() { ${local} return 1 } }`, []],
    [`class C { set value(x: number) { ${local} } }`, []],
    ["function run(x = {} as { quillId: string }) {}", []],
    ["enum E { Local = make<{ quillId: string }>() }", []],
    ["class C { ; #quillId = 1; 42 = 2; [quillKey] = 3 }", []],
    ["const { x }: { quillId: string } = obj", []],
    ["const x = { quillId: 1 }", []],
    ['import { quillId } from "lib"', []],
    ['export { quillId } from "lib"', []],
  ];
  it.each(memberCases)("reads SDK members in %s", (source, expected) => {
    expect(scan(MEMBER, { [memberFile]: source })).toEqual(
      expected.map((name) => `${memberFile}::member ${name} carries quill`).sort(),
    );
    const neutral = source.replaceAll("quill", "local").replaceAll("Quill", "Local");
    expect(scan(MEMBER, { [memberFile]: neutral })).toEqual([]);
  });

  it("keeps an owner and its member apart, in both orders", () => {
    const nested = "namespace Events { export interface Quill { ready: boolean } }";
    const dotted = 'interface Events { "Quill.ready": boolean }';
    const both = ["namespace Events { export interface Port { quill: boolean } }", 'interface Events { "Port.quill": boolean }'];
    for (const source of [`${nested}\n${dotted}`, `${dotted}\n${nested}`]) {
      expect(scan(MEMBER, { [memberFile]: source })).toEqual([`${memberFile}::member Events."Quill.ready" carries quill`]);
    }
    for (const source of [both.join("\n"), [...both].reverse().join("\n")]) {
      expect(scan(MEMBER, { [memberFile]: source })).toEqual([
        `${memberFile}::member Events."Port.quill" carries quill`, `${memberFile}::member Events.Port.quill carries quill`,
      ]);
    }
  });

  it.each([
    "{} as { quillId: string }",
    "value satisfies { quillId: string }",
    "<{ quillId: string }>value",
    "({} as { quillId: string })!",
    "(value satisfies { quillId: string })!",
    "(<{ quillId: string }>value)!",
  ])("reads the written SDK type in %s", (value) => {
    expect(scan(MEMBER, { [memberFile]: `const x = ${value}` })).toEqual([`${memberFile}::member x.quillId carries quill`]);
    expect(scan(MEMBER, { [memberFile]: `const x = ${value.replace("quillId", "localId")}` })).toEqual([]);
  });

  it("reads a whole host service id once outside the SDK", () => {
    const file = "src/lib/services.ts";
    expect(scan(HOST, { [file]: 'const ids = ["@cinatra-ai/host:sable-sync", "@cinatra-ai/host:sable-sync"];' }))
      .toEqual([`${file}::host service id sable-sync carries sable`]);
    expect(scan(HOST, { [file]: 'const id = "@cinatra-ai/host:sable-sync/v1";' }))
      .toEqual([`${file}::host service id sable-sync/v1 carries sable`]);
    expect(scan(HOST, { [file]: "const id = `@cinatra-ai/host:sable-sync`;" })).toEqual([`${file}::host service id sable-sync carries sable`]);
    expect(scan(HOST, { [file]: 'const id = "@cinatra-ai/host:brisk-sync";' })).toEqual([`${file}::host service id brisk-sync carries brisk`]);
    expect(scan(HOST, { [file]: "const id = `@cinatra-ai/host:local`;" })).toEqual([]);
    expect(scan(HOST, { [file]: 'const ids = ["@cinatra-ai/host:local", "use @cinatra-ai/host:sable", "@cinatra-ai/host:sable here"];' })).toEqual([]);
  });

  it("reads direct package folders even without a source tree", () => {
    expect(scan(FOLDER, { "packages/quill-sync/README.md": "" })).toEqual(["packages/quill-sync::package folder quill-sync carries quill"]);
    expect(scan(FOLDER, { "packages/brisk-sync/README.md": "" })).toEqual(["packages/brisk-sync::package folder brisk-sync carries brisk"]);
    expect(scan(FOLDER, { "packages/local/README.md": "" })).toEqual([]);
  });

  // cinatra#7326: an import is judged when the compiler resolves it to a file this rule reads.
  const config = (paths: Record<string, string[]> = {}) => ({
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext", moduleResolution: "bundler", allowJs: true, paths } }),
  });
  const run = "src/lib/run.ts";
  const imports = (files: Record<string, string>, links: Record<string, string> = {}, paths?: Record<string, string[]>) =>
    inspect({ ...config(paths), ...files }, [], undefined, links).violations
      .filter((f) => f.rule === IMPORT).map((f) => `${f.file}::${f.detail}`).sort();
  const modules = { "src/lib/quill-sync.ts": "export {}", "src/lib/local.ts": "export {}" };

  it.each([
    'import x from "./quill-sync"',
    'import type { X } from "./quill-sync"',
    'import "./quill-sync"',
    'import x = require("./quill-sync")',
    'export { x } from "./quill-sync"',
    'export type { X } from "./quill-sync"',
    'export * as x from "./quill-sync"',
    'import("./quill-sync")',
    'import(`./quill-sync`)',
    'type X = import("./quill-sync").X',
  ])("reads the import form %s", (source) => {
    expect(imports({ ...modules, [run]: source })).toEqual([`${run}::imports src/lib/quill-sync.ts (file quill-sync carries quill)`]);
    expect(imports({ ...modules, [run]: source.replace("./quill-sync", "./local") })).toEqual([]);
  });

  it.each([
    "./quill", "./quill/", "./quill/.", "./quill/index", "./quill/index.ts", "./quill/index.js", "../lib/quill", "../lib/quill/",
    ".././lib//quill", "@/lib/quill", "@/lib/quill/", "quill-alias",
  ])("lets the compiler resolve a folder written as %s", (address) => {
    const files = { "src/lib/quill/index.ts": "export {}", [run]: `import "${address}"` };
    expect(imports(files, {}, { "@/*": ["./src/*"], "quill-alias": ["./src/lib/quill/index.ts"] }))
      .toEqual([`${run}::imports src/lib/quill/index.ts (folder quill carries quill)`]);
  });

  const toolsIndex = "packages/sable-tools/src/index.ts";
  const tools = {
    "packages/sable-tools/package.json": JSON.stringify({ name: "@example-org/tools", exports: { ".": "./src/index.ts" } }),
    [toolsIndex]: "export {}",
  };
  const asImporter = (file: string) =>
    imports({ ...tools, [file]: 'import "@example-org/tools"' }, { "node_modules/@example-org/tools": "packages/sable-tools" });
  const asTarget = (file: string) => imports({ [file]: "export {}", [run]: `import "../${file.slice("src/".length)}"` });

  it.each([".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"])("reads a %s file as importer and as target", (extension) => {
    const file = `src/lib/quill${extension}`;
    expect(asImporter(file)).toEqual([`${file}::imports ${toolsIndex} (package folder sable-tools carries sable)`]);
    expect(asTarget(file)).toEqual([`${run}::imports ${file} (file quill carries quill)`]);
  });

  // The files this rule does not read, once per side.
  it.each([
    ...[
      "node_modules", ".git", ".next", ".turbo", "dist", "build", "coverage", "tests", "__tests__",
      "__stubs__", "__mocks__", "__fixtures__", "__snapshots__",
    ].map((folder) => `src/lib/${folder}/quill/run.ts`),
    "src/app/design-fixtures/quill/run.ts",
    "src/lib/generated/quill.ts", "src/lib/authz/__generated__/quill.ts", "src/lib/object-history/__generated__/quill.ts",
    "src/lib/quill.test.ts", "src/lib/quill.spec.ts", "src/lib/quill.fixture.ts", "src/lib/quill.stories.tsx",
    "src/lib/vitest.quill.ts", "src/lib/vite.config.quill.ts",
    "src/lib/quill.d.ts", "src/lib/quill.d.mts", "src/lib/quill.d.cts",
    "src/lib/quill.svg", "src/lib/quill.css", "src/lib/quill.json",
  ])("reads %s neither as importer nor as target", (file) => {
    expect(asImporter(file)).toEqual([]);
    expect(asTarget(file)).toEqual([]);
  });

  it.each<[string, Record<string, unknown> | undefined, boolean]>([
    ["a string", { ".": "./src/quill.ts" }, true],
    ["conditions", { ".": { import: "./src/quill.ts", default: "./src/local.ts" } }, true],
    ["nested conditions", { ".": { import: { default: "./src/quill.ts" } } }, true],
    ["a condition the compiler passes over", { ".": { browser: "./src/quill.ts", default: "./src/local.ts" } }, false],
    ["a types entry that is a declaration file", { ".": { types: "./src/quill.d.mts", default: "./src/local.ts" } }, false],
    ["a pattern", { "./*": "./src/*.ts" }, true],
    ["no exports", undefined, true],
  ])("follows a core package through %s", (_form, exports, found) => {
    const address = exports?.["./*"] ? "@example-org/local/quill" : "@example-org/local";
    const manifest = JSON.stringify({ name: "@example-org/local", exports, main: "./src/quill.ts" });
    const files = {
      "packages/local/package.json": manifest, "packages/local/src/quill.ts": "export {}", "packages/local/src/local.ts": "export {}",
      "packages/local/src/quill.d.mts": "export {}", [run]: `import "${address}"`,
    };
    expect(imports(files, { "node_modules/@example-org/local": "packages/local" }))
      .toEqual(found ? [`${run}::imports packages/local/src/quill.ts (file quill carries quill)`] : []);
  });

  it.each([
    ["src/lib/run.ts", 'import x from "@example-org/local"', "import"],
    ["src/lib/run.ts", 'import("@example-org/local")', "import"],
    ["src/lib/run.ts", 'import type X = require("@example-org/local")', "require"],
    ["src/lib/run.ts", 'require("@example-org/local")', "require"],
    ["src/lib/run.ts", 'require.resolve("@example-org/local")', "require"],
    ["src/lib/run.ts", 'import type { X } from "@example-org/local" with { "resolution-mode": "require" }', "require"],
    ["src/lib/run.cts", 'import x from "@example-org/local"', "require"],
    ["src/lib/run.mts", 'import x from "@example-org/local"', "import"],
  ])("takes the branch of a package the compiler takes in %s for %s", (file, source, branch) => {
    const other = branch === "import" ? "require" : "import";
    const found = (vendorBranch: string, localBranch: string) => imports({
      "packages/local/package.json": JSON.stringify({
        name: "@example-org/local", exports: { ".": { [vendorBranch]: "./src/quill.ts", [localBranch]: "./src/local.ts" } },
      }),
      "packages/local/src/quill.ts": "export {}", "packages/local/src/local.ts": "export {}", [file]: source,
    }, { "node_modules/@example-org/local": "packages/local" });
    expect(found(branch, other)).toEqual([`${file}::imports packages/local/src/quill.ts (file quill carries quill)`]);
    expect(found(other, branch)).toEqual([]);
  });

  // One entry per row of the border document's table: the texts, and what the rule makes of them.
  const LOADER_ROWS: Record<string, [texts: string[], result: string]> = {
    '`require("…")`': [
      ['require("./quill-sync")', "require(`./quill-sync`)", 'require("@/lib/quill-sync")', '(require as Loader)("./quill-sync" as const)', '(<Loader>require)!("./quill-sync")', '(require satisfies Loader)(("./quill-sync"))', 'const { a } = require("./quill-sync") as Quill'],
      "judged",
    ],
    '`module.require("…")`': [['module.require("./quill-sync")', '(module!).require("./quill-sync")', '(module.require as Loader)("./quill-sync")'], "judged"],
    '`require.resolve("…")`': [['require.resolve("./quill-sync")', '(require as Loader).resolve("./quill-sync")'], "judged"],
    '`module.require.resolve("…")`': [['module.require.resolve("./quill-sync")', '(module.require!).resolve("./quill-sync")'], "judged"],
    "One of these four in a file that declares `require` or `module`": [
      ['declare const require: Loader; require("./quill-sync")', 'declare function require(id: string): unknown; require.resolve("./quill-sync")', 'declare const module: Host; module.require("./quill-sync")', 'type module = Host; declare const module: module; module.require.resolve("./quill-sync")', 'const require = local; require("./quill-sync")', 'function run(module: Host) { module.require("./quill-sync") }'],
      "judged",
    ],
    "The name `createRequire` in any place of the code": [
      ['import { createRequire } from "node:module"; createRequire(import.meta.url)("./quill-sync")', 'import { createRequire as make } from "module"; make(base)("./local")', 'import * as mod from "node:module"; const load = mod.createRequire(base); load("./quill-sync")', 'import mod from "module"; type Load = Loader; const Load: Load = mod.createRequire(base); Load("./quill-sync")', 'const { createRequire } = module; createRequire(base)("./quill-sync")', "function createRequire() {}"],
      "refused",
    ],
    "`require` or `module` under another name": [['const load = require; load("./quill-sync")', 'const m = module; m.require("./quill-sync")'], "not read"],
    "`require` as a member of anything but `module`": [['host.require("./quill-sync")', 'this.require("./quill-sync")', 'globalThis.require("./quill-sync")', 'host.module.require("./quill-sync")'], "not read"],
    "A member in square brackets": [['module["require"]("./quill-sync")', 'require["resolve"]("./quill-sync")'], "not read"],
    "A computed address": [['const at = "./quill-sync"; require(at)', "require(`./quill-${at}`)", 'require("./quill" + "-sync")', "require()"], "not read"],
  };

  it("has one entry here for each row of the border document's loader table", () => {
    const doc = readFileSync(path.join(REPO_ROOT, "docs/internals/contracts/core-extension-border.md"), "utf8");
    const section = doc.split("### `vendor-named-module-import`")[1].split("\n### ")[0];
    const rows = section.split("\n").filter((line) => line.startsWith("| ")).slice(2).map((row) => row.split(" | "));
    expect(rows.map(([form, result]) => [form.slice(2), result.replace(" |", "")])).toEqual(
      Object.entries(LOADER_ROWS).map(([form, [, result]]) => [form, result]),
    );
  });

  it("reads no loader call in a file the walk skips", () => {
    const page = 'const page = require("../../../lib/quill-sync"); export default page';
    expect(imports({ ...modules, "src/app/build/_fixtures/page.tsx": page })).toEqual([]);
    expect(imports({ ...modules, "src/app/shop/_fixtures/page.tsx": page })).toHaveLength(1);
  });

  it.each(Object.entries(LOADER_ROWS))("loader call: %s", (_form, [texts, result]) => {
    const scanLoader = (text: string) => imports({ ...modules, [run]: text }, {}, { "@/*": ["./src/*"] });
    const expected = {
      judged: [`${run}::imports src/lib/quill-sync.ts (file quill-sync carries quill)`],
      refused: [`${run}::writes the name createRequire`],
      "not read": [],
    }[result];
    for (const text of texts) {
      expect(scanLoader(text), text).toEqual(expected);
      if (result === "judged") expect(scanLoader(text.replace("quill-sync", "local")), text).toEqual([]);
    }
  });

  it.each([
    'import "./quill-gone"', 'import "quill"', 'declare module "./quill-sync" {}', 'const at = "./quill-sync"; import(at)',
    'import(("./quill-sync"))',
    '// require("./quill-sync")',
    'const text = `require("./quill-sync")`',
  ])("does not read %s", (source) => {
    expect(imports({ ...modules, [run]: source })).toEqual([]);
  });

  it("records an app import beside the app rule that reports it", () => {
    const { findings } = inspect({ ...config(), ...modules, "src/app/page.tsx": 'import "../lib/quill-sync"' });
    expect(findings.filter((f) => f.detail.startsWith("imports ")).map((f) => f.rule).sort())
      .toEqual(["core-page-imports-vendor-named-module", IMPORT]);
  });

  it("keeps a recorded folder when the file now carries a provider name", () => {
    const files = { ...config(), [run]: 'import "./quill/sable"', "src/lib/quill/sable.ts": "export {}" };
    const key = `${run}::imports src/lib/quill/sable.ts (folder quill carries quill)`;
    const result = inspect(files, [{ rule: IMPORT, key }]);
    expect(result.stale).toEqual([]);
    expect(result.violations.filter((f) => f.rule === IMPORT)).toEqual([]);
    expect(imports(files)).toEqual([`${run}::imports src/lib/quill/sable.ts (file sable carries sable)`]);
  });

  it("counts a file once and leaves out names the importer carries", () => {
    expect(imports({
      ...modules,
      [run]: 'import "./quill-sync"; import("./quill-sync.ts")',
      "src/lib/quill-run.ts": 'import "./quill-sync"',
      "src/lib/sable-run.ts": 'import "./sable-brisk"',
      "src/lib/sable-brisk.ts": "export {}",
    })).toEqual([
      `${run}::imports src/lib/quill-sync.ts (file quill-sync carries quill)`,
      "src/lib/sable-run.ts::imports src/lib/sable-brisk.ts (file sable-brisk carries brisk)",
    ]);
  });

  const file = "src/lib/constants.ts";
  const constants = (text: string, path = file) => scan(CONSTANT, { [path]: text }).map((found) => found.slice(`${path}::`.length));
  const name = (constant: string, vendor = "quill") => `constant ${constant} carries ${vendor}`;
  const value = (constant: string, vendor = "quill") => `value of constant ${constant} carries ${vendor}`;

  // The scope table of cinatra#7326, one row per case.
  it.each<[string, string, string[]]>([
    ["a name", "const QUILL_KEY = 1", [name("QUILL_KEY")]],
    ["a neutral name", "const LOCAL_KEY = 1", []],
    ["a name with a type", "const QUILL_KEY: { sable?: string } = {}", [name("QUILL_KEY")]],
    ["a name in camel case", "const quillKey = 1", [name("quillKey")]],
    ["a name that only starts with a vendor", "const QUILLING_KEY = 1, quillterId = 2", []],
    ["an exported name", "export const QUILL_KEY = 1", [name("QUILL_KEY")]],
    ["a name exported in a list", "const QUILL_KEY = 1; export { QUILL_KEY }", [name("QUILL_KEY")]],
    ["two constants in one statement", "const QUILL_KEY = 1, SABLE_KEY = 2", [name("QUILL_KEY"), name("SABLE_KEY", "sable")]],
    ["a string", 'const KEY = "quill-api"', [value("KEY")]],
    ["a neutral string", 'const KEY = "local-api"', []],
    ["a string that only starts with a vendor", 'const KEY = "quilling", OTHER = "tranquill"', []],
    ["a template without a substitution", "const KEY = `quill`", [value("KEY")]],
    ["a string behind as const", 'const KEY = "quill" as const', [value("KEY")]],
    ["a string behind satisfies, brackets and !", 'const KEY = ("quill" satisfies string)!', [value("KEY")]],
    ["a bare host name", 'const KEY = "api.quill.example"', [value("KEY")]],
    ["a host service id", 'const KEY = "@cinatra-ai/host:quill"', [value("KEY")]],
    ["a package name", 'const KEY = "@example-org/quill"', [value("KEY")]],
    ["one vendor in name and value", 'const QUILL_KEY = "quill"', [name("QUILL_KEY"), value("QUILL_KEY")]],
    ["two vendors in name and value", 'const QUILL_KEY = "sable"', [name("QUILL_KEY"), value("QUILL_KEY", "sable")]],
    ["two vendors in one name", "const QUILL_BRISK_KEY = 1", [name("QUILL_BRISK_KEY", "brisk")]],
    ["a value with a space", 'const KEY = "use quill"', []],
    ["a web link with https", 'const KEY = "https://quill.example"', []],
    ["a web link with another scheme", 'const KEY = "wss://quill.example"', []],
    ["a web link without a scheme", 'const KEY = "//cdn.quill.example/x.js"', []],
    ["a template with a substitution", "const KEY = `quill-${other}`", []],
    ["a string in an object", 'const KEY = { key: "quill" }', []],
    ["a string in a list", 'const KEY = ["quill"]', []],
    ["an arrow function", "const quillRun = () => 1", []],
    ["a function expression", "const quillRun = (function () {})", []],
    ["let", 'let QUILL_KEY = "quill"', []],
    ["var", 'var QUILL_KEY = "quill"', []],
    ["using", "using QUILL_CLIENT = open()", []],
    ["await using", "await using QUILL_CLIENT = open()", []],
    ["declare const", "declare const quill: string", []],
    ["destructuring", "const { quill } = data", []],
    ["a constant in a function", 'function run() { const QUILL_KEY = "quill" }', []],
    ["a constant in a block", "{ const QUILL_KEY = 1 }", []],
  ])("reads %s as the table says", (_case, text, expected) => {
    expect(constants(text)).toEqual(expected);
  });

  it.each([
    ["src/lib/quill.ts", 1], ["src/quill/run.ts", 1], ["src/app/quill/run.ts", 1], ["packages/quill-tools/src/run.ts", 1],
    ["packages/sample/src/run.mjs", 1], ["src/lib/build/run.ts", 0], ["src/lib/run.test.ts", 0], ["src/lib/generated/run.ts", 0],
    ["src/lib/run.d.ts", 0], ["packages/sample/run.ts", 0], ["migrations/core/run.mjs", 0],
  ])("reads the constants of %s: %i", (path, count) => {
    expect(constants("const QUILL_KEY = 1", path)).toEqual(count ? [name("QUILL_KEY")] : []);
  });

  it("reports a constant also when another rule reports the same line", () => {
    const sdk = "packages/sdk-sample/src/types.ts";
    const found = inspect({ [sdk]: "const QUILL_CONFIG: { sable?: string } = {};", [file]: 'const KEY = "@cinatra-ai/host:quill"' });
    expect(found.violations.filter((f) => f.rule === CONSTANT || f.rule === MEMBER || f.rule === HOST).map((f) => [f.file, f.rule]).sort()).toEqual([
      [sdk, CONSTANT], [sdk, MEMBER], [file, HOST], [file, CONSTANT],
    ].sort());
  });

  it("keeps a recorded shorter constant match when a longer name is declared", () => {
    const files = { [file]: "const QUILL_LOGIN = 1" };
    expect(scan(CONSTANT, files)).toEqual([`${file}::constant QUILL_LOGIN carries quillLogin`]);
    const key = `${file}::constant QUILL_LOGIN carries quill`;
    expect(inspect(files, [{ rule: CONSTANT, key }]).violations.filter((f) => f.rule === CONSTANT)).toEqual([]);
  });

  const functions = (text: string, path = "src/lib/functions.tsx") =>
    scan(FUNCTION, { [path]: text }).map((found) => found.slice(`${path}::function `.length));

  // The faults cinatra#7326 was filed for, as core wrote them, with a made-up vendor.
  it.each([
    ["src/lib/indexing.ts", "readStoredQuillKey", 'function readStoredQuillKey(): string | null {\n  return readRow("provider")?.apiKey ?? null;\n}\nexport const readKey = () => readStoredQuillKey();'],
    ["src/lib/setup.ts", "readQuillUploadOptIn", "async function readQuillUploadOptIn(): Promise<boolean> {\n  return (await readConsent()).granted;\n}"],
    ["src/components/icons.tsx", "QuillIcon", 'function QuillIcon(props: { className?: string }) {\n  return <svg className={props.className} />;\n}'],
    ["src/app/settings/form.tsx", "pickQuill", "export function Form({ url }: { url: string }) {\n  function pickQuill() {\n    setUrl(url);\n  }\n  return <button onClick={pickQuill} />;\n}"],
    ["src/app/settings/panel.tsx", "connectQuill", "export function Panel() {\n  const connectQuill = useCallback(async () => {\n    await connect();\n  }, []);\n  return <button onClick={connectQuill} />;\n}"],
    ["packages/sample/src/run.ts", "readQuill", "export function run(deps: Deps) {\n  const readQuill = deps.read ?? (() => null);\n  return readQuill();\n}"],
  ])("refuses the function of %s: %s", (path, name, text) => {
    expect(functions(text, path)).toEqual([`${name} carries quill`]);
    expect(functions(text.replaceAll("Quill", "Local"), path)).toEqual([]);
  });

  // The table of the border document, row by row.
  it.each<[string, boolean, string[]]>([
    ["a declared function", true, [
      "function quillRun() {}", "async function quillRun() {}", "function* quillRun() {}", "function run() { function quillRun() {} }",
      "{ function quillRun() {} }", "function quillRun(a: string): void; function quillRun(a: unknown) {}",
    ]],
    ["a variable that holds a function", true, [
      "const quillRun = () => 1", "const quillRun = async () => 1", "const quillRun = function () {}", "let quillRun = () => 1", "var quillRun = () => 1",
      "function run() { const quillRun = () => 1 }", "const quillRun = ((() => 1) as Run)!", "const quillRun = (() => 1) satisfies Run",
    ]],
    ["a function inside useCallback", true, [
      "function View() { const quillRun = useCallback(() => 1, []) }", "function View() { const quillRun = React.useCallback(async () => 1, []) }",
      "function View() { const quillRun = useCallback<Run>(() => 1, []) }",
    ]],
    ["a function that stands in", true, [
      "function run(d) { const quillRun = d.run ?? (() => 1) }", "function run(d) { const quillRun = d.run || (() => 1) }",
      "function run(d) { const quillRun = d.on ? () => 1 : null }", "function run(d) { const quillRun = d.on ? d.run : () => 1 }",
    ]],
    ["a default export", true, ["export default function quillRun() {}"]],
    ["a function exported under another name", true, [
      "function quillRun() {} export { quillRun as run }", "function quillRun() {} export { quillRun as default }", "function quillRun() {} export default quillRun",
      "export function run() { function quillRun() {} }",
    ]],
    ["a function exported under its own name", false, [
      "export function quillRun() {}", "export const quillRun = () => 1", "function quillRun() {} export { quillRun }", "const quillRun = () => 1; export { quillRun }",
    ]],
    ["a variable that holds something else", false, [
      "const quillRun = 1", "const quillRuns = runs.filter((run) => run.on)", "function View() { const quillRuns = useMemo(() => [], []) }",
      "const quillRun = given && other", "const quillRun = run()", "let quillRun: Run",
      "const quillRun = cache.useCallback(() => 1, [])", "const quillRun = other.React.useCallback(() => 1, [])",
    ]],
    ["a method or property", false, [
      "const x = { quillRun() {} }", "const x = { quillRun: () => 1 }", "class C { quillRun() {} }", "class C { quillRun = () => 1 }",
    ]],
    ["a parameter or destructured default", false, ["function run(quillRun = () => 1) {}", "const { quillRun = () => 1 } = deps"]],
    ["a later assignment", false, ["let quillRun; quillRun = () => 1"]],
    ["a name that only starts with a vendor", false, ["function quillingRun() {}", "const tranquillRun = () => 1"]],
  ])("reads %s: %s", (_form, read, texts) => {
    for (const text of texts) {
      expect(functions(text), text).toEqual(read ? ["quillRun carries quill"] : []);
      expect(functions(text.replaceAll("quill", "local")), text).toEqual([]);
    }
  });

  it("names each function of a file once and still reads an inner one that shares an exported name", () => {
    expect(functions("function a() { const quillRun = () => 1 } function b() { const quillRun = () => 2 } function sableRun() {}"))
      .toEqual(["quillRun carries quill", "sableRun carries sable"]);
    expect(functions("export function quillRun() { const quillRun = () => 1 }")).toEqual(["quillRun carries quill"]);
  });

  it("leaves an exported function to the export rule", () => {
    const found = inspect({ [file]: "export const quillRun = () => 1; function quillStop() {}" }).violations;
    expect(found.filter((f) => f.rule === FUNCTION).map((f) => f.detail)).toEqual(["function quillStop carries quill"]);
    expect(found.filter((f) => f.rule === "vendor-short-name-in-core-export").map((f) => f.detail)).toEqual(["export quillRun carries quill"]);
  });

  it.each([
    ["src/lib/quill.ts", 1], ["src/app/run/page.tsx", 1], ["packages/sample/src/run.mjs", 1], ["src/lib/run.js", 1],
    ["src/lib/run.test.ts", 0], ["src/lib/generated/run.ts", 0], ["src/lib/run.d.ts", 0], ["packages/sample/run.ts", 0],
  ])("reads the functions of %s: %i", (path, count) => {
    expect(functions("function quillRun() {}", path)).toEqual(count ? ["quillRun carries quill"] : []);
  });

  const values = (text: string, path = file) => scan(VALUE, { [path]: text }).map((found) => found.slice(`${path}::`.length));

  // The faults cinatra#7326 was filed for, as core wrote them, with a made-up vendor.
  it.each([
    ["src/lib/contract.ts", "schema value quill", 'import { z } from "zod";\nexport const siteSchema = z.object({\n  client: z.literal("quill"),\n  sites: z.array(z.string()),\n}).strict();'],
    ["packages/sample/src/objects.ts", "schema value quill", 'import { z } from "zod";\nregister({\n  schema: z.object({ provider: z.enum(["quill", "default"]).optional() }),\n});'],
    ["packages/sample/src/policy.ts", "list PROVIDERS value quill", 'export const PROVIDERS = ["quill", "local"] as const;\nexport const policySchema = z.object({ provider: z.enum(PROVIDERS) });'],
    ["src/lib/token.ts", "list KINDS value quill", 'const KINDS: ReadonlySet<string> = new Set<Kind>([\n  "quill",\n]);'],
    ["src/lib/guard.ts", "list PUBLIC_PATHS value /api/quill/webhook", 'const PUBLIC_PATHS = [\n  "/api/health",\n  "/api/quill/webhook",\n];'],
  ])("refuses the permitted value of %s: %s", (path, label, text) => {
    expect(values(text, path)).toEqual([`${label} carries quill`]);
    expect(values(text.replaceAll("quill", "neutral"), path)).toEqual([]);
  });

  // The table of the border document, row by row.
  it.each<[string, string | null, string[]]>([
    ["z.literal", "schema", [
      'const s = z.literal("quill")', "const s = z.literal(`quill`)", 'const s = z.literal(["quill", "local"])', 'const s = z.literal("quill" as const)',
      'function run() { return z.object({ kind: z.literal(("quill")!) }) }',
    ]],
    ["z.enum", "schema", [
      'const s = z.enum(["quill"])', 'const s = z.enum(["local", "quill"] as const).optional()', 'const s = z.object({ kind: z.array(z.enum(["quill"])) })',
      'const s = z.enum(["quill"] satisfies Kind[])',
    ]],
    ["a default of a schema", "schema", ['const s = z.string().default("quill")', 'const s = z.enum(KINDS).optional().default("quill")']],
    ["enum beside a type", "schema", [
      'const s = { type: "string", enum: ["quill"] }', 'run({ kind: { "type": kind, "enum": ["local", "quill"] as const } })',
      'const s = { type: "object", properties: { default: { type: "string", enum: ["quill"] } } }',
    ]],
    ...["properties", "$defs"].map((key): [string, string, string[]] => [`enum directly under ${key}`, "schema", [
      `const s = { ${key}: { kind: { enum: ["quill"] } } }`, `const s = { ${key}: { examples: ({ enum: ["quill"] } as const) } }`,
    ]]),
    ["enum directly under items", "schema", ['const s = { items: { enum: ["quill"] } }', 'const s = { items: [[{ enum: ["quill"] }]] }']],
    ...["anyOf", "oneOf", "allOf"].map((key): [string, string, string[]] => [`enum directly under ${key}`, "schema", [
      `const s = { ${key}: [{ enum: ["local"] }, { enum: ["quill"] }] }`,
    ]]),
    ...["examples", "default", "const", "enum"].map((key): [string, null, string[]] => [`enum in the data under ${key}`, null, [
      `const s = { type: "object", ${key}: [{ enum: ["quill"] }] }`, `const s = { type: "object", ${key}: { type: "string", enum: ["quill"] } }`,
      `const s = { type: "object", ${key}: [{ properties: { kind: { enum: ["quill"] } } }] }`,
    ]]),
    ["enum in another object", null, ['const s = [{ enum: ["quill"] }]', 'run({ kind: { enum: ["quill"] } })', 'const s = { properties: { kind: { options: { enum: ["quill"] } } } }']],
    ["a schema in parentheses", "schema", ['const s = (z.string()).default("quill")']],
    ["a constant list", "list KINDS", [
      'const KINDS = ["quill"]', 'export const KINDS = ["local", "quill"] as const', 'const KINDS: Kind[] = ["quill"]', 'const KINDS = (["quill"] satisfies Kind[])!',
    ]],
    ["a constant list in a holder", "list KINDS", [
      'const KINDS = new Set(["quill"])', 'const KINDS = new Set<string>(["quill"] as const)', 'const KINDS = Object.freeze(["quill"])', 'const KINDS = Object.freeze(new Set(["quill"]))',
    ]],
    ["a list elsewhere", null, ['function run() { const KINDS = ["quill"] }', 'const KINDS = pick(["quill"])', 'const KINDS = ["quill"].map(run)', 'const KINDS = new Map(["quill"])']],
    ["another declaration", null, [
      'let KINDS = ["quill"]', 'var KINDS = ["quill"]', 'declare const KINDS: ["quill"]',
      'using KINDS = ["quill"]', 'await using KINDS = ["quill"]', 'const [KINDS] = ["quill"]',
    ]],
    ["an object or list inside a list", null, ['const KINDS = [{ id: "quill" }]', 'const KINDS = [["quill", 1]]']],
    ["a string that is not written out", null, ["const KINDS = [`quill-${other}`]", 'const KINDS = ["quill" + suffix]', 'const KINDS = [prefix + "quill"]', "const s = z.literal(QUILL)", "const s = z.enum(quillKinds)"]],
    ["a text or a web link", null, ['const KINDS = ["use quill"]', 'const KINDS = ["https://quill.example"]', 'const s = z.string().default("use quill")']],
    ["another text of a schema", null, ['const s = z.string().describe("quill")', 'const s = z.string().startsWith("quill")', 'const s = other.literal("quill")', 'const s = { type: "quill" }']],
    ["a value that only starts with a vendor", null, ['const KINDS = ["quilling", "tranquill"]', 'const s = z.literal("quilling")']],
  ])("reads %s", (_form, place, texts) => {
    for (const text of texts) {
      expect(values(text), text).toEqual(place ? [`${place} value quill carries quill`] : []);
      expect(values(text.replaceAll("quill", "neutral")), text).toEqual([]);
    }
  });

  it("names each value once per list and once for all schemas of a file", () => {
    expect(values('const A = ["quill", "quill", "sable"]; const B = ["quill"]; const s = z.union([z.literal("quill"), z.enum(["quill"])])')).toEqual([
      "list A value quill carries quill", "list A value sable carries sable", "list B value quill carries quill", "schema value quill carries quill",
    ]);
  });

  it.each([
    ["src/lib/quill.ts", 1], ["src/app/run/page.tsx", 1], ["packages/sample/src/run.mjs", 1],
    ["src/lib/run.test.ts", 0], ["src/lib/generated/run.ts", 0], ["src/lib/run.d.ts", 0], ["packages/sample/run.ts", 0],
  ])("reads the permitted values of %s: %i", (path, count) => {
    expect(values('const KINDS = ["quill"]', path)).toEqual(count ? ["list KINDS value quill carries quill"] : []);
  });

  it("finds a list that a schema of another file takes by name where the list stands", () => {
    const files = (value: string) => ({
      "src/lib/kinds.ts": `export const KINDS = ["${value}"];`,
      "src/lib/schema.ts": 'import { KINDS } from "./kinds";\nexport const s = z.enum(KINDS);',
    });
    expect(scan(VALUE, files("quill"))).toEqual(["src/lib/kinds.ts::list KINDS value quill carries quill"]);
    expect(scan(VALUE, files("neutral"))).toEqual([]);
  });

  it("reads a schema in a source file and not the same schema in a .json file", () => {
    const schema = '{ "type": "string", "enum": ["quill"] }';
    expect(values(`export default ${schema}`, "src/lib/schema.ts")).toEqual(["schema value quill carries quill"]);
    expect(values(schema, "src/lib/schema.json")).toEqual([]);
    expect(values(schema, "packages/sample/src/schema.json")).toEqual([]);
  });

  const args = (text: string, path = file) => scan(ARGUMENT, { [path]: text }).map((found) => found.slice(`${path}::argument `.length));

  // The faults cinatra#7326 was filed for, as core wrote them, with a made-up vendor.
  it.each([
    ["src/app/status/route.ts", "quill of getProviderSurface", 'export async function GET() {\n  const status = await getProviderSurface("quill")?.getStatus?.();\n  return Response.json(status ?? null);\n}'],
    ["src/lib/readiness.ts", "quill-connector of loadConnectorModule", 'const mod = await loadConnectorModule<QuillModule>("quill-connector");'],
    ["src/lib/key.ts", "connector_config:quill_connection of readValue", 'function readStoredKey() {\n  return readValue<{ apiKey?: unknown } | null>(\n    "connector_config:quill_connection",\n    null,\n  );\n}'],
    ["src/lib/store.ts", "quill_skill_id of text", 'export const skills = pgTable("skills", { skillId: text("quill_skill_id").notNull() });'],
    ["packages/sample/src/card.tsx", "/api/quill/connect of fetch", 'export function Card() {\n  return <button onClick={() => fetch("/api/quill/connect", { method: "POST" })} />;\n}'],
  ])("refuses the argument of %s: %s", (path, label, text) => {
    expect(args(text, path)).toEqual([`${label} carries quill`]);
    expect(args(text.replaceAll("quill", "neutral"), path)).toEqual([]);
  });

  // The table of the border document, row by row.
  it.each<[string, boolean, string[]]>([
    ["a call", true, [
      'run("quill")', 'run(1, "quill")', 'function a() { return run("quill") }', 'run(("quill" as const)!)', 'run("quill" satisfies Kind)', 'run<Kind>("quill")',
      'pick(run("quill"))', '(run as Run)("quill")',
    ]],
    ["a member call", true, ['port.run("quill")', 'port?.run?.("quill")', 'a.b().run("quill")', 'port.run!("quill")']],
    ["new", true, ['new run("quill")', 'throw new run("quill", { cause })']],
    ["a template without a substitution", true, ["run(`quill`)"]],
    ["a list or an object", false, ['run(["quill"])', 'run({ kind: "quill" })']],
    ["a string that is not written out", false, ["run(`quill-${other}`)", 'run("quill" + suffix)', 'run(prefix + "quill")', 'run("quill" + "-next")', "run(quill)", "run(QUILL)"]],
    ["a text or a web link", false, ['run("use quill")', 'run("https://quill.example")', 'run("//cdn.quill.example/x.js")']],
    ["an address of a module", false, ['import("./quill")', 'require("./quill")', 'require.resolve("./quill")', 'module.require("./quill")', 'module.require.resolve("./quill")', 'require("./quill").run()']],
    ["a call behind a loaded module", true, [
      'require("./parts").run("quill")', 'require("./quill").run("quill")', '(await import("./parts")).run("quill")',
      'import("./parts").then((parts) => parts.run("quill"))', 'require.run("quill")', 'require.resolve.run("quill")', 'require.resolve("./parts").run("quill")',
    ]],
    ["a value or a description of a schema", false, ['z.literal("quill")', 'z.string().default("quill")', 'z.string().describe("quill")']],
    ["another call on a schema", true, ['z.string().run("quill")', 'z.run("quill")', 'z.literal("local").run("quill")', 'z.string().default("local").run("quill")']],
    ["a tag or an attribute", false, ["run`quill`", 'const x = <Run kind="quill" />']],
    ["a value that only starts with a vendor", false, ['run("quilling")', 'run("tranquill")']],
  ])("reads %s: %s", (_form, read, texts) => {
    const path = "src/lib/run.tsx";
    for (const text of texts) {
      expect(args(text, path), text).toEqual(read ? ["quill of run carries quill"] : []);
      expect(args(text.replaceAll("quill", "neutral"), path), text).toEqual([]);
    }
  });

  // Every part of a call that a rule looks at, in every wrapper that changes nothing at run time.
  it.each<[string, (code: string) => string]>([
    ["parentheses", (code) => `(${code})`], ["as", (code) => `(${code} as Any)`], ["satisfies", (code) => `(${code} satisfies Any)`],
    ["a non-null mark", (code) => `${code}!`], ["an angle bracket assertion", (code) => `(<Any>${code})`],
  ])("reads through %s", (_wrapper, wrap) => {
    for (const text of [
      `${wrap("require")}("./quill")`, `${wrap("require")}.resolve("./quill")`, `${wrap("require.resolve")}("./quill")`,
      `${wrap("module")}.require("./quill")`, `${wrap("module.require")}("./quill")`, `${wrap("module.require")}.resolve("./quill")`,
      `${wrap("z")}.string().describe("quill")`, `${wrap("z.string()")}.describe("quill")`, `${wrap("z.string().describe")}("quill")`,
    ]) expect(args(text), text).toEqual([]);
    for (const text of [`${wrap("z")}.literal("quill")`, `${wrap("z.string()")}.default("quill")`, `${wrap("z.literal")}("quill")`]) {
      expect([args(text), values(text)], text).toEqual([[], ["schema value quill carries quill"]]);
    }
    for (const text of [
      `${wrap("run")}("quill")`, `${wrap("port")}.run("quill")`, `${wrap("port.run")}("quill")`, `run(${wrap('"quill"')})`,
      `${wrap('require("./parts")')}.run("quill")`, `${wrap("z.string()")}.run("quill")`,
    ]) expect(args(text), text).toEqual(["quill of run carries quill"]);
    for (const callee of [wrap("useCallback"), `${wrap("React")}.useCallback`, wrap("React.useCallback")]) {
      expect(functions(`const quillRun = ${callee}(() => 1, [])`, file), callee).toEqual(["quillRun carries quill"]);
    }
    expect(functions(`const quillRun = ${wrap("cache")}.useCallback(() => 1, [])`, file)).toEqual([]);
  });

  it("reads a member that shares its name with the module loader", () => {
    expect(args('slot.require("quill")')).toEqual(["quill of require carries quill"]);
    expect(args('slot.require.resolve("quill"); path.resolve("sable")')).toEqual(["quill of resolve carries quill", "sable of resolve carries sable"]);
  });

  it.each([
    ['import("./parts", "quill")', "quill of a call"], ['require("./parts", "quill")', "quill of require"], ['require.resolve("./parts", "quill")', "quill of resolve"],
    ['z.literal("local", "quill")', "quill of literal"], ['z.string().default("local", "quill")', "quill of default"], ['z.string().describe("local", "quill")', "quill of describe"],
    ['new require("quill")', "quill of require"], ['new URL("./quill.js", base)', "./quill.js of URL"], ['other.literal("quill")', "quill of literal"],
    ['z.string().parse("quill")', "quill of parse"], ['z.string().startsWith("quill")', "quill of startsWith"],
  ])("exempts only the first argument of the named call: %s", (text, label) => {
    expect(args(text)).toEqual([`${label} carries quill`]);
    expect(args(text.replaceAll("quill", "neutral"))).toEqual([]);
  });

  it("names each value once per called name and leaves out control characters", () => {
    expect(args('run("quill"); run("quill"); stop("quill"); (() => 1)("sable"); hash.update("brisk-digest\\0")')).toEqual([
      "brisk-digest of update carries brisk", "quill of run carries quill", "quill of stop carries quill", "sable of a call carries sable",
    ]);
  });

  it.each([
    ["src/lib/quill.ts", 1], ["src/app/run/page.tsx", 1], ["packages/sample/src/run.mjs", 1],
    ["src/lib/run.test.ts", 0], ["src/lib/generated/run.ts", 0], ["src/lib/run.d.ts", 0], ["packages/sample/run.ts", 0],
  ])("reads the arguments of %s: %i", (path, count) => {
    expect(args('run("quill")', path)).toEqual(count ? ["quill of run carries quill"] : []);
  });

  // The host of public package archives, whose download stays in core.
  const archiveHosts = [
    "packages/cli/src/extension-source-hosts.mjs::value of constant DEFAULT_ARCHIVE_HOST carries github",
    "packages/skills/src/repository-package-intake.ts::constant GITHUB_ROAD_HOST carries github",
    "packages/skills/src/repository-package-intake.ts::value of constant GITHUB_ROAD_HOST carries github",
    "src/lib/supplied-package-install.ts::value of constant ARCHIVE_HOST carries github",
  ].map((key) => `${CONSTANT}::${key}`);
  // The same host in a list, a type name of the published agent file format, and the source of a skill.
  const permitted = [
    ...archiveHosts,
    `${VALUE}::packages/cli/src/extension-source-hosts.mjs::list DEFAULT_GIT_HOSTS value github.com carries github`,
    `${VALUE}::packages/agents/src/oas-compiler.ts::schema value OpenAiConfig carries openai`,
    // Core copies skills from and to a chosen repository.
    `${ARGUMENT}::packages/skills/src/skill-source.ts::argument github: of startsWith carries github`,
    `${ARGUMENT}::packages/skills/src/mcp/client/deterministic-client.ts::argument skills_packages_install_from_github of invoke carries github`,
    ...["ARCHIVE_HOSTS", "OWNER_PATTERN", "REPO_PATTERN", "SYNC_MARKER"].map((name) => `${CONSTANT}::packages/skills/src/github.ts::constant GITHUB_${name} carries github`),
    ...["cloneGitHubRepoToDirectory", "getGitHubSyncMarkerPath", "readGitHubSyncMarker", "writeGitHubSyncMarker"].map((name) => `${FUNCTION}::packages/skills/src/github.ts::function ${name} carries github`),
    `${FUNCTION}::packages/skills/src/extension-handler.ts::function takesLegacyGitHubRoad carries github`,
    ...["extension-handler", "index", "mcp/handlers", "skills-store", "storage/git-commit"].map((name) => `${IMPORT}::packages/skills/src/${name}.ts::imports packages/skills/src/github.ts (file github carries github)`),
    `${IMPORT}::src/app/configuration/skills/page.tsx::imports src/app/configuration/skills/save-skills-github-pat-form.tsx (file save-skills-github-pat-form carries github)`,
    ...["github.com", "www.github.com", "codeload.github.com"].map((host) => `${VALUE}::packages/skills/src/github.ts::list GITHUB_ARCHIVE_HOSTS value ${host} carries github`),
    `${VALUE}::packages/skills/src/skill-source.ts::list SKILL_SOURCE_ORIGINS value github carries github`,
    `${VALUE}::packages/skills/src/agent-skill-assignability.ts::list PACKAGE_ID_PREFIXES value github: carries github`,
  ];

  it("matches all ledgers to one scan and records an issue for each row", () => {
    const { findings } = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc: { rules: string[]; entries: { rule: string; key: string; reason: string }[] } = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    for (const rule of rules) {
      expect(doc.rules).toContain(rule);
      const entries = doc.entries.filter((row) => row.rule === rule);
      const keys = findings.filter((f) => f.rule === rule).map((f) => `${f.file}::${f.detail}`).sort();
      expect(entries.map((row) => row.key).sort(), rule).toEqual(keys);
      // A row without a removing issue is one of the permitted places. Fewer of them is fine.
      const stays = entries.filter((row) => !/cinatra#\d+ removes it\.$/.test(row.reason)).map((row) => `${row.rule}::${row.key}`);
      expect(stays.filter((key) => !permitted.includes(key))).toEqual([]);
    }
  }, 120_000);

  it.each(rules)("seeds %s once and refuses a new row", (rule) => {
    const row = { rule, key: "src/lib/x.ts::fixture carries quill", reason: "a standing test recorded in a fixture ledger" };
    const growth = (baseRules: string[]) => {
      const f = floorFixture.makeFloorRepo({
        base: { [gate.FLOOR_FILE]: { rules: baseRules, entries: [] } },
        head: { [gate.FLOOR_FILE]: { rules: [...gate.KNOWN_RULES], entries: [row] } },
      });
      try {
        return gate.checkFloorAgainstBase({ repoRoot: f.root, env: floorFixture.PULL_REQUEST_RUN });
      } finally {
        f.cleanup();
      }
    };
    expect(growth([...gate.KNOWN_RULES].filter((r) => r !== rule)).ok).toBe(true);
    expect(growth([...gate.KNOWN_RULES]).growth).toEqual([`new entry: ${rule}::${row.key}`]);
  });
});

describe("client packages kept out of the app bundle", () => {
  const rule = "vendor-client-in-bundle-externals";
  const file = "config/build-config.manifest.json";
  const manifest = (...names: string[]) => JSON.stringify({
    nextServerExternalPackages: [{ comment: "ink" }, ...names.map((name) => ({ package: name }))],
  });
  const inspect = (files: Record<string, string>) =>
    inspectVendorPositions({
      ...files,
      "scripts/audit/core-outside-system-gate.allow.json": JSON.stringify({ dependencies: { plume: "library" } }),
      "scripts/audit/core-outside-system-gate.recorded.json": JSON.stringify({ dependencies: [{ name: "quill" }] }),
      "pnpm-lock.yaml": files["pnpm-lock.yaml"] ?? JSON.stringify({
        importers: {
          ".": { dependencies: { rag: { version: "1.0.0" } }, devDependencies: { plume: { version: "2.0.0" } } },
          "packages/made-up": { dependencies: { plume: { version: "1.0.0(rag@1.0.0)" } } },
          "extensions/example-org/nib-connector": { dependencies: { plume: { version: "3.0.0" } } },
        },
        snapshots: {
          "plume@1.0.0(rag@1.0.0)": { dependencies: { feather: "1.0.0", vane: "barb@4.0.0" } },
          "plume@2.0.0": { dependencies: { mould: "1.0.0" } },
          "plume@3.0.0": { dependencies: { shaft: "1.0.0" } },
          "feather@1.0.0": { dependencies: { ink: "1.0.0" }, optionalDependencies: { down: "1.0.0" } },
          "barb@4.0.0": { dependencies: { hook: "1.0.0" } },
          "rag@1.0.0": { dependencies: { lint: "1.0.0" } },
          ...Object.fromEntries(["down", "hook", "ink", "lint", "mould", "shaft"].map((name) => [`${name}@1.0.0`, {}])),
        },
      }),
      "extensions/example-org/nib-connector/package.json": JSON.stringify({
        cinatra: { kind: "connector" }, dependencies: { ink: "1", plume: "1" },
        devDependencies: { pen: "1" }, peerDependencies: { brush: "1" },
      }),
      "extensions/example-org/leaf-artifact/package.json": JSON.stringify({
        cinatra: { kind: "artifact" }, dependencies: { paper: "1" },
      }),
    }, [], ["@example-org/nib-connector", "@example-org/leaf-artifact"]);

  it("reports connector clients, recorded SDKs and their scopes once per package", () => {
    const result = inspect({
      [file]: manifest("ink", "plume", "quill", "ink", "@quill/core"),
    });
    const client = "core's hand-kept build list names the client package of an outside system. The connector that uses it declares it.";
    expect(result.violations.filter((f) => f.rule === rule).map((f) => [f.detail, f.line, f.message])).toEqual([
      ["external package ink", 1, client], ["external package quill", 1, client], ["external package @quill/core", 1, client],
    ]);
  });

  const reported = (...names: string[]) => inspect({ [file]: manifest(...names) }).violations
    .filter((f) => f.rule === rule).map((f) => [f.detail, f.message]);

  it.each([
    ["that nothing installs", "blotter"],
    ["of the scope of a connector's client", "@ink/core"],
    ["whose scope only begins like a recorded name", "@quills/core"],
    ["that a connector names for development", "pen"],
    ["that a connector names as a peer", "brush"],
    ["of an artifact", "paper"],
    ["of core that is not on the allow list", "rag"],
    ["brought by a dependency that is not on the allow list", "lint"],
    ["brought by a development dependency", "mould"],
    ["brought only in the version a connector installs", "shaft"],
  ])("reports a package %s", (_, name) => {
    expect(reported("plume", name)).toEqual([[`external package ${name}`, expect.stringContaining("not on the allow list")]]);
  });

  // red-first-pin: accepts a package on the allow list
  it("accepts a package on the allow list", () => {
    expect(reported("plume")).toEqual([]);
  });

  // red-first-pin: accepts a package that an allowed dependency of core brings, at any depth
  it("accepts a package that an allowed dependency of core brings, at any depth", () => {
    expect(reported("feather", "down", "vane", "hook")).toEqual([]);
  });

  const rootOnly = '{"importers":{".":{"dependencies":{"plume":{"version":"1.0.0"}}}}';
  it.each([
    "{}", '{"importers":{},"snapshots":{}}', `${rootOnly}}`, `${rootOnly},"snapshots":{}}`,
    '{"importers":{"packages/made-up":{"dependencies":{"plume":{"version":"1.0.0"}}}},"snapshots":{"plume@1.0.0":{}}}',
    '{"importers":{".":{"dependencies":{}}},"snapshots":{"plume@1.0.0":{}}}', "a: [", "",
  ])("stops when the lockfile gives no packages (%s)", (lock) => {
    expect(() => inspect({ [file]: manifest("blotter"), "pnpm-lock.yaml": lock })).toThrow();
    expect(inspect({ [file]: manifest("plume"), "pnpm-lock.yaml": lock }).violations).toEqual([]);
  });

  it("checks only the package when entries have additional fields", () => {
    const result = inspect({ [file]: JSON.stringify({
      nextServerExternalPackages: [
        { package: "plume", reason: "native binary" },
        { package: "ink", reason: "native binary" },
      ],
    }) });
    expect(result.violations.filter((f) => f.rule === rule))
      .toMatchObject([{ rule, detail: "external package ink" }]);
  });

  it.each(["{", "{}", '{"nextServerExternalPackages":"names"}'])(
    "reports nothing without a readable external package list (%s)", (text) => {
      expect(inspect({ [file]: text }).violations.filter((f) => f.rule === rule)).toEqual([]);
    },
  );

  it("ignores a client package listed only in next.config.ts", () => {
    expect(inspect({
      [file]: manifest("plume"),
      "next.config.ts": 'export default { serverExternalPackages: ["ink"] };',
    }).violations).toEqual([]);
  });

  it("ignores build manifest comments while reading other package entries", () => {
    const result = inspect({ [file]: JSON.stringify({
      "//": ["quill"],
      nextServerExternalPackages: [{ comment: "quill" }],
      nextTranspilePackages: [{ comment: "sable" }, { package: "brisk" }],
    }) });
    expect(result.violations).toMatchObject([
      { rule: "vendor-name-in-docker-and-config-file", detail: "entry nextTranspilePackages[brisk] carries brisk" },
    ]);
  });

  it("has no recorded packages and no repository findings", () => {
    const { findings } = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc: { rules: string[]; entries: { rule: string; key: string }[] } = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    expect(doc.rules).toContain(rule);
    expect(doc.entries.filter((e) => e.rule === rule)).toEqual([]);
    expect(findings.filter((f) => f.rule === rule)).toEqual([]);
  }, 120_000);
});

describe("vendor names in stack files", () => {
  const rule = "vendor-name-in-stack-file";
  const dockerAndConfig = "vendor-name-in-docker-and-config-file";
  const dockerLock = "vendor-name-in-docker-lock-file";
  const pins = "docker/build/pins.lock";
  const compose = "docker-compose.dev.yaml";
  const matrix = "config/upgrade/upgrade-matrix.json";
  const scan = (file: string, text: string) => {
    const expected = !file.includes("/") ? rule : file === pins ? dockerLock : dockerAndConfig;
    return inspectVendorPositions({ [file]: text }).violations.filter((f) => f.rule === expected).map((f) => [f.detail, f.line]);
  };

  it("groups service names, environment keys and values by entry and reads an anchor once", () => {
    expect(scan(compose, [
      "services:", "  quill-db: {}", "  worker: &worker", "    environment:",
      "      SABLE_KEY: run brisk now", "      SABLE_URL: local", "  other: *worker",
      "volumes:", "  quill-login: {}", "name: brisk",
    ].join("\n"))).toEqual([
      ["entry services.quill-db carries quill", 2],
      ["entry services.worker carries sable", 3],
      ["entry services.worker carries brisk", 3],
      ["entry volumes.quill-login carries quill", 9],
      ["entry volumes.quill-login carries quillLogin", 9],
      ["entry name carries brisk", 10],
    ]);
    expect(scan(compose, "services: { quills: {} } # sable")).toEqual([]);
    expect(scan(compose, 'services: { "a.b": quill }\n"services.a": { b: quill }')).toEqual([
      ['entry services."a.b" carries quill', 1], ['entry "services.a".b carries quill', 2],
    ]);
  });

  it.each([
    [compose, "quill: {}", "quills: {}"],
    [compose, "command: run quill", "command: run libquill"],
    [compose, "args: [quill]", "args: [qui, ll]"],
    [compose, "command: |\n  run\n  quill", "command: |\n  qui\n  ll"],
    [matrix, '{"use quill":true}', '{"use quills":true}'],
    [matrix, '{"image":"quill"}', '{"notes":"Use quill here."}'],
    ["config/nested/tests/fixtures.json", '{"image":"quill"}', '{"notes":"Use quill here."}'],
    ["config/services.json", '{"use quill":true}', '{"use quills":true}'],
    ["docker/build/Dockerfile.dev", "RUN quill", "RUN quills"],
    ["docker/build/api.Dockerfile", "RUN quill", "RUN quills"],
    ["docker/build/Dockerfile.dev.Dockerfile", "RUN quill", "RUN quills"],
    ["docker/build/Dockerfile.template", "RUN quill", "RUN quills"],
    ["docker/build/Dockerfile", "FROM quill", "  # FROM quill"],
    ["docker/build/service.yml", "command: run quill", "command: run quills"],
    ["docker/build/settings.yaml", "quill: true", "quills: true"],
    ["Dockerfile", 'RUN pip install "quill"', 'RUN pip install "quills"'],
    ["Dockerfile", "ENV IMAGE=quill", "ENV IMAGE=libquill"],
    ["Dockerfile", "RUN x='quill'", "RUN x='qui'\"ll\""],
    ["Dockerfile", "RUN echo ${QUILL_KEY}", "RUN echo ${QUILLS_KEY}"],
    ["Dockerfile", "RUN echo $(quill)", "RUN echo $(libquill)"],
    ["Dockerfile", "RUN quill;", "# RUN quill;"],
    ["Dockerfile", "RUN a|quill", "RUN qui|ll"],
    ["Dockerfile", "RUN <quill>", "RUN <équill>"],
    ["Dockerfile", "RUN fetch https://quill.example/pkg", "RUN fetch https://libquill.example/pkg"],
    ["Dockerfile", "RUN printf 'a\\nquill'", "RUN printf 'a\\nquills'"],
    ["Makefile", "IMAGE := quill", "IMAGE := quills"],
    ["Makefile", "IMAGE:=quill", "IMAGE:=libquill"],
    ["Makefile", "quill: build", "# quill: build"],
  ])("reads whole names in %s with %s", (file, refused, accepted) => {
    expect(scan(file, refused)).toEqual([[expect.stringMatching(/ carries quill$/), 1]]);
    expect(scan(file, accepted)).toEqual([]);
  });

  it.each([
    ".Dockerfile",
    "api.Dockerfile.bak",
    "Dockerfile.",
    "Dockerfile.dockerignore",
    "Dockerfile.dev.bak",
    "Dockerfile.dev.backup",
    "Dockerfile.dev.orig",
    "Dockerfile.dev.rej",
    "Dockerfile.dev.old",
    "Dockerfile.dev.tmp",
    "Dockerfile.dev.swp",
    "Dockerfile.dev~",
  ])("skips %s under docker/", (name) => {
    expect(scan(`docker/build/${name}`, "RUN quill")).toEqual([]);
  });

  it.each([
    ["a key", '{"use quill":true}', '{"use lamp":true}', 'entry "use quill"'],
    ["a string value without whitespace", '{"note":"quill"}', '{"note":"use quill"}', "entry note"],
    ["a value in a deeper list", '{"steps":{"all":["quill"]}}', '{"steps":{"all":["quills"]}}', "entry steps.all"],
  ])("reads %s of a JSON file under docker/", (_, refused, accepted, place) => {
    for (const file of ["docker/build/settings.json", pins]) {
      expect(scan(file, refused)).toEqual([[`${place} carries quill`, 1]]);
      expect(scan(file, accepted)).toEqual([]);
    }
  });

  it("reads a declared connection key in a lock file under docker/", () => {
    expect(scan(pins, '{"image":"brisk"}')).toEqual([["entry image carries brisk", 1]]);
    expect(scan(pins, '{"image":"brisket"}')).toEqual([]);
  });

  it.each(["docker/build/settings.json", pins])("reports %s that does not parse", (file) => {
    expect(scan(file, "{")).toEqual([[expect.stringContaining("does not parse as JSON"), 1]]);
  });

  it.each([
    "tests/nested/settings.json", "tests/nested/pins.lock", "other.lock", "seed.php", "loader.py.txt",
  ])("reads nothing from docker/build/%s", (name) => {
    const file = `docker/build/${name}`;
    expect(inspectVendorPositions({ [file]: '{"note":"quill"}' }).violations.filter((f) => f.file === file)).toEqual([]);
  });

  it("gives the same name in a second Dockerfile its own recorded key", () => {
    const files = { "docker/a/Dockerfile": "RUN quill", "docker/b/Dockerfile": "RUN quill" };
    const entries = Object.keys(files).map((file) => ({ rule: dockerAndConfig, key: `${file}::text carries quill` }));
    expect(inspectVendorPositions(files, entries.slice(0, 1))).toMatchObject({
      violations: [{ rule: dockerAndConfig, file: "docker/b/Dockerfile", detail: "text carries quill" }], stale: [],
    });
    expect(inspectVendorPositions(files, entries)).toMatchObject({ violations: [], stale: [] });
  });

  it("keeps literal matches and does not join quoted pieces", () => {
    expect(scan("Dockerfile", 'RUN quill "login" \\brisk')).toEqual([
      ["text carries quill", 1], ["text carries brisk", 1],
    ]);
  });

  it.each([
    [compose, "command: run quill sable", "entry command", "command: run qui ll"],
    [matrix, '{"quill sable":true}', 'entry "quill sable"', '{"qui ll":true}'],
    [matrix, '{"image":"quill/sable"}', "entry image", '{"image":"qui/ll"}'],
    ["Dockerfile", "RUN build --with=quill,sable", "text", "RUN build --with=quills,libquill"],
  ])("reports both names in %s with %s", (file, text, label, accepted) => {
    expect(scan(file, text)).toEqual([[`${label} carries quill`, 1], [`${label} carries sable`, 1]]);
    expect(scan(file, accepted)).toEqual([]);
  });

  it.each([
    [compose, "services:\n  worker:\n    command: run quill", "entry services.worker"],
    ["Dockerfile", "RUN run quill", "text"],
  ])("keeps the recorded name and refuses the added name in %s", (file, text, label) => {
    const key = `${file}::${label} carries quill`;
    const inspect = (value: string) => inspectVendorPositions({ [file]: value }, [{ rule, key }]);
    expect(inspect(text)).toMatchObject({ violations: [], stale: [] });
    expect(inspect(`${text} sable`)).toMatchObject({
      violations: [{ rule, detail: `${label} carries sable` }], stale: [],
    });
  });

  it("uses JSON text for unnamed items and reads keys even with whitespace", () => {
    expect(scan(matrix, JSON.stringify({ services: [{ id: "local", image: "quill-db" }, { "use sable": true }] })))
      .toEqual([["entry services[local] carries quill", 1], [String.raw`entry services["{\"use sable\":true}"] carries sable`, 1]]);
    expect(scan(matrix, JSON.stringify({ services: [{ notes: "Move quill to local storage" }] }))).toEqual([]);
  });

  it.each([matrix, compose])("keeps list keys through insertions, reordering and removal in %s", (file) => {
    const named = { id: 1, name: "worker", image: "quill", tool: "quill" };
    const plain = "sable";
    const keys = (services: unknown[]) => scan(file, JSON.stringify({ services })).map(([detail]) => detail).sort();
    const expected = ["entry services[sable] carries sable", "entry services[worker] carries quill"];
    for (const items of [
      ["local", named, plain], [named, plain, "local"], [plain, "local", named], [named, plain],
    ]) {
      expect(keys(items)).toEqual(expected);
    }
    expect(keys([{ name: "worker" }, named, plain, { ...named, tool: "local" }, plain])).toEqual([
      expected[0], expected[0] + " (occurrence 2)", expected[1], expected[1] + " (occurrence 2)",
    ]);
  });

  it("counts only matching entries across YAML documents", () => {
    const doc = "services: { worker: quill }";
    const key = `${compose}::entry services.worker carries quill`;
    const inspect = (text: string) => inspectVendorPositions({ [compose]: text }, [{ rule, key }]);
    const other = "services: { worker: {} }\n---\n---\n";
    expect(inspect(other + doc)).toMatchObject({ violations: [], stale: [] });
    expect(inspect(doc + "\n---\n" + other + doc)).toMatchObject({
      violations: [{ rule, detail: "entry services.worker carries quill (occurrence 2)" }], stale: [],
    });
  });

  it.each([
    [compose, '"a.b": quill\na: { b: quill }', '"a.b"', "a.b"],
    [compose, '"services[quill]": quill\nservices: [quill]', '"services[quill]"', "services[quill]"],
    [compose, '1: quill\n"1": quill', "(1)", "1"],
    [compose, 'local: {}\n? [a]\n: quill\n"?1": quill', String.raw`?"[\"a\"]"`, '"?1"'],
    [compose, '"": quill\né: quill', '""', "é"],
    [matrix, '{"services":["quill",{"id":"0","image":"quill"}]}', "services[quill]", 'services["0"]'],
    [matrix, '{"services":[{"id":"a]","image":"quill"},{"id":"a","image":"quill"}]}', 'services["a]"]', "services[a]"],
  ])("distinguishes entries in %s with %s", (file, text, first, second) => {
    expect(scan(file, text).map(([detail]) => detail)).toEqual([
      `entry ${first} carries quill`, `entry ${second} carries quill`,
    ]);
  });

  it("refuses duplicate services in one YAML document", () => {
    expect(scan(compose, "services:\n  worker: quill\n  worker: quill"))
      .toEqual([[expect.stringMatching(/^form not read yet \(the file does not parse as YAML:/), 1]]);
  });

  it.each(["Dockerfile", "Makefile"])("counts a name once per matching line in %s", (file) => {
    const text = "  # quill\nRUN fetch https://quill.example/pkg quill";
    expect(scan(file, text)).toEqual([["text carries quill", 2]]);
    const key = `${file}::text carries quill`;
    expect(inspectVendorPositions({ [file]: `${text}\nRUN quill` }, [{ rule, key }])).toMatchObject({
      violations: [{ rule, detail: "text carries quill (occurrence 2)", line: 3 }], stale: [],
    });
    expect(scan(file, "  # quill\nrun-local:")).toEqual([]);
  });

  it.each([["docker-compose.yml", "services: ["], [matrix, "{"]])("fails closed on broken %s", (file, text) => {
    expect(scan(file, text)).toEqual([[expect.stringMatching(/^form not read yet/), 1]]);
  });

  it("accepts a recorded place, refuses a new one and reports a removed one as stale", () => {
    const key = `${compose}::entry services.quill-db carries quill`;
    const inspect = (text: string) => inspectVendorPositions({ [compose]: text }, [{ rule, key }]);
    expect(inspect("services: { quill-db: {} }")).toMatchObject({ violations: [], stale: [] });
    expect(inspect("services: { quill-db: {}, sable: {} }").violations)
      .toMatchObject([{ rule, detail: "entry services.sable carries sable" }]);
    expect(inspect("services: {}").stale).toEqual([`${rule}::${key}`]);
  });

  it("matches the recorded places to the repository findings", () => {
    const { findings } = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const doc: { rules: string[]; entries: { rule: string; key: string }[] } = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
    for (const id of [rule, dockerAndConfig, dockerLock]) {
      expect(doc.rules).toContain(id);
      expect(doc.entries.filter((e) => e.rule === id).map((e) => e.key).sort())
        .toEqual(findings.filter((f) => f.rule === id).map((f) => `${f.file}::${f.detail}`).sort());
    }
  }, 120_000);
});
