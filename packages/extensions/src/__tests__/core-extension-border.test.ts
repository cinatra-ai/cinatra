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

import { afterEach, describe, expect, it } from "vitest";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

const REPO_ROOT = path.join(__dirname, "..", "..", "..", "..");
const GATE_PATH = path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-gate.mjs");
// The old config/ path is read only so this file still loads on the base tree of
// the move, where the list has not moved yet.
const NEW_BASELINE_PATH = path.join(REPO_ROOT, "scripts", "ci", "core-extension-border-baseline.json");
const BASELINE_PATH = existsSync(NEW_BASELINE_PATH)
  ? NEW_BASELINE_PATH
  : path.join(REPO_ROOT, "config", "core-extension-border-baseline.json");

type Finding = {
  rule: string;
  file: string;
  line: number;
  detail: string;
  message: string;
};

type GateModule = {
  maskComments: (text: string) => string;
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
  scanRepository: (input: { repoRoot: string; baselinePath?: string; ports?: boolean }) => {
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
  KNOWN_RULES: Set<string>;
  rulesListDefects: (doc: unknown, opts?: { requireList?: boolean }) => string[];
  packStepWordRuns: (packs: Iterable<string>) => Set<string>;
  kindCrossesBorder: (kind: string, runs: Set<string>) => string | null;
  scanStepScreenKindTables: (input: { file: string; text: string; packs: Set<string> }) => {
    findings: Finding[];
    tables: number;
  };
};

const gate: GateModule = (await import(pathToFileURL(GATE_PATH).href)) as unknown as GateModule;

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
    expect(keys).toContain("packages/agents/src/campaign-recipients-review-renderer.tsx");
    expect(keys).toContain("packages/agents/src/email-drafts-review-renderer.tsx");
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

  it("finds the standing kinds in the real table, each held by the ledger", () => {
    const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
    const kinds = r.findings.filter((f) => f.rule === "pack-step-kind-in-core");
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.filter((f) => r.violations.includes(f))).toEqual([]);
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
      expect(() => gate.scanRepository({ repoRoot: root, baselinePath, ports: false })).toThrow(/no step-screen kind table/);
      writeFileSync(path.join(root, TABLE_FILE), table(["list-picker", "acme-invoice-approval"]));
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
      expect(r.stale).toEqual([`pack-step-kind-in-core::${KIND_KEY}`]);
      expect(gate.staleVerdict(r.stale).ok).toBe(false);
      expect(r.violations.map((f) => f.detail)).toEqual(["acme-invoice-approval (@cinatra-ai/acme-invoice-agent)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
      return { repoRoot: root, baselinePath, ports: false };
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
    }, 60_000);
    it("the real tree: the four members on main, whole list, each recorded", () => {
      const file = "packages/sdk-extensions/src/host-context.ts";
      const real = (gate as unknown as Ports).unboundedPortMemberFindings?.({ repoRoot: REPO_ROOT }) ?? [];
      const list = real.map((f) => `${f.file}::${f.detail}`).sort();
      expect(list).toEqual(["jobs.enqueue", "mcp.callPrimitive", "objects.write", "settings.set"].map((d) => `${file}::${d}`));
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(list);
    }, 60_000);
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
    }, 60_000);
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
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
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
    }, 60_000);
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
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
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
    }, 60_000);
  });
});

