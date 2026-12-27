import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readSharedRules } from "../../ci/extension-suite-gate.mjs";
import { INTERNAL_HOSTNAME_PATTERNS, PRIVATE_ORG_REPO_SLUGS, ruleNamesInCode } from "../../../packages/extensions/check/src/conformance-rules.mjs";

// Loaded inside the tests, so that the file also loads in a tree where the rules have not moved.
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

// Reference from 7bc915253:scripts/extensions/conformance-gate.mjs.
// Inject the old external inputs and wrap the fleet's inline stale finding.
const FORBIDDEN_PACK_PATTERNS = [
  { re: /(^|\/)\.env(\..+)?$|\.env$/, label: "an env file" },
  { re: /(^|\/)\.git(\/|$)/, label: "a .git path" },
  { re: /(^|\/)node_modules(\/|$)/, label: "a vendored node_modules path" },
  { re: /(^|\/)coverage(\/|$)/, label: "a coverage report" },
  { re: /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/, label: "a test file" },
  { re: /(^|\/)__tests__(\/|$)/, label: "a __tests__ directory" },
  { re: /(^|\/)\.DS_Store$/, label: "a .DS_Store artifact" },
  { re: /\.log$/, label: "a log file" },
  { re: /(^|\/)\.planning(\/|$)/, label: "a .planning working file" },
];

