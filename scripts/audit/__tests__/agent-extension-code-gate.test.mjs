// Agent extension code gate (cinatra#4885) — unit and live tests.
// Zero-dep (node:test) to match the gate. Fixture packs live under a neutral
// `example-org` scope folder; each is a git repository of its own, and the
// locks pin each to a commit, as the CI clone makes them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  AGENT_DEFINITION_PATHS,
  CLASSES,
  CONTENT,
  diffWithList,
  flowSteps,
  isAgentPack,
  isContent,
  isSkippedDir,
  isTestFile,
  listGrowth,
  missingItems,
  nonContentFiles,
  packFiles,
  parseList,
  toolDeclarationKeys,
} from "../agent-extension-code-gate.mjs";

const GATE_SCRIPT = fileURLToPath(new URL("../agent-extension-code-gate.mjs", import.meta.url));
const INGEST_SOURCE = fileURLToPath(new URL("../../../src/lib/git-native-agent-ingest.ts", import.meta.url));
const PLACES_SOURCE = fileURLToPath(new URL("../../../packages/agents/src/agent-source-dirs.ts", import.meta.url));
const SEED_SOURCE = fileURLToPath(new URL("../../extensions/build-required-oas-seed.mjs", import.meta.url));
const LIST_REL = join("scripts", "audit", "agent-extension-code-gate.baseline.json");
const ABSENT_SHA = "0123456789abcdef0123456789abcdef01234567";

function writeFile(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + "\n");
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
const commitAll = (cwd, msg) => {
  git(cwd, "add", "-A");
  git(cwd, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "commit", "-qm", msg, "--allow-empty");
  return git(cwd, "rev-parse", "HEAD").trim();
};
const plain = (...rels) => rels.map((rel) => ({ rel, link: false }));

const step = (id, data) => ({ component_type: "ApiNode", id, url: "{{host}}/api/agents/passthrough", data });
const callFlow = (id) => ({ flow: { nodes: [step(id, { tool: "extension_tool", input: { name: "read" } }), step("save", { tool: "objects_save" })] } });

const LOCKS = ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"];
// Core's kind table, read by the step-screen rule's fourth stage (cinatra#5848).
// A fixture root carries a made-up one whose kinds have no condition of their own.
const HOST_REL = "packages/agents/src/register-default-renderers.ts";
const hostTable = (entries, head = "") => `${head}
const RENDERER_KIND_TABLE: Readonly<Record<string, { renderer: unknown; makeCondition?: (matchIds: readonly string[]) => unknown }>> = {
${entries}
};
function conditionFor(id: string, kind: string) {
  const kindEntry = RENDERER_KIND_TABLE[kind];
  const matchIds = [id];
  if (kindEntry?.makeCondition) return kindEntry.makeCondition(matchIds);
  return (_fieldName: string, schema: Record<string, unknown>) => matchIds.includes(schema["x-renderer"] as string);
}
`;
const PLAIN_HOST = hostTable(`  "final-list-review": { renderer: Floor },`);
const packDir = (root, dir) => join(root, "extensions", "example-org", dir);

/** Point the lock entry of `name` at `sha`. */
function pin(root, name, sha) {
  for (const f of LOCKS) {
    const lock = JSON.parse(readFileSync(join(root, f), "utf8"));
    for (const p of lock.packages) if (p.packageName === name) p.resolvedSha = sha;
    writeJson(join(root, f), lock);
  }
}
/** Commit everything in the pack at `dir` and pin `name` to that commit. */
const repin = (root, dir, name) => pin(root, name, commitAll(packDir(root, dir), "change"));

/**
 * packs: dir -> { packageJson, files: { rel: text } }, each committed in its own
 * git repository and pinned to that commit; `pinned` defaults to every pack
 * (a pinned name with no pack is pinned to a commit nobody has).
 */
function makeRoot({ packs, pinned, list, host = { [HOST_REL]: PLAIN_HOST } }) {
  const root = mkdtempSync(join(tmpdir(), "agent-extension-code-gate-"));
  for (const [rel, text] of Object.entries(host)) writeFile(join(root, rel), text);
  const shas = new Map();
  for (const [dir, pack] of Object.entries(packs)) {
    const base = packDir(root, dir);
    writeJson(join(base, "package.json"), pack.packageJson);
    for (const [rel, text] of Object.entries(pack.files ?? {})) writeFile(join(base, rel), text);
    git(base, "init", "-q");
    shas.set(pack.packageJson.name, commitAll(base, "pin"));
  }
  const names = pinned ?? [...shas.keys()];
  const entry = (packageName) => ({ packageName, resolvedSha: shas.get(packageName) ?? ABSENT_SHA });
  const [first, ...rest] = names;
  writeJson(join(root, LOCKS[0]), { packages: first ? [entry(first)] : [] });
  writeJson(join(root, LOCKS[1]), { packages: rest.map(entry) });
  writeJson(join(root, "package.json"), { name: "fixture-root", cinatra: { devExtensions: Object.fromEntries(names.map((n) => [n, "https://example.invalid/x.git"])) } });
  writeFile(join(root, ".gitignore"), "extensions/\n");
  if (list) writeList(root, list);
  return root;
}

// The digest class (cinatra#4885, class 11) records, for the files the size
// class records, the SHA-256 of each blob at the pinned commit. A fixture list
// that records sizes and does not name the digest class gets the digests of
// what its pins hold, read here from the git objects (an own key with the value
// `undefined` keeps the class out of the written list).
const DIGESTS = "nonContentFileDigests";
const sha256 = (blob) => `sha256:${createHash("sha256").update(blob).digest("hex")}`;
function pinnedDigests(root, sized) {
  const shas = new Map(LOCKS.flatMap((f) => JSON.parse(readFileSync(join(root, f), "utf8")).packages.map((p) => [p.packageName, p.resolvedSha])));
  const out = {};
  for (const [name, e] of Object.entries(sized)) {
    const dir = packDir(root, name.slice(name.indexOf("/") + 1));
    const items = [];
    for (const item of e.items) {
      const rel = item.slice(0, item.lastIndexOf(": "));
      let blob;
      try {
        blob = execFileSync("git", ["cat-file", "blob", `${shas.get(name)}:${rel}`], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        continue;
      }
      items.push(`${rel}: ${sha256(blob)}`);
    }
    if (items.length) out[name] = { count: items.length, items };
  }
  return out;
}
function writeList(root, list) {
  const sized = list.nonContentFileLines;
  writeJson(join(root, LIST_REL), sized && !Object.hasOwn(list, DIGESTS) ? { ...list, [DIGESTS]: pinnedDigests(root, sized) } : list);
}

const packs = () => ({
  "read-agent": {
    packageJson: { name: "@example-org/read-agent", cinatra: { kind: "agent", tools: [{ name: "read", module: "./cinatra/tools/read.mjs" }] } },
    files: {
      "README.md": "#\n",
      "cinatra/oas.json": JSON.stringify(callFlow("read_text")),
      "cinatra/tools/read.mjs": "export {};\n",
      "skills/pick/SKILL.md": "# pick\n",
      "test/helper.mjs": "\n",
    },
  },
  "mail-connector": {
    packageJson: { name: "@example-org/mail-connector", cinatra: { kind: "connector" } },
    files: { "src/index.ts": "export {};\n" },
  },
});

const READ = "@example-org/read-agent";
const FLOW_KEY = `${READ} :: cinatra/oas.json`;
/** The size class entry of a pack whose files are one line each: `<file>: 1`. */
const oneLine = (...rels) => ({ count: rels.length, items: rels.map((r) => `${r}: 1`) });
const recorded = () => ({
  nonContentFiles: { [READ]: { count: 2, items: ["cinatra/tools/read.mjs", "test/helper.mjs"] } },
  nonContentFileLines: { [READ]: oneLine("cinatra/tools/read.mjs") },
  toolDeclarations: { [READ]: { count: 1, items: ["read"] } },
  extensionToolSteps: { [FLOW_KEY]: { count: 1, items: ["read_text -> read"] } },
  unreadableSteps: {},
});

function runGate(root, args = [], env = {}) {
  try {
    const out = execFileSync(process.execPath, [GATE_SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GITHUB_BASE_REF: "", GITHUB_EVENT_NAME: "", AGENT_EXTENSION_CODE_BASE: "", ...env },
    });
    return { status: 0, out };
  } catch (e) {
    return { status: e.status, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

function withRoot(opts, fn) {
  const root = makeRoot(opts);
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the content list is exactly the stated closed list", () => {
  assert.deepEqual([...CONTENT.extensions].sort(), [".csv", ".gif", ".ico", ".jpeg", ".jpg", ".json", ".md", ".png", ".svg", ".txt", ".webp", ".yaml", ".yml"]);
  assert.deepEqual([...CONTENT.names].sort(), [".editorconfig", ".gitattributes", ".gitignore", ".npmignore", "LICENSE", "NOTICE"]);
  assert.deepEqual([...CONTENT.topDirs], [".github"]);
});

test("files under a skills/ folder count like any other file: an agent pack ships no skill", () => {
  const files = plain("skills/pick/SKILL.md", "skills/pick/scripts/pick.py", "skills/pick/deep/run", "skills/top.mjs", "main.mjs");
  assert.deepEqual(nonContentFiles(files), ["main.mjs", "skills/pick/deep/run", "skills/pick/scripts/pick.py", "skills/top.mjs"]);
});

test("every file outside the content rule counts: source of any language, extension-less, config scripts, lock files", () => {
  const files = plain("bin/run", "cli", "a.rb", "vitest.config.ts", "pnpm-lock.yaml", "package-lock.json", ".npmrc", "x.d.ts", "Makefile", "LICENSE", ".github/workflows/ci.yml", ".github/check.mjs", "docs/a.md", "logo.PNG");
  assert.deepEqual(nonContentFiles(files), [".npmrc", "Makefile", "a.rb", "bin/run", "cli", "vitest.config.ts", "x.d.ts"]);
  assert.equal(isContent("nested/.github/x.mjs"), false);
});

test("a file is left out as a test only by its base name (*.test.<ext>, *.spec.<ext>); no folder name decides, .git aside", () => {
  for (const rel of ["src/a.test.ts", "a.spec.mjs", "test/x.test.mjs", "cinatra/tools/test/z.spec.sh"]) assert.equal(isTestFile(rel), true, rel);
  for (const rel of ["test/helper.mjs", "tests/a.mjs", "src/__tests__/a.ts", "cinatra/tools/test/delivery.mjs", "src/contest.ts", "a.test", "a.tests.mjs", "test.mjs"]) assert.equal(isTestFile(rel), false, rel);
  for (const rel of ["a/.git/hook.sh", ".git/x"]) assert.equal(isSkippedDir(rel), true, rel);
  for (const rel of ["node_modules/dep/index.js", "a/node_modules/b.js", ".git", "src/build/selection.ts", "dist/run.js", "out/x.js", "coverage/c.js", "venv/bin/x", ".env"]) assert.equal(isSkippedDir(rel), false, rel);
  const all = plain("test/x.test.mjs", "tests/a.spec.ts", "test/helper.mjs", "cinatra/tools/test/delivery.mjs", "src/build/selection.ts", "dist/run.js", "node_modules/dep/index.js", "a/.git/hook.sh");
  assert.deepEqual(nonContentFiles(all), ["cinatra/tools/test/delivery.mjs", "dist/run.js", "node_modules/dep/index.js", "src/build/selection.ts", "test/helper.mjs"]);
});

test("a symbolic link or a gitlink always counts, even with a content extension", () => {
  assert.deepEqual(nonContentFiles([{ rel: "skills/pick/SKILL.md", link: false }, { rel: "skills/pick/data.json", link: true }, { rel: "a.md", link: true }]), ["a.md", "skills/pick/data.json"]);
});

test("the file list is the pinned commit's tree: modes kept, links and gitlinks marked, the working tree and the index never read", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-extension-code-git-"));
  try {
    git(dir, "init", "-q");
    writeFile(join(dir, "a.mjs"), "\n");
    writeFile(join(dir, "kept.mjs"), "\n");
    symlinkSync("a.mjs", join(dir, "b.md"));
    git(dir, "add", "-A");
    git(dir, "update-index", "--add", "--cacheinfo", `160000,${ABSENT_SHA},vendored`);
    git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "x");
    const sha = git(dir, "rev-parse", "HEAD").trim();
    writeFile(join(dir, "untracked.mjs"), "\n");
    writeFile(join(dir, "staged.mjs"), "\n");
    git(dir, "add", "staged.mjs");
    git(dir, "rm", "-q", "--cached", "kept.mjs");
    const listed = packFiles(dir, sha, "git").map(({ rel, mode, link }) => `${mode} ${link} ${rel}`);
    assert.deepEqual(listed, ["100644 false a.mjs", "120000 true b.md", "100644 false kept.mjs", "160000 true vendored"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cinatra.tools: every value counts in every form", () => {
  assert.deepEqual(toolDeclarationKeys({ cinatra: { tools: [{ name: "b" }, { name: "a" }] } }), ["a", "b"]);
  assert.deepEqual(toolDeclarationKeys({ cinatra: { tools: [{ name: "a" }, { name: "a" }, "x", { name: "Bad" }] } }), ["a", "cinatra.tools[1]", "cinatra.tools[2]", "cinatra.tools[3]"]);
  assert.deepEqual(toolDeclarationKeys({ cinatra: { tools: { a: {}, b: {} } } }), ["cinatra.tools.a", "cinatra.tools.b"]);
  assert.deepEqual(toolDeclarationKeys({ cinatra: { tools: "x" } }), ["cinatra.tools"]);
  assert.deepEqual(toolDeclarationKeys({ cinatra: { tools: null } }), []);
  assert.deepEqual(toolDeclarationKeys({ cinatra: {} }), []);
});

test("flow steps: object or JSON-string data selecting extension_tool count, each object once, nested same ids twice", () => {
  const flow = callFlow("read_text");
  flow.flow.child = { inner: step("read_text", JSON.stringify({ tool: "extension_tool", input: { name: "deep" } })) };
  flow.flow.nodes.push({ id: "plain", data: { tool: "extension_tool" } });
  assert.deepEqual(flowSteps(flow), { steps: ["plain -> (no module name)", "read_text -> deep", "read_text -> read"], unreadable: [] });
});

test("unreadable step data: a fully or partly templated string, a templated or non-string tool, in ApiNode shape only", () => {
  const flow = {
    nodes: [
      step("full", "{{ payload }}"),
      step("part", '{"tool": "{{ t }}", "input": {{ x }}}'),
      step("tmpl", { tool: "{{ which }}" }),
      { http_method: "POST", id: "obj", data: { tool: { name: "x" } } },
      { id: "llm", data: "{{ not an api node }}" },
      { id: "llm2", data: { tool: "{{ t }}" } },
    ],
  };
  assert.deepEqual(flowSteps(flow), {
    steps: [],
    unreadable: ["full: data is a string that does not parse as JSON", "obj: data.tool is not a plain name", "part: data is a string that does not parse as JSON", "tmpl: data.tool is not a plain name"],
  });
});

test("the ratchet compares items as a multiset: a same-count substitution fails in every class, a duplicate fails, a gone item is stale; growth vs base and a removed class", () => {
  assert.deepEqual(missingItems(["a", "a", "b"], ["a", "c"]), ["a", "b"]);
  const list = parseList(JSON.stringify(recorded()));
  const found = parseList(JSON.stringify(recorded()));
  found.nonContentFiles[READ] = { count: 2, items: ["cinatra/tools/read.mjs", "src/runtime.ts"] };
  found.toolDeclarations[READ] = { count: 1, items: ["renamed"] };
  found.extensionToolSteps[FLOW_KEY] = { count: 1, items: ["read_text -> other"] };
  found.unreadableSteps[FLOW_KEY] = { count: 1, items: ["x: data.tool is not a plain name"] };
  const d = diffWithList(found, list);
  assert.deepEqual(d.nonContentFiles, { fresh: [`${READ}: src/runtime.ts`], stale: [`${READ}: test/helper.mjs`] });
  assert.deepEqual(d.toolDeclarations, { fresh: [`${READ}: renamed`], stale: [`${READ}: read`] });
  assert.deepEqual(d.extensionToolSteps, { fresh: [`${FLOW_KEY}: read_text -> other`], stale: [`${FLOW_KEY}: read_text -> read`] });
  assert.deepEqual(d.unreadableSteps, { fresh: [`${FLOW_KEY}: x: data.tool is not a plain name`], stale: [] });
  assert.deepEqual(listGrowth(list, found), [
    `[extensionToolSteps] ${FLOW_KEY}: read_text -> other (the base does not hold it)`,
    `[nonContentFiles] ${READ}: src/runtime.ts (the base does not hold it)`,
    `[toolDeclarations] ${READ}: renamed (the base does not hold it)`,
    `[unreadableSteps] ${FLOW_KEY}: x: data.tool is not a plain name (the base does not hold it)`,
  ]);
  const dup = parseList(JSON.stringify(recorded()));
  dup.extensionToolSteps[FLOW_KEY] = { count: 2, items: ["read_text -> read", "read_text -> read"] };
  assert.deepEqual(diffWithList(dup, list).extensionToolSteps.fresh, [`${FLOW_KEY}: read_text -> read`]);
  assert.deepEqual(listGrowth(list, dup), [`[extensionToolSteps] ${FLOW_KEY}: read_text -> read (the base does not hold it)`]);
  const rest = recorded();
  delete rest.nonContentFiles;
  assert.deepEqual(listGrowth(list, rest), ["[nonContentFiles] the class is removed (a class is never removed)"]);
});

test("a malformed list is refused; parsed maps carry no prototype", () => {
  assert.throws(() => parseList(JSON.stringify({ ...recorded(), unreadableSteps: undefined })), /unreadableSteps is missing/);
  assert.throws(() => parseList(JSON.stringify({ ...recorded(), toolDeclarations: { [READ]: ["read"] } })), /not \{ count, items \}/);
  assert.throws(() => parseList(JSON.stringify({ ...recorded(), toolDeclarations: { [READ]: { count: -1, items: [] } } })), /not \{ count, items \}/);
  assert.throws(() => parseList(JSON.stringify({ ...recorded(), toolDeclarations: { [READ]: { count: 2, items: ["read"] } } })), /not \{ count, items \}/);
  const parsed = parseList(JSON.stringify({ ...recorded(), toolDeclarations: { __proto__: { count: 1, items: ["a"] }, constructor: { count: 1, items: ["b"] } } }));
  assert.equal(Object.getPrototypeOf(parsed.toolDeclarations), null);
  assert.deepEqual(CLASSES, ["nonContentFiles", "toolDeclarations", "extensionToolSteps", "unreadableSteps", "uiDependencies", "rendererComponents", "hitlDeclarations", "stepRendererComponents", "jsxFiles", "nonContentFileLines", "primitiveCopies", "nonContentFileDigests"]);
});

test("the agent rule mirrors the product's discovery: the paths its two readers test, at a pack root", () => {
  const ingest = readFileSync(INGEST_SOURCE, "utf8");
  assert.ok(ingest.includes('const { DEFINITION_PLACES, classifyAgentSourceDirs } = await import("@cinatra-ai/agents/agent-source-dirs");'), "git-native-agent-ingest.ts no longer takes its definition places from agent-source-dirs: update AGENT_DEFINITION_PATHS");
  assert.ok(ingest.includes("const presentIn = (dir: string) => DEFINITION_PLACES.filter((place) => existsSync(join(dir, place)));"), "the ingest's discovery condition changed: update AGENT_DEFINITION_PATHS");
  const places = readFileSync(PLACES_SOURCE, "utf8");
  assert.ok(places.includes('export const DEFINITION_PLACES = ["cinatra/oas.json", "cinatra/agent.json", "agent.json"] as const;'), "agent-source-dirs.ts changed the places a definition is looked for: update AGENT_DEFINITION_PATHS");
  const seed = readFileSync(SEED_SOURCE, "utf8");
  assert.ok(seed.includes('const cinatraDir = path.join(slugDir, "cinatra");'), "build-required-oas-seed.mjs changed its cinatra/ folder: update AGENT_DEFINITION_PATHS");
  assert.ok(seed.includes('const oasPath = path.join(cinatraDir, "oas.json");\n      if (!existsSync(oasPath)) continue;'), "build-required-oas-seed.mjs changed its condition: update AGENT_DEFINITION_PATHS");
  // Since #4920 the product reads only cinatra/oas.json; an old definition file is reported, not loaded (the gate fails it, see below).
  assert.deepEqual([...AGENT_DEFINITION_PATHS], ["cinatra/oas.json"]);
  assert.equal(isAgentPack("agent", []), true);
  assert.equal(isAgentPack("agent", plain("cinatra/agent.json")), true);
  assert.equal(isAgentPack("connector", plain("src/index.ts", "cinatra/tools.json")), false);
  assert.equal(isAgentPack("connector", plain("cinatra/oas.json")), true);
  assert.equal(isAgentPack("artifact", plain("cinatra/agent.json")), false);
  assert.equal(isAgentPack("skill", plain("cinatra/oas.json/x")), true);
  assert.equal(isAgentPack("connector", plain("x/cinatra/oas.json", "oas.json", "agent.json")), false);
});

test("live: --report records each class; a pack of any kind that ships a flow the product discovers is judged as an agent", () => {
  const p = packs();
  p["mail-connector"].packageJson.cinatra.tools = [{ name: "send" }];
  p["mail-connector"].files["cinatra/oas.json"] = JSON.stringify(callFlow("send_now"));
  p["old-connector"] = { packageJson: { name: "@example-org/old-connector", cinatra: { kind: "connector" } }, files: { "cinatra/agent.json": "{}", "lib/x.mjs": "\n" } };
  p["plain-connector"] = { packageJson: { name: "@example-org/plain-connector", cinatra: { kind: "connector" } }, files: { "src/index.ts": "export {};\n", "cinatra/tools.json": "{}" } };
  withRoot({ packs: p }, (root) => {
    const res = runGate(root, ["--report"]);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /4 pinned extension\(s\) scanned; 3 nonContentFiles in 2 key\(s\), 2 toolDeclarations in 2 key\(s\), 2 extensionToolSteps in 2 key\(s\), 0 unreadableSteps/);
    assert.match(res.out, /@example-org\/mail-connector: 1\n    src\/index\.ts\n/);
    // #4920: a pack with only the old cinatra/agent.json is no agent; the report names the file to move.
    assert.match(res.out, /old definition file[^\n]*\n  @example-org\/old-connector: move cinatra\/agent\.json to cinatra\/oas\.json\n/);
    assert.doesNotMatch(res.out, /old-connector: 1|plain-connector: 1|SKILL\.md/);
  });
});

test("live: a pinned pack that holds an old definition file and no cinatra/oas.json fails and names the file to move (#4920)", () => {
  const p = packs();
  p["old-agent"] = { packageJson: { name: "@example-org/old-agent", cinatra: { kind: "agent" } }, files: { "cinatra/agent.json": "{}", "agent.json": "{}" } };
  withRoot({ packs: p, list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\n  @example-org\/old-agent: move cinatra\/agent\.json and agent\.json to cinatra\/oas\.json\n/);
    assert.doesNotMatch(res.out, /OK —/);
    assert.equal(runGate(root, ["--write-baseline"]).status, 1);
  });
});

test("live: a connector that adds a flow fails with its program files until they are recorded", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    assert.equal(runGate(root).status, 0);
    writeFile(join(packDir(root, "mail-connector"), "cinatra", "oas.json"), JSON.stringify({ nodes: [] }));
    repin(root, "mail-connector", "@example-org/mail-connector");
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[nonContentFiles\] items the list does not hold[\s\S]*\+ @example-org\/mail-connector: src\/index\.ts/);
  });
});

