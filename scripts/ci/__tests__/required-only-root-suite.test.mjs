// The required-only root suite list (cinatra#5058): the list of core test files
// that cannot pass without the optional extensions only shrinks, names files
// that exist, and the two-pass verdicts print the files to add or remove.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The module is loaded inside each test.
let LIST_REL, REPO_ROOT, SCRIPT_REL, fileStatuses, judgeFirstPass, judgeSecondPass, literalGlob, loadsOptional, parseList, parseShard, runCheck, suiteOf, suitePath, testArgv;
const load = async () => {
  ({ LIST_REL, REPO_ROOT, SCRIPT_REL, fileStatuses, judgeFirstPass, judgeSecondPass, literalGlob, loadsOptional, parseList, parseShard, runCheck, suiteOf, suitePath, testArgv } =
    await import("../required-only-root-suite.mjs"));
};

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const listDoc = (files) => JSON.stringify({ note: "test", files: Object.fromEntries(files.map((f) => [f, "cinatra#4853"])) });
const git = (root, ...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });

/** A repository whose committed base holds the list with `baseFiles`; the working tree may then change it. */
function repo(baseFiles, { withList = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "required-only-test-"));
  dirs.push(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  for (const f of ["src/a.test.ts", "src/b.test.ts"]) write(root, f, "export {};\n");
  if (withList) write(root, LIST_REL, listDoc(baseFiles));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}
const ENV = { REQUIRED_ONLY_LIST_BASE: "HEAD" };

