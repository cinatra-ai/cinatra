// The root integration tests a workflow runs, read from the workflow files as
// parsed YAML (cinatra#5528). Pure functions; the caller parses the files with
// the `yaml` package and passes the documents in. Used by
// scripts/ci/__tests__/required-only-tiers-not-yet-run.test.mjs.
//
// WHAT COUNTS AS A COMMAND. Only `jobs.<job>.steps[].run` strings. A step's
// `name`, `env`, `with` and `if` are never read. The step's (else the job's,
// else the workflow's) `defaults.run.working-directory` / `working-directory`
// is read as the folder the command starts in, not as a command.
//
// A ROOT INTEGRATION TIER (rootIntegrationTiers) is a script of the root
// package.json whose command, split at `&&`, has a part that is a plain
// `vitest run` with `--config vitest/integration/<x>.config.ts`. Its configs are
// those parts' configs; its chained tiers are the parts of the form
// `pnpm [run] <script>` that name another tier.
//
// A STEP RUNS A TIER (tiersInRun) when its `run` string holds
// `pnpm <script>` or `pnpm run <script>` for a tier's script name, as whole
// words (one pattern built from the tier names); and a tier's chained tiers run
// with it. A step also runs a tier when it calls vitest itself, from the
// repository root, with `--config vitest/integration/<x>`: the tiers with that
// config. A config under vitest/integration/ that no tier has is a finding.
//
// A STEP RUNS A ROOT INTEGRATION FILE (vitestCallsInRun) when it calls vitest
// itself, from the repository root, with no config or the root's
// vitest.config.ts, and names a file under src/ that ends in
// `.integration.test.<ext>` or lies under a `__tests__/integration/` folder.
//
// FAIL CLOSED. A vitest call from the root that cannot be read is a finding:
// one with `${{` in it, a file argument with a shell expansion (`$`, a
// backtick), more than one config, or a config that is none of the forms
// above. A `pnpm` or `vitest` command from the root with `${{` in it (a tier
// through a matrix or an expression) is a finding. A package.json script that is no
// tier and chains to one is a finding (it is not read as a tier).
//
// STATED LIMITS. A wrapper program that a step calls and that runs a tier
// inside (a shell or node script) is not read; none exists today (the one
// chain that exists, `test:lifecycle-c-w4` -> `test:typed-promotion-real-writer`,
// is a package.json script and is read as data). A composite action under
// .github/actions/ is not read. A vitest call outside the repository root
// (`cd <dir>`, `pnpm -C`/`--dir`/`--filter`, a step's working-directory) is a
// package suite and is not judged here. A file argument that is a folder is
// read as unit tests. A `pnpm <tier>` after a `cd` into a package is still read
// as the root tier of that name.

export const TIER_CONFIG_RE = /^vitest\/integration\/[A-Za-z0-9._-]+\.config\.ts$/;
export const ROOT_UNIT_CONFIG = "vitest.config.ts";
const ROOT_INTEGRATION_FILE_RE = /^src\/(?:.*\/)?(?:[^/]+\.integration\.test\.[cm]?[jt]sx?|__tests__\/integration\/.+\.test\.[cm]?[jt]sx?)$/;

/** True for a repository-relative path of the form a root integration test file takes. */
export const isRootIntegrationFile = (path) => ROOT_INTEGRATION_FILE_RE.test(path.replace(/^\.\//, ""));

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Shell words of one command text: quotes kept together and removed, nothing expanded. */
export function shellWords(text) {
  const out = [];
  let word = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === "'" || c === '"') {
      const end = text.indexOf(c, i + 1);
      const stop = end < 0 ? text.length : end;
      word = (word ?? "") + text.slice(i + 1, stop);
      i = stop;
    } else if (/\s/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== null) out.push(word);
  return out;
}

/**
 * The commands of a `run` string in order: split at newlines, `;`, `&&`,
 * `||`, `|`, `(` and `)` outside quotes; a backslash-newline joins lines; a
 * `#` that starts a word ends the line.
 */
export function shellCommands(run) {
  const text = String(run).replace(/\\\r?\n/g, " ");
  const out = [];
  let cur = "";
  let quote = null;
  const flush = () => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === "#" && (cur === "" || /\s$/.test(cur))) {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl - 1;
    } else if (c === "\n" || c === ";" || c === "|" || c === "(" || c === ")") {
      flush();
    } else if (c === "&" && text[i + 1] === "&") {
      flush();
      i += 1;
    } else {
      cur += c;
    }
  }
  flush();
  return out;
}

