import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { INTERNAL_HOSTNAME_PATTERNS, PRIVATE_ORG_REPO_SLUGS, ruleNamesInCode } from "../../../packages/extensions/check/src/conformance-rules.mjs";

const rules = () => import("../../../packages/extensions/check/src/conformance-rules.mjs");

it("finds the moved rules in the checkout after they leave the gate", () => {
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const result = readSharedRules({ repoRoot, sha: "HEAD" });
  expect(result.ok, result.reason).toBe(true);
  const file = "scripts/extensions/conformance-gate.mjs";
  const kept = ruleNamesInCode(file, readFileSync(new URL("../conformance-gate.mjs", import.meta.url), "utf8"));
  for (const rule of [
    "packlist.pack-dry-run-failed", "packlist.forbidden-file", "packlist.no-files-allowlist",
    "hygiene.private-repo-reference", "hygiene.internal-hostname-reference",
    "floor.connector-known-finding-cured", "floor.connector-known-finding-stale",
    "baseline.recorded-finding-gone",
  ]) {
    expect(result.names).toContain(rule);
    expect(kept).not.toContain(rule);
  }
});

it("matches the former env file expression and finishes quickly on a long miss", async () => {
  const { isEnvFile } = await rules();
  const former = /(^|\/)\.env(\..+)?$|\.env$/;
  for (const path of [
    "", ".env", "x.env", ".env.", ".env..", "x.env.dev", "a/.env.local", ".env/a",
    ".env.a/b", ".env./.env.", ".env.\na", ".env.a\r", ".env.a\u2028b", ".env.a\u2029/.env.b",
  ]) expect(isEnvFile(path), path).toBe(former.test(path));
  const long = "/.env.x".repeat(50_000) + "\n";
  const start = performance.now();
  expect(isEnvFile(long)).toBe(false);
  expect(performance.now() - start).toBeLessThan(1000);
});

it("reports only the env file in the published list", async () => {
  const { checkPacklist } = await rules();
  expect(checkPacklist({}, { files: ["src/main.js", ".env.dev"] }, () => true)).toMatchObject([
    { rule: "packlist.forbidden-file", file: ".env.dev" },
  ]);
});

it("reports whole names in order and accepts longer names", async () => {
  const { checkHygiene } = await rules();
  const [name] = PRIVATE_ORG_REPO_SLUGS;
  const files = { a: `${name}.git made-up-${panel}`, b: `${name}.pages console` };
  expect(checkHygiene((file) => files[file], Object.keys(files))).toMatchObject([
    { rule: "hygiene.private-repo-reference", file: "a" },
    { rule: "hygiene.internal-hostname-reference", file: "a" },
  ]);
});

it("holds only the recorded connector finding and marks an unused entry stale", async () => {
  const { applyConnectorKnownFindingsFloor, staleKnownFinding } = await rules();
  const pkg = { name: "plum", cinatra: { kind: "connector" } };
  const hit = { rule: "fs-ban.direct-filesystem-access", file: "a.js", detail: "read" };
  const other = { ...hit, file: "b.js" };
  const floor = { "plum:a.js:fs-ban.direct-filesystem-access": "plum#1" };
  const result = applyConnectorKnownFindingsFloor(pkg, [hit, other], floor);
  expect(result).toMatchObject({ findings: [other], floored: [{ ...hit, detail: "read Floored: plum#1." }], cured: [] });
  const [note] = applyConnectorKnownFindingsFloor(pkg, [], floor).cured;
  expect(staleKnownFinding(note)).toMatchObject({ rule: "floor.connector-known-finding-stale", file: "a.js" });
});

it("accepts only the recorded item in the same file", async () => {
  const { findingKey, partitionAgainstBaseline } = await rules();
  const hit = { rule: "plum.entry", file: "a.js", item: "seed", detail: "entry" };
  const other = { ...hit, item: "leaf" };
  expect(findingKey(hit)).toBe("plum.entry::a.js::seed");
  const baseline = { plum: { [findingKey(hit)]: "plum#2" } };
  const result = partitionAgainstBaseline("plum", [hit, other], baseline, false, "list.json");
  expect(result).toMatchObject({ known: [{ ...hit, detail: "entry Recorded; removed by plum#2." }], blocking: [other] });
});

