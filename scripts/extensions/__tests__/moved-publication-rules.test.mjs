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

// red-first-pin: the gate script defines no rule of its own
// Its rules come from the check package. This reads the name of a rule in a `rule` property and in
// a frozen `…_RULES` map, as the suite gate does. A name handed straight to a function is not read.
it("the gate script defines no rule of its own", () => {
  const read = (text) => [...ruleNamesInCode("conformance-gate.mjs", text)];
  const gate = readFileSync(new URL("../conformance-gate.mjs", import.meta.url), "utf8");
  expect(read(gate)).toEqual([]);
  expect(read(`${gate}\nconst OWN_RULES = Object.freeze({ one: "own.in-a-map" });\nfindings.push({ rule: "own.in-a-finding" });\n`)).toEqual(["own.in-a-map", "own.in-a-finding"]);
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

it("reports an address of each private range, and none right outside it (cinatra#8725)", async () => {
  const { checkHygiene } = await rules();
  const refuses = (...parts) => checkHygiene(() => `see http://${parts.join(".")}:8080/`, ["README.md"]).map((f) => f.rule);
  /** The second parts from 0 to 255 for which an address that starts with `first` is refused. */
  const range = (first) => Array.from({ length: 256 }, (_, n) => n).filter((n) => refuses(first, n, 0, 1).length > 0);
  const between = (from, to) => Array.from({ length: to - from + 1 }, (_, n) => from + n);
  expect(range(172)).toEqual(between(16, 31));
  expect(range(100)).toEqual(between(64, 127));
  expect(range(10)).toEqual(between(0, 255));
  expect(range(192)).toEqual([168]);
  expect(refuses(172, 31, 255, 255)).toEqual(["hygiene.internal-hostname-reference"]);
  for (const other of [9, 11, 99, 101, 171, 173, 191, 193, 1172, 1100]) expect(range(other), other).toEqual([]);
});

it("reads an address between the signs of a text, and not as a part of a word or a number (cinatra#8725)", async () => {
  const { checkHygiene } = await rules();
  const refused = (text) => checkHygiene(() => text, ["README.md"]).map((f) => f.rule);
  const names = [[10, 0, 0, 1], [172, 16, 0, 1], [192, 168, 0, 1], [100, 64, 0, 1], [10, 255, 255, 255], [172, 31, 255, 255], [192, 168, 255, 255], [100, 127, 255, 255], [10, 20, 30, 40], [172, 20, 30, 40], [192, 168, 30, 40], [100, 100, 30, 40]].map((parts) => parts.join("."));
  for (const name of names) {
    for (const text of [name, `_${name}_`, `__${name}__`, `*${name}*`, `(${name})`, `It is ${name}.`, `"Hosts:\\n${name}\\n"`, `\\r${name}`, `\\t${name}`, `\\u003c${name}\\u003E`, `\\u003C${name}`, `?next=http%3A%2F%2F${name}%2F`, `%20${name}`, `%3a${name}`, `me@${name}:80/a`]) {
      expect(refused(text), text).toEqual(["hygiene.internal-hostname-reference"]);
    }
    for (const text of [`v${name}`, `V${name}`, `5${name}`, `version${name}`, `p${name}`, `15${name}`, `ab${name}`, `u003c${name}`, `\\d${name}`, `${name}a`, `${name}x`, `${name}X`, `${name}234`]) expect(refused(text), text).toEqual([]);
  }
});

it("takes four numbers with a part over 255 for a version number, not an address (cinatra#8725)", async () => {
  const { checkHygiene } = await rules();
  const refused = (parts) => checkHygiene(() => `version ${parts.join(".")} of it`, ["README.md"]).length > 0;
  const numbers = Array.from({ length: 1000 }, (_, n) => n);
  for (const start of [[10], [172, 16], [192, 168], [100, 64]]) {
    for (let at = start.length; at < 4; at += 1) {
      const address = (n) => [...start, 1, 1, 1].slice(0, 4).map((part, index) => (index === at ? n : part));
      expect(numbers.filter((n) => refused(address(n))), `${start} part ${at}`).toEqual(numbers.slice(0, 256));
    }
  }
  for (const parts of [[10, "001", "099", "007"], [192, 168, "010", "000"]]) expect(refused(parts), parts.join(".")).toBe(true);
});

it("takes four numbers inside a longer dotted number for no address (cinatra#8725)", async () => {
  const { checkHygiene } = await rules();
  const refused = (text) => checkHygiene(() => text, ["README.md"]).map((f) => f.rule);
  for (const name of [[10, 0, 0, 1], [172, 16, 0, 1], [192, 168, 0, 1], [100, 64, 0, 1]].map((parts) => parts.join("."))) {
    // A dot and a digit before or after: a version of five parts, an object identifier.
    for (const text of [`1.${name}`, `version 2.${name}`, `1.3.6.1.4.1.${name}`, `${name}.1`, `${name}.0.0`, `oid ${name}.5.`, `\\n1.${name}`, `%2F${name}.7`]) {
      expect(refused(text), text).toEqual([]);
    }
    // A dot with no digit beside it ends the address.
    for (const text of [`${name}.`, `.${name}`, `...${name}...`, `${name}.example.com`, `host.${name}`, `${name}..${name}`, `step 3. ${name}`, `${name}. 5 more`]) {
      expect(refused(text), text).toEqual(["hygiene.internal-hostname-reference"]);
    }
  }
});

it("takes a private name behind a longer owner name for another repository (cinatra#8725)", async () => {
  const { checkHygiene } = await rules();
  const refused = (text) => checkHygiene(() => text, ["README.md"]).map((f) => f.rule);
  for (const slug of PRIVATE_ORG_REPO_SLUGS) {
    const longer = [`x${slug}`, `X${slug}`, `9${slug}`, `x-${slug}`, `9-${slug}`, `other-${slug}`, `https://github.com/my-${slug}/issues`,
      `@other-${slug}`, `\\nother-${slug}`, `%2Fother-${slug}`, `\\u003cx${slug}`];
    for (const text of longer) expect(refused(text), text).toEqual([]);
    const own = [slug, `https://github.com/${slug}`, `git@github.com:${slug}.git`, `@${slug}`, `"${slug}"`, `(${slug})`, `repo: ${slug}`,
      `_${slug}`, `.${slug}`, `-${slug}`, `- ${slug}`, `--${slug}`, `x_${slug}`, `x--${slug}`,
      ...["\\b", "\\f", "\\n", "\\r", "\\t", "\\v", "\\0", "\\x2F", "\\x0a", "\\u002F", "\\u003C", "\\u003c", "%2F", "%2f", "%20"].flatMap((escape) => [`${escape}${slug}`, `${escape}-${slug}`])];
    for (const text of own) expect(refused(text), text).toEqual(["hygiene.private-repo-reference"]);
  }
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
  // `mts` and `cts` are added to the reference (cinatra#7330): the rule reads every code file ending.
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
    ].map(([label, text]) => hygiene(`slug ${index} ${label}`, text));
  }),
  hygiene("internal domain", host),
  hygiene("longer domain", host + "s"),
  hygiene("panel", panel.toUpperCase()),
  hygiene("panel near miss", panel.slice(0, -1)),
  hygiene("deployment", deploy.toUpperCase()),
  hygiene("deployment near miss", deploy.slice(0, -1)),
  hygiene("first range", [10, 1, 2, 3].join(".")),
  hygiene("outside first range", [110, 1, 2, 3].join(".")),
  hygiene("second range", [192, 168, 1, 2].join(".")),
  hygiene("outside second range", [192, 169, 1, 2].join(".")),
  hygiene("four-part version", [10, 2, 3, 999].join(".")),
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