const VITEST_WORD = (w) => w === "vitest" || w.endsWith("/vitest");
const VALUE_FLAGS = new Set(["--config", "-c", "--exclude", "--outputFile", "--reporter", "--shard", "--project", "--root", "-r", "--dir", "--testNamePattern", "-t", "--pool", "--maxWorkers", "--minWorkers", "--environment", "--mode", "--testTimeout"]);

/** The tiers of a root package.json `scripts` object: `Map<script, { configs, chains }>`; and `aggregates`, scripts that are no tier and chain to one. */
export function rootIntegrationTiers(scripts) {
  const tiers = new Map();
  const chainsOf = new Map();
  for (const [name, cmd] of Object.entries(scripts ?? {})) {
    if (typeof cmd !== "string") continue;
    const configs = [];
    const chains = [];
    for (const part of cmd.split("&&")) {
      const w = shellWords(part.trim());
      if (w[0] === "vitest" && w[1] === "run") {
        for (let i = 2; i < w.length; i += 1) {
          const c = w[i] === "--config" || w[i] === "-c" ? w[i + 1] : w[i].startsWith("--config=") ? w[i].slice(9) : null;
          if (c && TIER_CONFIG_RE.test(c)) configs.push(c);
        }
      } else if (w[0] === "pnpm") {
        const at = w[1] === "run" ? 2 : 1;
        if (w[at] && w.length === at + 1) chains.push(w[at]);
      }
    }
    chainsOf.set(name, chains);
    if (configs.length) tiers.set(name, { configs, chains: [] });
  }
  const aggregates = [];
  for (const [name, chains] of chainsOf) {
    const toTiers = chains.filter((c) => tiers.has(c));
    if (tiers.has(name)) tiers.get(name).chains = toTiers;
    else if (toTiers.length) aggregates.push(name);
  }
  return { tiers, aggregates: aggregates.sort() };
}

/** The `run` strings of a parsed workflow: `[{ job, step, run, cwd }]` from jobs.*.steps[].run only. */
export function workflowRuns(doc) {
  const out = [];
  const wfDir = doc?.defaults?.run?.["working-directory"];
  for (const [job, body] of Object.entries(doc?.jobs ?? {})) {
    const jobDir = body?.defaults?.run?.["working-directory"];
    for (const [step, s] of (Array.isArray(body?.steps) ? body.steps : []).entries()) {
      if (typeof s?.run !== "string") continue;
      out.push({ job, step, run: s.run, cwd: String(s["working-directory"] ?? jobDir ?? wfDir ?? "") });
    }
  }
  return out;
}

/** One pattern for `pnpm <tier>` / `pnpm run <tier>` over the tier names, whole words only. */
export function tierPattern(names) {
  const alt = [...names].sort((a, b) => b.length - a.length).map(esc).join("|");
  return new RegExp(`(?<![\\w:.-])pnpm\\s+(?:run\\s+)?(${alt})(?![\\w:.-])`, "g");
}

const normDir = (dir) => {
  const parts = [];
  for (const p of String(dir).split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") parts.pop();
    else parts.push(p);
  }
  return parts.join("/");
};

/**
 * The direct vitest calls of a `run` string: `{ files, configs, unclassified }`.
 * `files`: root integration files named; `configs`: `vitest/integration/` configs
 * of calls from the root; `unclassified`: reasons, one per command that cannot be read.
 */