describe("the list check", () => {
  it("passes a list that holds against the base", async () => {
    await load();
    const root = repo(["src/a.test.ts"]);
    const r = runCheck({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });

  it("fails a list that grew against the base and names the added file", async () => {
    await load();
    const root = repo(["src/a.test.ts"]);
    write(root, LIST_REL, listDoc(["src/a.test.ts", "src/b.test.ts"]));
    const r = runCheck({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/GREW[\s\S]*\+ src\/b\.test\.ts/);
  });

  it("passes a list that shrank", async () => {
    await load();
    const root = repo(["src/a.test.ts", "src/b.test.ts"]);
    write(root, LIST_REL, listDoc(["src/a.test.ts"]));
    expect(runCheck({ root, env: ENV }).ok).toBe(true);
  });

  it("fails a listed file that is gone and says to remove it", async () => {
    await load();
    const root = repo(["src/a.test.ts"]);
    rmSync(join(root, "src/a.test.ts"));
    const r = runCheck({ root, env: ENV });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/not on disk; REMOVE[\s\S]*- src\/a\.test\.ts/);
  });

  it("fails a missing list", async () => {
    await load();
    const root = repo([]);
    rmSync(join(root, LIST_REL));
    expect(runCheck({ root, env: ENV }).ok).toBe(false);
  });

  it("treats a base without the list and the script as the introducing change", async () => {
    await load();
    const root = repo([], { withList: false });
    write(root, LIST_REL, listDoc(["src/a.test.ts"]));
    const r = runCheck({ root, env: ENV });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
  });

  it("refuses an entry without an issue or with a path outside the repository", async () => {
    await load();
    expect(() => parseList(JSON.stringify({ files: { "src/a.test.ts": "later" } }))).toThrow(/repo#N/);
    expect(() => parseList(JSON.stringify({ files: { "../a.test.ts": "cinatra#1" } }))).toThrow(/repository-relative/);
  });

  it("the committed list is readable and every listed file exists", async () => {
    await load();
    const r = runCheck({ root: REPO_ROOT, env: {} });
    expect(r.ok, r.lines.join("\n")).toBe(true);
  });
});

describe("the packages/agents suite", () => {
  const AGENTS_LIST = "scripts/ci/required-only-agents-suite.list.json";
  const T = "packages/agents/src/__tests__/a.test.ts";
  /** A repository whose base holds this script (with `scriptText`) and, optionally, the agents list. */
  function agentsRepo(scriptText, baseFiles) {
    const root = repo([]);
    write(root, T, "export {};\n");
    write(root, SCRIPT_REL, scriptText);
    if (baseFiles) write(root, AGENTS_LIST, listDoc(baseFiles));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base 2");
    return root;
  }

  it("reads its own list, in packages/agents", async () => {
    await load();
    expect(suiteOf("agents")).toMatchObject({ list: AGENTS_LIST, dir: "packages/agents", script: "test" });
    expect(() => suiteOf("other")).toThrow(/unknown suite/);
  });

  it("a base whose script does not name the agents list is its introducing change", async () => {
    await load();
    const root = agentsRepo("// the stage-1 script, without the second list\n");
    write(root, AGENTS_LIST, listDoc([T]));
    const r = runCheck({ root, env: ENV, suite: "agents" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    expect(r.lines.join("\n")).toMatch(/introducing change/);
  });

  it("a base whose script names the agents list but lacks the list fails closed", async () => {
    await load();
    const root = agentsRepo(`// reads ${AGENTS_LIST}\n`);
    write(root, AGENTS_LIST, listDoc([T]));
    expect(runCheck({ root, env: ENV, suite: "agents" }).ok).toBe(false);
  });

  it("fails an agents list that grew against the base", async () => {
    await load();
    const root = agentsRepo(`// reads ${AGENTS_LIST}\n`, []);
    write(root, AGENTS_LIST, listDoc([T]));
    const r = runCheck({ root, env: ENV, suite: "agents" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/GREW[\s\S]*\+ packages\/agents\/src\/__tests__\/a\.test\.ts/);
  });

  it("fails a listed file outside packages/agents", async () => {
    await load();
    const root = agentsRepo(`// reads ${AGENTS_LIST}\n`, ["src/a.test.ts"]);
    const r = runCheck({ root, env: ENV, suite: "agents" });
    expect(r.ok).toBe(false);
    expect(r.lines.join("\n")).toMatch(/outside packages\/agents\/[\s\S]*- src\/a\.test\.ts/);
  });

  it("runs the `test` script of packages/agents, on paths relative to that folder", async () => {
    await load();
    const s = suiteOf("agents");
    expect(testArgv(REPO_ROOT, s)).toEqual(["vitest", "run"]);
    expect(suitePath(s, T)).toBe("src/__tests__/a.test.ts");
    expect(suitePath(s, "src/a.test.ts")).toBe(null);
    expect(suitePath(suiteOf("root"), "src/a.test.ts")).toBe("src/a.test.ts");
  });

  it("the committed agents list is readable and every listed file is in packages/agents", async () => {
    await load();
    const r = runCheck({ root: REPO_ROOT, env: {}, suite: "agents" });
    expect(r.ok, r.lines.join("\n")).toBe(true);
    for (const f of Object.keys(r.files)) expect(f.startsWith("packages/agents/"), f).toBe(true);
  });
});

describe("the two passes", () => {
  const report = (root, rows) => ({ testResults: rows.map(([f, status]) => ({ name: join(root, f), status })) });

  it("pass 1 names every file that did not pass", async () => {
    await load();
    const s = fileStatuses(report("/r", [["src/a.test.ts", "passed"], ["src/b.test.ts", "failed"]]), "/r");
    expect(judgeFirstPass(s)).toEqual(["src/b.test.ts"]);
  });

  it("pass 2 names a listed file that passes and a listed file that did not run", async () => {
    await load();
    const s = fileStatuses(report("/r", [["src/a.test.ts", "passed"], ["src/b.test.ts", "failed"]]), "/r");
    expect(judgeSecondPass(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"], s)).toEqual({ passed: ["src/a.test.ts"], notRun: ["src/c.test.ts"] });
  });

  it("excludes a path with glob characters as itself", async () => {
    await load();
    expect(literalGlob("src/app/x/[id]/__tests__/a.test.ts")).toBe("src/app/x/\\[id\\]/__tests__/a.test.ts");
  });
});

describe("--shard", () => {
  it("takes <i>/<n> with 1 <= i <= n", async () => {
    await load();
    expect(parseShard("2/2")).toEqual({ index: 2, count: 2 });
    for (const bad of ["0/2", "3/2", "1", "1/0", "a/2", "1/2/3", "-1/2", ""]) expect(() => parseShard(bad), bad).toThrow(/--shard/);
  });
});

describe("the candidate reading", () => {
  const optional = ["@demo-scope/optional-pack"];
  it("counts an import, a relative extensions/ read and vi.importActual", async () => {
    await load();
    expect(await loadsOptional("a.test.ts", 'import { x } from "@demo-scope/optional-pack/sub";', optional)).toBe(true);
    expect(await loadsOptional("a.test.ts", 'readFileSync(join(process.cwd(), "extensions/demo-scope/optional-pack/src/a.ts"));', optional)).toBe(true);
    expect(await loadsOptional("a.test.ts", 'await vi.importActual("@demo-scope/optional-pack");', optional)).toBe(true);
  });
  it("does not count a label, a made-up absolute path, a type-only import or vi.mock", async () => {
    await load();
    const text = [
      'import type { T } from "@demo-scope/optional-pack";',
      'vi.mock("@demo-scope/optional-pack", () => ({}));',
      'const name = "@demo-scope/optional-pack";',
      'const p = "/app/extensions/demo-scope/optional-pack/src/index.ts";',
    ].join("\n");
    expect(await loadsOptional("a.test.ts", text, optional)).toBe(false);
  });
});

// Stage 3: each suite runs in its own job of build-image.yml, in parallel with
// "Presence-degraded build", in a tree pruned the same way.
describe("the workflow jobs", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/build-image.yml", import.meta.url), "utf8");
  const job = (id) => {
    const blocks = workflow.slice(workflow.indexOf("\njobs:\n") + 7).split(/^  (?=[a-z0-9_-]+:\s*$)/m);
    const block = blocks.find((b) => b.startsWith(`${id}:\n`));
    expect(block, `missing workflow job ${id}`).toBeTruthy();
    return block;
  };
  const header = (block, key) => block.match(new RegExp(`^    ${key}: (.+)$`, "m"))?.[1];
  const runs = (block) => [...block.matchAll(/^        run: (.+)$/gm)].map((m) => m[1]);
  const prune = [
    "node scripts/ci/prune-extensions-to-required.mjs --out /tmp/pruned-extensions.txt",
    "rm -rf extensions/cinatra-ai/media-feeds-connector",
    "pnpm install --frozen-lockfile",
    "node scripts/extensions/generate-extension-manifest.mjs",
  ];
  const build = job("presence-degraded-build");

  const ID = "presence-degraded-agents-suite";
  const SHARDS = ["presence-degraded-root-suite-1", "presence-degraded-root-suite-2"];
  const shardOf = (id) => runs(job(id)).find((r) => r.includes("--run"));
  const nameOf = (id) => header(job(id), "name");

  it.each([
    [SHARDS[0], "", " --shard 1/2"],
    [SHARDS[1], "", " --shard 2/2"],
    [ID, " --suite agents", ""],
  ])("%s prunes like the build job, then checks the list and runs both passes", (id, flag, shard) => {
    const block = job(id);
    for (const key of ["needs", "if", "runs-on"]) expect(header(block, key), key).toBe(header(build, key));
    expect(block).toMatch(/^          fetch-depth: 0$/m);
    expect(runs(block)).toEqual([...prune, `node scripts/ci/required-only-root-suite.mjs --check${flag}`, `node scripts/ci/required-only-root-suite.mjs --run${flag}${shard}`]);
    for (const line of prune) expect(runs(build), line).toContain(line);
  });

  it("the root suite runs in shards 1..n, each exactly once, with one command, one config and one list", () => {
    const shards = SHARDS.map((id) => /^(.*) --shard (\d+)\/(\d+)$/.exec(shardOf(id)));
    expect(shards.every(Boolean)).toBe(true);
    const counts = new Set(shards.map((m) => m[3]));
    expect([...counts]).toEqual([String(SHARDS.length)]);
    expect(shards.map((m) => Number(m[2]))).toEqual(SHARDS.map((_, i) => i + 1));
    expect(new Set(shards.map((m) => m[1])).size).toBe(1);
    // The two jobs differ only in their id, their name and their shard index.
    const norm = (id, i) => job(id).split(/^ {2}# /m)[0].replaceAll(`-${i}:`, "-N:").replaceAll(`shard ${i} of`, "shard N of").replaceAll(`--shard ${i}/`, "--shard N/").replaceAll(`--shard=${i}/`, "--shard=N/");
    expect(norm(SHARDS[0], 1)).toBe(norm(SHARDS[1], 2));
  });

  it("merge-readiness lists every shard and the fan-in under the names the workflow produces", () => {
    const contexts = JSON.parse(readFileSync(new URL("../../../.github/merge-readiness.json", import.meta.url), "utf8")).expected.map((e) => e.context);
    const fanIn = "Presence-degraded root unit suite (required-only universe)";
    expect(nameOf("presence-degraded-root-suite")).toBe(fanIn);
    for (const name of [fanIn, ...SHARDS.map(nameOf)]) expect(contexts, name).toContain(name);
    expect(contexts.filter((c) => c.startsWith("Presence-degraded root unit suite"))).toHaveLength(SHARDS.length + 1);
  });

  it("the fan-in needs both shards and fails unless both succeeded", () => {
    const block = job("presence-degraded-root-suite");
    expect(header(block, "needs")).toBe(`[detect, ${SHARDS.join(", ")}]`);
    expect(header(block, "if")).toContain("always()");
    for (const id of SHARDS) expect(block).toContain(`needs['${id}'].result`);
    expect(block).toMatch(/\*"=success"\) ;;/);
    expect(block).toContain('exit "$fail"');
  });

  it("the build job no longer runs the suites itself", () => {
    expect(runs(build).filter((r) => r.includes("required-only-root-suite.mjs"))).toEqual([]);
  });
});