// cinatra#4873, stage 2: `registry-word-in-core` for host background job names. The values of the
// exported top-level `const BACKGROUND_JOB_NAMES = { ... }` carry no border word (the words the pinned
// packs declare, joined with the bridge) as a whole sub-token. A value of a form the rule does not read
// is a finding; a tree without the const, or without readable words, fails the check. Every case compares
// whole lists; on a tree without the rule a case fails by assertion.
describe("core/extension border — registry-word-in-core (job names)", () => {
  const RULE = "registry-word-in-core";
  type Jobs = {
    scanJobNameDeclarations?: (input: { file: string; text: string; words: { vendor: string[]; domain: string[] } }) => {
      findings: Finding[];
      declarations: number;
    };
    scanRepository: (input: Record<string, unknown>) => { violations: Finding[]; stale: string[]; findings: Finding[] };
  };
  const WORDS = { vendor: ["quill"], domain: ["tide"] };
  const jobs = (text: string, file = "src/lib/job-names.ts"): string[] => {
    const run = (gate as unknown as Jobs).scanJobNameDeclarations;
    if (!run) return ["not a function"];
    try {
      const r = run({ file, text, words: WORDS });
      return [`declarations ${r.declarations}`, ...r.findings.map((f) => `${f.rule} ${f.line} ${f.detail}`)];
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };

  it("reports a job name whose sub-token is a border word of either list, in kebab, snake and camel case", () => {
    const text = [
      "export const BACKGROUND_JOB_NAMES = {",
      '  A: "quill-record-repair",',
      "  B: `tide_plan_sync`,",
      '  C: "nightlyQuillSweep",',
      '  D: "quilled-sync",',
      '  E: "generic-sweep",',
      '  F: "tide-quill-merge",',
      "} as const;",
    ].join("\n");
    expect(jobs(text)).toEqual([
      "declarations 1",
      `${RULE} 2 quill-record-repair (quill)`,
      `${RULE} 3 tide_plan_sync (tide)`,
      `${RULE} 4 nightlyQuillSweep (quill)`,
      `${RULE} 7 tide-quill-merge (quill, tide)`,
    ]);
  });

  it("reads through `satisfies` and parentheses, and reads only an exported top-level const of that name", () => {
    const text = [
      'export const BACKGROUND_JOB_NAMES = ({ A: "quill-a" }) satisfies Record<string, string>;',
      'const OTHER = { B: "quill-b" };',
      "function f() {",
      '  const BACKGROUND_JOB_NAMES = { C: "quill-c" };',
      "}",
    ].join("\n");
    expect(jobs(text)).toEqual(["declarations 1", `${RULE} 1 quill-a (quill)`]);
    expect(jobs('const BACKGROUND_JOB_NAMES = { A: "quill-a" };\nexport let X = 1;\n')).toEqual(["declarations 0"]);
    expect(jobs('export const BACKGROUND_JOB_NAMES = { A: "quill-a" };\n', "src/lib/job-names.d.ts")).toEqual(["declarations 0"]);
  });

  it("fails a value of a form it does not read yet, with its line; nothing passes unread", () => {
    const text = [
      'const PREFIX = "x";',
      "const SHARED = {};",
      "const D = 1;",
      "export const BACKGROUND_JOB_NAMES = {",
      "  A: PREFIX,",
      "  B: `${PREFIX}-sweep`,",
      "  ...SHARED,",
      "  D,",
      '  E: "generic-sweep",',
      "} as const;",
    ].join("\n");
    expect(jobs(text)).toEqual([
      "declarations 1",
      `${RULE} 5 form not read yet: A`,
      `${RULE} 6 form not read yet: B`,
      `${RULE} 7 form not read yet: ...SHARED`,
      `${RULE} 8 form not read yet: D`,
    ]);
    expect(jobs("export const BACKGROUND_JOB_NAMES = makeNames();\n")).toEqual([
      "declarations 1",
      `${RULE} 1 form not read yet: BACKGROUND_JOB_NAMES (its value is not an object literal)`,
    ]);
  });

  it("reads a top-level const exported by a separate `export { BACKGROUND_JOB_NAMES }`", () => {
    const text = [
      "const BACKGROUND_JOB_NAMES = {",
      '  A: "quill-record-repair",',
      '  B: "generic-sweep",',
      "} as const;",
      "export { BACKGROUND_JOB_NAMES };",
    ].join("\n");
    expect(jobs(text)).toEqual(["declarations 1", `${RULE} 2 quill-record-repair (quill)`]);
  });

  it("reads the const when its export is one name of a longer export list", () => {
    const text = [
      "const OTHER = 1;",
      "const BACKGROUND_JOB_NAMES = {",
      '  A: "tide-plan-sync",',
      "};",
      "const THIRD = 2;",
      "export { OTHER, BACKGROUND_JOB_NAMES, THIRD };",
    ].join("\n");
    expect(jobs(text)).toEqual(["declarations 1", `${RULE} 3 tide-plan-sync (tide)`]);
  });

  it("an exported `let` or `var`, a const with a non-object value or no value, a destructuring: form not read yet, with its line", () => {
    const notRead = (line: number, why: string) => `${RULE} ${line} form not read yet: BACKGROUND_JOB_NAMES (${why})`;
    expect(jobs('export let BACKGROUND_JOB_NAMES = { A: "quill-sync" };\n')).toEqual(["declarations 1", notRead(1, "declared with let")]);
    expect(jobs('export var BACKGROUND_JOB_NAMES = { A: "quill-sync" };\n')).toEqual(["declarations 1", notRead(1, "declared with var")]);
    expect(jobs('let BACKGROUND_JOB_NAMES = { A: "quill-sync" };\nexport { BACKGROUND_JOB_NAMES };\n')).toEqual([
      "declarations 1",
      notRead(1, "declared with let"),
    ]);
    expect(jobs('export const BACKGROUND_JOB_NAMES = "quill-sync";\n')).toEqual([
      "declarations 1",
      notRead(1, "its value is not an object literal"),
    ]);
    expect(jobs("export declare const BACKGROUND_JOB_NAMES: Record<string, string>;\n")).toEqual([
      "declarations 1",
      notRead(1, "declared without a value"),
    ]);
    expect(jobs("export const X = 1;\nexport const { BACKGROUND_JOB_NAMES } = loadNames();\n")).toEqual([
      "declarations 1",
      notRead(2, "bound by a destructuring"),
    ]);
  });

  it("does not judge a re-export, a type-only export, a renamed local export, an import or a non-exported const", () => {
    const none = ["declarations 0"];
    // A re-export hands on the values of a declaration; the declaration is what the rule reads.
    expect(jobs('export * from "./background-jobs-names";\n')).toEqual(none);
    expect(jobs('export const X = 1;\nexport { X, BACKGROUND_JOB_NAMES } from "./job-names";\n')).toEqual(none);
    expect(jobs('export * as BACKGROUND_JOB_NAMES from "./job-names";\n')).toEqual(none);
    expect(jobs('export * as ns from "./job-names";\nexport const Y = ns.BACKGROUND_JOB_NAMES;\n')).toEqual(none);
    // Type-only exports declare no value.
    expect(jobs('export type { BACKGROUND_JOB_NAMES } from "./types";\n')).toEqual(none);
    expect(jobs('const BACKGROUND_JOB_NAMES = { A: "quill-a" };\nexport { type BACKGROUND_JOB_NAMES };\n')).toEqual(none);
    expect(jobs('const BACKGROUND_JOB_NAMES = { A: "quill-a" };\nexport type { BACKGROUND_JOB_NAMES };\n')).toEqual(none);
    expect(jobs('type BACKGROUND_JOB_NAMES = Record<string, string>;\nexport { type BACKGROUND_JOB_NAMES };\n')).toEqual(none);
    // A renamed local export, and a local const exported under another name.
    expect(jobs('const NAMES = { A: "quill-a" };\nexport { NAMES as BACKGROUND_JOB_NAMES };\n')).toEqual(none);
    expect(jobs('const BACKGROUND_JOB_NAMES = { A: "quill-a" };\nexport { BACKGROUND_JOB_NAMES as JOBS };\n')).toEqual(none);
    // An import passed on, an import used, and a const the file does not export.
    expect(jobs('import { BACKGROUND_JOB_NAMES } from "./job-names";\nexport { BACKGROUND_JOB_NAMES };\n')).toEqual(none);
    expect(jobs('import { BACKGROUND_JOB_NAMES } from "./job-names";\nexport const X = BACKGROUND_JOB_NAMES.A;\n')).toEqual(none);
    expect(jobs('const BACKGROUND_JOB_NAMES = { A: "quill-a" };\nexport { OTHER };\nconst OTHER = 1;\n')).toEqual(none);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/job-names.ts::quill-record-repair (quill)";
    const e = (key: string) => ({ rule: RULE, key, reason: "a standing job name recorded in a fixture ledger" });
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

    const tree = (files: Record<string, string>) => {
      const root = mkdtempSync(path.join(tmpdir(), "border-job-names-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      return root;
    };
    const run = (root: string, ledger: unknown[], extra: Record<string, unknown> = {}): string[] => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: ledger }));
      try {
        const r = (gate as unknown as Jobs).scanRepository({ repoRoot: root, baselinePath, ports: false, registry: true, ...extra });
        return [
          ...r.violations.filter((f) => f.rule === RULE).map((f) => `violation ${f.file}:${f.line} ${f.detail}`),
          ...r.stale.map((s) => `stale ${s}`),
        ];
      } catch (err) {
        return [`threw: ${(err as Error).message}`];
      }
    };

    it("a fixture tree: a job name outside the ledger is a violation, and an entry whose name is gone is stale", () => {
      const root = tree({ "src/lib/job-names.ts": 'export const BACKGROUND_JOB_NAMES = {\n  A: "quill-record-repair",\n} as const;\n' });
      try {
        const STALE = "src/lib/job-names.ts::tide-gone (tide)";
        expect(run(root, [e(STALE)], { borderWords: WORDS })).toEqual([
          `violation src/lib/job-names.ts:2 quill-record-repair (quill)`,
          `stale ${RULE}::${STALE}`,
        ]);
        expect(run(root, [e(KEY)], { borderWords: WORDS })).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a fixture tree without the const, or without readable border words, fails the check", () => {
      const root = tree({ "src/lib/other.ts": 'export const NAMES = { A: "quill-record-repair" };\n' });
      try {
        const none = run(root, [], { borderWords: WORDS });
        expect(none.length === 1 && /no declaration of `BACKGROUND_JOB_NAMES`/.test(none[0]) ? "fails closed" : none).toBe("fails closed");
        const unreadable = run(root, []);
        expect(unreadable.length === 1 && /the border words cannot be read/.test(unreadable[0]) ? "fails closed" : unreadable).toBe("fails closed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a fixture tree with only re-exports and a non-exported const, and no declaration, fails the check", () => {
      const root = tree({
        "src/lib/background-jobs.ts": 'export { BACKGROUND_JOB_NAMES } from "./job-names";\n',
        "src/lib/all-jobs.ts": 'export * from "./job-names";\nexport * as BACKGROUND_JOB_NAMES from "./job-names";\n',
        "src/lib/job-types.ts": 'export type { BACKGROUND_JOB_NAMES } from "./job-names";\n',
        "src/lib/job-names.ts": 'const BACKGROUND_JOB_NAMES = { A: "quill-record-repair" };\nexport const X = 1;\n',
      });
      try {
        const out = run(root, [], { borderWords: WORDS });
        expect(out.length === 1 && /no declaration of `BACKGROUND_JOB_NAMES`/.test(out[0]) ? "fails closed" : out).toBe("fails closed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a word source with a problem is a scanner error; the word-carrying job name is not passed in silence", () => {
      const sdk = ["packages/sdk-extensions/src/border-words.ts", "packages/sdk-extensions/src/host-context.ts"];
      const pack = (borderWords: unknown) =>
        JSON.stringify({ name: "@example-org/quill-ledger-connector", cinatra: { kind: "connector", borderWords } });
      const files = (borderWords: unknown): Record<string, string> => ({
        ...Object.fromEntries(sdk.map((f) => [f, readFileSync(path.join(REPO_ROOT, f), "utf8")])),
        "scripts/audit/border-words-bridge.json": JSON.stringify({ vendor: [], domain: [], packages: [] }),
        "extensions/example-org/quill-ledger-connector/package.json": pack(borderWords),
        "src/lib/job-names.ts": 'export const BACKGROUND_JOB_NAMES = {\n  A: "quill-record-repair",\n} as const;\n',
      });
      // Control: the same tree with a valid declaration reads the word and reports the job name.
      const good = tree(files({ vendor: ["quill"], domain: [] }));
      try {
        expect(run(good, [])).toEqual([`violation src/lib/job-names.ts:2 quill-record-repair (quill)`]);
      } finally {
        rmSync(good, { recursive: true, force: true });
      }
      // A forbidden `reason` next to a word: the loader leaves the pack's words out and returns a problem.
      const bad = tree(files({ vendor: ["quill"], domain: [], reason: "a reason no word-declaring pack may give" }));
      try {
        const out = run(bad, []);
        expect(out.length).toBe(1);
        expect(out[0]).toMatch(/^threw: \[core-extension-border\] the border words are incomplete: 1 problem\(s\)/);
        expect(out[0]).toContain("@example-org/quill-ledger-connector: cinatra.borderWords.reason is only for a pack that declares no word");
        expect(out[0]).toContain("vendor-token-core-gate.mjs) reports them in full");
      } finally {
        rmSync(bad, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 60_000);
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
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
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
    }, 60_000);
  });
});

// cinatra#4873, stage 3: `registry-word-in-core` for host capability ids, recorded under its own rule id
// `registry-word-in-core-capability-id` (the base already ratchets `registry-word-in-core`, so its
// entries cannot grow). The values of the exported top-level `const HOST_CONNECTOR_SERVICE_CAPABILITIES
// = { ... }` carry no border word as a whole sub-token. Same declaration reading as stage 2. Every case
// compares whole lists; on a tree without the stage a case fails by assertion.
describe("core/extension border — registry-word-in-core (capability ids)", () => {
  const RULE = "registry-word-in-core-capability-id";
  const NAME = "HOST_CONNECTOR_SERVICE_CAPABILITIES";
  type Caps = {
    scanCapabilityIdDeclarations?: (input: { file: string; text: string; words: { vendor: string[]; domain: string[] } }) => {
      findings: Finding[];
      declarations: number;
    };
    scanRepository: (input: Record<string, unknown>) => { violations: Finding[]; stale: string[]; findings: Finding[] };
  };
  const WORDS = { vendor: ["quill"], domain: ["tide"] };
  const caps = (text: string, file = "packages/sdk-example/src/services-contract.ts"): string[] => {
    const run = (gate as unknown as Caps).scanCapabilityIdDeclarations;
    if (!run) return ["not a function"];
    try {
      const r = run({ file, text, words: WORDS });
      return [`declarations ${r.declarations}`, ...r.findings.map((f) => `${f.rule} ${f.line} ${f.detail}`)];
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };

  it("reports a capability id whose sub-token is a border word of either list, prefixed or not", () => {
    const text = [
      `export const ${NAME} = {`,
      '  a: "@example-org/host:quill-connection",',
      "  b: `@example-org/host:tide_routing`,",
      '  c: "@example-org/host:quilled-config",',
      '  d: "@example-org/host:secrets-codec",',
      '  e: "tideQuillGate",',
      "} as const;",
    ].join("\n");
    expect(caps(text)).toEqual([
      "declarations 1",
      `${RULE} 2 @example-org/host:quill-connection (quill)`,
      `${RULE} 3 @example-org/host:tide_routing (tide)`,
      `${RULE} 6 tideQuillGate (quill, tide)`,
    ]);
  });

  it("fails a value or a declaration of a form it does not read yet, with its line", () => {
    const text = [
      'const PREFIX = "@example-org/host:";',
      `export const ${NAME} = {`,
      "  a: PREFIX,",
      "  b: `${PREFIX}quill`,",
      '  c: "@example-org/host:generic",',
      "};",
    ].join("\n");
    expect(caps(text)).toEqual(["declarations 1", `${RULE} 3 form not read yet: a`, `${RULE} 4 form not read yet: b`]);
    expect(caps(`export let ${NAME} = { a: "quill-x" };\n`)).toEqual([
      "declarations 1",
      `${RULE} 1 form not read yet: ${NAME} (declared with let)`,
    ]);
    expect(caps(`export const ${NAME} = makeIds();\n`)).toEqual([
      "declarations 1",
      `${RULE} 1 form not read yet: ${NAME} (its value is not an object literal)`,
    ]);
  });

  it("reads a const exported by a local export list; does not judge a re-export, a non-exported const or the job names", () => {
    expect(caps(`const ${NAME} = { a: "quill-x" };\nexport { ${NAME} };\n`)).toEqual(["declarations 1", `${RULE} 1 quill-x (quill)`]);
    const none = ["declarations 0"];
    expect(caps(`export { ${NAME} } from "./services-contract";\n`)).toEqual(none);
    expect(caps(`const ${NAME} = { a: "quill-x" };\nexport const X = 1;\n`)).toEqual(none);
    expect(caps(`const IDS = { a: "quill-x" };\nexport { IDS as ${NAME} };\n`)).toEqual(none);
    expect(caps('export const BACKGROUND_JOB_NAMES = { a: "quill-x" };\n')).toEqual(none);
    expect(caps(`export const ${NAME} = { a: "quill-x" };\n`, "packages/sdk-example/src/services-contract.d.ts")).toEqual(none);
  });

  describe("the ledger of this rule", () => {
    const KEY = "packages/sdk-example/src/services-contract.ts::@example-org/host:quill-connection (quill)";
    const e = (rule: string, key: string) => ({ rule, key, reason: "a standing capability id recorded in a fixture ledger" });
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

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 2's rule stays closed", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(RULE, KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(RULE, KEY)], [e(RULE, KEY), e(RULE, `${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const stage2 = growth(withoutRule, [], [e("registry-word-in-core", KEY)]);
      expect(stage2.growth).toEqual([`new entry: registry-word-in-core::${KEY}`]);
    });

    const tree = (files: Record<string, string>) => {
      const root = mkdtempSync(path.join(tmpdir(), "border-capability-ids-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      return root;
    };
    const run = (root: string, ledger: unknown[]): string[] => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: ledger }));
      try {
        const r = (gate as unknown as Caps).scanRepository({
          repoRoot: root,
          baselinePath,
          ports: false,
          registry: false,
          capabilityIds: true,
          borderWords: WORDS,
        });
        return [
          ...r.violations.filter((f) => f.rule === RULE).map((f) => `violation ${f.file}:${f.line} ${f.detail}`),
          ...r.stale.map((s) => `stale ${s}`),
        ];
      } catch (err) {
        return [`threw: ${(err as Error).message}`];
      }
    };

    it("a fixture tree: an SDK-package id outside the ledger is a violation, and an entry whose id is gone is stale", () => {
      const root = tree({
        "packages/sdk-example/src/services-contract.ts": `export const ${NAME} = {\n  a: "@example-org/host:quill-connection",\n} as const;\n`,
      });
      try {
        const STALE = "packages/sdk-example/src/services-contract.ts::tide-gone (tide)";
        expect(run(root, [e(RULE, STALE)])).toEqual([
          "violation packages/sdk-example/src/services-contract.ts:2 @example-org/host:quill-connection (quill)",
          `stale ${RULE}::${STALE}`,
        ]);
        expect(run(root, [e(RULE, KEY)])).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a recorded host capability id does not make the host's reserved namespace a pack", () => {
      const root = tree({});
      try {
        const hostKey = "packages/sdk-example/src/services-contract.ts::@cinatra-ai/host:quill-connection (quill)";
        const { packs } = gate.loadPackUniverse(root, [e(RULE, hostKey), e("pack-type-id-in-core", "src/a.ts::@cinatra-ai/tide-agent:x")]);
        expect([...packs].sort()).toEqual(["@cinatra-ai/tide-agent", "@example-org/quill-ledger-connector"]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a fixture tree with only a re-export and no declaration fails the check", () => {
      const root = tree({
        "src/lib/services.ts": `export { ${NAME} } from "./contract";\n`,
        "packages/sdk-example/src/other.ts": 'export const IDS = { a: "@example-org/host:quill-connection" };\n',
      });
      try {
        const out = run(root, []);
        expect(out.length === 1 && new RegExp(`no declaration of \`${NAME}\``).test(out[0]) ? "fails closed" : out).toBe("fails closed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded, nothing else is, and the SDK package is read", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.some((k) => k.startsWith("packages/sdk-extensions/src/"))).toBe(true);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 60_000);
  });
});

// cinatra#4873, stage 4: `registry-word-in-core-capability-argument`. The first argument of a call of
// the host's capability registry functions is read with the parser: a literal id is judged for border
// words, a reference is not judged, every other form is "form not read yet". On a tree without the
// reading every case fails by assertion.
describe("core/extension border — registry-word-in-core (capability id arguments)", () => {
  const RULE = "registry-word-in-core-capability-argument";
  type Args = {
    scanCapabilityIdArguments?: (input: { file: string; text: string; words: { vendor: string[]; domain: string[] } }) => {
      findings: Finding[];
      calls: number;
    };
    scanRepository: (input: Record<string, unknown>) => { violations: Finding[]; stale: string[]; findings: Finding[] };
  };
  const WORDS = { vendor: ["quill"], domain: ["tide"] };
  const args = (text: string, file = "src/lib/register-example-providers.ts"): string[] => {
    const run = (gate as unknown as Args).scanCapabilityIdArguments;
    if (!run) return ["not a function"];
    try {
      const r = run({ file, text, words: WORDS });
      return [`calls ${r.calls}`, ...r.findings.map((f) => `${f.rule} ${f.line} ${f.detail}`)];
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };

  it("reports a literal id with a border word of either list, at both functions and every callee form it reads", () => {
    const text = [
      'registerCapabilityProvider("quill-connector", { packageName: "x", impl: {} });',
      "resolveCapabilityProviders(`@example-org/host:tide_routing`);",
      'registry.resolveCapabilityProviders("tideQuillGate" as const);',
      'maybe?.registerCapabilityProvider("quilled-config", provider);',
      'resolveCapabilityProviders("generic-presence");',
      'resolveCapabilityProviders("quill-connector");',
    ].join("\n");
    expect(args(text)).toEqual([
      "calls 6",
      `${RULE} 1 quill-connector (quill)`,
      `${RULE} 2 @example-org/host:tide_routing (tide)`,
      `${RULE} 3 tideQuillGate (quill, tide)`,
      `${RULE} 6 quill-connector (quill) (occurrence 2)`,
    ]);
  });

  it("does not judge a reference; fails every other form at the first argument with its line", () => {
    const text = [
      "resolveCapabilityProviders(QUILL_CAPABILITY);",
      "registerCapabilityProvider(HOST_CONNECTOR_SERVICE_CAPABILITIES.quillRouting, provider);",
      "resolveCapabilityProviders(`${PREFIX}quill`);",
      'resolveCapabilityProviders("quill-" + suffix);',
      'resolveCapabilityProviders(IDS["quill"]);',
      "resolveCapabilityProviders(...ids);",
      "resolveCapabilityProviders();",
    ].join("\n");
    expect(args(text)).toEqual([
      "calls 7",
      `${RULE} 3 form not read yet: resolveCapabilityProviders(\`\${PREFIX}quill\`)`,
      `${RULE} 4 form not read yet: resolveCapabilityProviders("quill-" + suffix)`,
      `${RULE} 5 form not read yet: resolveCapabilityProviders(IDS["quill"])`,
      `${RULE} 6 form not read yet: resolveCapabilityProviders(...ids)`,
      `${RULE} 7 form not read yet: resolveCapabilityProviders()`,
    ]);
  });

  it("reads no other function, no other argument, no declaration file and no fixture module", () => {
    expect(args('registerProvider("quill-x", p);\nresolveProviders("quill-x");\n')).toEqual(["calls 0"]);
    expect(args('registerCapabilityProvider(ID, { packageName: "quill-x" });\n')).toEqual(["calls 1"]);
    expect(args('declare function f(): void;\nresolveCapabilityProviders("quill-x");\n', "src/lib/example.d.ts")).toEqual(["calls 0"]);
    expect(args('resolveCapabilityProviders("quill-x");\n', "src/lib/fixtures.ts")).toEqual(["calls 0"]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/register-example-providers.ts::quill-connector (quill)";
    const e = (rule: string, key: string) => ({ rule, key, reason: "a standing capability id argument recorded in a fixture ledger" });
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

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 3's rule stays closed", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(RULE, KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(RULE, KEY)], [e(RULE, KEY), e(RULE, `${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const stage3 = growth(withoutRule, [], [e("registry-word-in-core-capability-id", KEY)]);
      expect(stage3.growth).toEqual([`new entry: registry-word-in-core-capability-id::${KEY}`]);
    });

    const tree = (files: Record<string, string>) => {
      const root = mkdtempSync(path.join(tmpdir(), "border-capability-args-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      return root;
    };
    const run = (root: string, ledger: unknown[]): string[] => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: ledger }));
      try {
        const r = (gate as unknown as Args).scanRepository({
          repoRoot: root,
          baselinePath,
          ports: false,
          registry: false,
          capabilityIds: false,
          capabilityArguments: true,
          borderWords: WORDS,
        });
        return [
          ...r.violations.filter((f) => f.rule === RULE).map((f) => `violation ${f.file}:${f.line} ${f.detail}`),
          ...r.stale.map((s) => `stale ${s}`),
        ];
      } catch (err) {
        return [`threw: ${(err as Error).message}`];
      }
    };

    it("a fixture tree: a literal id outside the ledger is a violation, and an entry whose id is gone is stale", () => {
      const root = tree({
        "src/lib/register-example-providers.ts": 'registerCapabilityProvider("quill-connector", provider);\n',
      });
      try {
        const STALE = "src/lib/register-example-providers.ts::tide-gone (tide)";
        expect(run(root, [e(RULE, STALE)])).toEqual([
          "violation src/lib/register-example-providers.ts:1 quill-connector (quill)",
          `stale ${RULE}::${STALE}`,
        ]);
        expect(run(root, [e(RULE, KEY)])).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a fixture tree with no call of the registry functions fails the check", () => {
      const root = tree({ "src/lib/other.ts": 'registerProvider("quill-connector", provider);\n' });
      try {
        const out = run(root, []);
        expect(out.length === 1 && /no call of registerCapabilityProvider or resolveCapabilityProviders/.test(out[0]) ? "fails closed" : out).toBe(
          "fails closed",
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found.length).toBeGreaterThan(0);
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 60_000);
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
        const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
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
    }, 60_000);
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
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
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
    }, 60_000);
  });
});

// cinatra#4531, stage 6: `pack-slug-in-core-config-json`. Core's own `.json` files under the root
// directory config/, at any depth, are read with stage 4's reading under their own rule id. The set
// read is the directory walk at run time (no file is excluded by path); the build config manifest's
// two generator input lists are left out by exact JSON Pointer. On a tree without the reading every
// case fails by assertion.
describe("core/extension border — pack-slug-in-core-config-json", () => {
  const RULE = "pack-slug-in-core-config-json";
  const SCOPED = "@example-org/quill-ledger-connector";
  const QUILL = "quill-ledger-connector (@example-org/quill-ledger-connector)";
  const MANIFEST = "config/build-config.manifest.json";
  type Config = { CONFIG_JSON_EXCLUDED_POINTERS?: Map<string, string[]> };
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
      const r = gate.scanRepository({ repoRoot: root, baselinePath, ports: false });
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

  it("does not read the build config manifest's two generator lists, and reads the rest of it", () => {
    const pointers = (gate as unknown as Config).CONFIG_JSON_EXCLUDED_POINTERS;
    expect(pointers ? Object.fromEntries(pointers) : "not a map").toEqual({
      [MANIFEST]: ["/tsconfigPaths", "/nextTranspilePackages"],
    });
    const manifest = JSON.stringify({
      "//": ["Generated INTO: tsconfig.json compilerOptions.paths"],
      tsconfigPaths: [{ alias: SCOPED, target: "./extensions/example-org/quill-ledger-connector/src/index.ts" }],
      nextServerExternalPackages: [{ package: SCOPED }],
      nextTranspilePackages: [{ package: SCOPED }],
    });
    expect(configFindings({ [MANIFEST]: manifest })).toEqual([`${MANIFEST}:1 ${QUILL} at /nextServerExternalPackages/0/package`]);
    // The pointers bind one exact path: the same places in another config file are read.
    expect(configFindings({ "config/other/build-config.manifest.json": manifest })).toEqual([
      `config/other/build-config.manifest.json:1 ${QUILL} at /nextServerExternalPackages/0/package`,
      `config/other/build-config.manifest.json:1 ${QUILL} at /nextTranspilePackages/0/package`,
      `config/other/build-config.manifest.json:1 ${QUILL} at /tsconfigPaths/0/alias`,
      `config/other/build-config.manifest.json:1 ${QUILL} at /tsconfigPaths/0/target`,
    ]);
  });

  it("does not read a manifest comment entry that names a pack, and reads a package beside it and a comment key elsewhere", () => {
    const manifest = JSON.stringify({
      tsconfigPaths: [],
      nextServerExternalPackages: [
        { comment: SCOPED },
        { package: SCOPED },
        { comment: "both keys", package: SCOPED },
      ],
      nextTranspilePackages: [{ comment: SCOPED }],
      other: [{ comment: SCOPED }],
    });
    const elsewhere = JSON.stringify({ nextServerExternalPackages: [{ comment: SCOPED }] });
    expect(configFindings({ [MANIFEST]: manifest, "config/other.json": elsewhere })).toEqual([
      `${MANIFEST}:1 ${QUILL} at /nextServerExternalPackages/1/package`,
      `${MANIFEST}:1 ${QUILL} at /nextServerExternalPackages/2/package`,
      `${MANIFEST}:1 ${QUILL} at /other/0/comment`,
      `config/other.json:1 ${QUILL} at /nextServerExternalPackages/0/comment`,
    ]);
  });

  it("the generator still renders a `comment` entry of both lists only as a comment line", async () => {
    const generator = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts", "config", "generate-build-config.mjs")).href)) as {
      validateManifest: (m: unknown) => unknown;
      renderNextArrayBody: (items: unknown[], indent?: string) => string;
    };
    const items = [{ comment: SCOPED }];
    expect(() => generator.validateManifest({ tsconfigPaths: [], nextServerExternalPackages: items, nextTranspilePackages: items })).not.toThrow();
    expect(generator.renderNextArrayBody(items, "")).toBe(`// ${SCOPED}`);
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

    it("the real tree: every finding of the rule is recorded, and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found).toContain(
        "config/skill-packaging-legacy-exceptions.json::media-transcript-agent (@cinatra-ai/media-transcript-agent) at /embeddedSkills/0",
      );
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 60_000);
  });
});

// cinatra#4873, stage 5: `registry-word-in-core-capability-constant`. A top-level exported const whose
// name ends with `_CAPABILITY` or `_CAPABILITY_ID` is read with the parser: a literal value is judged
// for border words, every other form on a matching name is "form not read yet". On a tree without the
// reading every case fails by assertion.
describe("core/extension border — registry-word-in-core (capability constants)", () => {
  const RULE = "registry-word-in-core-capability-constant";
  type Consts = {
    scanCapabilityIdConstants?: (input: { file: string; text: string; words: { vendor: string[]; domain: string[] } }) => {
      findings: Finding[];
      constants: number;
    };
    scanRepository: (input: Record<string, unknown>) => { violations: Finding[]; stale: string[]; findings: Finding[] };
  };
  const WORDS = { vendor: ["quill"], domain: ["tide"] };
  const consts = (text: string, file = "packages/sdk-extensions/src/example-contract.ts"): string[] => {
    const run = (gate as unknown as Consts).scanCapabilityIdConstants;
    if (!run) return ["not a function"];
    try {
      const r = run({ file, text, words: WORDS });
      return [`constants ${r.constants}`, ...r.findings.map((f) => `${f.rule} ${f.line} ${f.detail}`)];
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };

  it("reports a literal value with a border word of either list; a neutral value passes", () => {
    const text = [
      'export const QUILL_CONNECTOR_CAPABILITY = "quill-connector";',
      'export const GENERIC_PRESENCE_CAPABILITY_ID = "generic-presence";',
      'export const TIDE_ROUTING_CAPABILITY_ID = "@example-org/host:tide_routing";',
    ].join("\n");
    expect(consts(text)).toEqual([
      "constants 3",
      `${RULE} 1 QUILL_CONNECTOR_CAPABILITY = quill-connector (quill)`,
      `${RULE} 3 TIDE_ROUTING_CAPABILITY_ID = @example-org/host:tide_routing (tide)`,
    ]);
  });

  it("reads each accepted value form, and every name of one statement", () => {
    const text = [
      "export const TEMPLATE_CAPABILITY = `quill-template`;",
      'export const AS_CONST_CAPABILITY = "quill-as" as const;',
      'export const SATISFIES_CAPABILITY_ID = "tide-satisfies" satisfies string;',
      'export const PARENS_CAPABILITY = ("quill-parens");',
      'export const FIRST_CAPABILITY = "quill-first", SECOND_CAPABILITY_ID = "tide-second", OTHER_NAME = "quill-other";',
    ].join("\n");
    expect(consts(text)).toEqual([
      "constants 6",
      `${RULE} 1 TEMPLATE_CAPABILITY = quill-template (quill)`,
      `${RULE} 2 AS_CONST_CAPABILITY = quill-as (quill)`,
      `${RULE} 3 SATISFIES_CAPABILITY_ID = tide-satisfies (tide)`,
      `${RULE} 4 PARENS_CAPABILITY = quill-parens (quill)`,
      `${RULE} 5 FIRST_CAPABILITY = quill-first (quill)`,
      `${RULE} 5 SECOND_CAPABILITY_ID = tide-second (tide)`,
    ]);
  });

  it("fails every other form on a matching name as form not read yet, with its line", () => {
    const text = [
      "export const SUBST_CAPABILITY = `${PREFIX}quill`;",
      'export const JOINED_CAPABILITY_ID = "quill-" + suffix;',
      'export const OBJECT_CAPABILITY = { id: "generic" };',
      "export const REF_CAPABILITY = OTHER_ID;",
      'export let LET_CAPABILITY = "generic";',
      "export const { DESTRUCTURED_CAPABILITY } = ids;",
      "export declare const AMBIENT_CAPABILITY_ID: string;",
    ].join("\n");
    expect(consts(text)).toEqual([
      "constants 7",
      `${RULE} 1 form not read yet: SUBST_CAPABILITY (its value is \`\${PREFIX}quill\`)`,
      `${RULE} 2 form not read yet: JOINED_CAPABILITY_ID (its value is "quill-" + suffix)`,
      `${RULE} 3 form not read yet: OBJECT_CAPABILITY (its value is { id: "generic" })`,
      `${RULE} 4 form not read yet: REF_CAPABILITY (its value is OTHER_ID)`,
      `${RULE} 5 form not read yet: LET_CAPABILITY (declared with let)`,
      `${RULE} 6 form not read yet: DESTRUCTURED_CAPABILITY (bound by a destructuring)`,
      `${RULE} 7 form not read yet: AMBIENT_CAPABILITY_ID (declared without a value)`,
    ]);
  });

  it("reads no constant it does not export on its statement, no re-export, no other suffix and no object member", () => {
    const text = [
      'const LOCAL_CAPABILITY = "quill-local";',
      'const LISTED_CAPABILITY = "quill-listed";',
      "export { LISTED_CAPABILITY };",
      'export { REEXPORTED_CAPABILITY } from "./other-contract";',
      'export const QUILL_CAPABILITIES = "quill-plural";',
      'export const QUILL_CAPABILITY_IDS = "quill-ids";',
      'export const QUILL_CAPABILITY_KEY = "quill-key";',
      'export const IDS = { QUILL_CAPABILITY: "quill-member" };',
      'export function f() { const INNER_CAPABILITY = "quill-inner"; return INNER_CAPABILITY; }',
    ].join("\n");
    expect(consts(text)).toEqual(["constants 0"]);
  });

  it("leaves the stage 3 const object to stage 3, and reads no declaration file and no fixture module", () => {
    expect(consts('export const HOST_CONNECTOR_SERVICE_CAPABILITIES = { quillRouting: "quill-routing" } as const;\n')).toEqual([
      "constants 0",
    ]);
    expect(consts('export declare const QUILL_CAPABILITY = "quill-x";\n', "packages/sdk-extensions/src/example.d.ts")).toEqual([
      "constants 0",
    ]);
    expect(consts('export const QUILL_CAPABILITY = "quill-x";\n', "src/lib/fixtures.ts")).toEqual(["constants 0"]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "packages/sdk-extensions/src/example-contract.ts::QUILL_CONNECTOR_CAPABILITY = quill-connector (quill)";
    const e = (rule: string, key: string) => ({ rule, key, reason: "a standing capability constant recorded in a fixture ledger" });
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

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 4's rule stays closed", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(RULE, KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(RULE, KEY)], [e(RULE, KEY), e(RULE, `${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const stage4 = growth(withoutRule, [], [e("registry-word-in-core-capability-argument", KEY)]);
      expect(stage4.growth).toEqual([`new entry: registry-word-in-core-capability-argument::${KEY}`]);
    });

    const tree = (files: Record<string, string>) => {
      const root = mkdtempSync(path.join(tmpdir(), "border-capability-consts-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      return root;
    };
    const run = (root: string, ledger: unknown[]): string[] => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: ledger }));
      try {
        const r = (gate as unknown as Consts).scanRepository({
          repoRoot: root,
          baselinePath,
          ports: false,
          registry: false,
          capabilityIds: false,
          capabilityArguments: false,
          capabilityConstants: true,
          borderWords: WORDS,
        });
        return [
          ...r.violations.filter((f) => f.rule === RULE).map((f) => `violation ${f.file}:${f.line} ${f.detail}`),
          ...r.stale.map((s) => `stale ${s}`),
        ];
      } catch (err) {
        return [`threw: ${(err as Error).message}`];
      }
    };

    it("a fixture tree: a constant outside the ledger is a violation, and an entry whose constant is gone is stale", () => {
      const root = tree({
        "packages/sdk-extensions/src/example-contract.ts": 'export const QUILL_CONNECTOR_CAPABILITY = "quill-connector";\n',
      });
      try {
        const STALE = "packages/sdk-extensions/src/example-contract.ts::TIDE_GONE_CAPABILITY = tide-gone (tide)";
        expect(run(root, [e(RULE, STALE)])).toEqual([
          "violation packages/sdk-extensions/src/example-contract.ts:1 QUILL_CONNECTOR_CAPABILITY = quill-connector (quill)",
          `stale ${RULE}::${STALE}`,
        ]);
        expect(run(root, [e(RULE, KEY)])).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a fixture tree with no exported capability constant fails the check", () => {
      const root = tree({ "src/lib/other.ts": 'const QUILL_CONNECTOR_CAPABILITY = "quill-connector";\n' });
      try {
        const out = run(root, []);
        expect(out.length === 1 && /no exported top-level constant named/.test(out[0]) ? "fails closed" : out).toBe("fails closed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found).toContain(
        "packages/sdk-extensions/src/host-connector-services-contract.ts::CRM_POINTER_WRITER_CAPABILITY = crm-pointer-writer (crm)",
      );
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 60_000);
  });
});

// cinatra#4873, stage 6: `registry-word-in-core-capability-local-constant`. A top-level const WITHOUT the
// `export` keyword on its statement, whose name ends with `_CAPABILITY` or `_CAPABILITY_ID`, is read with
// stage 5's reading. The `export` keyword decides the owner: stage 5 reads the exported statements, stage 6
// every other top-level statement (also a name a later `export { X }` list exports). On a tree without the
// reading every case fails by assertion.
describe("core/extension border — registry-word-in-core (local capability constants)", () => {
  const RULE = "registry-word-in-core-capability-local-constant";
  const STAGE5 = "registry-word-in-core-capability-constant";
  type Scan = (input: { file: string; text: string; words: { vendor: string[]; domain: string[] } }) => {
    findings: Finding[];
    constants: number;
  };
  type Locals = {
    scanCapabilityIdLocalConstants?: Scan;
    scanCapabilityIdConstants?: Scan;
    scanRepository: (input: Record<string, unknown>) => { violations: Finding[]; stale: string[]; findings: Finding[] };
  };
  const WORDS = { vendor: ["quill"], domain: ["tide"] };
  const read = (name: "scanCapabilityIdLocalConstants" | "scanCapabilityIdConstants", text: string, file: string): string[] => {
    const run = (gate as unknown as Locals)[name];
    if (!run) return ["not a function"];
    try {
      const r = run({ file, text, words: WORDS });
      return [`constants ${r.constants}`, ...r.findings.map((f) => `${f.rule} ${f.line} ${f.detail}`)];
    } catch (e) {
      return [`threw: ${(e as Error).message}`];
    }
  };
  const locals = (text: string, file = "src/lib/example-providers.ts") => read("scanCapabilityIdLocalConstants", text, file);

  it("reports a literal value with a border word of either list; a neutral value passes", () => {
    const text = [
      'const QUILL_CONNECTION_CAPABILITY = "@example-org/host:quill-connection";',
      'const GENERIC_PREFILL_CAPABILITY = "skill.prefill-generation";',
      'const TIDE_ROUTING_CAPABILITY_ID = "tide-routing";',
    ].join("\n");
    expect(locals(text)).toEqual([
      "constants 3",
      `${RULE} 1 QUILL_CONNECTION_CAPABILITY = @example-org/host:quill-connection (quill)`,
      `${RULE} 3 TIDE_ROUTING_CAPABILITY_ID = tide-routing (tide)`,
    ]);
  });

  it("reads each accepted value form of stage 5, and every name of one statement", () => {
    const text = [
      "const TEMPLATE_CAPABILITY = `quill-template`;",
      'const AS_CONST_CAPABILITY = "quill-as" as const;',
      'const SATISFIES_CAPABILITY_ID = "tide-satisfies" satisfies string;',
      'const PARENS_CAPABILITY = ("quill-parens");',
      'const BANG_CAPABILITY = ("quill-bang" as string)!;',
      'const FIRST_CAPABILITY = "quill-first", SECOND_CAPABILITY_ID = "tide-second", OTHER_NAME = "quill-other";',
    ].join("\n");
    expect(locals(text)).toEqual([
      "constants 7",
      `${RULE} 1 TEMPLATE_CAPABILITY = quill-template (quill)`,
      `${RULE} 2 AS_CONST_CAPABILITY = quill-as (quill)`,
      `${RULE} 3 SATISFIES_CAPABILITY_ID = tide-satisfies (tide)`,
      `${RULE} 4 PARENS_CAPABILITY = quill-parens (quill)`,
      `${RULE} 5 BANG_CAPABILITY = quill-bang (quill)`,
      `${RULE} 6 FIRST_CAPABILITY = quill-first (quill)`,
      `${RULE} 6 SECOND_CAPABILITY_ID = tide-second (tide)`,
    ]);
  });

  it("fails every other form on a matching name as form not read yet, let and var included", () => {
    const text = [
      "const SUBST_CAPABILITY = `${PREFIX}quill`;",
      'const JOINED_CAPABILITY_ID = "quill-" + suffix;',
      "const REF_CAPABILITY = OTHER_ID;",
      'let LET_CAPABILITY = "generic";',
      'var VAR_CAPABILITY_ID = "generic";',
      "const { DESTRUCTURED_CAPABILITY } = ids;",
      "declare const AMBIENT_CAPABILITY_ID: string;",
    ].join("\n");
    expect(locals(text)).toEqual([
      "constants 7",
      `${RULE} 1 form not read yet: SUBST_CAPABILITY (its value is \`\${PREFIX}quill\`)`,
      `${RULE} 2 form not read yet: JOINED_CAPABILITY_ID (its value is "quill-" + suffix)`,
      `${RULE} 3 form not read yet: REF_CAPABILITY (its value is OTHER_ID)`,
      `${RULE} 4 form not read yet: LET_CAPABILITY (declared with let)`,
      `${RULE} 5 form not read yet: VAR_CAPABILITY_ID (declared with var)`,
      `${RULE} 6 form not read yet: DESTRUCTURED_CAPABILITY (bound by a destructuring)`,
      `${RULE} 7 form not read yet: AMBIENT_CAPABILITY_ID (declared without a value)`,
    ]);
  });

  it("reads no constant inside a function, class or block, no other suffix, no object member and no export list", () => {
    const text = [
      'function f() { const INNER_CAPABILITY = "quill-inner"; return INNER_CAPABILITY; }',
      'class C { m() { const METHOD_CAPABILITY = "quill-method"; return METHOD_CAPABILITY; } }',
      '{ const BLOCK_CAPABILITY = "quill-block"; }',
      'const QUILL_CAPABILITIES = "quill-plural";',
      'const QUILL_CAPABILITY_KEY = "quill-key";',
      'const IDS = { QUILL_CAPABILITY: "quill-member" };',
      'export { REEXPORTED_CAPABILITY } from "./other-providers";',
    ].join("\n");
    expect(locals(text)).toEqual(["constants 0"]);
  });

  it("leaves an exported statement to stage 5 only: no declaration is read under both rule ids", () => {
    const text = 'export const QUILL_EXPORTED_CAPABILITY = "quill-exported";\n';
    expect(locals(text)).toEqual(["constants 0"]);
    expect(read("scanCapabilityIdConstants", text, "src/lib/example-providers.ts")).toEqual([
      "constants 1",
      `${STAGE5} 1 QUILL_EXPORTED_CAPABILITY = quill-exported (quill)`,
    ]);
  });

  it("reads a top-level const that a later export list exports, and stage 5 does not", () => {
    const text = ['const QUILL_LISTED_CAPABILITY = "quill-listed";', "export { QUILL_LISTED_CAPABILITY };"].join("\n");
    expect(locals(text)).toEqual(["constants 1", `${RULE} 1 QUILL_LISTED_CAPABILITY = quill-listed (quill)`]);
    expect(read("scanCapabilityIdConstants", text, "src/lib/example-providers.ts")).toEqual(["constants 0"]);
  });

  it("reads no declaration file and no fixture module", () => {
    expect(locals('declare const QUILL_CAPABILITY: "quill-x";\n', "src/lib/example.d.ts")).toEqual(["constants 0"]);
    expect(locals('const QUILL_CAPABILITY = "quill-x";\n', "src/lib/fixtures.ts")).toEqual(["constants 0"]);
  });

  describe("the ledger of this rule", () => {
    const KEY = "src/lib/example-providers.ts::QUILL_CONNECTION_CAPABILITY = @example-org/host:quill-connection (quill)";
    const e = (rule: string, key: string) => ({ rule, key, reason: "a standing local capability constant recorded in a fixture ledger" });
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

    it("is a rule of its own: seeded once against a base that does not list it, then shrink-only; stage 5's rule stays closed", () => {
      expect(gate.KNOWN_RULES.has(RULE)).toBe(true);
      const withoutRule = [...gate.KNOWN_RULES].filter((r) => r !== RULE);
      expect(growth(withoutRule, [], [e(RULE, KEY)]).ok).toBe(true);
      const grew = growth([...gate.KNOWN_RULES], [e(RULE, KEY)], [e(RULE, KEY), e(RULE, `${KEY} (occurrence 2)`)]);
      expect(grew.growth).toEqual([`new entry: ${RULE}::${KEY} (occurrence 2)`]);
      const stage5 = growth(withoutRule, [], [e(STAGE5, KEY)]);
      expect(stage5.growth).toEqual([`new entry: ${STAGE5}::${KEY}`]);
    });

    const tree = (files: Record<string, string>) => {
      const root = mkdtempSync(path.join(tmpdir(), "border-capability-locals-"));
      const put = (f: string, text: string) => {
        mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        writeFileSync(path.join(root, f), text);
      };
      spawnSync("git", ["init", "-q"], { cwd: root });
      const lock = JSON.stringify({ packages: [{ packageName: "@example-org/quill-ledger-connector" }] });
      put("cinatra-required-extensions.lock.json", lock);
      put("cinatra-dev-extensions.lock.json", lock);
      put(
        "packages/agents/src/synthetic-kind-table.ts",
        'const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: string }>> = {\n  "list-picker": { renderer: "x" },\n};\n',
      );
      for (const [f, text] of Object.entries(files)) put(f, text);
      return root;
    };
    const run = (root: string, ledger: unknown[]): string[] => {
      const baselinePath = path.join(root, "ledger.json");
      writeFileSync(baselinePath, JSON.stringify({ rules: [...gate.KNOWN_RULES], entries: ledger }));
      try {
        const r = (gate as unknown as Locals).scanRepository({
          repoRoot: root,
          baselinePath,
          ports: false,
          registry: false,
          capabilityIds: false,
          capabilityArguments: false,
          capabilityConstants: false,
          capabilityLocalConstants: true,
          borderWords: WORDS,
        });
        return [
          ...r.violations.filter((f) => f.rule === RULE).map((f) => `violation ${f.file}:${f.line} ${f.detail}`),
          ...r.stale.map((s) => `stale ${s}`),
        ];
      } catch (err) {
        return [`threw: ${(err as Error).message}`];
      }
    };

    it("a fixture tree: a constant outside the ledger is a violation, and an entry whose constant is gone is stale", () => {
      const root = tree({
        "src/lib/example-providers.ts": 'const QUILL_CONNECTION_CAPABILITY = "@example-org/host:quill-connection";\n',
      });
      try {
        const STALE = "src/lib/example-providers.ts::TIDE_GONE_CAPABILITY = tide-gone (tide)";
        expect(run(root, [e(RULE, STALE)])).toEqual([
          "violation src/lib/example-providers.ts:1 QUILL_CONNECTION_CAPABILITY = @example-org/host:quill-connection (quill)",
          `stale ${RULE}::${STALE}`,
        ]);
        expect(run(root, [e(RULE, KEY)])).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("a fixture tree with no top-level capability constant outside an export statement fails the check", () => {
      const root = tree({ "src/lib/other.ts": 'export const QUILL_CONNECTION_CAPABILITY = "quill-connection";\n' });
      try {
        const out = run(root, []);
        expect(out.length === 1 && /without `export` on its statement/.test(out[0]) ? "fails closed" : out).toBe("fails closed");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("the real tree: every finding of the rule is recorded and nothing else is", () => {
      const r = gate.scanRepository({ repoRoot: REPO_ROOT, baselinePath: BASELINE_PATH });
      const found = r.findings.filter((f) => f.rule === RULE).map((f) => `${f.file}::${f.detail}`).sort();
      const doc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      expect(doc.rules).toContain(RULE);
      expect(found).toContain("src/lib/connector-client-providers.ts::WORDPRESS_MCP_CAPABILITY = @cinatra-ai/host:wordpress-mcp (wordpress)");
      expect(doc.entries.filter((x: { rule: string }) => x.rule === RULE).map((x: { key: string }) => x.key).sort()).toEqual(found);
    }, 60_000);
  });
});