function checkPacklist(pkg, { files, error }, hasNpmIgnore) {
  const findings = [];
  // Shared, memoized (`resolvePacklist`) — the SAME list `checkDeclaredLogo`
  // proves the declared logo against, so the two can never disagree about what
  // ships. This is the sole reporter of a dry-run failure.
  if (files === null) {
    findings.push({
      rule: "packlist.pack-dry-run-failed",
      file: "package.json",
      detail: `\`npm pack --dry-run\` failed: ${error}`,
    });
    return findings;
  }
  for (const path of files) {
    for (const { re, label } of FORBIDDEN_PACK_PATTERNS) {
      if (re.test(path)) {
        findings.push({
          rule: "packlist.forbidden-file",
          file: path,
          detail: `published tarball contains ${label} ("${path}") — repo-internal files must never leak into the published package.`,
        });
      }
    }
  }
  if (!pkg.files && !hasNpmIgnore()) {
    findings.push({
      rule: "packlist.no-files-allowlist",
      file: "package.json",
      severity: "advisory",
      detail: 'no package.json "files" allowlist and no .npmignore — npm falls back to its default ignore rules, which is how a regression class (repo-internal files leaking into the package) has happened before. Declare "files" explicitly.',
    });
  }
  return findings;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const REPO_NAME_CHAR = "[A-Za-z0-9_-]";
const PRIVATE_REPO_NAME_MATCHERS = PRIVATE_ORG_REPO_SLUGS.map((slug) => ({
  slug,
  re: new RegExp(`${escapeRegExp(slug)}(?!${REPO_NAME_CHAR})(?!\\.(?!git(?!${REPO_NAME_CHAR}))${REPO_NAME_CHAR})`),
}));

function checkHygiene(readText, allRelFiles) {
  const findings = [];
  for (const rel of allRelFiles) {
    let text;
    try {
      text = readText(rel);
    } catch {
      continue;
    }
    for (const { slug, re } of PRIVATE_REPO_NAME_MATCHERS) {
      if (re.test(text)) {
        findings.push({
          rule: "hygiene.private-repo-reference",
          file: rel,
          detail: `references non-public org repo "${slug}" — a public extension repo must not name it.`,
        });
      }
    }
    for (const pattern of INTERNAL_HOSTNAME_PATTERNS) {
      if (pattern.test(text)) {
        findings.push({
          rule: "hygiene.internal-hostname-reference",
          file: rel,
          detail: `matches internal-infra hostname pattern ${pattern} — must not appear in a public repo.`,
        });
      }
    }
  }
  return findings;
}

const KNOWN_FINDINGS_FLOOR_RULES = new Set(["fs-ban.direct-filesystem-access", "env-ban.direct-process-env-access"]);

/**
 * Route a package's findings through the floor. Returns `{ findings, floored,
 * cured }`: `findings` are the ones the floor does not hold, `floored` the ones
 * it holds (each with its `floorKey`), `cured` one note per line of THIS
 * package that no finding matches. Lines of other packages are not read. A
 * package of any other kind than connector gets no floor.
 */
function applyConnectorKnownFindingsFloor(pkg, findings, CONNECTOR_KNOWN_FINDINGS_FLOOR) {
  const out = { findings: [], floored: [], cured: [] };
  if (pkg?.cinatra?.kind !== "connector") {
    out.findings = [...findings];
    return out;
  }
  const seenKeys = new Set();
  for (const f of findings) {
    const floorKey = `${pkg.name}:${f.file}:${f.rule}`;
    const hard = f.severity !== "advisory" && f.severity !== "info";
    if (hard && KNOWN_FINDINGS_FLOOR_RULES.has(f.rule) && Object.prototype.hasOwnProperty.call(CONNECTOR_KNOWN_FINDINGS_FLOOR, floorKey)) {
      seenKeys.add(floorKey);
      out.floored.push({ ...f, floorKey, detail: `${f.detail} Floored: ${CONNECTOR_KNOWN_FINDINGS_FLOOR[floorKey]}.` });
    } else {
      out.findings.push(f);
    }
  }
  const prefix = `${pkg.name}:`;
  for (const key of Object.keys(CONNECTOR_KNOWN_FINDINGS_FLOOR)) {
    if (!key.startsWith(prefix) || seenKeys.has(key)) continue;
    const rest = key.slice(prefix.length);
    const cut = rest.lastIndexOf(":");
    out.cured.push({
      rule: "floor.connector-known-finding-cured",
      file: rest.slice(0, cut),
      floorKey: key,
      detail: `cured here; the application's list drops the line "${key}" at its next pin (CONNECTOR_KNOWN_FINDINGS_FLOOR only shrinks).`,
    });
  }
  return out;
}

function staleKnownFinding(note) {
  const out = { stale: [] };
      out.stale.push({
        rule: "floor.connector-known-finding-stale",
        file: note.file,
        floorKey: note.floorKey,
        detail: `the floor line "${note.floorKey}" matches no finding in the materialized tree — remove it from CONNECTOR_KNOWN_FINDINGS_FLOOR (the floor only shrinks).`,
      });
  return out.stale[0];
}

function findingKey(f) {
  return f.item === undefined ? `${f.rule}::${f.file}` : `${f.rule}::${f.file}::${f.item}`;
}

function partitionAgainstBaseline(pkgName, findings, baseline, strict, BASELINE_REL) {
  const advisory = findings.filter((f) => f.severity === "advisory" || f.severity === "info");
  const hard = findings.filter((f) => !advisory.includes(f));
  const recorded = Object.prototype.hasOwnProperty.call(baseline, pkgName) ? baseline[pkgName] : {};
  const blocking = [];
  const known = [];
  const matched = new Set();
  for (const f of hard) {
    const key = findingKey(f);
    if (!strict && Object.prototype.hasOwnProperty.call(recorded, key)) {
      matched.add(key);
      known.push({ ...f, detail: `${f.detail} Recorded; removed by ${recorded[key]}.` });
    } else {
      blocking.push(f);
    }
  }
  if (!strict) {
    for (const key of Object.keys(recorded)) {
      if (matched.has(key)) continue;
      blocking.push({
        rule: "baseline.recorded-finding-gone",
        file: key.slice(key.indexOf("::") + 2).split("::")[0],
        detail: `the list ${BASELINE_REL} records "${key}" (${recorded[key]}) for this package, but the package no longer has that finding: remove the entry from the list (the list only shrinks).`,
      });
    }
  }
  return { blocking, known, advisory };
}

const reference = {
  checkPacklist, checkHygiene, applyConnectorKnownFindingsFloor,
  staleKnownFinding, findingKey, partitionAgainstBaseline,
};

const notes = [".plan", "ning"].join("");
const published = (path) => [path, "checkPacklist", [{ files: ["dist"] }, { files: [path] }, () => false]];
const hygiene = (label, text) => [label, "checkHygiene", [() => text, ["README.md"]]];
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

it.each([
  ...[
    ".env", "x.env", ".env.", ".env..", "x.env.dev", "a/.env.local", ".env/a",
    ".env.a/b", ".env./.env.", ".env.\na", ".env.a\r", ".env.a\u2028b", ".env.a\u2029/.env.b",
    "src/.git/config", "src/.github/config",
    "node_modules/x", "node_modules_old/x",
    "coverage/index.html", "coverage-data/index.html",
    "a.test.js.map", "a.specx.ts",
    "src/__tests__/a", "src/__tests__old/a",
    "src/.DS_Store", "src/.DS_Store.old",
    "debug.log", "debug.log.1",
    `${notes}/notes`, `${notes}-old/notes`,
    ...["test", "spec"].flatMap((kind) =>
      ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"].map((ext) => `a.${kind}.${ext}`)),
  ].map(published),
  ["only the mts test", "checkPacklist", [{ files: ["dist"] }, { files: ["dist/a.mts", "dist/a.test.mts"] }, () => false]],
  ["only the cts spec", "checkPacklist", [{ files: ["dist"] }, { files: ["dist/a.cts", "dist/a.spec.cts"] }, () => false]],
  ["no allowlist with ignore", "checkPacklist", [{}, { files: ["main.js"] }, () => true]],
  ["no allowlist without ignore", "checkPacklist", [{}, { files: ["coverage/a.log", ".git/.env"] }, () => false]],
  ["failed dry run", "checkPacklist", [{}, { files: null, error: "pack failed" }, () => false]],

  ...PRIVATE_ORG_REPO_SLUGS.flatMap((slug, index) => {
    const [org, name] = slug.split("/");
    return [
      ["plain", slug],
      ["link", `[source](https://github.com/${slug}/tree/main)`],
      ["stars", `*${slug}*`],
      ["underscores", `_${slug}_`],
      ["double stars", `**${slug}**`],
      ["double underscores", `__${slug}__`],
      ["leading underscore", `${org}/_${name}`],
      ["leading organization underscore", `_${slug}`],
      ["trailing underscore", `${slug}_`],
      ["underscore suffix", `${slug}_more`],
      ["hyphen suffix", `${slug}-more`],
      ["dot suffix", `${slug}.pages`],
      ["git", `${slug}.git`],
      ["git pages", `${slug}.git.pages`],
      ["longer organization", `other${slug}`],
    ].map(([label, text]) => hygiene(`slug ${index} ${label}`, text));
  }),
  hygiene("internal domain", host),
  hygiene("longer domain", host + "s"),
  hygiene("panel", panel.toUpperCase()),
  hygiene("panel near miss", panel.slice(0, -1)),
  hygiene("deployment", deploy.toUpperCase()),
  hygiene("deployment near miss", deploy.slice(0, -1)),
  ["ordered findings across unreadable file", "checkHygiene", [(file) => {
    if (file === "missing") throw new Error("unreadable");
    return file === "a" ? [deploy, ...PRIVATE_ORG_REPO_SLUGS].reverse().join(" ") : host;
  }, ["a", "missing", "b"]]],

  ["connector mixed", "applyConnectorKnownFindingsFloor", [connector, mixed, floor]],
  ["other kind", "applyConnectorKnownFindingsFloor", [{ name: "plum", cinatra: { kind: "agent" } }, mixed, floor]],
  ["only soft findings", "applyConnectorKnownFindingsFloor", [connector, [advisory, info], floor]],
  ["cured", "applyConnectorKnownFindingsFloor", [connector, [], floor]],
  ["unlisted file", "applyConnectorKnownFindingsFloor", [connector, [{ ...fsHit, file: "b.js" }, envHit], floor]],
  ["ineligible rule", "applyConnectorKnownFindingsFloor", [connector, [entry], { "plum:a.js:plum.entry": "plum#6" }]],
  ["stale note", "staleKnownFinding", [{ file: envHit.file, floorKey: "plum:src:b.js:env-ban.direct-process-env-access" }]],
  ["without item", "findingKey", [fsHit]],
  ["with item", "findingKey", [entry]],
  ["empty item", "findingKey", [{ ...entry, item: "" }]],
  ["recorded, unrecorded and gone", "partitionAgainstBaseline", ["plum", mixed, baseline, false, "list.json"]],
  ["strict", "partitionAgainstBaseline", ["plum", mixed, baseline, true, "list.json"]],
  ["all gone", "partitionAgainstBaseline", ["plum", [], baseline, false, "list.json"]],
  ["unrecorded package", "partitionAgainstBaseline", ["pear", mixed, baseline, false, "list.json"]],
])("%s (%s)", async (_label, rule, args) => {
  const moved = await rules();
  const expected = reference[rule](...args);
  expect(moved[rule](...args)).toEqual(expected);
});

// Each private range: its first and last address, one inside, and the neighbours just outside.
it.each([
  ["10.0.0.0", true],
  ["10.20.30.40", true],
  ["10.255.255.255", true],
  ["9.255.255.255", false],
  ["11.0.0.0", false],
  ["100.64.0.0", true],
  ["100.100.1.2", true],
  ["100.127.255.255", true],
  ["100.63.255.255", false],
  ["100.128.0.0", false],
  ["172.16.0.0", true],
  ["172.20.1.2", true],
  ["172.31.255.255", true],
  ["172.15.255.255", false],
  ["172.32.0.0", false],
  ["192.168.0.0", true],
  ["192.168.1.2", true],
  ["192.168.255.255", true],
  ["192.167.255.255", false],
  ["192.169.0.0", false],
])("reads %s as a private address: %s", async (address, found) => {
  const { checkHygiene } = await rules();
  expect(checkHygiene(() => `host ${address}.`, ["README.md"])).toHaveLength(found ? 1 : 0);
});

it.each([
  ["a part over 255", [10, 256, 2, 3].join(".")],
  ["a four-part version number", [10, 2, 3, 999].join(".")],
  ["a five-part number", [1, 10, 1, 2, 3].join(".")],
  ["a number that only ends like one", [110, 1, 2, 3].join(".")],
  ["a loopback address (stated limit)", [127, 0, 0, 1].join(".")],
  ["a link-local address (stated limit)", [169, 254, 169, 254].join(".")],
])("reports no private address for %s", async (_label, text) => {
  const { checkHygiene } = await rules();
  expect(checkHygiene(() => text, ["README.md"])).toEqual([]);
});