test("live: a committed same-count substitution fails in every class once the pin moves to it", () => {
  const before = packs();
  before["read-agent"].files["cinatra/oas.json"] = JSON.stringify({ nodes: [...callFlow("read_text").flow.nodes, step("later", "{{ payload }}")] });
  const list = { ...recorded(), unreadableSteps: { [FLOW_KEY]: { count: 1, items: ["later: data is a string that does not parse as JSON"] } } };
  withRoot({ packs: before, list }, (root) => {
    assert.equal(runGate(root).status, 0, runGate(root).out);
    const pack = packDir(root, "read-agent");
    rmSync(join(pack, "test"), { recursive: true });
    writeFile(join(pack, "src", "runtime.ts"), "export {};\n");
    writeJson(join(pack, "package.json"), { name: READ, cinatra: { kind: "agent", tools: [{ name: "write" }] } });
    writeFile(join(pack, "cinatra", "oas.json"), JSON.stringify({ nodes: [step("read_text", { tool: "extension_tool", input: { name: "write" } }), step("other", { tool: "{{ t }}" })] }));
    repin(root, "read-agent", READ);
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[nonContentFiles\] items the list does not hold[^\n]*\n  \+ @example-org\/read-agent: src\/runtime\.ts/);
    assert.match(res.out, /\[toolDeclarations\] items the list does not hold[^\n]*\n  \+ @example-org\/read-agent: write/);
    assert.match(res.out, /\[extensionToolSteps\] items the list does not hold[^\n]*\n  \+ @example-org\/read-agent :: cinatra\/oas\.json: read_text -> write/);
    assert.match(res.out, /\[unreadableSteps\] items the list does not hold[^\n]*\n  \+ @example-org\/read-agent :: cinatra\/oas\.json: other: data\.tool is not a plain name/);
    assert.doesNotMatch(res.out, /OK —/);
  });
});

test("live: a committed duplicate step fails at the pin", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    const pack = packDir(root, "read-agent");
    const flow = callFlow("read_text");
    flow.flow.nodes.push(step("read_text", { tool: "extension_tool", input: { name: "read" } }));
    writeFile(join(pack, "cinatra", "oas.json"), JSON.stringify(flow));
    repin(root, "read-agent", READ);
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\+ @example-org\/read-agent :: cinatra\/oas\.json: read_text -> read/);
  });
});

test("live: the recorded list passes; one more committed and pinned file fails; a removed one is stale", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    assert.equal(runGate(root).status, 0);
    const pack = packDir(root, "read-agent");
    writeFile(join(pack, "bin", "run"), "#!/bin/sh\n");
    repin(root, "read-agent", READ);
    const grown = runGate(root);
    assert.equal(grown.status, 1);
    assert.match(grown.out, /\[nonContentFiles\] items the list does not hold[\s\S]*\+ @example-org\/read-agent: bin\/run/);
    rmSync(join(pack, "bin"), { recursive: true });
    rmSync(join(pack, "test"), { recursive: true });
    repin(root, "read-agent", READ);
    const stale = runGate(root);
    assert.equal(stale.status, 1);
    assert.match(stale.out, /\[nonContentFiles\] recorded items that are gone[\s\S]*- @example-org\/read-agent: test\/helper\.mjs/);
  });
});

test("live: a file in the working tree or the index but not in the pinned commit is not counted; neither is a changed manifest on disk", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    const pack = packDir(root, "read-agent");
    writeFile(join(pack, "src", "untracked.ts"), "export {};\n");
    writeFile(join(pack, "src", "staged.ts"), "export {};\n");
    git(pack, "add", "src/staged.ts");
    writeJson(join(pack, "package.json"), { name: READ, cinatra: { kind: "agent" } });
    writeFile(join(pack, "cinatra", "oas.json"), "{}");
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
  });
});

test("live: a file removed from the index but present at the pinned commit is still counted (no offset of a new file)", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    const pack = packDir(root, "read-agent");
    git(pack, "rm", "-q", "--cached", "test/helper.mjs");
    writeFile(join(pack, "src", "new.ts"), "export {};\n");
    git(pack, "add", "src/new.ts");
    const res = runGate(root, ["--report"]);
    assert.equal(res.status, 0, res.out);
    assert.match(res.out, /@example-org\/read-agent: 2\n    cinatra\/tools\/read\.mjs\n    test\/helper\.mjs\n/);
    assert.equal(runGate(root).status, 0);
  });
});

test("live: a *.test.mjs file is not counted; test/helper.mjs, cinatra/tools/test/delivery.mjs, src/build/selection.ts and a committed node_modules/dep/index.js each are", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    writeFile(join(packDir(root, "read-agent"), "test", "x.test.mjs"), "\n");
    repin(root, "read-agent", READ);
    assert.equal(runGate(root).status, 0);
  });
  for (const rel of ["test/other.mjs", "cinatra/tools/test/delivery.mjs", "src/build/selection.ts", "node_modules/dep/index.js"]) {
    withRoot({ packs: packs(), list: recorded() }, (root) => {
      writeFile(join(packDir(root, "read-agent"), ...rel.split("/")), "export {};\n");
      git(packDir(root, "read-agent"), "add", "-f", "--", rel); // a global ignore file may list node_modules; the fixture commits it on purpose
      repin(root, "read-agent", READ);
      const grown = runGate(root);
      assert.equal(grown.status, 1, rel);
      assert.ok(grown.out.includes(`+ @example-org/read-agent: ${rel}`), rel);
    });
  }
});

test("live: a later commit with one more code file counts only once the lock moves to it", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    const pack = packDir(root, "read-agent");
    writeFile(join(pack, "src", "later.ts"), "export {};\n");
    const later = commitAll(pack, "later");
    assert.equal(runGate(root).status, 0);
    pin(root, READ, later);
    const grown = runGate(root);
    assert.equal(grown.status, 1);
    assert.match(grown.out, /\+ @example-org\/read-agent: src\/later\.ts/);
  });
});

test("live: a lock at a commit the checkout lacks, a manifest naming another package at the pin, a pack without its own git checkout and an unpinned dev extension are scanner errors", () => {
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    pin(root, READ, ABSENT_SHA);
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /does not contain the pinned commit/);
  });
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    const pack = packDir(root, "read-agent");
    writeJson(join(pack, "package.json"), { ...packs()["read-agent"].packageJson, name: "@example-org/other-agent" });
    repin(root, "read-agent", READ);
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /names the package "@example-org\/other-agent", not @example-org\/read-agent/);
  });
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    rmSync(join(packDir(root, "mail-connector"), ".git"), { recursive: true, force: true });
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /is not a git checkout of its own/);
  });
  withRoot({ packs: packs(), list: recorded() }, (root) => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    pkg.cinatra.devExtensions["@example-org/unpinned-agent"] = "https://example.invalid/x.git";
    writeJson(join(root, "package.json"), pkg);
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /which no lock pins to a commit/);
  });
});

test("live: an unreadable step is a counted finding of its own class", () => {
  const p = packs();
  p["read-agent"].files["cinatra/oas.json"] = JSON.stringify({ nodes: [...callFlow("read_text").flow.nodes, step("later", "{{ payload }}")] });
  withRoot({ packs: p, list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[unreadableSteps\] items the list does not hold[\s\S]*cinatra\/oas\.json: later: data is a string that does not parse as JSON/);
    assert.equal(runGate(root, [], {}).status, 1);
  });
});

test("live: scanner errors exit 2 — a missing pinned pack, an unreadable kind, a flow that does not parse, a malformed list", () => {
  withRoot({ packs: packs(), pinned: [READ, "@example-org/mail-connector", "@example-org/missing-agent"], list: recorded() }, (root) => {
    assert.match(runGate(root).out, /missing-agent is not checked out at extensions\/example-org\/missing-agent/);
    assert.equal(runGate(root).status, 2);
  });
  const p = packs();
  delete p["mail-connector"].packageJson.cinatra.kind;
  withRoot({ packs: p, list: recorded() }, (root) => assert.equal(runGate(root).status, 2));
  const q = packs();
  q["read-agent"].files["cinatra/config.json"] = "{ nope";
  withRoot({ packs: q, list: recorded() }, (root) => assert.equal(runGate(root).status, 2));
  withRoot({ packs: packs(), list: { ...recorded(), unreadableSteps: [] } }, (root) => assert.equal(runGate(root, ["--write-baseline"]).status, 2));
});

test("live: the writer refuses a missing list and growth (a substituted item too), removes gone items; --seed writes only a first list", () => {
  withRoot({ packs: packs() }, (root) => {
    assert.match(runGate(root, ["--write-baseline"]).out, /REFUSING --write-baseline — .* is missing/);
    mkdirSync(join(root, dirname(LIST_REL)), { recursive: true });
    assert.equal(runGate(root, ["--seed"]).status, 0);
    assert.equal(runGate(root).status, 0);
    assert.match(runGate(root, ["--seed"]).out, /REFUSING --seed/);
  });
  withRoot({ packs: packs(), list: { ...recorded(), nonContentFiles: {} } }, (root) => {
    const refused = runGate(root, ["--write-baseline"]);
    assert.equal(refused.status, 1);
    assert.match(refused.out, /the list only shrinks/);
  });
  withRoot({ packs: packs(), list: { ...recorded(), nonContentFiles: { [READ]: { count: 2, items: ["cinatra/tools/read.mjs", "src/gone.ts"] } } } }, (root) => {
    const refused = runGate(root, ["--write-baseline"]);
    assert.equal(refused.status, 1);
    assert.match(refused.out, /the list only shrinks:\n  \+ \[nonContentFiles\] @example-org\/read-agent: test\/helper\.mjs/);
  });
  withRoot({ packs: packs(), list: { ...recorded(), nonContentFiles: { [READ]: { count: 3, items: ["cinatra/tools/read.mjs", "src/gone.ts", "test/helper.mjs"] } } } }, (root) => {
    assert.equal(runGate(root).status, 1);
    assert.equal(runGate(root, ["--write-baseline"]).status, 0);
    assert.equal(runGate(root).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(root, LIST_REL), "utf8")).nonContentFiles[READ], recorded().nonContentFiles[READ]);
  });
});

test("live base guard: seeds once, an added item fails (a same-count substitution too), a removed item passes, a list-less base never reseeds", () => {
  withRoot({ packs: packs() }, (root) => {
    git(root, "init", "-q");
    const before = commitAll(root, "base without the gate");
    writeList(root, recorded());
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /this change introduces the gate/);
    const seeded = commitAll(root, "seed");

    const pack = packDir(root, "read-agent");
    writeFile(join(pack, "src", "more.ts"), "export {};\n");
    repin(root, "read-agent", READ);
    writeList(root, { ...recorded(), nonContentFiles: { [READ]: { count: 3, items: ["cinatra/tools/read.mjs", "src/more.ts", "test/helper.mjs"] } }, nonContentFileLines: { [READ]: oneLine("cinatra/tools/read.mjs", "src/more.ts") } });
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1);
    assert.match(grew.out, /GREW against the base[\s\S]*\[nonContentFiles\] @example-org\/read-agent: src\/more\.ts \(the base does not hold it\)/);

    rmSync(join(pack, "test"), { recursive: true });
    repin(root, "read-agent", READ);
    writeList(root, { ...recorded(), nonContentFiles: { [READ]: { count: 2, items: ["cinatra/tools/read.mjs", "src/more.ts"] } }, nonContentFileLines: { [READ]: oneLine("cinatra/tools/read.mjs", "src/more.ts") } });
    const swapped = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(swapped.status, 1, swapped.out);
    assert.match(swapped.out, /GREW against the base[\s\S]*\[nonContentFiles\] @example-org\/read-agent: src\/more\.ts \(the base does not hold it\)/);

    rmSync(join(pack, "src"), { recursive: true });
    repin(root, "read-agent", READ);
    writeList(root, { ...recorded(), nonContentFiles: { [READ]: { count: 1, items: ["cinatra/tools/read.mjs"] } }, nonContentFileLines: { [READ]: oneLine("cinatra/tools/read.mjs") } });
    const shrank = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(shrank.status, 0, shrank.out);

    rmSync(join(root, LIST_REL));
    const noList = commitAll(root, "list deleted");
    writeList(root, { ...recorded(), nonContentFiles: { [READ]: { count: 1, items: ["cinatra/tools/read.mjs"] } }, nonContentFileLines: { [READ]: oneLine("cinatra/tools/read.mjs") } });
    const reseed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: noList });
    assert.equal(reseed.status, 1, reseed.out);
    assert.match(reseed.out, /cannot be compared with the base/);
  });
});

// The role rule (cinatra#4532): an agent, skill or workflow pack declares no
// dependency on a UI package. Read through the module namespace so this file
// still loads where the gate has no such export.
const gate = await import(GATE_SCRIPT);
const BUNDLE_SOURCE = fileURLToPath(new URL("../../../packages/sdk-extensions/src/artifact-client-bundle.ts", import.meta.url));
const INVENTORY_SOURCE = fileURLToPath(new URL("../../extensions/inventory.mjs", import.meta.url));

const rolePacks = () => ({
  ...packs(),
  "pick-skill": { packageJson: { name: "@example-org/pick-skill", cinatra: { kind: "skill" }, peerDependencies: { react: "^19.0.0" } }, files: { "SKILL.md": "# pick\n" } },
  "post-workflow": { packageJson: { name: "@example-org/post-workflow", cinatra: { kind: "workflow" }, dependencies: { "ui-kit": "npm:@cinatra-ai/sdk-ui@^1.0.0" } } },
  "note-artifact": { packageJson: { name: "@example-org/note-artifact", cinatra: { kind: "artifact" }, peerDependencies: { react: "^19.0.0", "@cinatra-ai/sdk-ui": "^1.0.0" } } },
});
const SKILL = "@example-org/pick-skill";
const WORKFLOW = "@example-org/post-workflow";
const roleRecorded = () => ({
  ...recorded(),
  uiDependencies: {
    [SKILL]: { count: 1, items: ["peerDependencies: react"] },
    [WORKFLOW]: { count: 1, items: ["dependencies: ui-kit -> @cinatra-ai/sdk-ui"] },
  },
});

test("the role rule: a UI package is a key of dependencies, peerDependencies, optionalDependencies or devDependencies, an npm: or workspace: alias target there, or a bundled dependency name; look-alikes, overrides and resolutions are not; a field that is not an object is refused", () => {
  assert.equal(typeof gate.uiDependencyItems, "function", "the gate has no uiDependencyItems");
  assert.deepEqual([...gate.UI_PACKAGES], ["react", "react-dom", "@cinatra-ai/sdk-ui", "@cinatra-ai/design-primitives"]);
  assert.ok(readFileSync(BUNDLE_SOURCE, "utf8").includes('export const HOST_DESIGN_PRIMITIVES_MODULE = "@cinatra-ai/design-primitives";'), "the host-served primitives module changed its name: update UI_PACKAGES");
  const inventory = readFileSync(INVENTORY_SOURCE, "utf8");
  assert.ok(inventory.includes("...(pkg?.dependencies ?? {}),\n    ...(pkg?.peerDependencies ?? {}),\n    ...(pkg?.optionalDependencies ?? {}),"), "inventory.mjs changed the fields it reads as dependencies: update DEPENDENCY_FIELDS");
  assert.deepEqual(
    gate.uiDependencyItems({
      dependencies: { "react-dom": "^19.0.0", "ui-kit": "npm:@cinatra-ai/design-primitives@1.2.3", "@types/react": "^19.0.0", "react-markdown": "^9.0.0" },
      peerDependencies: { react: "*", "@cinatra-ai/sdk-ui": "^1.0.0", "my-react": "npm:react" },
      optionalDependencies: { "@cinatra-ai/sdk-extensions": "^1.0.0", "other-ui": "npm:@cinatra-ai/sdk-ui-extra@1" },
      devDependencies: { react: "^19.0.0", "dev-ui": "workspace:@cinatra-ai/sdk-ui@*", "local-ui": "file:../ui", "@cinatra-ai/sdk-extensions": "workspace:*" },
      bundleDependencies: ["react-dom", "lodash"],
      bundledDependencies: ["@cinatra-ai/design-primitives"],
      overrides: { react: "19.0.0" },
      resolutions: { "react-dom": "19.0.0" },
    }),
    [
      "bundleDependencies: react-dom",
      "bundledDependencies: @cinatra-ai/design-primitives",
      "dependencies: react-dom",
      "dependencies: ui-kit -> @cinatra-ai/design-primitives",
      "devDependencies: dev-ui -> @cinatra-ai/sdk-ui",
      "devDependencies: react",
      "peerDependencies: @cinatra-ai/sdk-ui",
      "peerDependencies: my-react -> react",
      "peerDependencies: react",
    ],
  );
  assert.deepEqual(gate.uiDependencyItems({ dependencies: null, devDependencies: { "@types/react": "1" }, bundleDependencies: true }), []);
  assert.throws(() => gate.uiDependencyItems({ devDependencies: ["react"] }), /devDependencies is not an object/);
  assert.throws(() => gate.uiDependencyItems({ bundleDependencies: "react" }), /bundleDependencies is not a list of names/);
  assert.throws(() => gate.uiDependencyItems({ bundledDependencies: [7] }), /bundledDependencies is not a list of names/);
  assert.throws(() => gate.uiDependencyItems({ peerDependencies: ["react"] }), /peerDependencies is not an object/);
  assert.throws(() => gate.uiDependencyItems({ dependencies: "react" }), /dependencies is not an object/);
  assert.equal(gate.isRolePack("skill", []), true);
  assert.equal(gate.isRolePack("workflow", []), true);
  assert.equal(gate.isRolePack("agent", []), true);
  assert.equal(gate.isRolePack("connector", plain("cinatra/oas.json")), true);
  assert.equal(gate.isRolePack("connector", plain("src/index.ts")), false);
  assert.equal(gate.isRolePack("artifact", []), false);
});

