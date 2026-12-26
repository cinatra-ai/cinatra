// PIN-CONSISTENCY guard for the skills-drift caller's coupled engine pins.
//
// The caller double-pins the reusable cinatra-ai/ci engine: the workflow ref
// (`uses: ...@<sha>`) and the `with.ref` engine-checkout input must name the
// SAME commit, or the caller runs one engine and checks out another. Both,
// plus the version comment's short SHA, advance in ONE commit.
//
// EXPECTED_PIN is deliberately a literal, the same pattern the sibling
// truthful-attribution-pin-consistency.test.mjs uses: a later advance reds
// here and sends the editor back to move the pair together rather than
// discovering the mismatch as a fail-closed gate arm in CI.
//
// The engine since cinatra-ai/ci e643ec2e carries the fix for the acknowledgement
// step dying with "Argument list too long" on a long pull request body: the
// body now travels by file, never as a process argument.
//
// The caller's path is IMPORTED from skills-drift-watched-packages.mjs rather
// than spelled here, the same discipline the sibling derivation tests follow,
// so this file stays fully under the source-leak scanner.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { GATE_CALLER, parseGateSkillsRepos } from "../skills-drift-watched-packages.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const EXPECTED_PIN = "b04160fe6696b25c7229b39a26afd321c92b5dba";
const SUPERSEDED_PIN = "e643ec2ef8474bae81bd93fabb87de09a701c8ad";

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const caller = fs.readFileSync(path.join(REPO_ROOT, GATE_CALLER), "utf8");

// The pins are read as YAML values, so quotes and flow style do not matter. The
// version comment is no YAML value and is read as text.
const ENGINE_WORKFLOW = `cinatra-ai/ci/${GATE_CALLER}@`;
const callerPins = (text) => Object.values(parseYaml(text)?.jobs ?? {})
  .filter((job) => typeof job?.uses === "string" && job.uses.startsWith(ENGINE_WORKFLOW))
  .map((job) => ({ uses: job.uses.slice(ENGINE_WORKFLOW.length), ref: job.with?.ref }));

describe("skills-drift caller engine pins advance together", () => {
  it("pins the one engine caller's `uses:` and `ref:` to the expected cinatra-ai/ci commit", () => {
    expect(callerPins(caller), `no single engine caller job in ${GATE_CALLER}`)
      .toEqual([{ uses: EXPECTED_PIN, ref: EXPECTED_PIN }]);
  });

  it("reads quoted, unquoted and flow-style values as the same pin", () => {
    const expected = [{ uses: EXPECTED_PIN, ref: EXPECTED_PIN }];
    for (const q of ["", '"', "'"]) {
      expect(callerPins(`jobs:\n  g:\n    uses: ${q}${ENGINE_WORKFLOW}${EXPECTED_PIN}${q} # v\n    with:\n      ref: ${q}${EXPECTED_PIN}${q}\n`)).toEqual(expected);
    }
    expect(callerPins(`jobs: {g: {uses: "${ENGINE_WORKFLOW}${EXPECTED_PIN}", with: {ref: "${EXPECTED_PIN}"}}}\n`)).toEqual(expected);
  });

  it("carries a version comment whose short SHA matches the pin", () => {
    const m = caller.match(new RegExp(`${escape(path.basename(GATE_CALLER))}@[0-9a-f]{40}["']?\\s*#\\s*(\\S+)`));
    expect(m, `no version comment on the uses: line in ${GATE_CALLER}`).not.toBeNull();
    expect(m[1].endsWith(`.${EXPECTED_PIN.slice(0, 7)}`)).toBe(true);
  });

  it("leaves no reference to the superseded engine commit in the caller", () => {
    expect(caller.includes(SUPERSEDED_PIN)).toBe(false);
  });
});

// LOCKSTEP guard for the skill pins. The caller's header requires each
// `skills_repos:` entry to name the same commit as that repository's
// resolvedSha in the required-extensions lock, moved in the same change.
// Without this check a lock refresh can move a skill while the gate keeps
// scanning the older SKILL.md and its watch set.
describe("skills-drift caller skill pins match the required-extensions lock", () => {
  const lock = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "cinatra-required-extensions.lock.json"), "utf8"),
  );
  const pins = parseGateSkillsRepos(caller);

  it.each(pins.map((p) => [`${p.owner}/${p.name}`, p.sha]))(
    "pins %s at the lock's resolvedSha",
    (repo, sha) => {
      const entries = lock.packages.filter((p) => p.repo === repo);
      expect(entries, `${repo} has no single entry in the required-extensions lock`).toHaveLength(1);
      expect(sha).toBe(entries[0].resolvedSha);
    },
  );
});
