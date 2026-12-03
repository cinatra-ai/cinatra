// EVERY FILE A SCRIPT OF THE gates-pnpm JOB IMPORTS IS MATCHED BY THE
// pnpm_suites FILTER (cinatra#5431, second Done-when line).
//
// What the test reads:
//   - the pnpm_suites patterns, read as gates-pnpm-filter-holds-border-helper-paths
//     reads them (the step `id: filter` of the `changes` job, parsed with `yaml`);
//   - the scripts the `gates-pnpm` job runs, from the `run:` of its steps. Grammar:
//     words are unquoted (backslash escapes), '…' or "…" (no expansion); `&& || ; | & ( ) \n`
//     end a command (`>&` / `<&` stay in a redirection word); `#` starts a comment. Command
//     word = first word after leading `NAME=value`, `if then else elif do while until ! {`,
//     then `pnpm exec` or `npx`. `node` must be followed by a repository file (a leading
//     `./` removed); `pnpm <name>` or `pnpm run <name>` of a root package.json script reads
//     that body by the same grammar, through chains of any length.
//     FAILS CLOSED, naming the command or step: a `node` command whose next word is an
//     option, contains `$`, a backtick or a glob character, or is not a repository file; a
//     command word with `$` or a backtick; a redirection before the command word; a package
//     script cycle; an unterminated quote anywhere in a `run:`; a step with a `node` or
//     `pnpm` command whose working directory (step, job or workflow `defaults.run`) is not
//     the root; a step whose shell is not bash or sh. `echo node <script>` is not a run
//     (command word `echo`), nor is a `pnpm` built-in or binary that is not a package script;
//   - the import graph of each script, read with the TypeScript parser (no comments):
//     import and export-from declarations, `import x = require()`, `import()` and
//     `require()` with a string literal or a template without substitutions. Relative
//     and tsconfig-alias specifiers resolve through resolveSpecifier of
//     scripts/ci/design-select.mjs; `node:` and package specifiers are leaves.
//     FAILS CLOSED: an in-repo specifier that does not resolve, and a reached file
//     that is neither code (.js .mjs .cjs .jsx .ts .mts .cts .tsx) nor .json;
//   - a file is matched through globToRegExp of scripts/audit/ci-pinned-tests-exist.mjs,
//     which models picomatch's `**/`, `**`, `*`, `?` and `{a,b}` (the filter action uses
//     picomatch with `dot: true`); a pattern it refuses fails the test by name.
//
// Stated limits (not proven here):
//   - the wiring from the filter step to the job: the step `id: filter`, the
//     `changes` output and the `if:` of `gates-pnpm` that reads it;
//   - not read: steps of a `uses:` action, lifecycle scripts of `pnpm install`,
//     `pnpm` or `npx` with options before the script name, `exec` or `node`
//     (`pnpm -C dir …`), node started through another program (`env`, `xargs`, `time`, a
//     shell script), and commands inside a quoted string (`bash -c "…"`, `eval`, `"$(…)"`);
//     heredoc bodies are read as if they were commands, and a backslash before a newline
//     always joins the lines, even when it is itself escaped;
//   - not followed: files a script reads at run time (a ledger, a lock, a tree walk),
//     `import()` or `require()` of a computed specifier (a gate may load a copy of a
//     file from the base commit that way: it lives outside the tree), type-only
//     `import("x")` types, package.json `imports` (`#x`) specifiers, and package
//     specifiers that resolve into the workspace through node_modules rather than a
//     tsconfig alias.

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { globToRegExp } from "../../audit/ci-pinned-tests-exist.mjs";
import { aliasesFor, resolveSpecifier } from "../design-select.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// `yaml` is a root devDependency, loaded as in
// gates-pnpm-filter-holds-border-helper-paths.test.mjs.
const yamlModule = await import("yaml").catch((error) => ({
  parse() {
    throw error;
  },
}));

const workflow = yamlModule.parse(readFileSync(join(REPO_ROOT, ".github", "workflows", "gates.yml"), "utf8"));
const filterStep = (workflow.jobs?.changes?.steps ?? []).find((s) => s.id === "filter");
const PATTERNS = yamlModule.parse(String(filterStep?.with?.filters ?? ""))?.pnpm_suites ?? [];
const JOB_STEPS = workflow.jobs?.["gates-pnpm"]?.steps ?? [];
const PACKAGE_SCRIPTS = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).scripts ?? {};