test("live: a UI dependency of a skill or workflow pack fails until it is recorded, a devDependency too; an artifact's is not counted; an unreadable dependency field is a scanner error", () => {
  const p = rolePacks();
  p["read-agent"].packageJson.devDependencies = { react: "^19.0.0" };
  withRoot({ packs: p, list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[uiDependencies\] items the list does not hold \(an agent, skill or workflow extension depends on no UI package\):\n  \+ @example-org\/pick-skill: peerDependencies: react\n  \+ @example-org\/post-workflow: dependencies: ui-kit -> @cinatra-ai\/sdk-ui\n  \+ @example-org\/read-agent: devDependencies: react\n/);
    assert.doesNotMatch(res.out, /note-artifact/);
    assert.match(runGate(root, ["--report"]).out, /3 uiDependencies in 3 key\(s\)/);
  });
  withRoot({ packs: rolePacks(), list: roleRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
    const pack = packDir(root, "read-agent");
    const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
    writeJson(join(pack, "package.json"), { ...pkg, peerDependencies: { "react-dom": "^19.0.0" } });
    repin(root, "read-agent", READ);
    const grew = runGate(root);
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /\+ @example-org\/read-agent: peerDependencies: react-dom/);
  });
  const q = rolePacks();
  q["pick-skill"].packageJson.peerDependencies = ["react"];
  withRoot({ packs: q, list: roleRecorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /pick-skill\/package\.json at the pinned commit [0-9a-f]{40}: peerDependencies is not an object/);
  });
});

test("live base guard: a base list without the uiDependencies class seeds it once; then a UI dependency the base does not hold fails, and a removed class fails", () => {
  withRoot({ packs: rolePacks(), list: recorded() }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of four classes");
    writeList(root, roleRecorded());
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    const seeded = commitAll(root, "seed the class");

    const pack = packDir(root, "pick-skill");
    const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
    writeJson(join(pack, "package.json"), { ...pkg, peerDependencies: { react: "^19.0.0", "react-dom": "^19.0.0" } });
    repin(root, "pick-skill", SKILL);
    writeList(root, { ...roleRecorded(), uiDependencies: { ...roleRecorded().uiDependencies, [SKILL]: { count: 2, items: ["peerDependencies: react", "peerDependencies: react-dom"] } } });
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[uiDependencies\] @example-org\/pick-skill: peerDependencies: react-dom \(the base does not hold it\)/);

    writeJson(join(pack, "package.json"), pkg);
    repin(root, "pick-skill", SKILL);
    writeList(root, recorded());
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[uiDependencies\] the class is removed/);
  });
});

// The renderer rule (cinatra#4532): an agent, skill or workflow pack declares no
// `cinatra.fieldRenderers` entry that carries a `component`. Read through the
// module namespace (`gate`) so this file still loads where the gate has no such
// export.
const BINDING_KINDS_SOURCE = fileURLToPath(new URL("../../extensions/agent-binding-kinds.mjs", import.meta.url));
const product = await import(BINDING_KINDS_SOURCE);

const renderer = (id, extra = {}) => ({ id, kind: "final-list-review", priority: 50, ...extra });
const withComponent = (id) => renderer(id, { component: { entry: "./src/review.tsx", propsApiVersion: 1 } });
const declares = (fieldRenderers) => ({ name: "@example-org/p", cinatra: { kind: "agent", fieldRenderers } });

const rendererPacks = () => {
  const p = packs();
  p["read-agent"].packageJson.cinatra.fieldRenderers = [withComponent(`${READ}:review`), renderer(`${READ}:plain`)];
  p["pick-skill"] = { packageJson: { name: SKILL, cinatra: { kind: "skill", fieldRenderers: [withComponent(`${SKILL}:shape`)] } }, files: { "SKILL.md": "# pick\n" } };
  p["post-workflow"] = { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow", fieldRenderers: [renderer(`${WORKFLOW}:cta`, { component: null })] } } };
  p["note-artifact"] = { packageJson: { name: "@example-org/note-artifact", cinatra: { kind: "artifact", fieldRenderers: [withComponent("@example-org/note-artifact:show")] } } };
  p["mail-connector"].packageJson.cinatra.fieldRenderers = [withComponent("@example-org/mail-connector:setup")];
  return p;
};
const CONNECTOR = "@example-org/mail-connector";
const rendererRecorded = () => ({
  ...recorded(),
  rendererComponents: {
    [READ]: { count: 1, items: [`fieldRenderers: ${READ}:review`] },
    [SKILL]: { count: 1, items: [`fieldRenderers: ${SKILL}:shape`] },
    [WORKFLOW]: { count: 1, items: [`fieldRenderers: ${WORKFLOW}:cta`] },
  },
  // The HITL rule (below) reads the fixture's skill, workflow and connector too.
  hitlDeclarations: {
    [CONNECTOR]: { count: 1, items: [`fieldRenderers: ${CONNECTOR}:setup`] },
    [SKILL]: { count: 1, items: [`fieldRenderers: ${SKILL}:shape`] },
    [WORKFLOW]: { count: 1, items: [`fieldRenderers: ${WORKFLOW}:cta`] },
  },
  // The step-screen rule (cinatra#5289) reads every pack's components, any kind.
  stepRendererComponents: {
    [CONNECTOR]: { count: 1, items: [`${CONNECTOR}:setup -> ./src/review.tsx (asks: false)`] },
    "@example-org/note-artifact": { count: 1, items: ["@example-org/note-artifact:show -> ./src/review.tsx (asks: false)"] },
    [READ]: { count: 1, items: [`${READ}:review -> ./src/review.tsx (asks: false)`] },
    [SKILL]: { count: 1, items: [`${SKILL}:shape -> ./src/review.tsx (asks: false)`] },
    [WORKFLOW]: { count: 1, items: [`${WORKFLOW}:cta -> (no entry) (asks: false)`] },
  },
});

test("the renderer rule: an entry counts by its component key, in an array of plain objects as the product reads it; any other shape is refused and names the package", () => {
  assert.equal(typeof gate.rendererComponentItems, "function", "the gate has no rendererComponentItems");
  const A = "@example-org/a-agent:review";
  const B = "@example-org/a-agent:plain";
  const C = "@example-org/a-agent:confirm";
  const items = (fieldRenderers) => gate.rendererComponentItems(declares(fieldRenderers));

  // The product's reading is the reference: it takes a component from `component` of an object entry of an array.
  const good = [withComponent(C), renderer(B), withComponent(A)];
  const read = product.validateFieldRendererDeclarations("@example-org/p", good);
  assert.deepEqual(read.errors, []);
  assert.deepEqual(read.entries.filter((e) => e.component !== undefined).map((e) => `fieldRenderers: ${e.id}`).sort(), items(good));
  assert.deepEqual(items(good), [`fieldRenderers: ${C}`, `fieldRenderers: ${A}`]);
  assert.deepEqual(items([renderer(B), renderer(A, { params: { a: 1 }, midRunHitl: true })]), []);
  assert.deepEqual(items([withComponent(A), withComponent(A)]), [`fieldRenderers: ${A}`, `fieldRenderers: ${A}`]);

  // Only the key `component` is read: no other key name stands for a component.
  assert.deepEqual(items([renderer(A, { renderer: "./r.tsx", entry: "./r.tsx", module: "./r.tsx", components: [] })]), []);
  // A `component` the product rejects is no good declaration and is counted; an entry without a string id is named by its position.
  for (const component of [null, "./r.tsx", {}, [], 7, false]) {
    assert.notDeepEqual(product.validateFieldRendererDeclarations("@example-org/p", [renderer(A, { component })]).errors, []);
    assert.deepEqual(items([renderer(A, { component })]), [`fieldRenderers: ${A}`], JSON.stringify(component));
  }
  assert.deepEqual(items([renderer(B), { kind: "cta", component: { entry: "./r.tsx" } }]), ["fieldRenderers: [1]"]);

  // Absent and null declare nothing, as in the product.
  for (const value of [undefined, null, []]) {
    assert.deepEqual(product.validateFieldRendererDeclarations("@example-org/p", value), { entries: [], errors: [] });
    assert.deepEqual(items(value), []);
  }
  assert.deepEqual(gate.rendererComponentItems({ name: "@example-org/p" }), []);
  assert.deepEqual(gate.rendererComponentItems({ name: "@example-org/p", cinatra: { kind: "skill" } }), []);

  // A shape the product does not read fails closed, with the label that names the package.
  const LABEL = "@example-org/p (extensions/example-org/p/package.json at the pinned commit abc)";
  for (const value of ["react", 7, true, { [A]: { kind: "cta", priority: 1, component: { entry: "./r.tsx" } } }, { component: { entry: "./r.tsx" } }]) {
    assert.match(product.validateFieldRendererDeclarations("@example-org/p", value).errors[0], /must be an array/);
    assert.throws(() => gate.rendererComponentItems(declares(value), LABEL), (e) => e.message === `${LABEL}: cinatra.fieldRenderers is not an array`, JSON.stringify(value));
  }
  for (const entry of ["./r.tsx", null, 7, [], [{ component: { entry: "./r.tsx" } }]]) {
    assert.match(product.validateFieldRendererDeclarations("@example-org/p", [renderer(B), entry]).errors[0], /entry must be an object/);
    assert.throws(() => gate.rendererComponentItems(declares([renderer(B), entry]), LABEL), (e) => e.message === `${LABEL}: cinatra.fieldRenderers[1] is not an object`);
  }

  // The logic names no package: no key of the list appears in the gate's source.
  const source = readFileSync(GATE_SCRIPT, "utf8");
  for (const key of Object.keys(JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8")).rendererComponents ?? {})) assert.ok(!source.includes(key), key);
  assert.deepEqual(CLASSES.at(-7), "rendererComponents");
  assert.ok(gate.LATER_CLASSES.has("rendererComponents"));
});

test("live: a field renderer component of an agent, skill or workflow pack fails until it is recorded; an artifact's or a plain connector's is not counted; a declaration the product does not read is a scanner error that names the package", () => {
  withRoot({ packs: rendererPacks(), list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[rendererComponents\] items the list does not hold \(an agent, skill or workflow extension declares no field renderer component\):\n  \+ @example-org\/pick-skill: fieldRenderers: @example-org\/pick-skill:shape\n  \+ @example-org\/post-workflow: fieldRenderers: @example-org\/post-workflow:cta\n  \+ @example-org\/read-agent: fieldRenderers: @example-org\/read-agent:review\n/);
    // A connector's declaration is read by the HITL rule, not by this one: look at this class's lines only.
    assert.doesNotMatch(res.out.slice(0, res.out.indexOf("[hitlDeclarations]")), /note-artifact|mail-connector|read-agent:plain/);
    assert.match(runGate(root, ["--report"]).out, /3 rendererComponents in 3 key\(s\)/);
  });
  withRoot({ packs: rendererPacks(), list: rendererRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);

    const agent = packDir(root, "read-agent");
    const pkg = JSON.parse(readFileSync(join(agent, "package.json"), "utf8"));
    writeJson(join(agent, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: [...pkg.cinatra.fieldRenderers, withComponent(`${READ}:more`)] } });
    repin(root, "read-agent", READ);
    const grew = runGate(root);
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /\+ @example-org\/read-agent: fieldRenderers: @example-org\/read-agent:more/);

    writeJson(join(agent, "package.json"), pkg);
    repin(root, "read-agent", READ);
    const skill = packDir(root, "pick-skill");
    const skillPkg = JSON.parse(readFileSync(join(skill, "package.json"), "utf8"));
    writeJson(join(skill, "package.json"), { ...skillPkg, cinatra: { kind: "skill" } });
    repin(root, "pick-skill", SKILL);
    const stale = runGate(root);
    assert.equal(stale.status, 1, stale.out);
    assert.match(stale.out, /\[rendererComponents\] recorded items that are gone[^\n]*\n  - @example-org\/pick-skill: fieldRenderers: @example-org\/pick-skill:shape/);

    writeJson(join(skill, "package.json"), skillPkg);
    for (const bad of ["./renderer.tsx", { [`${SKILL}:shape`]: withComponent(`${SKILL}:shape`) }, [withComponent(`${SKILL}:shape`), "./renderer.tsx"]]) {
      writeJson(join(skill, "package.json"), { ...skillPkg, cinatra: { kind: "skill", fieldRenderers: bad } });
      repin(root, "pick-skill", SKILL);
      const res = runGate(root);
      assert.equal(res.status, 2, res.out);
      assert.match(res.out, /@example-org\/pick-skill \(extensions\/example-org\/pick-skill\/package\.json at the pinned commit [0-9a-f]{40}\): cinatra\.fieldRenderers(?: is not an array|\[1\] is not an object)/);
    }
  });
});

test("live base guard: a base list without the rendererComponents class seeds it once; then a component the base does not hold fails, and a removed class fails", () => {
  withRoot({ packs: rendererPacks(), list: recorded() }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of four classes");
    writeList(root, rendererRecorded());
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    const seeded = commitAll(root, "seed the class");

    const pack = packDir(root, "pick-skill");
    const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
    writeJson(join(pack, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: [...pkg.cinatra.fieldRenderers, withComponent(`${SKILL}:more`)] } });
    repin(root, "pick-skill", SKILL);
    const skillItems = { count: 2, items: [`fieldRenderers: ${SKILL}:more`, `fieldRenderers: ${SKILL}:shape`] };
    writeList(root, { ...rendererRecorded(), rendererComponents: { ...rendererRecorded().rendererComponents, [SKILL]: skillItems }, hitlDeclarations: { ...rendererRecorded().hitlDeclarations, [SKILL]: skillItems } });
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[rendererComponents\] @example-org\/pick-skill: fieldRenderers: @example-org\/pick-skill:more \(the base does not hold it\)/);

    writeJson(join(pack, "package.json"), pkg);
    repin(root, "pick-skill", SKILL);
    writeList(root, recorded());
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[rendererComponents\] the class is removed/);
  });
});

// The HITL rule (cinatra#4532): a pack of kind skill, workflow or connector that
// is not an agent declares no `cinatra.fieldRenderers` entry; an agent and an
// artifact pack (ruling 133-1: it hosts agents' HITL renderers) are not read by
// it, and the shapes are read for every pinned pack. Read through the module
// namespace (`gate`) so this file still loads where the gate has no such export.
const NOTE_ARTIFACT = "@example-org/note-artifact";
const OAS_CONNECTOR = "@example-org/oas-connector";

const hitlPacks = () => {
  const p = packs();
  p["read-agent"].packageJson.cinatra.fieldRenderers = [renderer(`${READ}:review`), renderer(`${READ}:edit`)];
  p["note-artifact"] = { packageJson: { name: NOTE_ARTIFACT, cinatra: { kind: "artifact", fieldRenderers: [withComponent(`${NOTE_ARTIFACT}:show`), renderer(`${NOTE_ARTIFACT}:plain`)] } } };
  p["pick-skill"] = { packageJson: { name: SKILL, cinatra: { kind: "skill", fieldRenderers: [renderer(`${SKILL}:shape`)] } }, files: { "SKILL.md": "# pick\n" } };
  p["post-workflow"] = { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow", fieldRenderers: [withComponent(`${WORKFLOW}:cta`), renderer(`${WORKFLOW}:plain`)] } } };
  // A connector with an entry that has an id, and one that has none (named by its position).
  p["mail-connector"].packageJson.cinatra.fieldRenderers = [renderer(`${CONNECTOR}:setup`), { kind: "cta", priority: 5 }];
  // A connector whose pinned tree holds `cinatra/oas.json` is an agent by the check's own rule: not read.
  p["oas-connector"] = { packageJson: { name: OAS_CONNECTOR, cinatra: { kind: "connector", fieldRenderers: [renderer(`${OAS_CONNECTOR}:review`)] } }, files: { "cinatra/oas.json": "{}\n" } };
  return p;
};
const hitlRecorded = () => ({
  ...recorded(),
  rendererComponents: { [WORKFLOW]: { count: 1, items: [`fieldRenderers: ${WORKFLOW}:cta`] } },
  hitlDeclarations: {
    [CONNECTOR]: { count: 2, items: [`fieldRenderers: ${CONNECTOR}:setup`, "fieldRenderers: [1]"] },
    [SKILL]: { count: 1, items: [`fieldRenderers: ${SKILL}:shape`] },
    [WORKFLOW]: { count: 2, items: [`fieldRenderers: ${WORKFLOW}:cta`, `fieldRenderers: ${WORKFLOW}:plain`] },
  },
  stepRendererComponents: {
    [NOTE_ARTIFACT]: { count: 1, items: [`${NOTE_ARTIFACT}:show -> ./src/review.tsx (asks: false)`] },
    [WORKFLOW]: { count: 1, items: [`${WORKFLOW}:cta -> ./src/review.tsx (asks: false)`] },
  },
});

test("the HITL rule: a skill, workflow or connector that is no agent declares no entry, each entry is one item keyed as in the renderer rule; an agent and an artifact are not read; a shape the product does not read is refused and names the package", () => {
  assert.equal(typeof gate.hitlDeclarationItems, "function", "the gate has no hitlDeclarationItems");
  assert.equal(typeof gate.isHitlFreePack, "function", "the gate has no isHitlFreePack");
  assert.deepEqual([...gate.HITL_FREE_KINDS], ["skill", "workflow", "connector"]);

  // The kind is decided as the check decides it: the manifest kind, and the agent rule on the pinned tree.
  for (const kind of ["skill", "workflow", "connector"]) {
    assert.equal(gate.isHitlFreePack(kind, []), true, kind);
    assert.equal(gate.isHitlFreePack(kind, plain("src/index.ts", "SKILL.md")), true, kind);
    assert.equal(gate.isHitlFreePack(kind, plain("cinatra/oas.json")), false, `${kind} with a definition file is an agent`);
  }
  for (const kind of ["agent", "artifact", "registry"]) assert.equal(gate.isHitlFreePack(kind, []), false, kind);
  assert.equal(gate.isHitlFreePack("artifact", plain("cinatra/oas.json")), false);
  assert.equal(isAgentPack("connector", plain("cinatra/oas.json")), true);

  const A = "@example-org/a-connector:setup";
  const B = "@example-org/a-connector:chat";
  const items = (fieldRenderers) => gate.hitlDeclarationItems(declares(fieldRenderers));

  // The product's reading is the reference: every entry it reads is one item, with or without a component.
  const good = [withComponent(B), renderer(A), renderer(A, { params: { a: 1 }, midRunHitl: true })];
  const read = product.validateFieldRendererDeclarations("@example-org/p", good);
  assert.deepEqual(read.errors, []);
  assert.deepEqual(read.entries.map((e) => `fieldRenderers: ${e.id}`).sort(), items(good));
  assert.deepEqual(items(good), [`fieldRenderers: ${B}`, `fieldRenderers: ${A}`, `fieldRenderers: ${A}`].sort());
  // An entry without a string id is named by its position, as in the renderer rule.
  assert.deepEqual(items([renderer(A), { kind: "cta", priority: 1 }]), [`fieldRenderers: ${A}`, "fieldRenderers: [1]"].sort());
  assert.deepEqual(items([{ id: 7, kind: "cta" }]), ["fieldRenderers: [0]"]);

  // Absent, null and an empty array declare nothing, as in the product.
  for (const value of [undefined, null, []]) {
    assert.deepEqual(product.validateFieldRendererDeclarations("@example-org/p", value), { entries: [], errors: [] });
    assert.deepEqual(items(value), []);
  }
  assert.deepEqual(gate.hitlDeclarationItems({ name: "@example-org/p" }), []);
  assert.deepEqual(gate.hitlDeclarationItems({ name: "@example-org/p", cinatra: { kind: "connector" } }), []);

  // A shape the product does not read fails closed, with the label that names the package.
  const LABEL = "@example-org/p (extensions/example-org/p/package.json at the pinned commit abc)";
  for (const value of ["react", 7, true, { [A]: { kind: "cta", priority: 1 } }, { id: A }]) {
    assert.match(product.validateFieldRendererDeclarations("@example-org/p", value).errors[0], /must be an array/);
    assert.throws(() => gate.hitlDeclarationItems(declares(value), LABEL), (e) => e.message === `${LABEL}: cinatra.fieldRenderers is not an array`, JSON.stringify(value));
  }
  for (const entry of ["./r.tsx", null, 7, [], [renderer(A)]]) {
    assert.match(product.validateFieldRendererDeclarations("@example-org/p", [renderer(B), entry]).errors[0], /entry must be an object/);
    assert.throws(() => gate.hitlDeclarationItems(declares([renderer(B), entry]), LABEL), (e) => e.message === `${LABEL}: cinatra.fieldRenderers[1] is not an object`);
  }

  // The logic names no package: no key of the list appears in the gate's source.
  const source = readFileSync(GATE_SCRIPT, "utf8");
  for (const key of Object.keys(JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8")).hitlDeclarations ?? {})) assert.ok(!source.includes(key), key);
  assert.deepEqual(CLASSES.at(-6), "hitlDeclarations");
  assert.ok(gate.LATER_CLASSES.has("hitlDeclarations"));
});

test("live: an entry of a skill, workflow or connector pack fails until it is recorded; an agent's, an artifact's and a connector-with-definition's is not counted; both rules apply to a component of a skill or workflow; a shape the product does not read is a scanner error that names the package, in any kind", () => {
  withRoot({ packs: hitlPacks(), list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[hitlDeclarations\] items the list does not hold \(a skill, workflow or connector extension declares no HITL field renderer\):\n  \+ @example-org\/mail-connector: fieldRenderers: @example-org\/mail-connector:setup\n  \+ @example-org\/mail-connector: fieldRenderers: \[1\]\n  \+ @example-org\/pick-skill: fieldRenderers: @example-org\/pick-skill:shape\n  \+ @example-org\/post-workflow: fieldRenderers: @example-org\/post-workflow:cta\n  \+ @example-org\/post-workflow: fieldRenderers: @example-org\/post-workflow:plain\n/);
    assert.doesNotMatch(res.out.slice(res.out.indexOf("[hitlDeclarations]"), res.out.indexOf("[stepRendererComponents]")), /read-agent|note-artifact|oas-connector/);
    // A component of the workflow is one finding of the renderer rule and one of this rule.
    assert.match(res.out, /\[rendererComponents\] items the list does not hold[^\n]*\n  \+ @example-org\/post-workflow: fieldRenderers: @example-org\/post-workflow:cta\n/);
    assert.match(runGate(root, ["--report"]).out, /5 hitlDeclarations in 3 key\(s\)/);
  });
  withRoot({ packs: hitlPacks(), list: hitlRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);

    // More entries in an agent or an artifact pack are not this rule's concern.
    for (const [dir, name] of [["read-agent", READ], ["note-artifact", NOTE_ARTIFACT]]) {
      const pack = packDir(root, dir);
      const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
      writeJson(join(pack, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: [...pkg.cinatra.fieldRenderers, renderer(`${name}:more`)] } });
      repin(root, dir, name);
      const res = runGate(root);
      assert.equal(res.status, 0, res.out);
    }

    const skill = packDir(root, "pick-skill");
    const skillPkg = JSON.parse(readFileSync(join(skill, "package.json"), "utf8"));
    writeJson(join(skill, "package.json"), { ...skillPkg, cinatra: { ...skillPkg.cinatra, fieldRenderers: [...skillPkg.cinatra.fieldRenderers, renderer(`${SKILL}:more`)] } });
    repin(root, "pick-skill", SKILL);
    const grew = runGate(root);
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /\+ @example-org\/pick-skill: fieldRenderers: @example-org\/pick-skill:more/);

    writeJson(join(skill, "package.json"), { ...skillPkg, cinatra: { kind: "skill", fieldRenderers: [] } });
    repin(root, "pick-skill", SKILL);
    const stale = runGate(root);
    assert.equal(stale.status, 1, stale.out);
    assert.match(stale.out, /\[hitlDeclarations\] recorded items that are gone[^\n]*\n  - @example-org\/pick-skill: fieldRenderers: @example-org\/pick-skill:shape/);
    writeJson(join(skill, "package.json"), skillPkg);
    repin(root, "pick-skill", SKILL);
    assert.equal(runGate(root).status, 0);

    // The shape is read for every pinned pack, whatever its kind: a value the product does not read names the package.
    for (const [dir, name] of [["pick-skill", SKILL], ["read-agent", READ], ["note-artifact", NOTE_ARTIFACT], ["mail-connector", CONNECTOR]]) {
      const pack = packDir(root, dir);
      const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
      for (const bad of ["./renderer.tsx", { [`${name}:x`]: renderer(`${name}:x`) }, [renderer(`${name}:x`), "./renderer.tsx"]]) {
        writeJson(join(pack, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: bad } });
        repin(root, dir, name);
        const res = runGate(root);
        assert.equal(res.status, 2, `${name} ${res.out}`);
        assert.match(res.out, new RegExp(`${name} \\(extensions/example-org/${dir}/package\\.json at the pinned commit [0-9a-f]{40}\\): cinatra\\.fieldRenderers(?: is not an array|\\[1\\] is not an object)`));
      }
      writeJson(join(pack, "package.json"), pkg);
      repin(root, dir, name);
      assert.equal(runGate(root).status, 0);
    }
  });
  // A pack of a kind no rule reads is read for its shape too.
  const other = hitlPacks();
  other["misc-pack"] = { packageJson: { name: "@example-org/misc-pack", cinatra: { kind: "registry", fieldRenderers: "./renderer.tsx" } } };
  withRoot({ packs: other, list: hitlRecorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /@example-org\/misc-pack \(extensions\/example-org\/misc-pack\/package\.json at the pinned commit [0-9a-f]{40}\): cinatra\.fieldRenderers is not an array/);
  });
});

