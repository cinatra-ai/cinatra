// What an installation refuses about the skills of a package, said at a submission (cinatra#7704).
// Every package is made up. The installation's own reading judges each case, too.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as shared from "../../../packages/extensions/check/src/conformance-rules.mjs";
import { checkExtensionFiles, RULE_DAYS } from "../../../packages/extensions/check/src/index.mjs";
import { FIXES } from "../../../packages/extensions/check/src/result.mjs";
import { findingsOf } from "../../../packages/extensions/check/src/run-findings.mjs";
import allowlist from "../../../config/skill-fixture-allowlist.json";
import ledger from "../../../config/skill-packaging-legacy-exceptions.json";
import { readSkillPackagingSignalsFromStore } from "../../../src/lib/skill-packaging-install-gate";
import { SKILL_BUNDLE_MAX_BYTES, VIOLATION_CODES } from "../../audit/_lib/skill-packaging-verdict.mjs";

vi.mock("server-only", () => ({}));

const ROOT = resolve(import.meta.dirname, "../../..");
const ROUTER = "skills/sample/SKILL.md";
const HEAD = "---\nname: sample\ndescription: Write the sample.\n---\n";

const pack = (kind, files = {}, cinatra = {}, name = "@example-org/sample") => ({
  "package.json": JSON.stringify({ name, version: "0.1.0", license: "MIT", cinatra: { kind, ...cinatra } }),
  ...files,
});
const skill = (router = `${HEAD}# Sample\n`, files = {}, cinatra = {}, name = undefined) => pack("skill", { [ROUTER]: router, ...files }, cinatra, name);

const entries = (files) => Object.entries(files).map(([path, content]) => ({ path, bytes: Buffer.from(content) }));
const atASubmission = async (files) => (await findingsOf({ files: entries(files) })).filter(({ rule }) => rule.startsWith("manifest.skill-"));
const placed = (findings) => findings.map(({ rule, file }) => [rule, file]);