const isRepoFile = (rel) => {
  const abs = join(REPO_ROOT, rel);
  return existsSync(abs) && statSync(abs).isFile();
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const OPERATOR_CHARS = new Set(["&", "|", ";", "(", ")", "\n"]);
const LEADING_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);
const EXPANDING = /[$`*?[\]{}~]/;
const SUBSTITUTING = /[$`]/;

/**
 * The simple commands of a shell text: {commands: [[{text, expands, substitutes}]], error}.
 * `expands`: an unquoted glob or tilde character, or a substitution; `substitutes`: `$` or a
 * backtick outside single quotes.
 */
function tokenize(text) {
  const commands = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word) words.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const src = text.replace(/\\\n/g, "");
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === " " || c === "\t") endWord();
    else if (OPERATOR_CHARS.has(c)) endCommand();
    else if (c === "#" && word === null) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i += 1;
    } else if (c === "'" || c === '"') {
      let close = i + 1;
      while (close < src.length && src[close] !== c) close += c === '"' && src[close] === "\\" ? 2 : 1;
      if (close >= src.length) return { commands, error: `unterminated ${c} in: ${src.slice(i).split("\n")[0]}` };
      let inner = src.slice(i + 1, close);
      word ??= { text: "", expands: false, substitutes: false };
      if (c === '"') {
        if (SUBSTITUTING.test(inner.replace(/\\[$`]/g, ""))) word.expands = word.substitutes = true;
        inner = inner.replace(/\\(["\\$`])/g, "$1");
      }
      word.text += inner;
      i = close;
    } else {
      word ??= { text: "", expands: false, substitutes: false };
      if (c === "\\" && i + 1 < src.length) {
        i += 1;
        word.text += src[i];
      } else if (c === "<" || c === ">") {
        // A redirection: `>&` / `<&` stay in the word (`2>&1`), so `&` does not end the command.
        word.redirect = true;
        word.text += c;
        if (src[i + 1] === "&") {
          i += 1;
          word.text += "&";
        }
      } else {
        if (EXPANDING.test(c)) word.expands = true;
        if (SUBSTITUTING.test(c)) word.substitutes = true;
        word.text += c;
      }
    }
  }
  endCommand();
  return { commands, error: null };
}

/**
 * The scripts a shell text runs with node: {scripts, unread, launches}. `launches` counts the
 * commands whose command word is `node` or `pnpm`. `chain` holds the package scripts already
 * entered on the way here: a name seen again is a cycle.
 */