test("live base guard: a base list without the hitlDeclarations class seeds it once; then an entry the base does not hold fails, and a removed class fails", () => {
  withRoot({ packs: hitlPacks(), list: recorded() }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of four classes");
    writeList(root, hitlRecorded());
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    const seeded = commitAll(root, "seed the classes");

    const pack = packDir(root, "mail-connector");
    const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
    writeJson(join(pack, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: [...pkg.cinatra.fieldRenderers, renderer(`${CONNECTOR}:more`)] } });
    repin(root, "mail-connector", CONNECTOR);
    const held = hitlRecorded().hitlDeclarations;
    writeList(root, { ...hitlRecorded(), hitlDeclarations: { ...held, [CONNECTOR]: { count: 3, items: [`fieldRenderers: ${CONNECTOR}:more`, ...held[CONNECTOR].items] } } });
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[hitlDeclarations\] @example-org\/mail-connector: fieldRenderers: @example-org\/mail-connector:more \(the base does not hold it\)/);

    writeJson(join(pack, "package.json"), pkg);
    repin(root, "mail-connector", CONNECTOR);
    const { hitlDeclarations: _dropped, ...withoutClass } = hitlRecorded();
    writeList(root, withoutClass);
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[hitlDeclarations\] the class is removed/);
  });
});

// The screen-file rule (cinatra#4532): an agent, skill or workflow pack (the role
// packs, decided as the other rules decide) tracks no `.tsx` or `.jsx` file at
// its pinned commit. What a pack publishes is not read: the manifest `files`
// list, `.npmignore` and npm's exclusions play no part. Test files are left out
// by the check's own `isTestFile` (the base name only).
const KEPT_SKILL = "@example-org/kept-skill";
const SCREEN = "export {};\n";

const jsxPacks = () => {
  const p = packs();
  // A `files` list that keeps the tests out: it does not decide, every tracked file is read.
  p["read-agent"].packageJson.files = ["cinatra", "src", "!src/__tests__"];
  Object.assign(p["read-agent"].files, {
    "src/review.tsx": SCREEN,
    "src/legacy-view.JSX": SCREEN,
    "src/__tests__/review.test.tsx": SCREEN,
    "tests/doubles/stub.tsx": SCREEN,
  });
  p["pick-skill"] = {
    packageJson: { name: SKILL, cinatra: { kind: "skill" }, files: ["SKILL.md", "src"] },
    files: { "SKILL.md": "# pick\n", "src/panel.tsx": SCREEN, "src/panel.test.tsx": SCREEN, "src/panel-helper.ts": SCREEN, "scripts/preview.tsx": SCREEN },
  };
  // No `files` list: no folder name decides either.
  p["post-workflow"] = { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow" } }, files: { "lib/step-view.jsx": SCREEN, "lib/step-view.spec.jsx": SCREEN, "tests/helper.tsx": SCREEN } };
  // A tracked file that no `files` entry publishes is counted all the same, and a glob in the list is no error.
  p["kept-skill"] = { packageJson: { name: KEPT_SKILL, cinatra: { kind: "skill" }, files: ["src/**/*.ts"] }, files: { "src/index.ts": "export {};\n", "tools/preview.tsx": SCREEN } };
  p["note-artifact"] = { packageJson: { name: NOTE_ARTIFACT, cinatra: { kind: "artifact" }, files: ["src"] }, files: { "src/renderers/detail.tsx": SCREEN } };
  p["mail-connector"].files["src/setup-page.tsx"] = SCREEN;
  // A connector whose pinned tree holds `cinatra/oas.json` is an agent by the check's own rule.
  p["oas-connector"] = { packageJson: { name: OAS_CONNECTOR, cinatra: { kind: "connector" }, files: ["src", "cinatra"] }, files: { "cinatra/oas.json": "{}\n", "src/view.tsx": SCREEN } };
  return p;
};
const jsxRecorded = () => ({
  ...recorded(),
  // Class 1 reads every non-test file of an agent, so a screen of an agent is an item of both classes.
  nonContentFiles: {
    [OAS_CONNECTOR]: { count: 1, items: ["src/view.tsx"] },
    [READ]: { count: 5, items: ["cinatra/tools/read.mjs", "src/legacy-view.JSX", "src/review.tsx", "test/helper.mjs", "tests/doubles/stub.tsx"] },
  },
  nonContentFileLines: {
    [OAS_CONNECTOR]: oneLine("src/view.tsx"),
    [READ]: oneLine("cinatra/tools/read.mjs", "src/legacy-view.JSX", "src/review.tsx"),
  },
  jsxFiles: {
    [KEPT_SKILL]: { count: 1, items: ["tools/preview.tsx"] },
    [OAS_CONNECTOR]: { count: 1, items: ["src/view.tsx"] },
    [SKILL]: { count: 2, items: ["scripts/preview.tsx", "src/panel.tsx"] },
    [WORKFLOW]: { count: 2, items: ["lib/step-view.jsx", "tests/helper.tsx"] },
    [READ]: { count: 3, items: ["src/legacy-view.JSX", "src/review.tsx", "tests/doubles/stub.tsx"] },
  },
});
const jsxWithoutClass = () => {
  const { jsxFiles: _dropped, ...rest } = jsxRecorded();
  return rest;
};
const JSX_SUMMARY = /9 jsxFiles in 5 key\(s\)/;

test("the screen-file rule: a .tsx or .jsx file is an item unless the check's own test-file predicate leaves it out; the manifest files list plays no part", () => {
  assert.equal(typeof gate.jsxFileItems, "function", "the gate has no jsxFileItems");
  const items = (...rels) => gate.jsxFileItems(plain(...rels));

  // The file kinds: `.tsx` and `.jsx`, whatever the case of the extension; no other kind.
  assert.deepEqual(items("a.tsx", "b.jsx", "C.TSX", "d.JSX", "e.ts", "f.js", "g.mjs", "h.mdx", "i.tsx.map", "j.json", "tsx", "src/k.jsx.ts"), ["C.TSX", "a.tsx", "b.jsx", "d.JSX"]);

  // Test files: by the check's own predicate, the base name only; a folder never decides.
  const names = ["a.test.tsx", "b.spec.jsx", "src/c.test.tsx", "src/__tests__/d.spec.jsx", "tests/helper.tsx", "__tests__/e.tsx", "test/f.jsx", "g.tests.tsx", "h.test.tsx.bak"];
  for (const n of names) assert.deepEqual(items(n), isTestFile(n) || !/\.(?:tsx|jsx)$/i.test(n) ? [] : [n], n);
  assert.deepEqual(items(...names), ["__tests__/e.tsx", "g.tests.tsx", "test/f.jsx", "tests/helper.tsx"]);
  for (const n of ["x.test.tsx", "src/x.test.jsx", "src/deep/x.spec.tsx", "tools/x.spec.JSX"]) assert.deepEqual(items(n), [], n);

  // The path alone decides: a link counts like a file, and a nested path is the item as it stands in the tree.
  assert.deepEqual(gate.jsxFileItems([{ rel: "src/view.tsx", link: true }, { rel: "tools/preview.tsx", link: false }]), ["src/view.tsx", "tools/preview.tsx"]);

  // The function reads the tree only: no manifest value changes what it returns, and it takes none.
  assert.equal(gate.jsxFileItems.length, 1);
  assert.deepEqual(gate.jsxFileItems(plain("src/a.tsx", "tools/preview.tsx"), { files: ["src/**/*.ts"] }), ["src/a.tsx", "tools/preview.tsx"]);

  // The logic names no package: no key of the list appears in the gate's source.
  const source = readFileSync(GATE_SCRIPT, "utf8");
  for (const key of Object.keys(JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8")).jsxFiles ?? {})) assert.ok(!source.includes(key), key);
  assert.deepEqual(CLASSES.at(-4), "jsxFiles");
  assert.ok(gate.LATER_CLASSES.has("jsxFiles"));
});

test("live: a .tsx or .jsx file that an agent, skill or workflow pack tracks fails until it is recorded; a test file and another kind's screens are not counted; the pinned commit decides", () => {
  withRoot({ packs: jsxPacks(), list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    // Class 1 already reads every non-test file of an agent: a screen of an agent is in both classes.
    assert.match(res.out, /\[nonContentFiles\] items the list does not hold[^\n]*\n(?:  [+-] [^\n]*\n)*  \+ @example-org\/read-agent: src\/review\.tsx\n/);
    const own = res.out.slice(res.out.indexOf("[jsxFiles]"));
    assert.match(own, /^\[jsxFiles\] items the list does not hold \(an agent, skill or workflow extension tracks no \.tsx or \.jsx file\):\n  \+ @example-org\/kept-skill: tools\/preview\.tsx\n  \+ @example-org\/oas-connector: src\/view\.tsx\n  \+ @example-org\/pick-skill: scripts\/preview\.tsx\n  \+ @example-org\/pick-skill: src\/panel\.tsx\n  \+ @example-org\/post-workflow: lib\/step-view\.jsx\n  \+ @example-org\/post-workflow: tests\/helper\.tsx\n  \+ @example-org\/read-agent: src\/legacy-view\.JSX\n  \+ @example-org\/read-agent: src\/review\.tsx\n  \+ @example-org\/read-agent: tests\/doubles\/stub\.tsx\n\[agent-extension-code\] FAIL — \[nonContentFileLines\]/);
    assert.doesNotMatch(own, /note-artifact|mail-connector|test\.tsx|spec\.jsx|panel-helper/);
    assert.match(runGate(root, ["--report"]).out, JSX_SUMMARY);
  });
  withRoot({ packs: jsxPacks(), list: jsxRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, JSX_SUMMARY);

    // Another kind's screens, and a test file of a role pack, are not counted.
    for (const [dir, rel] of [["note-artifact", "src/renderers/list-row.tsx"], ["mail-connector", "src/widget.jsx"], ["pick-skill", "src/more.test.jsx"], ["kept-skill", "tools/preview.test.tsx"], ["read-agent", "src/__tests__/more.spec.tsx"]]) {
      writeFile(join(packDir(root, dir), rel), SCREEN);
    }
    repin(root, "note-artifact", NOTE_ARTIFACT);
    repin(root, "mail-connector", CONNECTOR);
    repin(root, "pick-skill", SKILL);
    repin(root, "kept-skill", KEPT_SKILL);
    repin(root, "read-agent", READ);
    const tests = runGate(root);
    assert.equal(tests.status, 0, tests.out);

    // The manifest does not decide: a file in a folder its `files` list leaves out is counted, and adding the folder to the list changes nothing.
    const skill = packDir(root, "pick-skill");
    const pkg = JSON.parse(readFileSync(join(skill, "package.json"), "utf8"));
    writeFile(join(skill, "docs/more.tsx"), SCREEN);
    repin(root, "pick-skill", SKILL);
    const tracked = runGate(root);
    assert.equal(tracked.status, 1, tracked.out);
    assert.match(tracked.out, /\+ @example-org\/pick-skill: docs\/more\.tsx\n/);
    writeJson(join(skill, "package.json"), { ...pkg, files: [...pkg.files, "docs"] });
    repin(root, "pick-skill", SKILL);
    const listed = runGate(root);
    assert.equal(listed.status, 1, listed.out);
    assert.match(listed.out, /\+ @example-org\/pick-skill: docs\/more\.tsx\n/);
    rmSync(join(skill, "docs"), { recursive: true });
    writeJson(join(skill, "package.json"), pkg);
    repin(root, "pick-skill", SKILL);
    assert.equal(runGate(root).status, 0);

    // The pinned commit decides: a later commit counts only once the lock moves to it, and the working tree and the index are never read.
    writeFile(join(skill, "src/late.tsx"), SCREEN);
    git(skill, "add", "-A");
    const late = runGate(root);
    assert.equal(late.status, 0, late.out);
    const lateSha = commitAll(skill, "late");
    assert.equal(runGate(root).status, 0);
    pin(root, SKILL, lateSha);
    const moved = runGate(root);
    assert.equal(moved.status, 1, moved.out);
    assert.match(moved.out, /\[jsxFiles\] items the list does not hold[^\n]*\n  \+ @example-org\/pick-skill: src\/late\.tsx\n/);

    // A file in a nested folder is one more item; a recorded item that is gone is stale.
    rmSync(join(skill, "src/late.tsx"));
    writeFile(join(skill, "src/deep/panel.tsx"), SCREEN);
    repin(root, "pick-skill", SKILL);
    assert.match(runGate(root).out, /\+ @example-org\/pick-skill: src\/deep\/panel\.tsx\n/);
    rmSync(join(skill, "src/deep"), { recursive: true });
    rmSync(join(skill, "src/panel.tsx"));
    repin(root, "pick-skill", SKILL);
    const stale = runGate(root);
    assert.equal(stale.status, 1, stale.out);
    assert.match(stale.out, /\[jsxFiles\] recorded items that are gone[^\n]*\n  - @example-org\/pick-skill: src\/panel\.tsx\n/);
  });
});

test("live: a role pack with a tracked tools/preview.tsx is reported for that file under any files list, and the list is no scanner error; a *.test.tsx file is not reported; a pinned pack whose file list cannot be read is a scanner error", () => {
  const LISTS = [undefined, null, [], ["SKILL.md"], ["src/**/*.ts"], ["src/**/*.tsx", "!src/*.test.tsx"], ["./src", "/tools", "{a,b}", "src/[ab]"], "src", 7, { src: true }, ["src", 7]];
  const listOf = (jsxFiles) => ({ nonContentFiles: {}, toolDeclarations: {}, extensionToolSteps: {}, unreadableSteps: {}, jsxFiles });
  const skillPacks = (files) => ({
    "kept-skill": {
      packageJson: { name: KEPT_SKILL, cinatra: { kind: "skill" }, ...(files === undefined ? {} : { files }) },
      files: { "SKILL.md": "# kept\n", "src/index.ts": "export {};\n", "tools/preview.tsx": SCREEN, "tools/preview.test.tsx": SCREEN },
    },
  });
  for (const files of LISTS) {
    withRoot({ packs: skillPacks(files), pinned: [KEPT_SKILL], list: listOf({}) }, (root) => {
      const res = runGate(root);
      const what = `${JSON.stringify(files)}\n${res.out}`;
      // Reported for the one file, as an item the list does not hold; no scanner error, the exit is a finding.
      assert.equal(res.status, 1, what);
      assert.doesNotMatch(res.out, /scanner error/, what);
      assert.match(res.out, /\[jsxFiles\] items the list does not hold[^\n]*\n  \+ @example-org\/kept-skill: tools\/preview\.tsx\n\[agent-extension-code\] Fix:/, what);
      assert.doesNotMatch(res.out, /preview\.test\.tsx/, what);
      // Recorded, it passes: the test file is not an item, so the list holds the one file.
      writeList(root, listOf({ [KEPT_SKILL]: { count: 1, items: ["tools/preview.tsx"] } }));
      const ok = runGate(root);
      assert.equal(ok.status, 0, `${what}\n${ok.out}`);
      assert.match(ok.out, /1 jsxFiles in 1 key\(s\)/, what);
    });
  }
  withRoot({ packs: jsxPacks(), list: jsxRecorded() }, (root) => {
    assert.equal(runGate(root).status, 0);
    // A pinned role pack whose tree cannot be read is never skipped.
    const kept = packDir(root, "kept-skill");
    const tree = git(kept, "rev-parse", "HEAD^{tree}").trim();
    rmSync(join(kept, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const unreadable = runGate(root);
    assert.equal(unreadable.status, 2, unreadable.out);
    assert.match(unreadable.out, /scanner error: git ls-tree of [0-9a-f]{40} failed in extensions\/example-org\/kept-skill: /);
  });
});

test("live base guard: a base list without the jsxFiles class seeds it once; then a file the base does not hold fails, and a removed class fails", () => {
  withRoot({ packs: jsxPacks(), list: jsxWithoutClass() }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of seven classes");
    writeList(root, jsxRecorded());
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, JSX_SUMMARY);
    const seeded = commitAll(root, "seed the class");

    const pack = packDir(root, "pick-skill");
    writeFile(join(pack, "src/more.tsx"), SCREEN);
    repin(root, "pick-skill", SKILL);
    writeList(root, { ...jsxRecorded(), jsxFiles: { ...jsxRecorded().jsxFiles, [SKILL]: { count: 3, items: ["scripts/preview.tsx", "src/more.tsx", "src/panel.tsx"] } } });
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[jsxFiles\] @example-org\/pick-skill: src\/more\.tsx \(the base does not hold it\)/);

    rmSync(join(pack, "src/more.tsx"));
    repin(root, "pick-skill", SKILL);
    writeList(root, jsxWithoutClass());
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[jsxFiles\] the class is removed/);
  });
});

