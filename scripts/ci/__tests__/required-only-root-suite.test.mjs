// The required-only root suite list (cinatra#5058): the list of core test files
// that cannot pass without the optional extensions only shrinks, names files
// that exist, and the two-pass verdicts print the files to add or remove.
// red-first-expect: Cannot find module
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// The module is loaded inside each test: before this change it does not exist, and each test
// then fails with the text the red-first marker above names.
let LIST_REL, REPO_ROOT, fileStatuses, judgeFirstPass, judgeSecondPass, literalGlob, loadsOptional, parseList, runCheck;
const load = async () => {
  ({ LIST_REL, REPO_ROOT, fileStatuses, judgeFirstPass, judgeSecondPass, literalGlob, loadsOptional, parseList, runCheck } = await import("../required-only-root-suite.mjs"));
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