/** The reasons for which the installation refuses the package, by its own reading of the files on disk. */
async function atAnInstallation(files) {
  const dir = mkdtempSync(join(tmpdir(), "skill-submission-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), content);
    }
    return (await readSkillPackagingSignalsFromStore(dir)).violations.map(({ code }) => code);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASES = [
  ["a SKILL.md without a head", skill("# Sample\n"), "invalid-frontmatter", "manifest.skill-head-invalid", ROUTER],
  ["a head without a description", skill("---\nname: sample\n---\n"), "invalid-frontmatter", "manifest.skill-head-invalid", ROUTER],
  ["a head with Windows line ends", skill(HEAD.replaceAll("\n", "\r\n")), "invalid-frontmatter", "manifest.skill-head-invalid", ROUTER],
  ["a head that names the skill otherwise than its folder", skill(HEAD.replace("name: sample", "name: other")), "bundle-name-mismatch", "manifest.skill-name-mismatch", ROUTER],
  ["a SKILL.md of more than 500 lines", skill(HEAD + "line\n".repeat(500)), "router-too-long", "manifest.skill-too-long", ROUTER],
  ["a SKILL.md of 500 lines that each end with a line feed", skill(HEAD + "line\n".repeat(496)), "router-too-long", "manifest.skill-too-long", ROUTER],
  ["a reference to a file that is not in the folder of the skill", skill(`${HEAD}See [the list](references/list.md).\n`), "dangling-reference", "manifest.skill-reference-missing", ROUTER],
  ["a skill of 30 MiB", skill(undefined, { "skills/sample/data.bin": Buffer.alloc(SKILL_BUNDLE_MAX_BYTES) }), "bundle-oversize", "manifest.skill-too-large", ROUTER],
  ["a folder of a skill whose name ends like SKILL.md", pack("skill", { "skills/MY-SKILL.md/SKILL.md": HEAD }), "bundle-name-mismatch", "manifest.skill-name-mismatch", "skills/MY-SKILL.md/SKILL.md"],
  ["a role that is none", skill(undefined, {}, { skillRole: "main" }), "invalid-skill-role", "manifest.skill-role-invalid", "package.json"],
  ["a skill package with a name without a scope", skill(undefined, {}, {}, "sample"), "package-name", "manifest.skill-package-name", "package.json"],
  ["an agent with a SKILL.md", pack("agent", { [ROUTER]: HEAD }), "skill-md-in-non-skill-package", "manifest.skill-in-another-kind", ROUTER],
  ["an artifact with a SKILL.md at its root", pack("artifact", { "SKILL.md": HEAD }), "skill-md-in-non-skill-package", "manifest.skill-in-another-kind", "SKILL.md"],
  ["a connector with a skill that it declares", pack("connector", { [ROUTER]: HEAD }, { capabilities: { "widget-chat.reader": "sample" } }), "skill-md-in-non-skill-package", "manifest.skill-in-another-kind", ROUTER],
];

// red-first-expect: to deeply equal
describe("what the installation refuses about a skill is an error at a submission", () => {
  it.each(CASES)("%s", async (_what, files, code, rule, file) => {
    expect(await atAnInstallation(files)).toEqual([code]);
    const found = await atASubmission(files);
    expect(placed(found)).toEqual([[rule, file]]);
    expect(found[0].severity ?? "error").toBe("error");
    // The sentence names the folder of the skill; a finding of package.json has none.
    if (file !== "package.json") expect(found[0].detail).toContain(file.replace(/\/?SKILL\.md$/, ""));
    expect(FIXES[rule]).toMatch(/^[A-Z].*\.$/);
    expect(Object.values(RULE_DAYS).flat()).toContain(rule);
  });

  it("names a control character of the file instead of writing it", async () => {
    const [found] = await atASubmission(skill("---\nname: sample\ndescription: x\n\u0007\u007f bad\n---\n"));
    expect(found?.detail).toContain("\\u0007\\u007f bad");
    expect(found?.detail).not.toMatch(/\p{Cc}/u);
  });

  it("keeps a sentence short that would quote a long line of the file", async () => {
    const [found] = await atASubmission(skill(`---\n${"word ".repeat(2000)}\n---\n`));
    expect([found?.rule, found?.detail.length <= 501]).toEqual(["manifest.skill-head-invalid", true]);
  });
});

describe("a package that the installation takes", () => {
  it.each([
    ["a skill", skill(`${HEAD}See [the list](references/list.md).\n`, { "skills/sample/references/list.md": "One.\n" }, { skillRole: "matcher" })],
    ["a skill whose SKILL.md has 499 lines that each end with a line feed", skill(HEAD + "line\n".repeat(495))],
    ["an agent", pack("agent", { "prompts/sample.md": "Write.\n" })],
    ["a connector with a SKILL.md in a library that it brings", pack("connector", { "node_modules/made-up/SKILL.md": HEAD })],
  ])("%s gets no such finding", async (_what, files) => {
    expect(await atAnInstallation(files)).toEqual([]);
    expect(await atASubmission(files)).toEqual([]);
  });

  it.each([["Skill"], ["workflow"], [undefined]])("gets no finding about its skills for the kind %s, which is refused for itself", async (kind) => {
    expect(await atASubmission(pack(kind, { [ROUTER]: "# Sample\n" }))).toEqual([]);
  });

  it("is judged by the check of a repository as before", () => {
    for (const [, files] of CASES) {
      for (const finished of [false, true]) {
        const rules = checkExtensionFiles(entries(files), { finished }).findings.map(({ rule }) => rule);
        expect(rules.filter((rule) => Object.values(shared.SKILL_PACKAGING_RULES ?? {}).includes(rule))).toEqual([]);
      }
    }
  });
});

describe("the advice on a skill that a connector does not declare", () => {
  it("names no place in a connector, where an installation refuses a skill", () => {
    const [found] = checkExtensionFiles(entries(pack("connector", { [ROUTER]: HEAD }))).findings.filter(({ rule }) => rule === "connector.undeclared-skill");
    for (const advice of [found.detail, FIXES["connector.undeclared-skill"]]) {
      expect(advice).not.toContain("cinatra.capabilities");
      expect(advice).toContain("extension of kind skill");
    }
  });
});

describe("one verdict for the installation and the check", () => {
  it("the check has the verdict of the installation byte for byte", () => {
    const copy = join(ROOT, "packages/extensions/check/src/vendor/skill-packaging-verdict.mjs");
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(join(ROOT, "scripts/audit/_lib/skill-packaging-verdict.mjs"), "utf8"));
  });

  it("every reason of the verdict has its rule, or is one that the manifest rules report", () => {
    const mapped = Object.keys(shared.SKILL_PACKAGING_RULES ?? {});
    expect(VIOLATION_CODES.filter((code) => !mapped.includes(code))).toEqual(["manifest-kind", "not-exactly-one-bundle", "stray-skill-md"]);
  });

  it("no list of the installation allows or waives what the check refuses", () => {
    expect([allowlist.extensionRepoDefault, ledger.exceptions, ledger.embeddedSkills]).toEqual([[], [], []]);
  });
});