// The size rule (cinatra#4885): a program file of an agent pack that class 1
// records, and that lies under `cinatra/` or `src/` (the first path segment),
// may not grow. The list records each such file with its line count at the
// pinned commit (class 9, `nonContentFileLines`, items `<file>: <lines>`). A
// class 1 file at any other position is not recorded and not judged by it.
// Read through the module namespace so this file still loads where the gate has
// no such export.
const rows = (n) => Array.from({ length: n }, (_, i) => `row ${i + 1}`).join("\n") + "\n";
const LINES = "nonContentFileLines";
const READ_JS = "cinatra/tools/read.mjs";
const LIB_TS = "src/lib.ts";
const READ_TEXT = rows(3);
const LIB_TEXT = "a\nb"; // two lines: the last has no newline
// Class 1 files of the agent that stand outside `cinatra/` and `src/` (and names that only look like those): class 1 records them, this class does not.
const TOOLING = {
  "test/helper.mjs": "a\nb",
  "extension-kind-gate.mjs": rows(20),
  "vitest.config.ts": rows(5),
  "scripts/build.mjs": rows(7),
  "cinatra.mjs": rows(4),
  "src.mjs": rows(4),
  "src2/a.ts": rows(4),
  "scripts/src/deep.mjs": rows(4),
  "lib/cinatra/y.mjs": rows(4),
};

const sizePacks = () => {
  const p = packs();
  Object.assign(p["read-agent"].files, { [READ_JS]: READ_TEXT, [LIB_TS]: LIB_TEXT, ...TOOLING, "src/big.test.mjs": rows(60), "docs/notes.md": rows(60) });
  // Another kind's code is not judged by class 1, so it is not sized.
  p["mail-connector"].files["src/index.ts"] = rows(60);
  p["pick-skill"] = { packageJson: { name: SKILL, cinatra: { kind: "skill" } }, files: { "SKILL.md": "# pick\n", "scripts/run.mjs": rows(60) } };
  return p;
};
/** A list for `sizePacks`: `bound` is `{ file: lines }` of the sized files, which class 1 records too; the tooling files are class 1 only. */
const sizeList = (bound, tooling = Object.keys(TOOLING)) => {
  const files = [...Object.keys(bound), ...tooling].sort();
  return {
    ...recorded(),
    nonContentFiles: { [READ]: { count: files.length, items: files } },
    [LINES]: { [READ]: { count: Object.keys(bound).length, items: Object.keys(bound).sort().map((r) => `${r}: ${bound[r]}`) } },
  };
};
const sizeRecorded = () => sizeList({ [READ_JS]: 3, [LIB_TS]: 2 });
const withoutClass = (list) => {
  const { [LINES]: _dropped, ...rest } = list;
  return rest;
};
const packOf = (root) => packDir(root, "read-agent");
const setLines = (root, rel, text) => {
  writeFile(join(packOf(root), rel), text);
  repin(root, "read-agent", READ);
};

test("the size rule counts lines the plain way: one per newline, one more for a last line without one; a NUL byte is a binary file; an item is `<file>: <lines>`; only the first path segment cinatra or src is sized", () => {
  for (const name of ["countLines", "parseLineItem", "lineItem", "lineDiffWithList", "fileLineItems", "isSizeBound"]) assert.equal(typeof gate[name], "function", `the gate has no ${name}`);
  const count = (text) => gate.countLines(Buffer.from(text, "utf8"), "f");
  assert.equal(count(""), 0);
  assert.equal(count("a"), 1);
  assert.equal(count("a\n"), 1);
  assert.equal(count("a\nb"), 2);
  assert.equal(count("a\nb\n"), 2);
  assert.equal(count("\n"), 1);
  assert.equal(count("\n\n"), 2);
  assert.equal(count("a\r\nb\r\n"), 2);
  assert.equal(count("a\rb\r"), 1);
  assert.throws(() => gate.countLines(Buffer.from([0x61, 0x0a, 0x00, 0x62]), "x/y.bin"), (e) => e instanceof gate.ScannerError && /^x\/y\.bin is a binary file \(it holds a NUL byte\)/.test(e.message));

  assert.equal(gate.lineItem("src/a.ts", 12), "src/a.ts: 12");
  assert.deepEqual(gate.parseLineItem("src/a.ts: 12"), { rel: "src/a.ts", lines: 12 });
  assert.deepEqual(gate.parseLineItem("odd: name.ts: 0"), { rel: "odd: name.ts", lines: 0 });
  for (const bad of ["src/a.ts", "src/a.ts: ", "src/a.ts: 01", "src/a.ts: -1", "src/a.ts: 1.5", "src/a.ts:3", ": 3", ""]) assert.equal(gate.parseLineItem(bad), null, bad);

  // The position: the first path segment is `cinatra` or `src`, no other position, and the segment is a folder.
  assert.deepEqual([...gate.SIZE_BOUND_DIRS], ["cinatra", "src"]);
  for (const rel of ["cinatra/tools/a.mjs", "src/a.ts", "src/deep/b.ts", "cinatra/x"]) assert.equal(gate.isSizeBound(rel), true, rel);
  for (const rel of ["a.mjs", "cinatra", "src", "cinatra.mjs", "src.mjs", "src2/a.ts", "Src/a.ts", "scripts/src/a.mjs", "lib/cinatra/a.mjs", "tests/a.mjs", "test/a.mjs", "vitest.config.ts", "/src/a.ts", ""]) assert.equal(gate.isSizeBound(rel), false, rel);

  // The class is the third from last, later than the list was seeded, and the logic names no package.
  assert.equal(gate.LINES_CLASS, LINES);
  assert.deepEqual(CLASSES.at(-3), LINES);
  assert.ok(gate.LATER_CLASSES.has(LINES));
  const source = readFileSync(GATE_SCRIPT, "utf8");
  const listed = JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8"));
  for (const key of Object.keys(listed[LINES] ?? {})) assert.ok(!source.includes(key), key);
});

test("the size class compares by number: more lines than recorded, or no record, is fresh; fewer lines, or a gone file, is stale; the base guard allows a smaller count only; a list item must be `<file>: <lines>`", () => {
  assert.equal(typeof gate.lineDiffWithList, "function", "the gate has no lineDiffWithList");
  const entry = (...items) => ({ count: items.length, items });
  const found = { K: entry("a: 5", "b: 3", "c: 2", "e: 9") };
  const listed = { K: entry("a: 5", "b: 4", "c: 1", "d: 7"), L: entry("x: 1") };
  assert.deepEqual(gate.lineDiffWithList(found, listed), {
    fresh: ["K: c: 2 lines, recorded 1", "K: e: 9 lines, no recorded count"],
    stale: ["K: b: 4 lines recorded, now 3", "K: d: 7 lines recorded, the file is gone", "L: x: 1 lines recorded, the file is gone"],
  });
  assert.deepEqual(gate.lineDiffWithList(found, found), { fresh: [], stale: [] });
  assert.deepEqual(gate.lineDiffWithList(found, undefined).fresh.length, 4);
  // `diffWithList` reads the class by number, not as a multiset: 5 -> 4 is stale, not a pair of different items.
  const diff = diffWithList({ ...Object.fromEntries(CLASSES.map((c) => [c, {}])), [LINES]: { K: entry("a: 4") } }, { ...Object.fromEntries(CLASSES.map((c) => [c, {}])), [LINES]: { K: entry("a: 5") } });
  assert.deepEqual(diff[LINES], { fresh: [], stale: ["K: a: 5 lines recorded, now 4"] });

  // Against the base: a smaller count passes; a larger one, a file the base lacks and a removed class fail; a base without the class is seeded.
  const base = { [LINES]: { K: entry("a: 5", "b: 3") } };
  assert.deepEqual(listGrowth(base, { [LINES]: { K: entry("a: 5", "b: 2") } }), []);
  assert.deepEqual(listGrowth(base, { [LINES]: { K: entry("a: 5") } }), []);
  assert.deepEqual(listGrowth(base, { [LINES]: { K: entry("a: 6", "b: 3") } }), [`[${LINES}] K: a: 6 lines (the base records 5)`]);
  assert.deepEqual(listGrowth(base, { [LINES]: { K: entry("a: 5", "b: 3", "c: 1"), L: entry("x: 1") } }), [`[${LINES}] K: c (the base does not hold it)`, `[${LINES}] L: x (the base does not hold it)`]);
  assert.deepEqual(listGrowth(base, {}), [`[${LINES}] the class is removed (a class is never removed)`]);
  assert.deepEqual(listGrowth({ nonContentFiles: {} }, { nonContentFiles: {}, [LINES]: { K: entry("a: 99") } }), []);

  const whole = (extra) => JSON.stringify({ ...Object.fromEntries(CLASSES.filter((c) => c !== LINES && !gate.LATER_CLASSES.has(c)).map((c) => [c, {}])), ...extra });
  assert.deepEqual(parseList(whole({ [LINES]: { K: entry("a: 5") } }))[LINES].K.items, ["a: 5"]);
  assert.throws(() => parseList(whole({ [LINES]: { K: entry("a") } })), /nonContentFileLines\.K holds an item that is not "<file>: <lines>"/);
  assert.throws(() => parseList(whole({ [LINES]: { K: entry("a: 5", "a: 4") } })), /nonContentFileLines\.K holds an item that is not "<file>: <lines>", or names a file twice/);
  assert.throws(() => parseList(whole({ [LINES]: { K: { count: 2, items: ["a: 5"] } } })), /not \{ count, items \}/);
});

test("live: a recorded program file of an agent under cinatra/ or src/ may not grow; fewer lines is stale until the list is rewritten smaller; a new file has no count; a gone file is stale; the writer refuses a larger count", () => {
  withRoot({ packs: sizePacks(), list: sizeRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /2 nonContentFileLines in 1 key\(s\)/);
    const report = runGate(root, ["--report"]);
    assert.match(report.out, /\nnonContentFileLines: 2\n {2}@example-org\/read-agent: 2\n {4}cinatra\/tools\/read\.mjs: 3\n {4}src\/lib\.ts: 2\n/);

    // Growth: the file's count and the recorded one are both named, in the size class only (class 1 holds the same files).
    setLines(root, READ_JS, rows(4));
    const grown = runGate(root);
    assert.equal(grown.status, 1, grown.out);
    assert.match(grown.out, /\[nonContentFileLines\] items the list does not hold \([^\n]*\):\n {2}\+ @example-org\/read-agent: cinatra\/tools\/read\.mjs: 4 lines, recorded 3\n/);
    assert.doesNotMatch(grown.out, /\[nonContentFiles\]/);
    // A same-length change passes this class (the count is the only thing it reads); the digest class names it.
    setLines(root, READ_JS, "x\ny\nz\n");
    const same = runGate(root);
    assert.equal(same.status, 1, same.out);
    assert.doesNotMatch(same.out, /\[nonContentFileLines\]/);
    assert.match(same.out, /\[nonContentFileDigests\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: cinatra\/tools\/read\.mjs: the content changed: /);
    assert.equal(runGate(root, ["--accept-digests", "the pin rewrites the reader body with three new lines"]).status, 0);
    assert.equal(runGate(root).status, 0);

    // The writer refuses a larger count against the list it rewrites; the list is unchanged.
    setLines(root, READ_JS, rows(5));
    const before = readFileSync(join(root, LIST_REL), "utf8");
    const refused = runGate(root, ["--write-baseline"]);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /REFUSING --write-baseline[^\n]*\n(?: {2}\+ [^\n]*\n)* {2}\+ \[nonContentFileLines\] @example-org\/read-agent: cinatra\/tools\/read\.mjs: 5 lines \(the base records 3\)/);
    assert.equal(readFileSync(join(root, LIST_REL), "utf8"), before);

    // Fewer lines: stale, and the list is rewritten smaller by the writer (the changed digest accepted with it), then clean.
    setLines(root, READ_JS, rows(2));
    const shrunk = runGate(root);
    assert.equal(shrunk.status, 1, shrunk.out);
    assert.match(shrunk.out, /\[nonContentFileLines\] recorded items that are gone[^\n]*\n {2}- @example-org\/read-agent: cinatra\/tools\/read\.mjs: 3 lines recorded, now 2\n/);
    assert.equal(runGate(root, ["--accept-digests", "the pin drops one row from the reader on its way out"]).status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(root, LIST_REL), "utf8"))[LINES][READ].items, [`${READ_JS}: 2`, `${LIB_TS}: 2`]);
    assert.equal(runGate(root).status, 0);

    // A new file has no recorded count: class 1 fails for it as well.
    writeFile(join(packOf(root), "src/more.ts"), "export {};\n");
    repin(root, "read-agent", READ);
    const added = runGate(root);
    assert.equal(added.status, 1, added.out);
    assert.match(added.out, /\[nonContentFiles\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: src\/more\.ts\n/);
    assert.match(added.out, /\[nonContentFileLines\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: src\/more\.ts: 1 lines, no recorded count\n/);

    // A recorded file that is gone is stale in both classes.
    rmSync(join(packOf(root), "src"), { recursive: true });
    repin(root, "read-agent", READ);
    const gone = runGate(root);
    assert.equal(gone.status, 1, gone.out);
    assert.match(gone.out, /\[nonContentFiles\] recorded items that are gone[^\n]*\n {2}- @example-org\/read-agent: src\/lib\.ts\n/);
    assert.match(gone.out, /\[nonContentFileLines\] recorded items that are gone[^\n]*\n {2}- @example-org\/read-agent: src\/lib\.ts: 2 lines recorded, the file is gone\n/);
  });
});

test("live: a class 1 file at the pack root, under scripts/, test/, tests/ or a name that only looks like cinatra or src is not sized, however much it grows; a file under cinatra/tools/ and one under src/ that grow are", () => {
  withRoot({ packs: sizePacks(), list: sizeRecorded() }, (root) => {
    assert.equal(runGate(root).status, 0);
    const own = (out) => out.slice(out.indexOf("[nonContentFileLines]"));

    // Every tooling file grows to 500 lines, in one commit: class 1 records the same files, and this class reads none of them.
    const pack = packOf(root);
    for (const rel of Object.keys(TOOLING)) writeFile(join(pack, rel), rows(500));
    repin(root, "read-agent", READ);
    const tooling = runGate(root);
    assert.equal(tooling.status, 0, tooling.out);
    assert.match(tooling.out, /2 nonContentFileLines in 1 key\(s\)/);
    const report = runGate(root, ["--report"]).out;
    assert.doesNotMatch(report.slice(report.indexOf("\nnonContentFileLines:")), /extension-kind-gate|vitest|helper|build\.mjs|cinatra\.mjs|src\.mjs|src2|deep\.mjs|y\.mjs/);

    // A tooling file at such a position that is binary or a link is no scanner error of this class: class 1 alone reports the new file.
    writeFileSync(join(pack, "scripts/blob.dat"), Buffer.from([0x61, 0x00, 0xff]));
    symlinkSync("build.mjs", join(pack, "scripts/alias.mjs"));
    repin(root, "read-agent", READ);
    const odd = runGate(root);
    assert.equal(odd.status, 1, odd.out);
    assert.doesNotMatch(odd.out, /scanner error|\[nonContentFileLines\]/);
    assert.match(odd.out, /\[nonContentFiles\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: scripts\/alias\.mjs\n {2}\+ @example-org\/read-agent: scripts\/blob\.dat\n/);
    rmSync(join(pack, "scripts/blob.dat"));
    rmSync(join(pack, "scripts/alias.mjs"));
    repin(root, "read-agent", READ);
    assert.equal(runGate(root).status, 0);

    // The same growth under `cinatra/tools/` and `src/` is reported, and only those two files are.
    writeFile(join(pack, READ_JS), rows(30));
    writeFile(join(pack, LIB_TS), rows(40));
    repin(root, "read-agent", READ);
    const bound = runGate(root);
    assert.equal(bound.status, 1, bound.out);
    assert.match(bound.out, /^\[agent-extension-code\] FAIL — \[nonContentFileLines\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: cinatra\/tools\/read\.mjs: 30 lines, recorded 3\n {2}\+ @example-org\/read-agent: src\/lib\.ts: 40 lines, recorded 2\n\[agent-extension-code\] FAIL — \[nonContentFileDigests\]/m);
    assert.doesNotMatch(own(bound.out), /extension-kind-gate|vitest|helper|build\.mjs|cinatra\.mjs|src\.mjs|src2|deep\.mjs|y\.mjs/);
  });
});

test("live: only the files class 1 judges are sized, and only at the pinned commit; a test file, a content file, another kind's code and an uncommitted or unpinned change are not read", () => {
  withRoot({ packs: sizePacks(), list: sizeRecorded() }, (root) => {
    // `src/big.test.mjs`, `docs/notes.md`, the connector's and the skill's 60-line files carry no record and fail nothing.
    assert.equal(runGate(root).status, 0);
    const out = runGate(root, ["--report"]).out;
    assert.doesNotMatch(out.slice(out.indexOf("nonContentFileLines:")), /big\.test|notes\.md|mail-connector|pick-skill|index\.ts|run\.mjs/);
    // Growing a test file, or a content file, or another kind's code changes nothing.
    for (const [dir, rel] of [["read-agent", "src/big.test.mjs"], ["read-agent", "docs/notes.md"], ["mail-connector", "src/index.ts"], ["pick-skill", "scripts/run.mjs"]]) writeFile(join(packDir(root, dir), rel), rows(200));
    repin(root, "read-agent", READ);
    repin(root, "mail-connector", CONNECTOR);
    repin(root, "pick-skill", SKILL);
    assert.equal(runGate(root).status, 0);

    // The working tree and the index are not read; a later commit counts only once the lock moves to it.
    const pack = packOf(root);
    writeFile(join(pack, READ_JS), rows(9));
    assert.equal(runGate(root).status, 0);
    git(pack, "add", "-A");
    assert.equal(runGate(root).status, 0);
    const later = commitAll(pack, "later");
    assert.equal(runGate(root).status, 0);
    pin(root, READ, later);
    const moved = runGate(root);
    assert.equal(moved.status, 1, moved.out);
    assert.match(moved.out, /\+ @example-org\/read-agent: cinatra\/tools\/read\.mjs: 9 lines, recorded 3\n/);
  });
});

test("live: a sized file that is binary or is not a regular file has no lines to count: a scanner error that names it", () => {
  withRoot({ packs: sizePacks(), list: sizeRecorded() }, (root) => {
    assert.equal(runGate(root).status, 0);
    const pack = packOf(root);
    const bin = join(pack, "cinatra/tools/blob.dat");
    writeFile(bin, "");
    writeFileSync(bin, Buffer.from([0x61, 0x0a, 0x00, 0xff]));
    repin(root, "read-agent", READ);
    const binary = runGate(root);
    assert.equal(binary.status, 2, binary.out);
    assert.match(binary.out, /scanner error: extensions\/example-org\/read-agent\/cinatra\/tools\/blob\.dat is a binary file \(it holds a NUL byte\): its lines cannot be counted/);
    rmSync(bin);
    symlinkSync("read.mjs", join(pack, "cinatra/tools/alias.mjs"));
    repin(root, "read-agent", READ);
    const link = runGate(root);
    assert.equal(link.status, 2, link.out);
    assert.match(link.out, /scanner error: extensions\/example-org\/read-agent\/cinatra\/tools\/alias\.mjs is not a regular file \(mode 120000\) at the pinned commit [0-9a-f]{40}: its lines cannot be counted/);
    // The pinned tree is read by `--report` too: no pass in silence.
    assert.equal(runGate(root, ["--report"]).status, 2);
    rmSync(join(pack, "cinatra/tools/alias.mjs"));
    repin(root, "read-agent", READ);
    assert.equal(runGate(root).status, 0);
  });
});

test("live base guard: a base list without the size class seeds it once; then a count above the base's, a file the base does not hold and a removed class fail; a smaller count passes", () => {
  withRoot({ packs: sizePacks(), list: withoutClass(sizeRecorded()) }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of eight classes");
    // Without the class the list holds no count: every sized file fails (it is new to the list); the tooling files are not sized.
    const unseeded = runGate(root);
    assert.equal(unseeded.status, 1, unseeded.out);
    assert.match(unseeded.out, /\[nonContentFileLines\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: cinatra\/tools\/read\.mjs: 3 lines, no recorded count\n {2}\+ @example-org\/read-agent: src\/lib\.ts: 2 lines, no recorded count\n\[agent-extension-code\] FAIL — \[nonContentFileDigests\]/);
    writeList(root, sizeRecorded());
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /2 nonContentFileLines in 1 key\(s\)/);
    const seeded = commitAll(root, "seed the class");

    // Above the base's count: the list records it, the base guard refuses it.
    setLines(root, READ_JS, rows(4));
    writeList(root, sizeList({ [READ_JS]: 4, [LIB_TS]: 2 }));
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[nonContentFileLines\] @example-org\/read-agent: cinatra\/tools\/read\.mjs: 4 lines \(the base records 3\)/);

    // A file the base does not hold.
    setLines(root, READ_JS, READ_TEXT);
    writeFile(join(packOf(root), "src/more.ts"), "export {};\n");
    repin(root, "read-agent", READ);
    writeList(root, sizeList({ [READ_JS]: 3, [LIB_TS]: 2, "src/more.ts": 1 }));
    const added = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(added.status, 1, added.out);
    assert.match(added.out, /GREW against the base[\s\S]*\[nonContentFileLines\] @example-org\/read-agent: src\/more\.ts \(the base does not hold it\)/);

    // A smaller count passes, once the list is written smaller (the changed digest with its reason, class 11).
    rmSync(join(packOf(root), "src"), { recursive: true });
    setLines(root, READ_JS, rows(2));
    writeList(root, { ...sizeList({ [READ_JS]: 2 }), [DIGESTS]: { [READ]: { count: 1, items: [`${READ_JS}: ${sha256(Buffer.from(rows(2)))}`], reasons: { [READ_JS]: "the pin drops one row from the reader on its way out" } } } });
    const shrank = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(shrank.status, 0, shrank.out);

    // A removed class fails.
    writeList(root, withoutClass(sizeList({ [READ_JS]: 2 })));
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[nonContentFileLines\] the class is removed/);
  });
});