const notes = [".plan", "ning"].join("");
// The expected findings are written whole: every field a rule answers is compared.
const packed = (file, label) => ({
  rule: "packlist.forbidden-file",
  file,
  detail: `published tarball contains ${label} ("${file}") — repo-internal files must never leak into the published package.`,
});
const published = (path, label) =>
  [path, "checkPacklist", [{ files: ["dist"] }, { files: [path] }, () => false], label ? [packed(path, label)] : []];
const privateName = (file, slug) => ({
  rule: "hygiene.private-repo-reference",
  file,
  detail: `references non-public org repo "${slug}" — a public extension repo must not name it.`,
});
const hostName = (file, pattern) => ({
  rule: "hygiene.internal-hostname-reference",
  file,
  detail: `matches internal-infra hostname pattern ${INTERNAL_HOSTNAME_PATTERNS[pattern]} — must not appear in a public repo.`,
});
const hygiene = (label, text, finding = null, file = "README.md") =>
  [label, "checkHygiene", [() => text, [file]], finding ? [{ ...finding, file }] : []];
const host = ["service", "internal", "cinatra", "ai"].join(".");
const panel = ["kon", "soleh"].join("");
const deploy = ["cool", "ify"].join("");
const connector = { name: "plum", cinatra: { kind: "connector" } };
const fsHit = { rule: "fs-ban.direct-filesystem-access", file: "a.js", detail: "read" };
const envHit = { rule: "env-ban.direct-process-env-access", file: "src:b.js", detail: "env" };
const advisory = { ...fsHit, severity: "advisory" };
const info = { ...envHit, severity: "info" };
const entry = { rule: "plum.entry", file: "a.js", item: "seed", detail: "entry" };
const otherItem = { ...entry, item: "leaf" };
const floor = {
  "plum:a.js:fs-ban.direct-filesystem-access": "plum#1",
  "pear:a.js:fs-ban.direct-filesystem-access": "pear#1",
  "plum:src:b.js:env-ban.direct-process-env-access": "plum#2",
};
const baseline = {
  plum: {
    "plum.entry::a.js::seed": "plum#3",
    "fs-ban.direct-filesystem-access::a.js": "plum#4",
    "plum.entry::gone.js::leaf": "plum#5",
  },
};
const mixed = [entry, advisory, otherItem, fsHit, info, envHit];

const curedNote = (file, key) => ({
  rule: "floor.connector-known-finding-cured",
  file,
  floorKey: key,
  detail: `cured here; the application's list drops the line "${key}" at its next pin (CONNECTOR_KNOWN_FINDINGS_FLOOR only shrinks).`,
});
const cured = [
  curedNote("a.js", "plum:a.js:fs-ban.direct-filesystem-access"),
  curedNote("src:b.js", "plum:src:b.js:env-ban.direct-process-env-access"),
];
const floored = (hit, key, issue) => ({ ...hit, floorKey: key, detail: `${hit.detail} Floored: ${issue}.` });
const recorded = (hit, issue) => ({ ...hit, detail: `${hit.detail} Recorded; removed by ${issue}.` });
const goneEntry = (file, key, issue) => ({
  rule: "baseline.recorded-finding-gone",
  file,
  detail: `the list list.json records "${key}" (${issue}) for this package, but the package no longer has that finding: remove the entry from the list (the list only shrinks).`,
});
const gone = goneEntry("gone.js", "plum.entry::gone.js::leaf", "plum#5");
const hard = [entry, otherItem, fsHit, envHit];

