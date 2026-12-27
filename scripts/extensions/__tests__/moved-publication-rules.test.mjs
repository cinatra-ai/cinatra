import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { PRIVATE_ORG_REPO_SLUGS, ruleNamesInCode } from "../../../packages/extensions/check/src/conformance-rules.mjs";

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
const published = (path, expected) => [path, "checkPacklist", [{ files: ["dist"] }, { files: [path] }, () => false], expected];
const hygiene = (label, text, rule, file = "README.md") =>
  [label, "checkHygiene", [() => text, [file]], rule ? [{ rule, file }] : []];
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

const forbidden = "packlist.forbidden-file";
const privateRepo = "hygiene.private-repo-reference";
const internalHost = "hygiene.internal-hostname-reference";
const cured = [
  { rule: "floor.connector-known-finding-cured", file: "a.js" },
  { rule: "floor.connector-known-finding-cured", file: "src:b.js" },
];
const gone = { rule: "baseline.recorded-finding-gone", file: "gone.js" };
const hard = [entry, otherItem, fsHit, envHit];

it.each([
  ...[
    ".env", "x.env", ".env..", "a/.env.local", ".env.a/b", ".env./.env.", ".env.a\u2029/.env.b",
    "src/.git/config", "node_modules/x", "coverage/index.html", "src/__tests__/a",
    "src/.DS_Store", "debug.log", `${notes}/notes`,
    ...["test", "spec"].flatMap((kind) =>
      ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].map((ext) => `a.${kind}.${ext}`)),
  ].map((path) => published(path, [{ rule: forbidden, file: path }])),
  ...[
    ".env.", "x.env.dev", ".env/a", ".env.\na", ".env.a\r", ".env.a\u2028b",
    "src/.github/config", "node_modules_old/x", "coverage-data/index.html",
    "a.test.js.map", "a.specx.ts", "src/__tests__old/a", "src/.DS_Store.old",
    "debug.log.1", `${notes}-old/notes`,
  ].map((path) => published(path, [])),
  ["no allowlist with ignore", "checkPacklist", [{}, { files: ["main.js"] }, () => true], []],
  ["no allowlist without ignore", "checkPacklist", [{}, { files: ["coverage/a.log", ".git/.env"] }, () => false], [
    { rule: forbidden, file: "coverage/a.log" },
    { rule: forbidden, file: "coverage/a.log" },
    { rule: forbidden, file: ".git/.env" },
    { rule: forbidden, file: ".git/.env" },
    { rule: "packlist.no-files-allowlist", file: "package.json", severity: "advisory" },
  ]],
  ["failed dry run", "checkPacklist", [{}, { files: null, error: "pack failed" }, () => false],
    [{ rule: "packlist.pack-dry-run-failed", file: "package.json" }]],

  ...PRIVATE_ORG_REPO_SLUGS.flatMap((slug, index) => {
    const [org, name] = slug.split("/");
    return [
      ["plain", slug, privateRepo],
      ["link", `[source](https://github.com/${slug}/tree/main)`, privateRepo],
      ["stars", `*${slug}*`, privateRepo],
      ["underscores", `_${slug}_`, privateRepo],
      ["double stars", `**${slug}**`, privateRepo],
      ["double underscores", `__${slug}__`, privateRepo],
      ["emphasized phrase", `_see ${slug}_`, privateRepo],
      ["emphasized git", `_${slug}.git_`, privateRepo, "README.MD"],
      ["previous block", `_see\n \n${slug}_`, null],
      ["escaped opener", `\\_${slug}_`, null],
      ["json underscores", `_${slug}_`, null, "data.json"],
      ["leading underscore", `${org}/_${name}`, null],
      ["leading organization underscore", `_${slug}`, privateRepo],
      ["leading hyphen", `-${slug}`, privateRepo],
      ["encoded slash", `%2F${slug}`, privateRepo],
      ["json newline", `{"text":"\\n${slug}"}`, privateRepo, "data.json"],
      ["later reference", `other${slug} ${slug} ${slug}`, privateRepo],
      ["trailing underscore", `${slug}_`, null],
      ["underscore suffix", `${slug}_more`, null],
      ["underscore suffix after opener", `_see ${slug}_more`, null],
      ["hyphen suffix", `${slug}-more`, null],
      ["dot suffix", `${slug}.pages`, null],
      ["git", `${slug}.git`, privateRepo],
      ["git pages", `${slug}.git.pages`, privateRepo],
      ["longer organization", `other${slug}`, null],
      ["hyphenated organization", `other-${slug}`, null],
    ].map(([label, text, rule, file]) => hygiene(`slug ${index} ${label}`, text, rule, file));
  }),
  hygiene("internal domain", host, internalHost),
  hygiene("longer domain", host + "s", null),
  hygiene("panel", panel.toUpperCase(), internalHost),
  hygiene("panel near miss", panel.slice(0, -1), null),
  hygiene("deployment", deploy.toUpperCase(), internalHost),
  hygiene("deployment near miss", deploy.slice(0, -1), null),
  hygiene("first range", [10, 1, 2, 3].join("."), internalHost),
  hygiene("outside first range", [110, 1, 2, 3].join("."), null),
  hygiene("second range", [192, 168, 1, 2].join("."), internalHost),
  hygiene("outside second range", [192, 169, 1, 2].join("."), null),
  hygiene("four-part version", [10, 2, 3, 999].join("."), null),
  hygiene("first range over limit", [10, 256, 2, 3].join("."), null),
  hygiene("first range limit", [10, 255, 2, 3].join("."), internalHost),
  hygiene("second range over limit", [192, 168, 256, 2].join("."), null),
  hygiene("second range limit", [192, 168, 255, 2].join("."), internalHost),
  ["ordered findings across unreadable file", "checkHygiene", [(file) => {
    if (file === "missing") throw new Error("unreadable");
    return file === "a" ? [deploy, ...PRIVATE_ORG_REPO_SLUGS].reverse().join(" ") : host;
  }, ["a", "missing", "b"]], [
    ...PRIVATE_ORG_REPO_SLUGS.map(() => ({ rule: privateRepo, file: "a" })),
    { rule: internalHost, file: "a" },
    { rule: internalHost, file: "b" },
  ]],

  ["connector mixed", "applyConnectorKnownFindingsFloor", [connector, mixed, floor],
    { findings: [entry, advisory, otherItem, info], floored: [fsHit, envHit].map(({ rule, file }) => ({ rule, file })), cured: [] }],
  ["other kind", "applyConnectorKnownFindingsFloor", [{ name: "plum", cinatra: { kind: "agent" } }, mixed, floor],
    { findings: mixed, floored: [], cured: [] }],
  ["only soft findings", "applyConnectorKnownFindingsFloor", [connector, [advisory, info], floor],
    { findings: [advisory, info], floored: [], cured }],
  ["cured", "applyConnectorKnownFindingsFloor", [connector, [], floor],
    { findings: [], floored: [], cured }],
  ["unlisted file", "applyConnectorKnownFindingsFloor", [connector, [{ ...fsHit, file: "b.js" }, envHit], floor],
    { findings: [{ ...fsHit, file: "b.js" }], floored: [{ rule: envHit.rule, file: envHit.file }], cured: [cured[0]] }],
  ["ineligible rule", "applyConnectorKnownFindingsFloor", [connector, [entry], { "plum:a.js:plum.entry": "plum#6" }],
    { findings: [entry], floored: [], cured: [cured[0]] }],
  ["stale note", "staleKnownFinding", [{ file: envHit.file, floorKey: "plum:src:b.js:env-ban.direct-process-env-access" }],
    { rule: "floor.connector-known-finding-stale", file: "src:b.js" }],
  ["without item", "findingKey", [fsHit],
    "fs-ban.direct-filesystem-access::a.js"],
  ["with item", "findingKey", [entry],
    "plum.entry::a.js::seed"],
  ["empty item", "findingKey", [{ ...entry, item: "" }],
    "plum.entry::a.js::"],
  ["recorded, unrecorded and gone", "partitionAgainstBaseline", ["plum", mixed, baseline, false, "list.json"],
    { blocking: [otherItem, envHit, gone], known: [entry, fsHit].map(({ rule, file }) => ({ rule, file })), advisory: [advisory, info] }],
  ["strict", "partitionAgainstBaseline", ["plum", mixed, baseline, true, "list.json"],
    { blocking: hard, known: [], advisory: [advisory, info] }],
  ["all gone", "partitionAgainstBaseline", ["plum", [], baseline, false, "list.json"],
    { blocking: [{ ...gone, file: "a.js" }, { ...gone, file: "a.js" }, gone], known: [], advisory: [] }],
  ["unrecorded package", "partitionAgainstBaseline", ["pear", mixed, baseline, false, "list.json"],
    { blocking: hard, known: [], advisory: [advisory, info] }],
])("%s (%s)", async (_label, rule, args, expected) => {
  const moved = await rules();
  const actual = moved[rule](...args);
  if (typeof expected === "string") expect(actual).toEqual(expected);
  else expect(actual).toMatchObject(expected);
});