// The primitive-copy rule (cinatra#4532, class 10, `primitiveCopies`): an agent,
// skill or workflow pack (the role packs, decided as the other rules decide)
// tracks no file under `src/components/ui/` at its pinned commit. The first
// three path segments inside the pack are exactly `src`, `components`, `ui`; the
// kind of file and the depth below do not matter. Test files are left out by the
// check's own `isTestFile` (the base name only), as in `jsxFiles`. What a pack
// publishes (the manifest `files` list) is not read. Read through the module
// namespace so this file still loads where the gate has no such export.
const PRIMITIVES = "primitiveCopies";
const CARD = "{}\n";
const UI = "src/components/ui";

const primPacks = () => {
  const p = packs();
  Object.assign(p["read-agent"].files, {
    // Items: any kind of file, any depth below the folder. A `.tsx` is also an item of jsxFiles, and a program file of an agent also of class 1 and class 9.
    [`${UI}/label.tsx`]: SCREEN,
    [`${UI}/icons/check.svg`]: "<svg/>\n",
    [`${UI}/deep/er/tokens.json`]: CARD,
    // Left out: test files by the check's own predicate.
    [`${UI}/label.test.tsx`]: SCREEN,
    [`${UI}/tokens.spec.json`]: CARD,
    // Not the folder: look-alike names and other positions.
    "src/components/ui.json": CARD,
    "src/components/uikit/theme.json": CARD,
    "src/components/ui-kit/theme.json": CARD,
    "src/ui/theme.json": CARD,
    "src/components/theme.json": CARD,
    "components/ui/theme.json": CARD,
    "lib/src/components/ui/theme.json": CARD,
  });
  // The manifest `files` list leaves the folder out: it does not decide.
  p["pick-skill"] = {
    packageJson: { name: SKILL, cinatra: { kind: "skill" }, files: ["SKILL.md"] },
    files: { "SKILL.md": "# pick\n", [`${UI}/panel.tsx`]: SCREEN, [`${UI}/panel.css`]: "a {}\n", [`${UI}/panel.test.tsx`]: SCREEN },
  };
  p["post-workflow"] = { packageJson: { name: WORKFLOW, cinatra: { kind: "workflow" } }, files: { [`${UI}/styles.json`]: CARD, "lib/components/ui/styles.json": CARD } };
  p["kept-skill"] = { packageJson: { name: KEPT_SKILL, cinatra: { kind: "skill" }, files: ["src/**/*.ts"] }, files: { "src/index.ts": "export {};\n", [`${UI}/x.json`]: CARD } };
  // Another kind's pack is not read.
  p["note-artifact"] = { packageJson: { name: NOTE_ARTIFACT, cinatra: { kind: "artifact" } }, files: { [`${UI}/card.json`]: CARD } };
  p["mail-connector"].files[`${UI}/button.tsx`] = SCREEN;
  // A connector whose pinned tree holds `cinatra/oas.json` is an agent by the check's own rule.
  p["oas-connector"] = { packageJson: { name: OAS_CONNECTOR, cinatra: { kind: "connector" } }, files: { "cinatra/oas.json": CARD, [`${UI}/switch.json`]: CARD } };
  return p;
};
const primRecorded = () => ({
  ...recorded(),
  // Class 1 reads the program files of an agent: its `.tsx` there is an item of it, and (under src/) of class 9.
  nonContentFiles: { [READ]: { count: 3, items: ["cinatra/tools/read.mjs", `${UI}/label.tsx`, "test/helper.mjs"] } },
  nonContentFileLines: { [READ]: oneLine("cinatra/tools/read.mjs", `${UI}/label.tsx`) },
  jsxFiles: { [READ]: { count: 1, items: [`${UI}/label.tsx`] }, [SKILL]: { count: 1, items: [`${UI}/panel.tsx`] } },
  [PRIMITIVES]: {
    [KEPT_SKILL]: { count: 1, items: [`${UI}/x.json`] },
    [OAS_CONNECTOR]: { count: 1, items: [`${UI}/switch.json`] },
    [SKILL]: { count: 2, items: [`${UI}/panel.css`, `${UI}/panel.tsx`] },
    [WORKFLOW]: { count: 1, items: [`${UI}/styles.json`] },
    [READ]: { count: 3, items: [`${UI}/deep/er/tokens.json`, `${UI}/icons/check.svg`, `${UI}/label.tsx`] },
  },
});
const withoutPrimitives = () => {
  const { [PRIMITIVES]: _dropped, ...rest } = primRecorded();
  return rest;
};
const PRIM_SUMMARY = /8 primitiveCopies in 5 key\(s\)/;

test("the primitive-copy rule: a path counts when its first three segments are exactly src, components, ui and something stands below, whatever the kind of file and the depth; a test file by the check's own predicate is left out; nothing else decides", () => {
  assert.equal(typeof gate.primitiveCopyItems, "function", "the gate has no primitiveCopyItems");
  assert.deepEqual([...gate.PRIMITIVE_SEGMENTS], ["src", "components", "ui"]);
  const items = (...rels) => gate.primitiveCopyItems(plain(...rels));

  // Any kind of file, any depth below the folder; sorted.
  assert.deepEqual(items(`${UI}/label.tsx`, `${UI}/a.json`, `${UI}/x/y/z/w.svg`, `${UI}/README`, `${UI}/.keep`, `${UI}/button.d.ts`, `${UI}/a.css`), [`${UI}/.keep`, `${UI}/README`, `${UI}/a.css`, `${UI}/a.json`, `${UI}/button.d.ts`, `${UI}/label.tsx`, `${UI}/x/y/z/w.svg`]);

  // Not the folder: another spelling, another position, the folder name alone, a name that only starts like it.
  const elsewhere = [
    "src/components/ui", "src/components/ui.json", "src/components/uikit/a.json", "src/components/ui-kit/a.json", "src/components/Ui/a.json", "src/components/UI/a.json", "src/Components/ui/a.json", "Src/components/ui/a.json",
    "src/ui/a.json", "src/components/a.json", "components/ui/a.json", "ui/a.json", "a.json", "lib/src/components/ui/a.json", "packages/web/src/components/ui/a.json", "src/lib/components/ui/a.json", "src/components/shared/ui/a.json",
  ];
  for (const rel of elsewhere) assert.deepEqual(items(rel), [], rel);

  // Test files: by the check's own predicate, the base name only; a folder never decides.
  for (const rel of [`${UI}/label.test.tsx`, `${UI}/deep/x.spec.json`, `${UI}/a.test.mjs`]) {
    assert.equal(isTestFile(rel), true, rel);
    assert.deepEqual(items(rel), [], rel);
  }
  for (const rel of [`${UI}/__tests__/a.tsx`, `${UI}/test/a.json`, `${UI}/a.tests.tsx`, `${UI}/a.test.tsx.bak`, `${UI}/test.tsx`]) {
    assert.equal(isTestFile(rel), false, rel);
    assert.deepEqual(items(rel), [rel], rel);
  }

  // The path alone decides: a link counts like a file. An entry that is itself named src/components/ui has nothing below it in the tree and is not counted (a stated limit).
  assert.deepEqual(gate.primitiveCopyItems([{ rel: `${UI}/a.tsx`, link: true }, { rel: `${UI}/b.json`, link: false }, { rel: UI, link: true }]), [`${UI}/a.tsx`, `${UI}/b.json`]);

  // The function reads the tree only: no manifest value changes what it returns, and it takes none.
  assert.equal(gate.primitiveCopyItems.length, 1);
  assert.deepEqual(gate.primitiveCopyItems(plain(`${UI}/a.json`, "tools/b.json"), { files: ["tools"] }), [`${UI}/a.json`]);

  // The class is the last but one, later than the list was seeded; the logic names no package; the real list carries the class.
  assert.deepEqual(CLASSES.at(-2), PRIMITIVES);
  assert.ok(gate.LATER_CLASSES.has(PRIMITIVES));
  const source = readFileSync(GATE_SCRIPT, "utf8");
  const listed = JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8"));
  assert.ok(Object.hasOwn(listed, PRIMITIVES), "the real list does not carry the class");
  for (const key of Object.keys(listed[PRIMITIVES] ?? {})) assert.ok(!source.includes(key), key);
});

test("live: a file under src/components/ui/ of an agent, skill or workflow pack fails until it is recorded, whatever its kind; a test file, another kind's pack and look-alike paths are not counted; the manifest files list and the working tree play no part; the pinned commit decides", () => {
  withRoot({ packs: primPacks(), list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    // Overlap: a `.tsx` there is also an item of jsxFiles, and a program file of an agent also of class 1.
    assert.match(res.out, /\[nonContentFiles\] items the list does not hold[^\n]*\n(?:  [+-] [^\n]*\n)*  \+ @example-org\/read-agent: src\/components\/ui\/label\.tsx\n/);
    assert.match(res.out, /\[jsxFiles\] items the list does not hold[^\n]*\n(?:  [+-] [^\n]*\n)*  \+ @example-org\/read-agent: src\/components\/ui\/label\.tsx\n/);
    const own = res.out.slice(res.out.indexOf("[primitiveCopies]"));
    assert.match(own, /^\[primitiveCopies\] items the list does not hold \(an agent, skill or workflow extension tracks no file under src\/components\/ui\/\):\n  \+ @example-org\/kept-skill: src\/components\/ui\/x\.json\n  \+ @example-org\/oas-connector: src\/components\/ui\/switch\.json\n  \+ @example-org\/pick-skill: src\/components\/ui\/panel\.css\n  \+ @example-org\/pick-skill: src\/components\/ui\/panel\.tsx\n  \+ @example-org\/post-workflow: src\/components\/ui\/styles\.json\n  \+ @example-org\/read-agent: src\/components\/ui\/deep\/er\/tokens\.json\n  \+ @example-org\/read-agent: src\/components\/ui\/icons\/check\.svg\n  \+ @example-org\/read-agent: src\/components\/ui\/label\.tsx\n\[agent-extension-code\] FAIL — \[nonContentFileDigests\]/);
    assert.doesNotMatch(own, /note-artifact|mail-connector|label\.test|tokens\.spec|panel\.test|theme\.json|lib\/components|card\.json|button\.tsx/);
    const report = runGate(root, ["--report"]).out;
    assert.match(report, PRIM_SUMMARY);
    assert.match(report, /\nprimitiveCopies: 8\n {2}@example-org\/read-agent: 3\n {4}src\/components\/ui\/deep\/er\/tokens\.json\n/);
  });
  withRoot({ packs: primPacks(), list: primRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, PRIM_SUMMARY);

    // Not counted: another kind's pack, a test file of a role pack, look-alike paths.
    for (const [dir, name, rel] of [
      ["note-artifact", NOTE_ARTIFACT, `${UI}/more.tsx`],
      ["mail-connector", CONNECTOR, `${UI}/more.tsx`],
      ["pick-skill", SKILL, `${UI}/more.spec.tsx`],
      ["kept-skill", KEPT_SKILL, `${UI}/more.test.json`],
      ["read-agent", READ, `${UI}/deep/more.test.mjs`],
      ["post-workflow", WORKFLOW, "src/components/uikit/more.json"],
      ["kept-skill", KEPT_SKILL, "docs/src/components/ui/more.json"],
      ["pick-skill", SKILL, "src/components/ui.css"],
    ]) {
      writeFile(join(packDir(root, dir), rel), SCREEN);
      repin(root, dir, name);
    }
    const quiet = runGate(root);
    assert.equal(quiet.status, 0, quiet.out);

    // The manifest does not decide: a file in a folder its `files` list leaves out is counted, and adding the folder to the list changes nothing.
    const skill = packDir(root, "pick-skill");
    const pkg = JSON.parse(readFileSync(join(skill, "package.json"), "utf8"));
    writeJson(join(skill, "package.json"), { ...pkg, files: ["SKILL.md", "src", "!src/components/ui"] });
    writeFile(join(skill, `${UI}/extra.json`), CARD);
    repin(root, "pick-skill", SKILL);
    const tracked = runGate(root);
    assert.equal(tracked.status, 1, tracked.out);
    assert.match(tracked.out, /\[primitiveCopies\] items the list does not hold[^\n]*\n  \+ @example-org\/pick-skill: src\/components\/ui\/extra\.json\n/);
    writeJson(join(skill, "package.json"), { ...pkg, files: ["SKILL.md", "src/components/ui"] });
    repin(root, "pick-skill", SKILL);
    assert.match(runGate(root).out, /\+ @example-org\/pick-skill: src\/components\/ui\/extra\.json\n/);
    rmSync(join(skill, `${UI}/extra.json`));
    writeJson(join(skill, "package.json"), pkg);
    repin(root, "pick-skill", SKILL);
    assert.equal(runGate(root).status, 0);

    // The pinned commit decides: a later commit counts only once the lock moves to it, and the working tree and the index are never read.
    writeFile(join(skill, `${UI}/late.json`), CARD);
    assert.equal(runGate(root).status, 0);
    git(skill, "add", "-A");
    assert.equal(runGate(root).status, 0);
    const lateSha = commitAll(skill, "late");
    assert.equal(runGate(root).status, 0);
    pin(root, SKILL, lateSha);
    const moved = runGate(root);
    assert.equal(moved.status, 1, moved.out);
    assert.match(moved.out, /\[primitiveCopies\] items the list does not hold[^\n]*\n  \+ @example-org\/pick-skill: src\/components\/ui\/late\.json\n/);

    // A file in a nested folder is one more item; a link counts like a file; a recorded item that is gone is stale.
    rmSync(join(skill, `${UI}/late.json`));
    writeFile(join(skill, `${UI}/a/b/c/d.json`), CARD);
    repin(root, "pick-skill", SKILL);
    assert.match(runGate(root).out, /\[primitiveCopies\] items the list does not hold[^\n]*\n  \+ @example-org\/pick-skill: src\/components\/ui\/a\/b\/c\/d\.json\n/);
    rmSync(join(skill, `${UI}/a`), { recursive: true });
    symlinkSync("panel.css", join(skill, `${UI}/alias.css`));
    repin(root, "pick-skill", SKILL);
    const link = runGate(root);
    assert.equal(link.status, 1, link.out);
    assert.match(link.out, /\[primitiveCopies\] items the list does not hold[^\n]*\n  \+ @example-org\/pick-skill: src\/components\/ui\/alias\.css\n/);
    rmSync(join(skill, `${UI}/alias.css`));
    rmSync(join(skill, `${UI}/panel.css`));
    repin(root, "pick-skill", SKILL);
    const stale = runGate(root);
    assert.equal(stale.status, 1, stale.out);
    assert.match(stale.out, /\[primitiveCopies\] recorded items that are gone[^\n]*\n  - @example-org\/pick-skill: src\/components\/ui\/panel\.css\n/);
  });
});

test("live: a skill pack with a tracked src/components/ui/ file is reported for that file under any manifest files list, and the list is no scanner error; a test file is not reported; a pinned pack whose file list cannot be read is a scanner error", () => {
  const LISTS = [undefined, null, [], ["SKILL.md"], ["src/**/*.ts"], ["src", "!src/components/ui"], ["./src", "/tools", "{a,b}", "src/[ab]"], "src", 7, { src: true }, ["src", 7]];
  const listOf = (copies) => ({ nonContentFiles: {}, toolDeclarations: {}, extensionToolSteps: {}, unreadableSteps: {}, [PRIMITIVES]: copies });
  const skillPacks = (files) => ({
    "kept-skill": {
      packageJson: { name: KEPT_SKILL, cinatra: { kind: "skill" }, ...(files === undefined ? {} : { files }) },
      files: { "SKILL.md": "# kept\n", "src/index.ts": "export {};\n", [`${UI}/x.json`]: CARD, [`${UI}/x.test.json`]: CARD },
    },
  });
  for (const files of LISTS) {
    withRoot({ packs: skillPacks(files), pinned: [KEPT_SKILL], list: listOf({}) }, (root) => {
      const res = runGate(root);
      const what = `${JSON.stringify(files)}\n${res.out}`;
      // Reported for the one file, as an item the list does not hold; no scanner error, the exit is a finding.
      assert.equal(res.status, 1, what);
      assert.doesNotMatch(res.out, /scanner error/, what);
      assert.match(res.out, /\[primitiveCopies\] items the list does not hold[^\n]*\n  \+ @example-org\/kept-skill: src\/components\/ui\/x\.json\n\[agent-extension-code\] Fix:/, what);
      assert.doesNotMatch(res.out, /x\.test\.json/, what);
      // Recorded, it passes: the test file is not an item, so the list holds the one file.
      writeList(root, listOf({ [KEPT_SKILL]: { count: 1, items: [`${UI}/x.json`] } }));
      const ok = runGate(root);
      assert.equal(ok.status, 0, `${what}\n${ok.out}`);
      assert.match(ok.out, /1 primitiveCopies in 1 key\(s\)/, what);
    });
  }
  withRoot({ packs: primPacks(), list: primRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, PRIM_SUMMARY);
    // A pinned role pack whose tree cannot be read is never skipped.
    const kept = packDir(root, "kept-skill");
    const tree = git(kept, "rev-parse", "HEAD^{tree}").trim();
    rmSync(join(kept, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const unreadable = runGate(root);
    assert.equal(unreadable.status, 2, unreadable.out);
    assert.match(unreadable.out, /scanner error: git ls-tree of [0-9a-f]{40} failed in extensions\/example-org\/kept-skill: /);
  });
});

test("live base guard: a base list without the primitiveCopies class seeds it once; then a file the base does not hold fails, and a removed class fails", () => {
  withRoot({ packs: primPacks(), list: withoutPrimitives() }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of nine classes");
    writeList(root, primRecorded());
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, PRIM_SUMMARY);
    const seeded = commitAll(root, "seed the class");

    const pack = packDir(root, "pick-skill");
    writeFile(join(pack, `${UI}/more.json`), CARD);
    repin(root, "pick-skill", SKILL);
    const grown = primRecorded();
    grown[PRIMITIVES][SKILL] = { count: 3, items: [`${UI}/more.json`, `${UI}/panel.css`, `${UI}/panel.tsx`] };
    writeList(root, grown);
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[primitiveCopies\] @example-org\/pick-skill: src\/components\/ui\/more\.json \(the base does not hold it\)/);

    rmSync(join(pack, `${UI}/more.json`));
    repin(root, "pick-skill", SKILL);
    writeList(root, withoutPrimitives());
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[primitiveCopies\] the class is removed/);
  });
});

// The digest rule (cinatra#4885, class 11, `nonContentFileDigests`): for the
// files the size class records, the SHA-256 of each blob at the pinned commit,
// as the item `<file>: sha256:<hex>`. A changed digest fails until it is
// accepted on purpose with a reason (`--accept-digests "<reason>"`), recorded
// under the entry's `reasons`; the list of files only shrinks. Read through the
// module namespace so this file still loads where the gate has no such export.
const WHY = "the pin rewrites the reader body with the same line count";
const WHY2 = "a later pin edits the reader again while keeping its size";
const digestEntry = (rels, reasons) => ({ count: rels.length, items: rels.map(([rel, text]) => `${rel}: ${sha256(Buffer.from(text, "utf8"))}`), ...(reasons ? { reasons } : {}) });
const listedDigests = (root) => JSON.parse(readFileSync(join(root, LIST_REL), "utf8"))[DIGESTS];

