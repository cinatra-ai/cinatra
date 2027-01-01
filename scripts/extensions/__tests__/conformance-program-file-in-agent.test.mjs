// An agent ships no program file, declared or not (cinatra#3828,
// `programFileInAgentFindings`). Every package is made up.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as conformanceRules from "../lib/conformance-rules.mjs";

const { programFileInAgentFindings } = conformanceRules;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const RULE = "roles.program-file-in-agent";
const TIMEOUT = 60_000;

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function packageOf({ kind = "agent", files = ["cinatra"], cinatra = {}, tree = {}, links = {} }) {
  const root = mkdtempSync(join(tmpdir(), "conformance-program-file-"));
  temps.push(root);
  const all = {
    "package.json": JSON.stringify({ name: "@example-org/sample", version: "0.0.1", license: "Apache-2.0", files, cinatra: { kind, apiVersion: "cinatra.ai/v1", dependencies: [], ...cinatra } }),
    "README.md": "# Sample\n",
    ...(kind === "agent" ? { "cinatra/oas.json": "{}\n" } : {}),
    ...tree,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  for (const [rel, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    symlinkSync(target, join(root, rel));
  }
  return root;
}

/** The files the rule reports, in the result's own order. */
function programFiles(options) {
  const result = runConformanceGate({ packageDir: packageOf(options), sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking.filter((f) => f.rule === RULE).map((f) => f.file);
}

describe("an agent ships no program file", () => {
  it("a program file under cinatra/ that the manifest does not declare is a finding", () => {
    expect(programFiles({ tree: { "cinatra/tools/lookup.mjs": "export default () => 1;\n" } })).toEqual(["cinatra/tools/lookup.mjs"]);
  }, TIMEOUT);

  it("a program file under src/ is a finding although the package does not publish it: core takes the commit", () => {
    expect(programFiles({ tree: { "src/renderers/step.ts": "export default {};\n" } })).toEqual(["src/renderers/step.ts"]);
  }, TIMEOUT);

  it("a published program file in any other folder is a finding", () => {
    expect(programFiles({ files: ["cinatra", "lib"], tree: { "lib/run.py": "print(1)\n" } })).toEqual(["lib/run.py"]);
  }, TIMEOUT);

  it("a file of an unknown kind is a finding, never a pass: a shell script, a binary, a file with no extension", () => {
    const tree = { "cinatra/run.sh": "echo 1\n", "cinatra/engine.wasm": "\0asm", "cinatra/start": "#!/bin/sh\n" };
    expect(programFiles({ tree })).toEqual(["cinatra/engine.wasm", "cinatra/run.sh", "cinatra/start"]);
  }, TIMEOUT);

  it("a file inside a committed node_modules folder under cinatra/ is a finding", () => {
    expect(programFiles({ tree: { "cinatra/node_modules/helper/index.js": "module.exports = 1;\n" } })).toEqual(["cinatra/node_modules/helper/index.js"]);
  }, TIMEOUT);

  it("a link is a finding whatever its name, a linked folder included", () => {
    expect(programFiles({ links: { "cinatra/notes.md": "../README.md", src: "cinatra" } })).toEqual(["cinatra/notes.md", "src"]);
  }, TIMEOUT);

  it("a declared tool module gives two findings: its declaration and its file, so removing one leaves the other", () => {
    const packageDir = packageOf({ cinatra: { tools: [{ name: "lookup", module: "./cinatra/tools/lookup.mjs" }] }, tree: { "cinatra/tools/lookup.mjs": "export default () => 1;\n" } });
    const result = runConformanceGate({ packageDir, sdkRoot: REPO_ROOT, baseline: {} });
    const rules = result.blocking.map((f) => f.rule).filter((r) => r.startsWith("roles."));
    expect(rules.sort()).toEqual(["roles.host-run-code-declared-in-agent", RULE]);
  }, TIMEOUT);

  it("a package of another kind that holds an agent definition is read as an agent", () => {
    expect(programFiles({ kind: "skill", tree: { "cinatra/oas.json": "{}\n", "cinatra/step.js": "1;\n" } })).toEqual(["cinatra/step.js"]);
  }, TIMEOUT);

  it("content, a type declaration, a test and the repository's unpublished tooling are no findings; the script beside them is", () => {
    const tree = {
      "cinatra/agent.md": "# Text\n",
      "cinatra/icon.svg": "<svg/>\n",
      "cinatra/table.csv": "a,b\n",
      "src/types.d.ts": "export type A = 1;\n",
      "src/flow.test.ts": "export {};\n",
      "tests/run.mjs": "export {};\n",
      "scripts/copies.mjs": "export {};\n",
      "check.mjs": "export {};\n",
      "vitest.config.ts": "export default {};\n",
      ".npmrc": "ignore-scripts=true\n",
      "cinatra/script.mjs": "export {};\n",
    };
    expect(programFiles({ tree })).toEqual(["cinatra/script.mjs"]);
  }, TIMEOUT);

  it("the same file is a finding in an agent and none in a connector, a skill or an artifact", () => {
    const tree = { "src/helper.ts": "export const a = 1;\n" };
    expect(programFiles({ kind: "agent", tree })).toEqual(["src/helper.ts"]);
    for (const kind of ["connector", "skill", "artifact"]) expect(programFiles({ kind, tree }), kind).toEqual([]);
  }, TIMEOUT);

  it("the legal files the product reads, at the root and beside the definition, are no findings; elsewhere they are", () => {
    const tree = {
      COPYING: "SPDX-License-Identifier: Apache-2.0\n",
      ".spdx": "SPDX-License-Identifier: Apache-2.0\n",
      "LICENSE.md": "Apache-2.0\n",
      "NOTICE.md": "Notice\n",
      "cinatra/COPYING": "SPDX-License-Identifier: Apache-2.0\n",
      "cinatra/.spdx": "SPDX-License-Identifier: Apache-2.0\n",
      "cinatra/tools/COPYING": "not a license file the product reads\n",
      "src/.spdx": "not a license file the product reads\n",
    };
    expect(programFiles({ files: ["cinatra", "src", "COPYING", ".spdx", "LICENSE.md", "NOTICE.md"], tree })).toEqual(["cinatra/tools/COPYING", "src/.spdx"]);
  }, TIMEOUT);

  it("a file under skills/ is read whatever npm publishes: the product's publish walk and materializer carry it", () => {
    const tree = { "skills/tool/SKILL.md": "# Tool\n", "skills/tool/run.py": "print(1)\n" };
    expect(programFiles({ files: ["cinatra"], tree })).toEqual(["skills/tool/run.py"]);
  }, TIMEOUT);

  it("a link at the definition's folder makes a package of another kind an agent, and the link is a finding", () => {
    const tree = { "definitions/oas.json": "{}\n", "definitions/run.mjs": "export {};\n" };
    expect(programFiles({ kind: "skill", files: ["cinatra", "definitions"], tree, links: { cinatra: "definitions" } })).toEqual(["cinatra", "definitions/run.mjs"]);
  }, TIMEOUT);

  it("every file the agent materializer carries at the package root is content there", async () => {
    const rules = await import("../lib/conformance-rules.mjs");
    for (const name of ["package.json", "README.md", "LICENSE", "LICENSE.md", "COPYING", ".spdx", "NOTICE", "NOTICE.md"]) {
      expect(rules.isContent(name), name).toBe(true);
    }
  });
});

// cinatra#5421: the install road may hold a whole repository tree and runs no npm. Its reading of the
// shipped files gives the verdict CI gives with npm's own list.
describe("the shipped files read from a whole tree without npm", () => {
  const tree = {
    "cinatra/a.md": "a\n", "src/in.ts": "1;\n", "lib/a.mjs": "1;\n", "lib/deep/b.mjs": "1;\n", "Tools/c.mjs": "1;\n",
    "run.mjs": "1;\n", ".npmrc": "x=1\n", "yarn.lock": "#\n", "tests/run.mjs": "1;\n", "nested/lib/d.mjs": "1;\n",
  };
  const readings = (options) => {
    const root = packageOf({ ...options, tree });
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const all = ["package.json", "README.md", "cinatra/oas.json", ...Object.keys(tree)];
    expect(conformanceRules.agentFilesShippedFromTree, "the rules read the shipped files of a tree").toBeTypeOf("function");
    const shipped = conformanceRules.agentFilesShippedFromTree(pkg, all, (rel) => readFileSync(join(root, rel), "utf8"));
    const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
    return {
      ci: result.blocking.filter((f) => f.rule === RULE).map((f) => f.file).sort(),
      install: programFileInAgentFindings(pkg, shipped.map((rel) => ({ rel, link: false }))).map((f) => f.file).sort(),
    };
  };

  it.each([
    [["cinatra"]], [["cinatra/"]], [["./cinatra", "./lib"]], [["/cinatra", "/lib/"]], [["cinatra", "lib/**"]], [["cinatra", "lib/*"]],
    [["cinatra", "lib/deep"]], [["cinatra", "run.mjs"]], [["cinatra", "Tools"]], [[]],
  ])("the same verdict as CI for files %j", (files) => {
    const r = readings({ files });
    expect(r.install).toEqual(r.ci);
  }, TIMEOUT);

  it.each([[["cinatra", "*.mjs"]], [["cinatra", "{lib,tests}"]], [["cinatra", "lib", "!lib/deep"]], [["."]], [["cinatra", "**/b.mjs"]]])(
    "never less than CI for files %j",
    (files) => {
      const r = readings({ files });
      expect(r.ci.filter((f) => !r.install.includes(f))).toEqual([]);
    },
    TIMEOUT,
  );
});