export function vitestCallsInRun(run, cwd = "") {
  const files = [];
  const configs = [];
  const unclassified = [];
  let dir = normDir(cwd);
  for (const cmd of shellCommands(run)) {
    const w = shellWords(cmd);
    if (w[0] === "cd") {
      dir = w[1] === undefined ? "" : normDir(w[1].startsWith("/") ? w[1] : `${dir}/${w[1]}`);
      continue;
    }
    const at = w.findIndex(VITEST_WORD);
    const pnpmAt = w.indexOf("pnpm");
    if (at < 0 && pnpmAt < 0) continue;
    const before = at >= 0 ? w.slice(0, at) : w;
    const elsewhere = before.some((x) => x === "-C" || x === "--dir" || x === "--filter" || x === "-F" || /^--(?:dir|filter)=/.test(x));
    if (dir !== "" || elsewhere) continue; // a package suite: not judged here
    if (cmd.includes("${{")) {
      unclassified.push(`a pnpm or vitest command from the root with an expression: ${cmd}`);
      continue;
    }
    if (at < 0) continue;
    let i = at + 1;
    if (w[i] === "run") i += 1;
    const given = [];
    const positional = [];
    for (; i < w.length; i += 1) {
      const x = w[i];
      if (x === "--config" || x === "-c") given.push(w[++i]);
      else if (x.startsWith("--config=")) given.push(x.slice(9));
      else if (VALUE_FLAGS.has(x)) i += 1;
      else if (!x.startsWith("-")) positional.push(x);
    }
    if (given.length > 1 || given.some((c) => c === undefined)) {
      unclassified.push(`a vitest call with ${given.length} configs: ${cmd}`);
    } else if (given.length === 1 && TIER_CONFIG_RE.test(given[0].replace(/^\.\//, ""))) {
      configs.push(given[0].replace(/^\.\//, ""));
    } else if (given.length === 0 || given[0].replace(/^\.\//, "") === ROOT_UNIT_CONFIG) {
      const expanded = positional.filter((p) => /[$`]/.test(p));
      if (expanded.length) unclassified.push(`a vitest call with a shell expansion in a file argument: ${cmd}`);
      else files.push(...positional.map((p) => p.replace(/^\.\//, "")).filter(isRootIntegrationFile));
    } else {
      unclassified.push(`a vitest call from the root with a config of no known form (${given[0]}): ${cmd}`);
    }
  }
  return { files, configs, unclassified };
}

/**
 * Everything the parsed workflows run: `{ tiers, files, findings }`.
 * `docs` is `[{ file, doc }]`; `tierInfo` is rootIntegrationTiers' result.
 * `tiers`: Map<tier, Set<where>>; `files`: Map<file, Set<where>>.
 */
export function workflowIntegrationRuns(docs, tierInfo) {
  const { tiers: known, aggregates } = tierInfo;
  const tiers = new Map();
  const files = new Map();
  const findings = aggregates.map((a) => `the package.json script ${a} chains to a root integration tier but is none itself; it is not read`);
  const add = (map, key, where) => map.set(key, (map.get(key) ?? new Set()).add(where));
  const addTier = (tier, where) => {
    if (tiers.get(tier)?.has(where)) return;
    add(tiers, tier, where);
    for (const c of known.get(tier)?.chains ?? []) addTier(c, `${where} via ${tier}`);
  };
  const re = known.size ? tierPattern(known.keys()) : null;
  for (const { file, doc } of docs) {
    for (const r of workflowRuns(doc)) {
      const where = `${file} ${r.job} step ${r.step}`;
      if (re) for (const m of r.run.matchAll(re)) addTier(m[1], where);
      const calls = vitestCallsInRun(r.run, r.cwd);
      for (const f of calls.files) add(files, f, where);
      for (const c of calls.configs) {
        const owners = [...known].filter(([, t]) => t.configs.includes(c)).map(([n]) => n);
        if (!owners.length) findings.push(`${where}: vitest runs ${c}, a tier with no package.json script`);
        for (const o of owners) addTier(o, where);
      }
      for (const u of calls.unclassified) findings.push(`${where}: ${u}`);
    }
  }
  return { tiers, files, findings };
}

/**
 * The verdict: `{ uncovered, stale }`. A tier or file a workflow runs that the
 * required-only run does not cover and the list does not name is uncovered; a
 * listed one that is covered, or that no workflow runs, is stale.
 */
export function judgeCoverage({ runs, coveredTiers, coveredFiles, listed }) {
  const uncovered = [];
  const stale = [];
  for (const [kind, ran, covered, list] of [
    ["tier", runs.tiers, coveredTiers, listed.tiers ?? {}],
    ["file", runs.files, coveredFiles, listed.files ?? {}],
  ]) {
    for (const key of [...ran.keys()].sort()) if (!covered.has(key) && !Object.hasOwn(list, key)) uncovered.push(`${kind} ${key}`);
    for (const key of Object.keys(list).sort()) {
      if (covered.has(key)) stale.push(`${kind} ${key} (the required-only run covers it)`);
      else if (!ran.has(key)) stale.push(`${kind} ${key} (no workflow runs it)`);
    }
  }
  return { uncovered, stale };
}

const ISSUE_RE = /^(?:[a-z0-9._-]+\/)?[a-z0-9._-]+#[1-9][0-9]*$/i;

/** The recorded list `{ note, tiers: { tier: issue }, files: { file: issue } }`; throws on one that is not. */
export function parseNotYetRunList(text) {
  const doc = JSON.parse(text);
  const out = {};
  for (const key of ["tiers", "files"]) {
    const v = doc?.[key];
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`the list has no \`${key}\` object`);
    for (const [k, issue] of Object.entries(v)) if (typeof issue !== "string" || !ISSUE_RE.test(issue)) throw new Error(`the issue of ${k} is not of the form repo#N`);
    out[key] = v;
  }
  return out;
}

/** Growth of the recorded list against its base copy: every tier or file the base does not name. */
export function notYetRunGrowth(base, head) {
  const out = [];
  for (const key of ["tiers", "files"]) for (const k of Object.keys(head[key] ?? {})) if (!Object.hasOwn(base[key] ?? {}, k)) out.push(k);
  return out.sort();
}