test("the digest rule: an item is `<file>: sha256:<hex>` of the blob's bytes; the class is the last one, later than the list was seeded; the real list digests exactly the files it sizes and names no package in the logic", () => {
  for (const name of ["digestOf", "digestItem", "parseDigestItem", "digestDiffWithList", "sizedFileItems"]) assert.equal(typeof gate[name], "function", `the gate has no ${name}`);
  assert.equal(gate.DIGEST_CLASS, DIGESTS);
  const blob = Buffer.from("export {};\n", "utf8");
  assert.equal(gate.digestOf(blob), sha256(blob));
  assert.match(gate.digestOf(Buffer.alloc(0)), /^sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855$/);
  assert.equal(gate.digestItem("src/a.ts", blob), `src/a.ts: ${sha256(blob)}`);
  const hex = "a".repeat(64);
  assert.deepEqual(gate.parseDigestItem(`src/a.ts: sha256:${hex}`), { rel: "src/a.ts", digest: `sha256:${hex}` });
  assert.deepEqual(gate.parseDigestItem(`odd: name.ts: sha256:${hex}`), { rel: "odd: name.ts", digest: `sha256:${hex}` });
  for (const bad of ["src/a.ts", `src/a.ts: ${hex}`, `src/a.ts: sha256:${hex.slice(1)}`, `src/a.ts: sha256:${"A".repeat(64)}`, `src/a.ts: sha1:${hex}`, `: sha256:${hex}`, "src/a.ts: 3"]) assert.equal(gate.parseDigestItem(bad), null, bad);

  assert.deepEqual(CLASSES.at(-1), DIGESTS);
  assert.ok(gate.LATER_CLASSES.has(DIGESTS));
  const source = readFileSync(GATE_SCRIPT, "utf8");
  const listed = JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8"));
  assert.ok(Object.hasOwn(listed, DIGESTS), "the real list does not carry the class");
  const filesOf = (entry, parse) => entry.items.map((i) => parse(i).rel).sort();
  assert.deepEqual(Object.keys(listed[DIGESTS]).sort(), Object.keys(listed[LINES]).sort());
  for (const key of Object.keys(listed[DIGESTS])) {
    assert.deepEqual(filesOf(listed[DIGESTS][key], gate.parseDigestItem), filesOf(listed[LINES][key], gate.parseLineItem), key);
    assert.ok(!source.includes(key), key);
  }
});

test("the digest class compares per file: another digest or no record is fresh, a gone file is stale; against the base a new file, a removed class and a changed digest without a new reason grow; a list item and a reason are checked", () => {
  const [a1, a2, b1] = [sha256(Buffer.from("a1")), sha256(Buffer.from("a2")), sha256(Buffer.from("b1"))];
  const entry = (items, reasons) => ({ count: items.length, items, ...(reasons ? { reasons } : {}) });
  assert.deepEqual(gate.digestDiffWithList({ K: entry([`a: ${a2}`, `c: ${b1}`]) }, { K: entry([`a: ${a1}`, `b: ${b1}`]) }), {
    fresh: [`K: a: the content changed: ${a2}, recorded ${a1}`, `K: c: ${b1}, no recorded digest`],
    stale: ["K: b: digest recorded, the file is gone"],
  });
  assert.deepEqual(gate.digestDiffWithList({ K: entry([`a: ${a1}`]) }, { K: entry([`a: ${a1}`], { a: WHY }) }), { fresh: [], stale: [] });
  const empty = Object.fromEntries(CLASSES.map((c) => [c, {}]));
  assert.deepEqual(diffWithList({ ...empty, [DIGESTS]: { K: entry([`a: ${a2}`]) } }, { ...empty, [DIGESTS]: { K: entry([`a: ${a1}`]) } })[DIGESTS].fresh, [`K: a: the content changed: ${a2}, recorded ${a1}`]);

  const base = { [DIGESTS]: { K: entry([`a: ${a1}`, `b: ${b1}`]) } };
  assert.deepEqual(listGrowth(base, { [DIGESTS]: { K: entry([`a: ${a1}`]) } }), []);
  assert.deepEqual(listGrowth(base, { [DIGESTS]: { K: entry([`a: ${a1}`, `b: ${b1}`, `c: ${b1}`]) } }), [`[${DIGESTS}] K: c (the base does not hold it)`]);
  assert.deepEqual(listGrowth(base, {}), [`[${DIGESTS}] the class is removed (a class is never removed)`]);
  assert.deepEqual(listGrowth({ nonContentFiles: {} }, { nonContentFiles: {}, [DIGESTS]: { K: entry([`a: ${a1}`]) } }), []);
  const changed = `[${DIGESTS}] K: a: the digest changed (${a2}, the base records ${a1}) without a new reason (accept it with --accept-digests "<reason>")`;
  assert.deepEqual(listGrowth(base, { [DIGESTS]: { K: entry([`a: ${a2}`]) } }), [changed]);
  assert.deepEqual(listGrowth(base, { [DIGESTS]: { K: entry([`a: ${a2}`], { a: WHY }) } }), []);
  const reasoned = { [DIGESTS]: { K: entry([`a: ${a1}`], { a: WHY }) } };
  assert.deepEqual(listGrowth(reasoned, { [DIGESTS]: { K: entry([`a: ${a2}`], { a: WHY }) } }), [changed]);
  assert.deepEqual(listGrowth(reasoned, { [DIGESTS]: { K: entry([`a: ${a2}`], { a: WHY2 }) } }), []);
  assert.deepEqual(listGrowth(reasoned, { [DIGESTS]: { K: entry([`a: ${a2}`]) } }), [changed]);

  const whole = (extra) => JSON.stringify({ ...Object.fromEntries(CLASSES.filter((c) => !gate.LATER_CLASSES.has(c)).map((c) => [c, {}])), ...extra });
  const parsed = parseList(whole({ [DIGESTS]: { K: entry([`a: ${a1}`], { a: WHY }) } }))[DIGESTS].K;
  assert.deepEqual([parsed.items, { ...parsed.reasons }], [[`a: ${a1}`], { a: WHY }]);
  assert.equal(Object.getPrototypeOf(parsed.reasons), null);
  assert.throws(() => parseList(whole({ [DIGESTS]: { K: entry(["a: 3"]) } })), /nonContentFileDigests\.K holds an item that is not "<file>: sha256:<hex>"/);
  assert.throws(() => parseList(whole({ [DIGESTS]: { K: entry([`a: ${a1}`, `a: ${a2}`]) } })), /names a file twice/);
  assert.throws(() => parseList(whole({ [DIGESTS]: { K: entry([`a: ${a1}`], [WHY]) } })), /reasons that are not an object/);
  assert.throws(() => parseList(whole({ [DIGESTS]: { K: entry([`a: ${a1}`], { b: WHY }) } })), /a reason for "b", which it does not record/);
  assert.throws(() => parseList(whole({ [DIGESTS]: { K: entry([`a: ${a1}`], { a: "ok" }) } })), /a reason for "a" that is no sentence/);
});

test("live: a recorded file whose content changes at an equal or smaller line count fails and names the file; plain --write-baseline refuses it; --accept-digests needs a sentence and records it next to the file; the reason stays while the digest stays; an unpinned change and a vendored script are not read", () => {
  withRoot({ packs: sizePacks(), list: sizeRecorded() }, (root) => {
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /2 nonContentFileDigests in 1 key\(s\)/);
    assert.match(runGate(root, ["--report"]).out, /\nnonContentFileDigests: 2\n {2}@example-org\/read-agent: 2\n {4}cinatra\/tools\/read\.mjs: sha256:[0-9a-f]{64}\n {4}src\/lib\.ts: sha256:[0-9a-f]{64}\n/);

    // A vendored script and other class 1 files outside cinatra/ and src/ are not digested: the template update every pack takes changes nothing.
    writeFile(join(packOf(root), "extension-kind-gate.mjs"), rows(20).replace("row 1", "ROW 1"));
    repin(root, "read-agent", READ);
    assert.equal(runGate(root).status, 0);

    // An edit in the working tree, or committed but not pinned, is not read.
    writeFile(join(packOf(root), READ_JS), "x\ny\nz\n");
    assert.equal(runGate(root).status, 0);
    const later = commitAll(packOf(root), "later");
    assert.equal(runGate(root).status, 0);

    // The pin moves to it: same line count, the digest class names the file with both digests, and only that class fails.
    pin(root, READ, later);
    const same = runGate(root);
    assert.equal(same.status, 1, same.out);
    const recordedRead = `${READ_JS}: ${sha256(Buffer.from(READ_TEXT))}`;
    assert.ok(listedDigests(root)[READ].items.includes(recordedRead));
    assert.match(same.out, new RegExp(`^\\[agent-extension-code\\] FAIL — \\[nonContentFileDigests\\] items the list does not hold \\(a recorded program file of an agent extension under cinatra/ or src/ keeps its recorded content[^\\n]*\\):\\n {2}\\+ @example-org/read-agent: cinatra/tools/read\\.mjs: the content changed: ${sha256(Buffer.from("x\ny\nz\n"))}, recorded ${sha256(Buffer.from(READ_TEXT))}\\n`, "m"));
    assert.match(same.out, /--accept-digests "<what changed in the file and why>"/);
    assert.doesNotMatch(same.out, /\[nonContentFileLines\]|\[nonContentFiles\]/);

    // Plain --write-baseline refuses the changed digest and leaves the list as it was.
    const before = readFileSync(join(root, LIST_REL), "utf8");
    const refused = runGate(root, ["--write-baseline"]);
    assert.equal(refused.status, 1, refused.out);
    assert.match(refused.out, /REFUSING --write-baseline — the list only shrinks:\n {2}\+ \[nonContentFileDigests\] @example-org\/read-agent: cinatra\/tools\/read\.mjs: the digest changed \(sha256:[0-9a-f]{64}, the base records sha256:[0-9a-f]{64}\) without a new reason/);
    // --accept-digests without a reason, or with no sentence, refuses too.
    for (const args of [["--accept-digests"], ["--accept-digests", "pin bump"], ["--accept-digests", ""], ["--accept-digests", "--write-baseline"]]) {
      const bad = runGate(root, args);
      assert.equal(bad.status, 1, bad.out);
      assert.match(bad.out, /REFUSING --accept-digests — give the reason/);
    }
    assert.equal(readFileSync(join(root, LIST_REL), "utf8"), before);

    // Accepted on purpose: the new digest and the reason next to that file only.
    const accepted = runGate(root, ["--accept-digests", WHY]);
    assert.equal(accepted.status, 0, accepted.out);
    assert.deepEqual(listedDigests(root)[READ].reasons, { [READ_JS]: WHY });
    assert.ok(listedDigests(root)[READ].items.includes(`${READ_JS}: ${sha256(Buffer.from("x\ny\nz\n"))}`));
    assert.equal(runGate(root).status, 0);

    // Fewer lines and another content in the other file: both classes name it; the reason of the unchanged file stays.
    setLines(root, LIB_TS, "c\n");
    const shrunk = runGate(root);
    assert.equal(shrunk.status, 1, shrunk.out);
    assert.match(shrunk.out, /\[nonContentFileDigests\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: src\/lib\.ts: the content changed: /);
    assert.match(shrunk.out, /\[nonContentFileLines\] recorded items that are gone[^\n]*\n {2}- @example-org\/read-agent: src\/lib\.ts: 2 lines recorded, now 1\n/);
    assert.equal(runGate(root, ["--accept-digests", WHY2]).status, 0);
    assert.deepEqual(listedDigests(root)[READ].reasons, { [READ_JS]: WHY, [LIB_TS]: WHY2 });
    assert.deepEqual(JSON.parse(readFileSync(join(root, LIST_REL), "utf8"))[LINES][READ].items, [`${READ_JS}: 3`, `${LIB_TS}: 1`]);
    assert.equal(runGate(root, ["--write-baseline"]).status, 0);
    assert.deepEqual(listedDigests(root)[READ].reasons, { [READ_JS]: WHY, [LIB_TS]: WHY2 });

    // A gone file is stale, and its reason leaves with it.
    rmSync(join(packOf(root), "src"), { recursive: true });
    repin(root, "read-agent", READ);
    const gone = runGate(root);
    assert.equal(gone.status, 1, gone.out);
    assert.match(gone.out, /\[nonContentFileDigests\] recorded items that are gone[^\n]*\n {2}- @example-org\/read-agent: src\/lib\.ts: digest recorded, the file is gone\n/);
    assert.equal(runGate(root, ["--write-baseline"]).status, 0);
    assert.deepEqual(listedDigests(root)[READ], digestEntry([[READ_JS, "x\ny\nz\n"]], { [READ_JS]: WHY }));
  });
});

test("live base guard: a base list without the digest class seeds it once; then a changed digest needs a new reason in the same change, a file the base does not hold and a removed class fail", () => {
  const noDigests = (list) => ({ ...list, [DIGESTS]: undefined });
  withRoot({ packs: sizePacks(), list: noDigests(sizeRecorded()) }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base with a list of ten classes");
    // Without the class the list holds no digest: every sized file fails.
    const unseeded = runGate(root);
    assert.equal(unseeded.status, 1, unseeded.out);
    assert.match(unseeded.out, /\[nonContentFileDigests\] items the list does not hold[^\n]*\n {2}\+ @example-org\/read-agent: cinatra\/tools\/read\.mjs: sha256:[0-9a-f]{64}, no recorded digest\n {2}\+ @example-org\/read-agent: src\/lib\.ts: sha256:[0-9a-f]{64}, no recorded digest\n/);
    assert.equal(runGate(root, ["--write-baseline"]).status, 0);
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    assert.match(seed.out, /2 nonContentFileDigests in 1 key\(s\)/);
    const seeded = commitAll(root, "seed the class");

    // The pin edits a recorded file at the same size; the list records the new digest without a reason: the base guard refuses it.
    setLines(root, READ_JS, "x\ny\nz\n");
    writeList(root, sizeRecorded());
    const bare = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(bare.status, 1, bare.out);
    assert.match(bare.out, /GREW against the base[\s\S]*\[nonContentFileDigests\] @example-org\/read-agent: cinatra\/tools\/read\.mjs: the digest changed \(sha256:[0-9a-f]{64}, the base records sha256:[0-9a-f]{64}\) without a new reason/);

    // Accepted with a reason in the same change (the writer starts from the seeded list): passes.
    git(root, "checkout", seeded, "--", LIST_REL);
    assert.equal(runGate(root, ["--accept-digests", WHY]).status, 0);
    const accepted = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(accepted.status, 0, accepted.out);
    const reasoned = commitAll(root, "accept the digest");

    // The next edit of the file carries the base's reason forward unchanged: no new reason, refused; a new one passes.
    setLines(root, READ_JS, "p\nq\nr\n");
    const carried = JSON.parse(readFileSync(join(root, LIST_REL), "utf8"));
    carried[DIGESTS][READ] = digestEntry([[READ_JS, "p\nq\nr\n"], [LIB_TS, LIB_TEXT]], { [READ_JS]: WHY });
    writeJson(join(root, LIST_REL), carried);
    const stale = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: reasoned });
    assert.equal(stale.status, 1, stale.out);
    assert.match(stale.out, /GREW against the base[\s\S]*\[nonContentFileDigests\] @example-org\/read-agent: cinatra\/tools\/read\.mjs: the digest changed/);
    carried[DIGESTS][READ].reasons[READ_JS] = WHY2;
    writeJson(join(root, LIST_REL), carried);
    assert.equal(runGate(root, [], { AGENT_EXTENSION_CODE_BASE: reasoned }).status, 0);

    // A file the base does not hold.
    writeFile(join(packOf(root), "src/more.ts"), "export {};\n");
    repin(root, "read-agent", READ);
    const added = { ...carried, ...sizeList({ [READ_JS]: 3, [LIB_TS]: 2, "src/more.ts": 1 }), [DIGESTS]: { [READ]: digestEntry([[READ_JS, "p\nq\nr\n"], [LIB_TS, LIB_TEXT], ["src/more.ts", "export {};\n"]], { [READ_JS]: WHY2 }) } };
    writeJson(join(root, LIST_REL), added);
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: reasoned });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[nonContentFileDigests\] @example-org\/read-agent: src\/more\.ts \(the base does not hold it\)/);

    // A removed class fails.
    rmSync(join(packOf(root), "src/more.ts"));
    repin(root, "read-agent", READ);
    writeJson(join(root, LIST_REL), { ...carried, [DIGESTS]: undefined });
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: reasoned });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[nonContentFileDigests\] the class is removed/);
  });
});

// The step-screen rule (cinatra#5289, first stage): a `cinatra.fieldRenderers`
// binding that carries a `component` is recorded for a pinned pack of ANY kind;
// `asks` says whether a pinned flow asks the user through it (an InputMessageNode
// gate, or a StartNode input). `cinatra.artifact.ui` is not read. The made-up
// packs below are unknown to core: the agent `read-agent` and the artifact pack
// `note-artifact`. Read through the module namespace (`gate`) so this file still
// loads where the gate has no such export.
const STEP = "stepRendererComponents";
const REVIEW = `${READ}:review`;
const gateNode = (renderer) => ({ component_type: "InputMessageNode", id: "approve", metadata: { cinatra: { requiresApproval: true, renderer } } });
const askingFlow = () => {
  const flow = callFlow("read_text");
  flow.flow.nodes.push(gateNode(REVIEW));
  return flow;
};
const stepPacks = ({ agentComponent, artifactComponent }) => {
  const p = packs();
  p["read-agent"].files["cinatra/oas.json"] = JSON.stringify(askingFlow());
  if (agentComponent) p["read-agent"].packageJson.cinatra.fieldRenderers = [withComponent(REVIEW)];
  p["note-artifact"] = {
    packageJson: {
      name: NOTE_ARTIFACT,
      cinatra: {
        kind: "artifact",
        // The sanctioned artifact channel: views of an artifact. Not read by this rule.
        artifact: { ui: { abiVersion: 1, renderers: { detail: { entry: "./src/renderers/detail.tsx" } } } },
        fieldRenderers: [artifactComponent ? withComponent(REVIEW) : renderer(REVIEW)],
      },
    },
  };
  return p;
};
const stepItem = (pack, asks = true) => ({ [pack]: { count: 1, items: [`${REVIEW} -> ./src/review.tsx (asks: ${asks})`] } });

test("the step-screen rule reads a binding's component and whether a pinned flow asks the user through it: an InputMessageNode gate or a StartNode input asks, an output view does not", () => {
  assert.equal(typeof gate.stepRendererBindings, "function", "the gate has no stepRendererBindings");
  assert.equal(typeof gate.gateRendererIds, "function", "the gate has no gateRendererIds");
  for (const kind of ["artifact", "connector", "registry", "agent", "skill"]) {
    const pkg = { name: "@example-org/p", cinatra: { kind, fieldRenderers: [withComponent(REVIEW), renderer(`${READ}:plain`), renderer(`${READ}:odd`, { component: "./x.tsx" })] } };
    assert.deepEqual(gate.stepRendererBindings(pkg), [{ id: REVIEW, entry: "./src/review.tsx", kind: "final-list-review" }, { id: `${READ}:odd`, entry: "(no entry)", kind: "final-list-review" }], kind);
  }
  // `cinatra.artifact.ui` renderers are another block: not read.
  assert.deepEqual(gate.stepRendererBindings({ name: "@example-org/p", cinatra: { kind: "artifact", artifact: { ui: { renderers: { detail: { entry: "./d.tsx" } } } } } }), []);

  const flow = {
    nodes: [
      gateNode("@example-org/a-agent:gate"),
      { component_type: "InputMessageNode", metadata: { cinatra: { inputRenderers: { pick: "@example-org/a-agent:pick" } } } },
      { component_type: "StartNode", metadata: { cinatra: { renderer: "@example-org/a-agent:start-own", inputRenderers: { sender: "@example-org/a-agent:sender" } } } },
      { component_type: "LlmNode", metadata: { cinatra: { renderer: "@example-org/a-agent:output", inputRenderers: { x: "@example-org/a-agent:llm-in" } } } },
    ],
  };
  assert.deepEqual([...gate.gateRendererIds(flow)].sort(), ["@example-org/a-agent:gate", "@example-org/a-agent:pick", "@example-org/a-agent:sender"]);
  assert.equal(gate.stepRendererItem({ id: REVIEW, entry: "./r.tsx" }, new Set([REVIEW])), `${REVIEW} -> ./r.tsx (asks: true)`);
  assert.equal(gate.stepRendererItem({ id: REVIEW, entry: "./r.tsx" }, new Set()), `${REVIEW} -> ./r.tsx (asks: false)`);

  // The logic names no package: no key of the list appears in the gate's source.
  const source = readFileSync(GATE_SCRIPT, "utf8");
  for (const key of Object.keys(JSON.parse(readFileSync(join(dirname(GATE_SCRIPT), "agent-extension-code-gate.baseline.json"), "utf8"))[STEP] ?? {})) assert.ok(!source.includes(key), key);
  assert.ok(CLASSES.includes(STEP));
  assert.ok(gate.LATER_CLASSES.has(STEP));
});

