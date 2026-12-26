// The README rule of the shared conformance check (cinatra#3828): the root
// README.md of a package meets the README contract, by the rules of core's own
// README check (scripts/audit/extension-readme-gate.mjs validateReadmeContent).
// Every package is made up.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { runConformanceGate } from "../conformance-gate.mjs";
import * as rules from "../lib/conformance-rules.mjs";
import { validateReadmeContent } from "../../audit/extension-readme-gate.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TIMEOUT = 60_000;
const RULE = "readme.section-contract";

const temps = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

const LEDE = "Sample connects a workspace to the sample service, so an agent can read and write its records without a person copying them by hand between the two places.";
const readme = ({ h1 = "# Sample", lede = LEDE, works = ["- Sample service accounts"], caps = ["- Reads the records of a sample account", "- Writes new records back to the account"], tail = "" } = {}) =>
  [h1, "", lede, "", ...(works ? ["## Works with", "", ...works, ""] : []), ...(caps ? ["## Capabilities", "", ...caps, ""] : []), tail].join("\n");

/** The blocking findings of the README rule over a made-up package, as their details. */
function details({ kind = "connector", text = readme(), withCinatra = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "conformance-readme-"));
  temps.push(root);
  const pkg = { name: "@example-org/sample-connector", version: "0.0.1", license: "Apache-2.0", files: ["cinatra", "src"] };
  if (withCinatra) pkg.cinatra = { kind, apiVersion: "cinatra.ai/v1", dependencies: [] };
  writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
  if (text !== null) writeFileSync(join(root, "README.md"), text);
  const result = runConformanceGate({ packageDir: root, sdkRoot: REPO_ROOT, baseline: {} });
  expect(result.infra, result.message).toBe(false);
  return result.blocking.filter((f) => f.rule === RULE).map((f) => f.detail);
}

const pad = (s, n) => s + " filler".repeat(Math.ceil(Math.max(0, n - s.length) / 7));

// [label, README text, whether the contract takes it]
const CASES = [
  ["a README with both sections", readme(), true],
  ["a README without Works with", readme({ works: null }), true],
  ["headings in any case", readme().replace("## Capabilities", "## capabilities"), true],
  ["HTML inside a code fence", readme({ tail: "```html\n<div>x</div>\n```" }), true],
  ["inline code holding a tag", readme({ caps: ["- Reads `<div>` blocks of a sample page", "- Writes new records back to the account"] }), true],
  ["too short", "# Sample\n\nShort.\n\n## Capabilities\n\n- One\n- Two\n", false],
  ["too long", readme({ lede: pad(LEDE, 2600) }), false],
  ["frontmatter", `---\ntitle: x\n---\n${readme()}`, false],
  ["raw HTML", readme({ lede: `${LEDE} <img src="x.png">` }), false],
  ["two H1 headings", readme({ tail: "# Again" }), false],
  ["an H3 heading", readme({ caps: ["- Reads the records of a sample account", "- Writes new records back", "", "### More"] }), false],
  ["another H2", readme({ tail: "## Setup\n\n- Install it" }), false],
  ["no Capabilities", readme({ caps: null, works: ["- Sample service accounts", "- Another sample service"] }), false],
  ["Works with after Capabilities", `# Sample\n\n${LEDE}\n\n## Capabilities\n\n- Reads records of an account\n- Writes records\n\n## Works with\n\n- Sample\n`, false],
  ["no description", readme({ lede: "", caps: ["- Reads the records of a sample account and keeps each one current", "- Writes new records back to the account when a person approves them"] }), false],
  ["bullets in the description", readme({ lede: `${LEDE}\n\n- a bullet` }), false],
  ["an italic line as the description", readme({ lede: `*${LEDE}*` }), false],
  ["a paragraph in a section", readme({ caps: ["- Reads the records of a sample account", "- Writes new records back to the account", "", "Some prose."] }), false],
  ["one Capabilities bullet", readme({ caps: ["- Reads the records of a sample account and writes them back"] }), false],
  ["an empty Works with", readme({ works: [] }), false],
];

describe("readme.section-contract", () => {
  it("is a shared rule with a day in RULE_DAYS", () => {
    expect(rules.README_RULES).toEqual({ readme: RULE });
    expect(Object.values(rules.RULE_DAYS).flat()).toContain(RULE);
  });

  it("takes exactly the READMEs core's own README check takes", () => {
    for (const [label, text, ok] of CASES) {
      const core = validateReadmeContent({ kind: "connector", text, sizeBytes: Buffer.byteLength(text, "utf8") });
      expect(core.length === 0, `core's README check: ${label} (${core.join("; ")})`).toBe(ok);
      expect(rules.readmeContractProblems(text).length === 0, `the shared rule: ${label}`).toBe(ok);
    }
  });

  it("reports each problem of a README as a blocking finding of README.md", () => {
    expect(details()).toEqual([]);
    const found = details({ text: readme({ tail: "## Setup\n\n- Install it" }) });
    expect(found).toEqual([expect.stringContaining('"## Setup"')]);
    const two = details({ text: readme({ lede: `*${LEDE}*`, caps: ["- Reads the records of a sample account and writes them back"] }) });
    expect(two).toHaveLength(2);
  }, TIMEOUT);

  it("reads a package of every kind, and a package without a README is a finding", () => {
    for (const kind of rules.KNOWN_KINDS) {
      expect(details({ kind, text: "# Sample\n" }).length, kind).toBeGreaterThan(0);
      expect(details({ kind, text: null }), kind).toEqual([expect.stringContaining("no README.md")]);
    }
  }, TIMEOUT);

  it("does not read a package without a cinatra block (manifest.missing stands alone)", () => {
    expect(details({ withCinatra: false, text: null })).toEqual([]);
  }, TIMEOUT);
});
