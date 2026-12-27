// Direction 6 (cinatra#7514). Catch ordinary changes, including a runner
// disappearing. Deliberately disguising a file is outside this check. Later
// stages cover other filenames, commands built at runtime (scripts or matrices)
// and tests that skip themselves when a database address is missing.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";

export const DB_EXCEPTIONS_FILE = "scripts/audit/db-test-runner-exceptions.json";
const AGENTS = "packages/agents";
const CONFIG = "vitest.integration.config.ts";

export function isDbTest(file) {
  return /\.integration\.test\.tsx?$/.test(file) || /(?:^|\/)__tests__\/integration\/.*\.test\.tsx?$/.test(file);
}

// The same validation applies to the checkout and to bytes from the base.
// Existence and coverage belong only to the checkout verdict.
export function readDbTestExceptions(repoRoot, text) {
  const path = join(repoRoot, DB_EXCEPTIONS_FILE);
  if (text === undefined && !existsSync(path)) return [];
  let entries;
  try {
    entries = JSON.parse(text ?? readFileSync(path, "utf8"))?.exceptions;
  } catch (error) {
    throw new Error(`${DB_EXCEPTIONS_FILE}: restore valid JSON — ${error.message}`);
  }
  if (!Array.isArray(entries)) throw new Error(`${DB_EXCEPTIONS_FILE}: supply an exceptions array`);
  const seen = new Set();
  const errors = [];
  for (const [i, entry] of entries.entries()) {
    const at = `${DB_EXCEPTIONS_FILE}[${i}] ${entry?.file ?? "(missing file)"}`;
    for (const key of ["file", "issue", "reason"]) {
      if (typeof entry?.[key] !== "string" || !entry[key].trim()) errors.push(`${at}: supply a non-empty ${key}`);
    }
    if (entry?.issue && !/^https:\/\/github\.com\/cinatra-ai\/cinatra\/issues\/[1-9]\d*$/.test(entry.issue)) {
      errors.push(`${at}: use a cinatra-ai/cinatra issue URL`);
    }
    if (entry?.file && seen.has(entry.file)) errors.push(`${at}: remove the duplicate entry`);
    seen.add(entry?.file);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return entries;
}

export const dbTestLedger = {
  file: DB_EXCEPTIONS_FILE,
  keys: (text) => readDbTestExceptions("", text).map((e) => e.file),
};

// enforcingRunnerSegments already applied workflowRunsOnChanges and read the
// steps through parsedRunPositions. Its push rule accepts ANY branch. Consult
// only the YAML event value for the narrower scope, never jobs or commands.
function qualifyingWorkflow(path) {
  const on = parseDocument(readFileSync(path, "utf8"), { uniqueKeys: false }).get("on", true)?.toJSON();
  const events = typeof on === "string" ? [on] : on;
  if (Array.isArray(events)) return events.some((e) => ["pull_request", "merge_group", "push"].includes(e));
  return ["pull_request", "merge_group", "push"].some((event) => {
    if (!events || !Object.hasOwn(events, event)) return false;
    const filters = events[event] ?? {};
    if (filters.paths || filters["paths-ignore"] || filters["branches-ignore"]) return false;
    if (event !== "push") return true;
    if (!filters.branches) return !filters.tags && !filters["tags-ignore"];
    return Array.isArray(filters.branches) && filters.branches.includes("main") &&
      filters.branches.every((b) => typeof b === "string" && !b.startsWith("!"));
  });
}

// Row 1. The agents config reuses the unit exclusions minus exactly one glob.
// Resolve that known expression before handing both configs to the gate reader.
function agentsGlobs(r, root) {
  const path = join(root, AGENTS, CONFIG);
  if (!existsSync(path)) return null;
  const source = r.stripLineComments(readFileSync(path, "utf8"));
  const filter = 'const baseExclude = (baseConfig.test?.exclude ?? []) as string[]; ' +
    'const filteredExclude = baseExclude.filter( (entry) => entry !== "**/*.integration.test.ts", );';
  if (!source.replace(/\s+/g, " ").includes(filter)) return r.parseVitestTestGlobs(path, source);
  const base = r.parseVitestTestGlobs(join(root, AGENTS, "vitest.config.ts"));
  const exclude = base.exclude.filter((g) => g !== "**/*.integration.test.ts");
  return r.parseVitestTestGlobs(path, source.replace("exclude: filteredExclude", `exclude: ${JSON.stringify(exclude)}`));
}

function agentsExclusions(r, argv) {
  if (!r.argvNamesConfig(argv, CONFIG)) return null;
  const flags = [];
  const exclude = [];
  for (let i = 0; i < argv.length; i++) {
    const word = r.unquoteWord(argv[i]);
    if (word !== "--exclude" && !word.startsWith("--exclude=")) {
      flags.push(argv[i]);
      continue;
    }
    const glob = r.unquoteWord(word === "--exclude" ? argv[++i] ?? "" : word.slice("--exclude=".length));
    if (!glob || glob.startsWith("-") || /[$`]/.test(glob)) return null;
    exclude.push(glob);
  }
  return r.wholesaleVitestArgv(flags, CONFIG) ? exclude : null;
}

// Row 3. resolveEnforcedPins deliberately drops root Vitest pins. Use its
// underlying pin reader, requiring exact root paths and no narrowing flags.
function rootPins(r, seg, argv) {
  if (r.invocationCannotProveExecution(seg)) return [];
  const words = r.shellTokens(r.stripEnvPrefix(r.stripShellComment(seg)));
  if (words.slice(0, 4).join(" ") !== "pnpm exec vitest run") return [];
  const pins = new Set(r.pinnedTestsInBlock(seg).map(({ token }) => token));
  // A path serving as a flag value (for example --outputFile) is not a pin.
  const other = [];
  for (const [i, word] of argv.entries()) {
    if (!pins.has(r.unquoteWord(word))) other.push(word);
    else if (i && /^-[^=]+$/.test(r.unquoteWord(argv[i - 1])) && argv[i - 1] !== "--no-coverage") return [];
  }
  if (!r.wholesaleVitestArgv(other, null)) return [];
  return [...pins].map((p) => p.replace(/^\.\//, ""));
}

// Readers are injected by the gate so importing the ledger never imports the CLI.
export function auditDbTestRunners(r, repoRoot = r.REPO_ROOT, opts = {}) {
  const dir = join(repoRoot, ".github/workflows");
  const files = new Set((opts.tracked ?? r.trackedTestPaths(repoRoot)).filter(isDbTest));
  const exceptions = readDbTestExceptions(repoRoot);
  const listed = new Set(exceptions.map((e) => e.file));
  const workflows = new Map();
  function qualifies(file) {
    if (!workflows.has(file)) workflows.set(file, qualifyingWorkflow(join(dir, file)));
    return workflows.get(file);
  }
  const segments = (opts.segments ?? [...r.enforcingRunnerSegments(dir)]).filter(({ file }) => qualifies(file));
  const scripts = opts.scripts ?? r.rootPackageScripts(repoRoot);
  const tiers = opts.tier ?? r.auditRootIntegrationTiers(repoRoot, dir, { segments, scripts });
  const wholesale = opts.wholesale ?? r.findWholesalePackageRuns(repoRoot, dir, opts.pkgDirs);
  const rows = { agents: new Set(), tier: new Set(), pin: new Set(), unit: new Set() };
  const exempt = new Map();
  const findings = [];
  // A config or glob the shared reader refuses proves no coverage. Keep the
  // other rows available and name the failed rule alongside uncovered files.
  const refused = new Set();
  function discover(rule, read) {
    try {
      return read();
    } catch (error) {
      refused.add(`${rule}: ${error.message}`);
      return null;
    }
  }
  let agents;
  for (const { seg, cwd } of segments) {
    const run = r.runnerArgv(seg);
    if (run?.runner !== "vitest") continue;
    if (cwd === AGENTS && r.segmentTargetDir(seg, cwd, new Map()) === AGENTS) {
      const excluded = agentsExclusions(r, run.argv);
      if (!excluded) continue;
      if (agents === undefined) agents = discover("agents tier", () => agentsGlobs(r, repoRoot));
      if (!agents?.include) continue;
      const globs = { include: agents.include, exclude: [...agents.exclude, ...excluded] };
      const selected = discover("agents tier including --exclude", () => [...files].filter((file) =>
        file.startsWith(AGENTS + "/") && r.ridesRootVitestRun(file.slice(AGENTS.length + 1), globs)));
      for (const file of selected ?? []) rows.agents.add(file);
    } else if (cwd === "") {
      for (const file of rootPins(r, seg, run.argv)) if (files.has(file)) rows.pin.add(file);
    }
  }

  // Row 2. Direction 4 also accepts direct config invocations. Here only
  // test: scripts reaching the tier (including aggregates) qualify.
  const recorded = new Set(r.readRootTierExceptions(repoRoot).map((e) => e.config));
  for (const config of tiers.tiers) {
    const tier = tiers.enforced.find((t) => t.config === config);
    const runs = tier?.scripts.some((name) => name.startsWith("test:") &&
      segments.some(({ cwd, seg }) => cwd === "" && r.invokesRootSuite(seg, name)));
    if (!runs && !recorded.has(config)) continue;
    const selected = discover(`root test: tier ${config}`, () => {
      const globs = r.parseVitestTestGlobs(join(repoRoot, config));
      // A literal Next.js path can contain [id], unsupported as glob syntax.
      return (globs.include ?? []).filter((file) =>
        files.has(file) && !globs.exclude.some((g) => r.globToRegExp(g).test(file)));
    });
    for (const file of selected ?? []) {
      if (runs) rows.tier.add(file);
      if (recorded.has(config)) exempt.set(file, config);
    }
  }

  // Row 4. A package pin alone is not a wholesale unit suite.
  for (const [pkg, runners] of wholesale) {
    const candidates = [...files].filter((f) => f.startsWith(pkg + "/"));
    if (!candidates.length || ![...runners].some(qualifies)) continue;
    const selected = discover(`unit suite ${pkg}`, () => r.packageDiscoverySet(pkg, candidates, repoRoot));
    for (const file of selected ?? []) rows.unit.add(file);
  }

  const covered = new Set();
  for (const row of Object.values(rows)) {
    for (const file of row) {
      if (covered.has(file)) row.delete(file);
      else covered.add(file);
    }
  }
  for (const file of files) {
    if (!covered.has(file) && !listed.has(file) && !exempt.has(file)) {
      findings.push(`${file}: no blocking runner found by agents (check --exclude), root test: tier, exact root Vitest pin or package unit discovery. Wire a supported run in a blocking step.`);
    }
  }
  for (const file of listed) {
    const remove = `remove it from ${DB_EXCEPTIONS_FILE}`;
    if (!files.has(file) || !existsSync(join(repoRoot, file))) findings.push(`${file}: missing tracked database test, ${remove}`);
    if (covered.has(file)) findings.push(`${file}: already has a runner, ${remove}`);
    if (exempt.has(file)) findings.push(`${file}: recorded twice via ${exempt.get(file)}, ${remove}`);
  }
  return { rows, findings, files, exempt, refused };
}

export function reportDbTestRunners(readers, opts) {
  try {
    const { findings, files, rows, refused } = auditDbTestRunners(readers, readers.REPO_ROOT, opts);
    if (findings.length) {
      console.error("\n✗ database test runner gaps or stale exceptions:");
      for (const finding of findings) console.error(`  - ${finding}`);
      for (const rule of refused) console.error(`  - unable to determine discovery for ${rule}`);
      return false;
    }
    const counts = Object.entries(rows).map(([row, set]) => `${row} ${set.size}`);
    console.log(`✓ ${files.size} database tests accounted for (${counts.join(", ")})`);
    return true;
  } catch (error) {
    console.error(`✗ database test runner audit: ${error.message}`);
    return false;
  }
}