it.each([
  ...[
    ...[
      ".env", "x.env", ".env..", "a/.env.local", ".env.a/b", ".env./.env.", ".env.a\u2029/.env.b",
    ].map((path) => [path, "an env file"]),
    ["src/.git/config", "a .git path"],
    ["node_modules/x", "a vendored node_modules path"],
    ["coverage/index.html", "a coverage report"],
    ["src/__tests__/a", "a __tests__ directory"],
    ["src/.DS_Store", "a .DS_Store artifact"],
    ["debug.log", "a log file"],
    [`${notes}/notes`, "a .planning working file"],
    ...["test", "spec"].flatMap((kind) =>
      ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].map((ext) => [`a.${kind}.${ext}`, "a test file"])),
  ].map(([path, label]) => published(path, label)),
  ...[
    ".env.", "x.env.dev", ".env/a", ".env.\na", ".env.a\r", ".env.a\u2028b",
    "src/.github/config", "node_modules_old/x", "coverage-data/index.html",
    "a.test.js.map", "a.specx.ts", "src/__tests__old/a", "src/.DS_Store.old",
    "debug.log.1", `${notes}-old/notes`,
  ].map((path) => published(path)),
  ["no allowlist with ignore", "checkPacklist", [{}, { files: ["main.js"] }, () => true], []],
  ["no allowlist without ignore", "checkPacklist", [{}, { files: ["coverage/a.log", ".git/.env"] }, () => false], [
    packed("coverage/a.log", "a coverage report"),
    packed("coverage/a.log", "a log file"),
    packed(".git/.env", "an env file"),
    packed(".git/.env", "a .git path"),
    {
      rule: "packlist.no-files-allowlist",
      file: "package.json",
      severity: "advisory",
      detail: 'no package.json "files" allowlist and no .npmignore — npm falls back to its default ignore rules, which is how a regression class (repo-internal files leaking into the package) has happened before. Declare "files" explicitly.',
    },
  ]],
  ["failed dry run", "checkPacklist", [{}, { files: null, error: "pack failed" }, () => false],
    [{ rule: "packlist.pack-dry-run-failed", file: "package.json", detail: "`npm pack --dry-run` failed: pack failed" }]],

  ...PRIVATE_ORG_REPO_SLUGS.flatMap((slug, index) => {
    const [org, name] = slug.split("/");
    const found = privateName("README.md", slug);
    return [
      ["plain", slug, found],
      ["link", `[source](https://github.com/${slug}/tree/main)`, found],
      ["stars", `*${slug}*`, found],
      ["underscores (stated limit)", `_${slug}_`, null],
      ["double stars", `**${slug}**`, found],
      ["double underscores (stated limit)", `__${slug}__`, null],
      ["emphasized phrase (stated limit)", `_see ${slug}_`, null],
      ["emphasized git (stated limit)", `_${slug}.git_`, null, "README.MD"],
      ["leading underscore", `${org}/_${name}`, null],
      ["leading organization underscore", `_${slug}`, found],
      ["leading hyphen", `-${slug}`, found],
      ["encoded slash", `%2F${slug}`, found],
      ["json newline", `{"text":"\\n${slug}"}`, found, "data.json"],
      ["later reference", `other${slug} ${slug} ${slug}`, found],
      ["trailing underscore", `${slug}_`, null],
      ["underscore suffix", `${slug}_more`, null],
      ["hyphen suffix", `${slug}-more`, null],
      ["dot suffix", `${slug}.pages`, null],
      ["git", `${slug}.git`, found],
      ["git pages", `${slug}.git.pages`, found],
      ["longer organization", `other${slug}`, null],
      ["digits and hyphens before", `team-2-${slug}`, null],
      ["two hyphens before", `see--${slug}`, found],
      ["underscore before", `x_${slug}`, found],
      ["too long to be an owner name", `${"a".repeat(40)}${slug}`, found],
      ["string newline in code", `"\\n${slug}"`, found, "data.js"],
      ["string nul in code", `"prefix\\0${slug}"`, found, "data.js"],
      ["unicode escape in code", `"\\u0041${slug}"`, found, "data.js"],
      ["longer name behind an escape (stated limit)", `{"text":"\\nother-${slug}"}`, found, "data.json"],
      ["hyphenated organization", `other-${slug}`, null],
    ].map(([label, text, rule, file]) => hygiene(`slug ${index} ${label}`, text, rule, file));
  }),
  hygiene("internal domain", host, hostName("", 0)),
  hygiene("longer domain", host + "s", null),
  hygiene("panel", panel.toUpperCase(), hostName("", 1)),
  hygiene("panel near miss", panel.slice(0, -1), null),
  hygiene("deployment", deploy.toUpperCase(), hostName("", 2)),
  hygiene("deployment near miss", deploy.slice(0, -1), null),
  hygiene("first range", [10, 1, 2, 3].join("."), hostName("", 3)),
  hygiene("outside first range", [110, 1, 2, 3].join("."), null),
  hygiene("second range", [192, 168, 1, 2].join("."), hostName("", 4)),
  hygiene("outside second range", [192, 169, 1, 2].join("."), null),
  hygiene("four-part version", [10, 2, 3, 999].join("."), null),
  hygiene("first range over limit", [10, 256, 2, 3].join("."), null),
  hygiene("first range limit", [10, 255, 2, 3].join("."), hostName("", 3)),
  hygiene("second range over limit", [192, 168, 256, 2].join("."), null),
  hygiene("second range limit", [192, 168, 255, 2].join("."), hostName("", 4)),
  ["ordered findings across unreadable file", "checkHygiene", [(file) => {
    if (file === "missing") throw new Error("unreadable");
    return file === "a" ? [deploy, ...PRIVATE_ORG_REPO_SLUGS].reverse().join(" ") : host;
  }, ["a", "missing", "b"]], [
    ...PRIVATE_ORG_REPO_SLUGS.map((slug) => privateName("a", slug)),
    hostName("a", 2),
    hostName("b", 0),
  ]],

  ["connector mixed", "applyConnectorKnownFindingsFloor", [connector, mixed, floor],
    { findings: [entry, advisory, otherItem, info], floored: [floored(fsHit, "plum:a.js:fs-ban.direct-filesystem-access", "plum#1"), floored(envHit, "plum:src:b.js:env-ban.direct-process-env-access", "plum#2")], cured: [] }],
  ["other kind", "applyConnectorKnownFindingsFloor", [{ name: "plum", cinatra: { kind: "agent" } }, mixed, floor],
    { findings: mixed, floored: [], cured: [] }],
  ["only soft findings", "applyConnectorKnownFindingsFloor", [connector, [advisory, info], floor],
    { findings: [advisory, info], floored: [], cured }],
  ["cured", "applyConnectorKnownFindingsFloor", [connector, [], floor],
    { findings: [], floored: [], cured }],
  ["unlisted file", "applyConnectorKnownFindingsFloor", [connector, [{ ...fsHit, file: "b.js" }, envHit], floor],
    { findings: [{ ...fsHit, file: "b.js" }], floored: [floored(envHit, "plum:src:b.js:env-ban.direct-process-env-access", "plum#2")], cured: [cured[0]] }],
  ["ineligible rule", "applyConnectorKnownFindingsFloor", [connector, [entry], { "plum:a.js:plum.entry": "plum#6" }],
    { findings: [entry], floored: [], cured: [curedNote("a.js", "plum:a.js:plum.entry")] }],
  ["stale note", "staleKnownFinding", [{ file: envHit.file, floorKey: "plum:src:b.js:env-ban.direct-process-env-access" }],
    {
      rule: "floor.connector-known-finding-stale",
      file: "src:b.js",
      floorKey: "plum:src:b.js:env-ban.direct-process-env-access",
      detail: 'the floor line "plum:src:b.js:env-ban.direct-process-env-access" matches no finding in the materialized tree — remove it from CONNECTOR_KNOWN_FINDINGS_FLOOR (the floor only shrinks).',
    }],
  ["without item", "findingKey", [fsHit],
    "fs-ban.direct-filesystem-access::a.js"],
  ["with item", "findingKey", [entry],
    "plum.entry::a.js::seed"],
  ["empty item", "findingKey", [{ ...entry, item: "" }],
    "plum.entry::a.js::"],
  ["recorded, unrecorded and gone", "partitionAgainstBaseline", ["plum", mixed, baseline, false, "list.json"],
    { blocking: [otherItem, envHit, gone], known: [recorded(entry, "plum#3"), recorded(fsHit, "plum#4")], advisory: [advisory, info] }],
  ["strict", "partitionAgainstBaseline", ["plum", mixed, baseline, true, "list.json"],
    { blocking: hard, known: [], advisory: [advisory, info] }],
  ["all gone", "partitionAgainstBaseline", ["plum", [], baseline, false, "list.json"],
    { blocking: [goneEntry("a.js", "plum.entry::a.js::seed", "plum#3"), goneEntry("a.js", "fs-ban.direct-filesystem-access::a.js", "plum#4"), gone], known: [], advisory: [] }],
  ["unrecorded package", "partitionAgainstBaseline", ["pear", mixed, baseline, false, "list.json"],
    { blocking: hard, known: [], advisory: [advisory, info] }],
])("%s (%s)", async (_label, rule, args, expected) => {
  const moved = await rules();
  const actual = moved[rule](...args);
  expect(actual).toEqual(expected);
});