// Third stage (cinatra#5335): a renderer id named by `x-renderer` inside a schema
// counts for `asks` only where the product mounts a field by it: a start-node
// input that setup asks for (required, not hidden, not overridden).
const A = (name) => `@example-org/a-agent:${name}`;
const schemaFlow = ({ startInputs = [], startCinatra = {}, gateProperties = {} } = {}) => ({
  component_type: "Flow",
  start_node: { $component_ref: "start" },
  nodes: [{ $component_ref: "start" }, { $component_ref: "gate" }, { $component_ref: "end" }],
  control_flow_connections: [
    { from_node: { $component_ref: "start" }, to_node: { $component_ref: "gate" } },
    { from_node: { $component_ref: "gate" }, to_node: { $component_ref: "end" } },
  ],
  $referenced_components: {
    start: { component_type: "StartNode", inputs: startInputs, metadata: { cinatra: startCinatra } },
    gate: {
      component_type: "InputMessageNode",
      outputs: [{ title: "answer" }],
      metadata: { cinatra: { renderer: A("gate-own"), inputMessageSchema: { type: "object", properties: gateProperties } } },
    },
    end: { component_type: "EndNode" },
  },
});

test("the step-screen rule reads a renderer id on a required start input that is not x-hidden, whatever inputRenderers or the hidden list say", () => {
  assert.equal(typeof gate.schemaRendererIds, "function", "the gate has no schemaRendererIds");
  const read = (flow) => [...gate.schemaRendererIds(flow)].sort();
  const flow = schemaFlow({
    startInputs: [
      { title: "shown", json_schema: { "x-renderer": A("start-shown") } },
      { title: "optional", json_schema: { "x-renderer": A("start-optional") } },
      { title: "listed", json_schema: { "x-renderer": A("start-hidden-by-metadata") } },
      { title: "marked", json_schema: { "x-renderer": A("start-hidden-by-key"), "x-hidden": true } },
      { title: "won", json_schema: { "x-renderer": A("start-overridden") } },
    ],
    startCinatra: { required: ["shown", "listed", "marked", "won"], hidden: ["listed"], inputRenderers: { won: A("metadata-wins") } },
  });
  assert.deepEqual(read(flow), [A("start-hidden-by-metadata"), A("start-overridden"), A("start-shown")]);
});

test("the step-screen rule does not read an optional start input: setup asks only for required inputs", () => {
  const flow = schemaFlow({ startInputs: [{ title: "pick", json_schema: { type: "string", default: "", "x-renderer": A("optional") } }] });
  assert.deepEqual([...gate.schemaRendererIds(flow)], []);
});

test("the step-screen rule does not read a property of a gate's schema: the gate's own renderer draws it, not the field registry", () => {
  const flow = schemaFlow({ gateProperties: { pick: { type: "string", "x-renderer": A("gate-property") } } });
  assert.deepEqual([...gate.schemaRendererIds(flow)], []);
});

test("live, made-up extension: a recorded binding no flow asks through fails once a required start input names it, overridden or listed hidden too; x-hidden, optional, in a gate property or in an unread file, it passes", () => {
  const list = () => ({ ...recorded(), rendererComponents: { [READ]: { count: 1, items: [`fieldRenderers: ${REVIEW}`] } }, [STEP]: stepItem(READ, false) });
  const withFiles = (files) => {
    const p = stepPacks({ agentComponent: true });
    for (const [rel, flow] of Object.entries(files)) {
      p["read-agent"].files[rel] = JSON.stringify(rel === "cinatra/oas.json" ? { ...callFlow("read_text"), ...flow } : flow);
    }
    return p;
  };
  const input = { title: "pick", json_schema: { type: "string", "x-renderer": REVIEW } };
  const required = schemaFlow({ startInputs: [input], startCinatra: { required: ["pick"] } });
  withRoot({ packs: withFiles({ "cinatra/oas.json": required }), list: list() }, (root) => {
    const asked = runGate(root);
    assert.equal(asked.status, 1, asked.out);
    assert.match(asked.out, /\[stepRendererComponents\] items the list does not hold[^\n]*\n  \+ @example-org\/read-agent: @example-org\/read-agent:review -> \.\/src\/review\.tsx \(asks: true\)\n/);
  });
  // A template stored with an empty input schema is built from the mounted flow, which
  // applies neither inputRenderers nor the hidden list: the schema renderer is mounted.
  const overridden = schemaFlow({ startInputs: [input], startCinatra: { required: ["pick"], inputRenderers: { pick: A("other") } } });
  const listedHidden = schemaFlow({ startInputs: [input], startCinatra: { required: ["pick"], hidden: ["pick"] } });
  for (const flow of [overridden, listedHidden]) {
    withRoot({ packs: withFiles({ "cinatra/oas.json": flow }), list: list() }, (root) => {
      const asked = runGate(root);
      assert.equal(asked.status, 1, asked.out);
      assert.match(asked.out, /\(asks: true\)\n/);
    });
  }
  const keyHidden = schemaFlow({ startInputs: [{ ...input, json_schema: { ...input.json_schema, "x-hidden": true } }], startCinatra: { required: ["pick"] } });
  withRoot({ packs: withFiles({ "cinatra/oas.json": keyHidden }), list: list() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
  });
  const optional = schemaFlow({ startInputs: [input] });
  withRoot({ packs: withFiles({ "cinatra/oas.json": optional }), list: list() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
  });
  const inGate = schemaFlow({ gateProperties: { pick: { type: "string", "x-renderer": REVIEW } } });
  withRoot({ packs: withFiles({ "cinatra/oas.json": inGate }), list: list() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
  });
  withRoot({ packs: withFiles({ "cinatra/oas.json": schemaFlow(), "cinatra/agent.json": required }), list: list() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 0, res.out);
  });
});

test("live, made-up extension: an artifact pack that binds a made-up agent's step to a screen component is refused with what to do instead; the same pack without the component passes", () => {
  withRoot({ packs: stepPacks({ artifactComponent: true }), list: recorded() }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[stepRendererComponents\] items the list does not hold \([^\n]*an agent step is drawn by core from the data the step emits; an artifact pack carries only views of artifacts\):\n  \+ @example-org\/note-artifact: @example-org\/read-agent:review -> \.\/src\/review\.tsx \(asks: true\)\n/);
    assert.doesNotMatch(res.out, /renderers\/detail\.tsx/);

    const pack = packDir(root, "note-artifact");
    const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
    writeJson(join(pack, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: [renderer(REVIEW)] } });
    repin(root, "note-artifact", NOTE_ARTIFACT);
    const ok = runGate(root);
    assert.equal(ok.status, 0, ok.out);
  });
});

test("live, made-up extension: a binding MOVED from an agent pack to an artifact pack is a new item of the artifact pack: the check fails and the writer refuses to record it", () => {
  const list = () => ({ ...recorded(), rendererComponents: { [READ]: { count: 1, items: [`fieldRenderers: ${REVIEW}`] } }, [STEP]: stepItem(READ) });
  withRoot({ packs: stepPacks({ agentComponent: true }), list: list() }, (root) => {
    const before = runGate(root);
    assert.equal(before.status, 0, before.out);

    // The move: the agent drops the binding, the artifact pack declares the same id with the component.
    const agent = packDir(root, "read-agent");
    const agentPkg = JSON.parse(readFileSync(join(agent, "package.json"), "utf8"));
    writeJson(join(agent, "package.json"), { ...agentPkg, cinatra: { kind: "agent", tools: agentPkg.cinatra.tools } });
    repin(root, "read-agent", READ);
    const artifact = packDir(root, "note-artifact");
    const artifactPkg = JSON.parse(readFileSync(join(artifact, "package.json"), "utf8"));
    writeJson(join(artifact, "package.json"), { ...artifactPkg, cinatra: { ...artifactPkg.cinatra, fieldRenderers: [withComponent(REVIEW)] } });
    repin(root, "note-artifact", NOTE_ARTIFACT);

    const moved = runGate(root);
    assert.equal(moved.status, 1, moved.out);
    assert.match(moved.out, /\[stepRendererComponents\] items the list does not hold[^\n]*\n  \+ @example-org\/note-artifact: @example-org\/read-agent:review -> \.\/src\/review\.tsx \(asks: true\)\n/);
    const write = runGate(root, ["--write-baseline"]);
    assert.equal(write.status, 1, write.out);
    assert.match(write.out, /REFUSING --write-baseline — the list only shrinks:[\s\S]*\+ \[stepRendererComponents\] @example-org\/note-artifact: @example-org\/read-agent:review -> \.\/src\/review\.tsx \(asks: true\)/);
  });
});

test("live base guard: a base list without the stepRendererComponents class seeds it once; then a binding the base does not hold fails, and a removed class fails", () => {
  withRoot({ packs: stepPacks({ artifactComponent: true }), list: recorded() }, (root) => {
    writeFile(join(root, "scripts", "audit", "agent-extension-code-gate.mjs"), "// the gate\n");
    git(root, "init", "-q");
    const before = commitAll(root, "base without the class");
    writeList(root, { ...recorded(), [STEP]: stepItem(NOTE_ARTIFACT) });
    const seed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: before });
    assert.equal(seed.status, 0, seed.out);
    const seeded = commitAll(root, "seed the class");

    const pack = packDir(root, "note-artifact");
    const pkg = JSON.parse(readFileSync(join(pack, "package.json"), "utf8"));
    writeJson(join(pack, "package.json"), { ...pkg, cinatra: { ...pkg.cinatra, fieldRenderers: [...pkg.cinatra.fieldRenderers, withComponent(`${READ}:more`)] } });
    repin(root, "note-artifact", NOTE_ARTIFACT);
    const items = [`${READ}:more -> ./src/review.tsx (asks: false)`, `${REVIEW} -> ./src/review.tsx (asks: true)`];
    writeList(root, { ...recorded(), [STEP]: { [NOTE_ARTIFACT]: { count: 2, items } } });
    const grew = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(grew.status, 1, grew.out);
    assert.match(grew.out, /GREW against the base[\s\S]*\[stepRendererComponents\] @example-org\/note-artifact: @example-org\/read-agent:more -> \.\/src\/review\.tsx \(asks: false\) \(the base does not hold it\)/);

    writeJson(join(pack, "package.json"), pkg);
    repin(root, "note-artifact", NOTE_ARTIFACT);
    writeList(root, recorded());
    const removed = runGate(root, [], { AGENT_EXTENSION_CODE_BASE: seeded });
    assert.equal(removed.status, 1, removed.out);
    assert.match(removed.out, /\[stepRendererComponents\] the class is removed/);
  });
});

// Fourth stage (cinatra#5848): core hands a field to a binding's component by a
// condition of its own (the kind table's `makeCondition`), with no flow naming the
// binding. A kind whose condition can hold without the id being named makes every
// binding of that kind `asks: true`. The kinds, conditions and packs below are
// made up, except where the real core files are copied into a fixture root.
const SENDER = `${READ}:sender`;
const senderPacks = ({ kind, named }) => {
  const p = packs();
  p["read-agent"].packageJson.cinatra.fieldRenderers = [renderer(SENDER, { kind, component: { entry: "./src/sender.tsx", propsApiVersion: 1 } })];
  if (named) {
    const flow = callFlow("read_text");
    flow.flow.nodes.push(gateNode(SENDER));
    p["read-agent"].files["cinatra/oas.json"] = JSON.stringify(flow);
  }
  return p;
};
const senderItem = (asks) => `${SENDER} -> ./src/sender.tsx (asks: ${asks})`;
const reportedItem = (root) => {
  const res = runGate(root, ["--report"]);
  assert.equal(res.status, 0, res.out);
  return [true, false].find((asks) => res.out.includes(`    ${senderItem(asks)}\n`)) ?? res.out;
};
const CONDITION_REL = "packages/agents/src/pick-condition.ts";
// Activates by the field's name and schema type, as core's own sender condition does.
const BY_NAME_CONDITION = `export const makeByName = (matchIds: readonly string[]) => (fieldName: string, schema: Record<string, unknown>, context: { connected: boolean }) => {
  if (!context.connected) return false;
  if (matchIds.includes(schema["x-renderer"] as string)) return true;
  return fieldName === "pick" && schema.type === "string";
};
`;
// Activates only where the field's schema names the binding id (gated by the context).
const STRICT_CONDITION = `export function makeStrict(matchIds: readonly string[]) {
  return (_fieldName: string, schema: Record<string, unknown>, context: { connected: boolean }) => {
    if (!context.connected) return false;
    if (matchIds.includes(schema["x-renderer"] as string)) {
      return true;
    }
    return false;
  };
}
`;
/** A host whose made-up kind `pick-by-name` carries `member`, with `head` above the table and other files beside it. */
const hostWith = (member, head = "", files = {}) => ({ [HOST_REL]: hostTable(`  "final-list-review": { renderer: Floor },\n  // a kind with a condition of its own\n  "pick-by-name": {\n    renderer: Floor,\n    ${member},\n  },`, head), ...files });
const BY_NAME_HOST = hostWith("makeCondition: makeByName", `import { Floor } from "./floor";\nimport {\n  makeByName,\n} from "./pick-condition";`, { [CONDITION_REL]: BY_NAME_CONDITION });
const STRICT_HOST = hostWith("makeCondition: strictIds", `import { makeStrict as strictIds } from "./pick-condition";`, { [CONDITION_REL]: STRICT_CONDITION });
function kindsOf(files) {
  const root = mkdtempSync(join(tmpdir(), "agent-extension-code-host-"));
  try {
    for (const [rel, text] of Object.entries(files)) writeFile(join(root, rel), text);
    return [...gate.hostActivatedKinds(root)].sort();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const REAL_HOST = fileURLToPath(new URL(`../../../${HOST_REL}`, import.meta.url));
const REAL_SENDER_REL = "packages/agents/src/gmail-sender-condition.ts";
const REAL_SENDER_CONDITION = fileURLToPath(new URL(`../../../${REAL_SENDER_REL}`, import.meta.url));
const SENDER_CONDITION_LINE = /^[ \t]*makeCondition: makeGmailSenderCondition,\n/m;
/** Core's real kind table and its sender condition, `edit` applied to the table. */
const realHost = (edit = (t) => t) => ({ [HOST_REL]: edit(readFileSync(REAL_HOST, "utf8")), [REAL_SENDER_REL]: readFileSync(REAL_SENDER_CONDITION, "utf8") });

test("live, made-up extension: a binding of a kind that core activates by the field's name reads asks: true with no flow naming it, and fails as a new item where the list holds asks: false", () => {
  withRoot({ packs: senderPacks({ kind: "pick-by-name", named: false }), host: BY_NAME_HOST }, (root) => {
    // red-first-expect: a binding core activates by field name reads asks: true
    assert.equal(reportedItem(root), true, "a binding core activates by field name reads asks: true");
  });
  const list = { ...recorded(), rendererComponents: { [READ]: { count: 1, items: [`fieldRenderers: ${SENDER}`] } }, [STEP]: { [READ]: { count: 1, items: [senderItem(false)] } } };
  withRoot({ packs: senderPacks({ kind: "pick-by-name", named: false }), host: BY_NAME_HOST, list }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 1, res.out);
    assert.match(res.out, /\[stepRendererComponents\] items the list does not hold[^\n]*\n  \+ @example-org\/read-agent: @example-org\/read-agent:sender -> \.\/src\/sender\.tsx \(asks: true\)\n/);
  });
});

test("live, made-up extension: the same binding reads asks: false where its kind has no condition, where its kind's condition matches only the named id, or where it is of another kind; a flow naming it still asks", () => {
  withRoot({ packs: senderPacks({ kind: "final-list-review", named: false }), host: BY_NAME_HOST }, (root) => assert.equal(reportedItem(root), false));
  withRoot({ packs: senderPacks({ kind: "pick-by-name", named: false }), host: hostWith("renderer2: Floor") }, (root) => assert.equal(reportedItem(root), false));
  withRoot({ packs: senderPacks({ kind: "pick-by-name", named: false }), host: STRICT_HOST }, (root) => assert.equal(reportedItem(root), false));
  withRoot({ packs: senderPacks({ kind: "pick-by-name", named: true }), host: STRICT_HOST }, (root) => assert.equal(reportedItem(root), true));
});

test("core's kind table is read from its source: a condition on the field's name, its schema or the context alone counts, inline, declared beside the table or imported; one that matches only the named id does not; one the check cannot read counts", () => {
  assert.equal(typeof gate.hostActivatedKinds, "function", "the gate has no hostActivatedKinds");
  assert.deepEqual(kindsOf(BY_NAME_HOST), ["pick-by-name"]);
  assert.deepEqual(kindsOf(STRICT_HOST), []);
  assert.deepEqual(kindsOf(hostWith("renderer2: Floor")), []);
  // Inline factories: a schema-shape or a context-only condition counts; the strict form does not.
  assert.deepEqual(kindsOf(hostWith(`makeCondition: (ids) => (_n, schema) => ids.includes(schema["x-renderer"] as string) || schema.format === "date"`)), ["pick-by-name"]);
  assert.deepEqual(kindsOf(hostWith(`makeCondition: (ids) => (_n, _schema, context) => context.connected`)), ["pick-by-name"]);
  assert.deepEqual(kindsOf(hostWith(`makeCondition: (ids) => (_n, schema) => ids.includes(schema["x-renderer"] as string)`)), []);
  assert.deepEqual(kindsOf(hostWith(`makeCondition: (ids) => (_n, schema, context) => context.connected && ids.includes(schema["x-renderer"] as string)`)), []);
  assert.deepEqual(kindsOf(hostWith(`makeCondition: (ids) => (_n, schema) => !ids.includes(schema["x-renderer"] as string)`)), ["pick-by-name"]);
  // Shorthand, declared in the table's own file.
  assert.deepEqual(kindsOf(hostWith("makeCondition", "const makeCondition = (ids: readonly string[]) => (name: string) => name === \"pick\";")), ["pick-by-name"]);
  // A factory from a package, or a module that is not there, cannot be read: it counts.
  assert.deepEqual(kindsOf(hostWith("makeCondition: makeOutside", `import { makeOutside } from "@example-org/conditions";`)), ["pick-by-name"]);
  assert.deepEqual(kindsOf(hostWith("makeCondition: makeByName", `import { makeByName } from "./absent";`)), ["pick-by-name"]);
  // A member in a comment or a string is not read; an explicit undefined is no condition.
  assert.deepEqual(kindsOf(hostWith(`// makeCondition: makeByName,\n    label: "makeCondition: makeByName"`, "", { [CONDITION_REL]: BY_NAME_CONDITION })), []);
  assert.deepEqual(kindsOf(hostWith("makeCondition: undefined")), []);
});

test("core's kind table: a missing file, no table, a member the check cannot read and a file that no longer reads makeCondition are scanner errors", () => {
  assert.throws(() => kindsOf({}), /register-default-renderers\.ts is missing/);
  assert.throws(() => kindsOf({ [HOST_REL]: hostTable(`  "a": { renderer: Floor },`).replace("RENDERER_KIND_TABLE:", "OTHER_TABLE:") }), /assigns no object literal to RENDERER_KIND_TABLE/);
  assert.throws(() => kindsOf({ [HOST_REL]: hostTable(`  ...MORE_KINDS,`) }), /a member the check does not read/);
  assert.throws(() => kindsOf({ [HOST_REL]: hostTable(`  "a": KIND_A,`) }), /the kind a is not an object literal/);
  assert.throws(() => kindsOf({ [HOST_REL]: hostTable(`  "a": { renderer: Floor },`).replace("kindEntry?.makeCondition) return kindEntry.makeCondition(", "kindEntry) return choose(") }), /reads no `\.makeCondition`/);
  withRoot({ packs: senderPacks({ kind: "pick-by-name", named: false }), host: {} }, (root) => {
    const res = runGate(root);
    assert.equal(res.status, 2, res.out);
    assert.match(res.out, /scanner error: packages\/agents\/src\/register-default-renderers\.ts is missing/);
  });
  // The logic names no kind: none that core's real table activates appears in the gate's source.
  const source = readFileSync(GATE_SCRIPT, "utf8");
  for (const kind of kindsOf(realHost())) assert.ok(!source.includes(kind), kind);
});

test("core's real kind table: the sender kind is activated by its field-name condition, so a binding of it reads asks: true with or without a flow naming it; with that condition deleted and no flow naming it, asks: false", () => {
  assert.ok(kindsOf(realHost()).includes("gmail-sender"), "core's sender condition is read as matching without naming");
  for (const named of [true, false]) {
    withRoot({ packs: senderPacks({ kind: "gmail-sender", named }), host: realHost() }, (root) => assert.equal(reportedItem(root), true, `named: ${named}`));
  }
  const deleted = (t) => {
    assert.match(t, SENDER_CONDITION_LINE, "core's kind table no longer wires the sender condition as this test expects");
    return t.replace(SENDER_CONDITION_LINE, "");
  };
  assert.ok(!kindsOf(realHost(deleted)).includes("gmail-sender"));
  withRoot({ packs: senderPacks({ kind: "gmail-sender", named: false }), host: realHost(deleted) }, (root) => assert.equal(reportedItem(root), false));
  withRoot({ packs: senderPacks({ kind: "gmail-sender", named: true }), host: realHost(deleted) }, (root) => assert.equal(reportedItem(root), true));
});