function nodeScriptsIn(text, where, packageScripts, chain = []) {
  const scripts = [];
  const unread = [];
  let launches = 0;
  const { commands, error } = tokenize(text);
  if (error) unread.push(`${where}: ${error}`);
  for (const all of commands) {
    let words = all;
    while (words.length > 0 && (LEADING_WORDS.has(words[0].text) || /^[A-Za-z_]\w*=/.test(words[0].text))) {
      words = words.slice(1);
    }
    const text0 = (n) => (words[n] && !words[n].expands ? words[n].text : null);
    if (text0(0) === "pnpm" && text0(1) === "exec") words = words.slice(2);
    else if (text0(0) === "npx") words = words.slice(1);
    const shown = `${where}: ${all.map((w) => w.text).join(" ")}`;
    if (words.length > 0 && words[0].redirect) {
      unread.push(`${shown} (a redirection before the command word is not read)`);
      continue;
    }
    if (words.length > 0 && words[0].substitutes) {
      unread.push(`${shown} (the command word is substituted)`);
      continue;
    }
    if (text0(0) === "node") {
      launches += 1;
      const arg = words[1];
      const path = arg && !arg.expands ? arg.text.replace(/^\.\//, "") : null;
      if (path && !path.startsWith("-") && isRepoFile(path)) scripts.push(path);
      else unread.push(shown);
      continue;
    }
    if (text0(0) === "pnpm") {
      launches += 1;
      const name = text0(1) === "run" ? text0(2) : text0(1);
      if (name !== null && Object.hasOwn(packageScripts, name)) {
        if (chain.includes(name)) {
          unread.push(`${shown} (package script cycle: ${[...chain, name].join(" -> ")})`);
          continue;
        }
        const inner = nodeScriptsIn(packageScripts[name], `${shown} -> package.json "${name}"`, packageScripts, [
          ...chain,
          name,
        ]);
        scripts.push(...inner.scripts);
        unread.push(...inner.unread);
      }
    }
  }
  return { scripts, unread, launches };
}

const atRoot = (dir) => dir === undefined || ["", ".", "./"].includes(String(dir));
const isShell = (shell) => shell === undefined || ["bash", "sh"].includes(String(shell).split(" ")[0]);

/**
 * {runs: [{step, script}], unread: [...]} over the `run:` of the given steps. `defaults` is the
 * job's (else the workflow's) `defaults.run`.
 */
function scriptsRunBy(steps, { packageScripts = PACKAGE_SCRIPTS, defaults = {} } = {}) {
  const runs = [];
  const unread = [];
  for (const step of steps) {
    if (step.run === undefined) continue;
    const name = step.name ?? step.id ?? "(unnamed step)";
    const shell = step.shell ?? defaults.shell;
    if (!isShell(shell)) {
      unread.push(`${name}: a run in shell ${shell} is not read by this test`);
      continue;
    }
    const found = nodeScriptsIn(String(step.run), name, packageScripts);
    const dir = step["working-directory"] ?? defaults["working-directory"];
    if (found.launches > 0 && !atRoot(dir)) {
      unread.push(`${name}: a working directory other than the repository root is not read by this test (${dir})`);
      continue;
    }
    runs.push(...found.scripts.map((script) => ({ step: name, script })));
    unread.push(...found.unread);
  }
  return { runs, unread };
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

const CODE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;

const literalText = (node) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

/** {specifiers, computed} of one source text, read with the TypeScript parser. */
function specifiersOf(source, fileName) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const computed = [];
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      specifiers.push(literalText(node.moduleSpecifier));
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifiers.push(literalText(node.moduleReference.expression));
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const text = literalText(node.arguments[0]);
      if (text === null) computed.push(`${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
      else specifiers.push(text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { specifiers: specifiers.filter((s) => s !== null), computed };
}

const io = {
  read: (rel) => {
    try {
      return readFileSync(join(REPO_ROOT, rel), "utf8");
    } catch {
      return null;
    }
  },
  exists: (rel) => isRepoFile(rel),
};

/** Every repository file the scripts reach (scripts included), and what could not be read. */
function walkImports(scripts) {
  const aliases = aliasesFor(io);
  const reached = new Set();
  const unread = [];
  const queue = [...scripts];
  while (queue.length > 0) {
    const file = queue.shift();
    if (reached.has(file)) continue;
    reached.add(file);
    if (file.endsWith(".json")) continue;
    if (!CODE.test(file)) {
      unread.push(`${file}: not a code or JSON file`);
      continue;
    }
    // A computed import() or require() is a stated limit (header): not followed.
    const { specifiers } = specifiersOf(io.read(file) ?? "", file);
    for (const specifier of specifiers) {
      const target = resolveSpecifier(specifier, file, { io, aliases });
      if (target.kind === "file") queue.push(target.file);
      else if (target.kind === "unresolved") unread.push(`${file}: "${specifier}" does not resolve`);
    }
  }
  return { reached: [...reached].sort(), unread };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

const matches = (file, patterns) => patterns.some((p) => globToRegExp(p).test(file));
const unmatchedBy = (patterns, files) => files.filter((file) => !matches(file, patterns));

const RUN = scriptsRunBy(JOB_STEPS, {
  defaults: { ...workflow.defaults?.run, ...workflow.jobs?.["gates-pnpm"]?.defaults?.run },
});
const SCRIPTS = [...new Set(RUN.runs.map((r) => r.script))];
const WALK = walkImports(SCRIPTS);

describe("every file a gates-pnpm script imports is matched by pnpm_suites (cinatra#5431)", () => {
  it("reads the filter patterns, each in the syntax the matcher models", () => {
    expect(PATTERNS.length).toBeGreaterThan(0);
    const refused = PATTERNS.filter((p) => {
      try {
        globToRegExp(p);
        return false;
      } catch {
        return true;
      }
    });
    expect(refused).toEqual([]);
  });

  it("reads every node command of the job, and the list of scripts is not empty", () => {
    expect(RUN.unread).toEqual([]);
    expect(SCRIPTS.length).toBeGreaterThan(0);
  });

  it("reads every reached file", () => {
    for (const script of SCRIPTS) expect(WALK.reached).toContain(script);
    expect(WALK.unread).toEqual([]);
  });

  it("matches every reached file, each script included", () => {
    expect(unmatchedBy(PATTERNS, WALK.reached)).toEqual([]);
  });
});

describe("the readers and the assertion can fail (cinatra#5431)", () => {
  it("names a reached file once every pattern that matches it is removed (in memory)", () => {
    for (const file of WALK.reached) {
      const without = PATTERNS.filter((p) => !globToRegExp(p).test(file));
      expect(unmatchedBy(without, WALK.reached)).toContain(file);
    }
  });

  it("matches as picomatch does for `**/`", () => {
    expect(matches("config/build-config.manifest.json", ["config/**/*.json"])).toBe(true);
    expect(matches("config/a/b.json", ["config/**/*.json"])).toBe(true);
    expect(matches("config/a.txt", ["config/**/*.json"])).toBe(false);
  });

  it("reads commands by the stated grammar and fails closed on a node command it cannot read", () => {
    const script = SCRIPTS[0];
    const read = (run) => scriptsRunBy([{ name: "s", run }]);
    expect(read(`echo node ${script}`)).toEqual({ runs: [], unread: [] });
    expect(read(`node ${script} || status=1`).runs).toEqual([{ step: "s", script }]);
    expect(read(`node "${script}"`).runs).toEqual([{ step: "s", script }]);
    expect(read(`node './${script}'`).runs).toEqual([{ step: "s", script }]);
    expect(read(`if true; then X=1 pnpm exec node ${script}; fi`).runs).toEqual([{ step: "s", script }]);
    expect(read(`node ${script} >out 2>&1`).runs).toEqual([{ step: "s", script }]);
    for (const bad of [
      `node --flag ${script}`,
      `node "$S"`,
      "node scripts/no-such-file.mjs",
      "node",
      `echo 'x`,
      `$RUNNER ${script}`,
      `2>&1 node ${script}`,
      `>out node ${script}`,
    ]) {
      expect(read(bad).unread).toHaveLength(1);
    }
  });

  it("follows package-script chains of any length and fails closed on a cycle", () => {
    const script = SCRIPTS[0];
    const chainOf = (names) =>
      Object.fromEntries(names.map((n, i) => [n, i + 1 < names.length ? `pnpm ${names[i + 1]}` : `node ${script}`]));
    for (const names of [["a", "b", "c", "d", "e"], ["a", "b", "c", "d", "e", "f"]]) {
      const read = scriptsRunBy([{ name: "s", run: "pnpm a" }], { packageScripts: chainOf(names) });
      expect(read).toEqual({ runs: [{ step: "s", script }], unread: [] });
    }
    const cycle = scriptsRunBy([{ name: "s", run: "pnpm run a" }], { packageScripts: { a: "pnpm b", b: "pnpm a" } });
    expect(cycle.runs).toEqual([]);
    expect(cycle.unread).toHaveLength(1);
    expect(cycle.unread[0]).toContain("a -> b -> a");
  });

  it("fails closed on a working directory other than the root and on a shell it does not read", () => {
    const script = SCRIPTS[0];
    const step = { name: "s", run: `node ${script}` };
    expect(scriptsRunBy([{ ...step, "working-directory": "packages/x" }]).unread).toEqual([
      "s: a working directory other than the repository root is not read by this test (packages/x)",
    ]);
    expect(scriptsRunBy([step], { defaults: { "working-directory": "packages/x" } }).unread).toHaveLength(1);
    expect(scriptsRunBy([{ ...step, "working-directory": "." }]).runs).toEqual([{ step: "s", script }]);
    expect(scriptsRunBy([{ ...step, shell: "pwsh" }]).unread).toHaveLength(1);
  });

  it("follows code specifiers only: a comment is not followed, a template literal is", () => {
    const source = [
      '// import a from "./in-a-line-comment.mjs";',
      '/* require("./in-a-block-comment.mjs") */',
      'import b from "./b.mjs";',
      "export * from './c.mjs';",
      "await import(`./d.mjs`);",
      'require("./e.cjs");',
      "await import(name);",
    ].join("\n");
    const { specifiers, computed } = specifiersOf(source, "x.mjs");
    expect(specifiers).toEqual(["./b.mjs", "./c.mjs", "./d.mjs", "./e.cjs"]);
    expect(computed).toEqual(["x.mjs:7"]);
  });
});
