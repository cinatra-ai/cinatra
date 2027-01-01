// THE FLOOR GATE (cinatra#2931 W4, plan `PLAN: Agents Lifecycle (B)` §5) — unit tests.
// With node:test, to match the gate (a .mjs gate cannot import .ts files).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import {
  InfraError,
  CANONICAL_SOURCES,
  readMimeAllowlist,
  readDashboardMime,
  readGeneratedRendererEntries,
  boundRepresentationProviders,
  typeNamespace,
  declaredFormMimes,
  discoverArtifactPacks,
  discoverArtifactPackNames,
  reachableWinners,
  expectedArtifactPackNames,
  missingArtifactPacks,
  inventoryTypes,
  classifyDeclaredTypes,
  diffAgainstBaseline,
  baselineGrowth,
  readBaseBaseline,
} from "../artifact-review-floor-gate.mjs";
// Read through the namespace so a helper this file pins but the gate does not
// export yet fails only its own tests, never the whole file at import time.
import * as floorGate from "../artifact-review-floor-gate.mjs";
import { isExactMimePattern, representationMatchSpecificity } from "../../../packages/objects/src/representation-match.mjs";

const GATE = fileURLToPath(new URL("../artifact-review-floor-gate.mjs", import.meta.url));
/** The transport classes the preview route serves, for the made-up trees below. */
const CLASSES = new Set(["text", "image", "application", "audio", "video"]);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CAPS_FILE = "src/lib/artifacts/preview-transport-class-caps-mb.json";
const BASELINE_REL = "scripts/audit/artifact-review-floor.baseline.json";

const src = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

function runGate(args) {
  try {
    const stdout = execFileSync(process.execPath, [GATE, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.status, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

/** A throwaway extensions tree: `<root>/cinatra-ai/<dir>/package.json`. */
function fixtureTree(packs) {
  const root = mkdtempSync(join(tmpdir(), "floor-gate-"));
  for (const p of packs) {
    const dir = join(root, "cinatra-ai", p.dir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: p.name, cinatra: { kind: "artifact", artifact: p.artifact } }, null, 2),
    );
  }
  return root;
}

// ---------------------------------------------------------------------------
// Rule derivation — read from the canonical source's CURRENT text, FAIL CLOSED.
// ---------------------------------------------------------------------------

test("the MIME allowlist is read from the host's live safe-transport set", () => {
  const allow = readMimeAllowlist(src(CANONICAL_SOURCES.mimeAllowlist), src(CAPS_FILE));
  assert.ok(allow.has("text/markdown"));
  // Named by their own packages, so no longer on the host list (cinatra#4847).
  assert.ok(!allow.has("application/pdf"));
  assert.ok(!allow.has("image/png"));
  // The two forms the floor gate's own baseline turns on, and the wildcard
  // over-reach a raw pattern would allow: neither is a safe-transport form.
  assert.ok(!allow.has("text/html"));
  assert.ok(!allow.has("image/bmp"));
  assert.ok(!allow.has("application/vnd.cinatra.dashboard+json"));
});

test("the allowlist reader REFUSES a set literal it cannot fully account for", () => {
  const doctored =
    'const PREVIEW_INLINE_MIME_ALLOWLIST: ReadonlySet<string> = new Set([\n  "text/plain",\n  ...EXTRA_MIMES,\n]);';
  assert.throws(() => readMimeAllowlist(doctored, src(CAPS_FILE)), InfraError);
});

const LIVE_LIST = ["application/json", "text/csv", "text/markdown", "text/plain", "text/x-markdown"];

test("the live host list names these 5 forms, and the filter drops none of them", () => {
  const live = src(CANONICAL_SOURCES.mimeAllowlist);
  // The list as written first: a listed form that is not served must show here.
  assert.deepEqual([...floorGate.readListedForms(live)].sort(), LIVE_LIST);
  assert.deepEqual([...readMimeAllowlist(live, src(CAPS_FILE))].sort(), LIVE_LIST);
});

const NAMED = "const PREVIEW_INLINE_MIME_ALLOWLIST";
/** A made-up source with the host list declared as `declaration` between other statements. */
const withList = (declaration) =>
  `export type Preview = { mime: string };\n\n${declaration}\n\nexport const isListed = (mime: string) => PREVIEW_INLINE_MIME_ALLOWLIST.has(mime);\n`;
const TYPED = `${NAMED}: ReadonlySet<string>`;
const FORMS = LIVE_LIST.map((form) => JSON.stringify(form)).join(", ");

for (const [layout, declaration] of [
  ["on one line", `${TYPED} = new Set([${FORMS}]);`],
  ["with one form a line and a trailing comma", `${TYPED} = new Set([\n  ${FORMS.replaceAll(", ", ",\n  ")},\n]);`],
  ["with a type argument", `${TYPED} = new Set<string>([${FORMS}]);`],
  ["with a type argument and no type of its own", `${NAMED} = new Set<string>([${FORMS}]);`],
  ["with a line break after the equals sign", `${TYPED} =\n  new Set([${FORMS}]);`],
  ["with a line break before the equals sign", `${TYPED}\n  = new Set([${FORMS}]);`],
  ["with white space around Set", `${TYPED} = new  Set  ([${FORMS}]);`],
  ["with a line break between the bracket pairs", `${TYPED} = new Set(\n  [\n    ${FORMS}\n  ]\n);`],
  ["with single quotes", `${TYPED} = new Set([${FORMS.replaceAll('"', "'")}]);`],
  ["with comments in it", `${TYPED} = new Set(/* forms */ [ // "text/html"\n  ${FORMS} /* "image/png" */]);`],
]) {
  test(`the host list reads the same ${layout}`, () => {
    assert.deepEqual(floorGate.readListedForms(withList(declaration)), LIVE_LIST);
    assert.deepEqual([...readMimeAllowlist(withList(declaration), src(CAPS_FILE))], LIVE_LIST);
  });
}

for (const empty of ["new Set([])", "new Set<string>([\n])", "new Set<string>()"]) {
  test(`an empty host list names no form: ${JSON.stringify(empty)}`, () => {
    assert.deepEqual(floorGate.readListedForms(withList(`${TYPED} = ${empty};`)), []);
    assert.equal(readMimeAllowlist(withList(`${TYPED} = ${empty};`), src(CAPS_FILE)).size, 0);
  });
}

test("a host list that is not written out, or is not there, is REFUSED", () => {
  for (const value of ["new Set(FORMS)", "new Set([...FORMS])", 'new Set(["text/plain", OTHER])', 'new Set(["text/plain"].concat(FORMS))', 'new Set(["text/plain"].concat(["text/csv"]))', 'new Set(Object.values(["text/plain"]))', 'new Set([String("text/plain")])', 'new Map(["text/plain"])', '["text/plain"]']) {
    assert.throws(() => floorGate.readListedForms(withList(`${TYPED} = ${value};`)), InfraError, value);
  }
  assert.throws(() => floorGate.readListedForms(withList("")), InfraError);
});

test("the host list reads the same with parentheses around Set", () => {
  for (const value of [`new (Set)([${FORMS}])`, `new (Set<string>)([${FORMS}])`]) {
    assert.deepEqual(floorGate.readListedForms(withList(`${TYPED} = ${value};`)), LIVE_LIST, value);
  }
});

/** What may stand around a value of the given type without changing it: a freeze, and what TypeScript leaves out when the code runs. */
const WRAPPED = {
  "Object.freeze": (value) => `Object.freeze(${value})`,
  "parentheses": (value) => `(${value})`,
  "an exclamation mark": (value) => `${value}!`,
  "as": (value, type) => `${value} as ${type}`,
  "as const": (value) => `${value} as const`,
  "satisfies": (value, type) => `${value} satisfies ${type}`,
  "a type in angle brackets": (value, type) => `<${type}>${value}`,
  "a freeze around a type": (value, type) => `Object.freeze(${value} as ${type})`,
  "a type around a freeze": (value, type) => `(Object.freeze(${value}) satisfies ${type})!`,
};
const [FIRST, ...OTHERS] = FORMS.split(", ");
const PLACES = {
  "the set": (wrap) => wrap(`new Set([${FORMS}])`, "Set<string>"),
  "the array": (wrap) => `new Set(${wrap(`[${FORMS}]`, "string[]")})`,
  "one string": (wrap) => `new Set([${[wrap(FIRST, "string"), ...OTHERS].join(", ")}])`,
  "every string": (wrap) => `new Set([${[FIRST, ...OTHERS].map((form) => wrap(form, "string")).join(", ")}])`,
};
for (const [place, valueWith] of Object.entries(PLACES)) {
  for (const [around, wrap] of Object.entries(WRAPPED)) {
    // TypeScript takes `as const` on a literal only.
    if (place === "the set" && around === "as const") continue;
    test(`the host list reads the same with ${around} around ${place}`, () => {
      const declaration = `${TYPED} = ${valueWith(wrap)};`;
      assert.deepEqual(floorGate.readListedForms(withList(declaration)), LIVE_LIST, declaration);
    });
  }
}

for (const [around, wrap] of Object.entries(WRAPPED)) {
  test(`an entry of the build map reads the same with ${around} around each of its strings`, () => {
    const string = (value) => wrap(JSON.stringify(value), "string");
    const map = `export const GENERATED_ARTIFACT_RENDERERS = { "@acme/report-artifact::preview": { resolution: ${string("required")}, packageName: ${string("@acme/report-artifact")}, slot: ${string("preview")}, representations: [${string("application/x-report")}] } };`;
    assert.deepEqual(readGeneratedRendererEntries(map), [
      { key: "@acme/report-artifact::preview", resolution: "required", packageName: "@acme/report-artifact", slot: "preview", representations: ["application/x-report"] },
    ]);
  });
}

test("a listed form without a byte cap, or able to run script, is not counted as served (cinatra#4847)", () => {
  const wider = withList(`${TYPED} = new Set(["font/woff2", "text/html", ${FORMS}]);`);
  assert.deepEqual(floorGate.readListedForms(wider), ["font/woff2", "text/html", ...LIVE_LIST]);
  assert.deepEqual([...readMimeAllowlist(wider, src(CAPS_FILE))], LIVE_LIST);
  // Without the text cap no text form is served any more.
  const { text, ...noText } = JSON.parse(src(CAPS_FILE));
  assert.equal(text, 10);
  const served = readMimeAllowlist(wider, JSON.stringify(noText));
  assert.deepEqual([...served], LIVE_LIST.filter((form) => !form.startsWith("text/")));
});

test("the audits load the byte caps the app loads: any spelling of a positive number, else FAIL CLOSED", () => {
  assert.equal(CANONICAL_SOURCES.previewCaps, CAPS_FILE);
  const { importedFiles } = ts.preProcessFile(src(CANONICAL_SOURCES.mimeAllowlist));
  const pathOf = (name) => (name.startsWith("@/") ? `src/${name.slice(2)}` : join(dirname(CANONICAL_SOURCES.mimeAllowlist), name));
  assert.ok(importedFiles.some(({ fileName }) => pathOf(fileName) === CAPS_FILE));
  assert.deepEqual([...floorGate.readTransportClasses('{"text":1e1,"image":2.5}')], ["text", "image"]);
  for (const caps of ['{"text":0}', '{"text":-1}', '{"text":"10"}', '{"text":null}', "{}", "[10]", "null", "", undefined]) {
    assert.throws(() => floorGate.readTransportClasses(caps), InfraError, String(caps));
  }
});

test("isScriptCapableForm mirrors its canonical TS implementation", () => {
  // The set by the values it holds, and the rule by its tokens without types: layout, comments and quotes do not count.
  const read = (rel) => {
    const file = ts.createSourceFile(rel, src(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const part = (name) => {
      const statement = file.statements.find((node) => (node.name ?? node.declarationList?.declarations[0].name)?.text === name);
      assert.ok(statement, `${name} not found in ${rel}`);
      return ts.transpileModule(statement.getText(file).replace(/^export\s+/, ""), { compilerOptions: { target: ts.ScriptTarget.ESNext, alwaysStrict: false, removeComments: true } }).outputText;
    };
    const rule = part("isScriptCapableForm");
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, rule);
    const tokens = [];
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      tokens.push(kind === ts.SyntaxKind.StringLiteral ? JSON.stringify(scanner.getTokenValue()) : scanner.getTokenText());
    }
    // A name in the set that stands elsewhere is not known here, so it throws.
    return { forms: new Function(`${part("SCRIPT_CAPABLE_FORMS")}\nreturn [...SCRIPT_CAPABLE_FORMS].sort();`)(), tokens };
  };
  const canonical = read("packages/objects/src/artifact-renderer-registry.ts");
  assert.deepEqual(canonical, read("scripts/audit/artifact-review-floor-gate.mjs"));
  assert.deepEqual(canonical.forms, ["application/xhtml+xml", "text/html"]);
  for (const form of canonical.forms) assert.equal(floorGate.isScriptCapableForm(form), true, form);
  for (const form of ["image/svg+xml", "application/pdf"]) assert.equal(floorGate.isScriptCapableForm(form), false, form);
});

test("the dashboard form's MIME is read from the host twin writer", () => {
  assert.equal(readDashboardMime(src(CANONICAL_SOURCES.dashboardMime)), "application/vnd.cinatra.dashboard+json");
});

test("every generated build-map entry parses, with the fields the host projection reads", () => {
  const entries = readGeneratedRendererEntries(src(CANONICAL_SOURCES.generatedRenderers));
  assert.ok(entries.length > 5);
  for (const e of entries) {
    assert.match(e.key, /^@[\w/-]+::(detail|preview|listRow)$/);
    assert.ok(["required", "guardedOptional"].includes(e.resolution), e.resolution);
    assert.equal(e.key, `${e.packageName}::${e.slot}`);
  }
});

// ---------------------------------------------------------------------------
// THE LIST-ROW SLOT IS A PER-EXTENSION OPTION, NEVER THIS GATE'S BUSINESS
// (Lifecycle D W7, cinatra#3095 — plan §3.4 wave 7 item 1).
//
// An extension MAY declare `cinatra.artifact.ui.renderers.listRow`; the
// generator then emits a `<pkg>::listRow` entry into the build map. This gate
// reads that map to derive the review path's representation providers, so it
// must PARSE the entry — and then ignore it: a list-row glyph is not a display,
// so it neither covers a type nor binds a provider, and a claimant that ships
// ONLY a list-row renderer still lands its declared forms on the fallback.
// ---------------------------------------------------------------------------

const LIST_ROW_MAP =
  "export const GENERATED_ARTIFACT_RENDERERS: Record<string, GeneratedArtifactRendererEntry> = {\n" +
  '  "@cinatra-ai/email-artifacts::listRow": { resolution: "guardedOptional", "packageName":"@cinatra-ai/email-artifacts","slot":"listRow","representations":[],"propsApiVersion":1, load: () => import("x") },\n' +
  '  "@cinatra-ai/markdown-artifact::detail": { resolution: "required", "packageName":"@cinatra-ai/markdown-artifact","slot":"detail","representations":["text/markdown"],"propsApiVersion":1, load: () => import("y") },\n};';

test("the generated-map reader PARSES a declared list-row entry (the slot is camel-cased)", () => {
  const entries = readGeneratedRendererEntries(LIST_ROW_MAP);
  const listRow = entries.find((e) => e.slot === "listRow");
  assert.ok(listRow, "the listRow entry must parse — the slot is an option any extension may declare");
  assert.equal(listRow.key, "@cinatra-ai/email-artifacts::listRow");
  assert.equal(listRow.packageName, "@cinatra-ai/email-artifacts");
  assert.deepEqual(listRow.representations, []);
});

test("a declared list-row entry binds NO representation provider (it is not a display)", () => {
  const entries = readGeneratedRendererEntries(LIST_ROW_MAP);
  const atListRow = boundRepresentationProviders(entries, ["text/markdown"], CLASSES, "listRow");
  assert.equal(atListRow.size, 0, "the gate resolves at `detail`; a list-row entry binds nothing");
  const atDetail = boundRepresentationProviders(entries, ["text/markdown"], CLASSES, "detail");
  assert.deepEqual([...atDetail.keys()], ["text/markdown"]);
});

/** The generated map with these entries, each written as the generator writes it. */
const mapOf = (entries) =>
  `export const GENERATED_ARTIFACT_RENDERERS: Record<string, GeneratedArtifactRendererEntry> = {\n${entries
    .map(({ packageName, slot, representations }) => `  ${JSON.stringify(`${packageName}::${slot}`)}: { resolution: "required", ${JSON.stringify({ packageName, slot, representations, propsApiVersion: 2 }).slice(1, -1)}, load: () => import("x") },`)
    .join("\n")}\n};\n`;

test("a form with a quoted parameter is read whole, and its type is no floor type", () => {
  for (const form of ['audio/ogg; codecs="vorbis"', 'video/mp4; codecs="avc1.4d002a, mp4a.40.2"', 'application/x-report; profile="a]b}"', 'application/x-report; note="a\\\\b // c"', 'application/x-report; note="A * B"']) {
    const written = ["detail", "preview"].map((slot) => ({ packageName: "@acme/report-artifact", slot, representations: ["text/plain", form, "text/csv"] }));
    const entries = readGeneratedRendererEntries(mapOf(written));
    assert.deepEqual(entries.map(({ slot, representations }) => ({ slot, representations })), written.map(({ slot, representations }) => ({ slot, representations })));
    const packs = [{ packageName: "@acme/thing-artifact", types: ["@acme/thing-artifact:thing"], accepts: { file: { mimeTypes: [form] } } }];
    assert.equal(classify(packs, entries).floorTypes.length, 0, form);
    assert.equal(classify(packs, entries.slice(0, 1)).floorTypes.length, 1, form);
  }
});

test("a source that does not parse is REFUSED, not read in part", () => {
  const entry = (packageName) => mapOf([{ packageName, slot: "detail", representations: ["text/plain", "text/csv"] }]).split("\n")[1];
  const [open, close] = [mapOf([]).split("\n")[0], "};\n"];
  const whole = [open, entry("@acme/a-artifact"), entry("@acme/b-artifact"), close].join("\n");
  assert.equal(readGeneratedRendererEntries(whole).length, 2);
  const conflict = [open, "<<<<<<< HEAD", entry("@acme/a-artifact"), "=======", entry("@acme/b-artifact"), ">>>>>>> main", close].join("\n");
  for (const broken of [conflict, whole.slice(0, whole.indexOf(close)), whole.slice(0, whole.lastIndexOf("/csv"))]) {
    assert.throws(() => readGeneratedRendererEntries(broken), InfraError, broken);
  }
  const list = withList(`${TYPED} = new Set([${FORMS}]);`);
  assert.throws(() => floorGate.readListedForms(list.slice(0, list.indexOf("text/plain"))), InfraError);
});

test("the generated-map reader REFUSES an entry it cannot parse", () => {
  const doctored =
    "export const GENERATED_ARTIFACT_RENDERERS: Record<string, GeneratedArtifactRendererEntry> = {\n" +
    '  "@x/y::detail": { resolution: "required", "packageName":"@x/y","slot":"detail" },\n};';
  assert.throws(() => readGeneratedRendererEntries(doctored), InfraError);
  const mapWith = (slot, representations) =>
    `export const GENERATED_ARTIFACT_RENDERERS = { "@x/y::detail": { resolution: "required", packageName: "@x/y", slot: ${slot}, representations: ${representations} } };`;
  assert.equal(readGeneratedRendererEntries(mapWith('"detail"', '["text/plain"]')).length, 1);
  for (const [slot, representations] of [
    ['String("detail")', '["text/plain"]'],
    ['"detail"', '["text/plain", FORM]'],
    ['"detail"', '["text/plain", String("text/csv")]'],
    ['"detail"', '["text/plain"].concat(["text/csv"])'],
  ]) {
    assert.throws(() => readGeneratedRendererEntries(mapWith(slot, representations)), InfraError, `${slot} ${representations}`);
  }
});

// ---------------------------------------------------------------------------
// The matcher: the one function that the application resolves with.
// ---------------------------------------------------------------------------

test("the matcher ranks exact over type-wildcard over */*", () => {
  assert.equal(representationMatchSpecificity("image/png", "image/png"), 3);
  assert.equal(representationMatchSpecificity("image/*", "image/png"), 2);
  assert.equal(representationMatchSpecificity("*/*", "image/png"), 1);
  assert.equal(representationMatchSpecificity("video/*", "image/png"), -1);
});

// ---------------------------------------------------------------------------
// Bound representation providers — the host projection, not the raw manifest.
// ---------------------------------------------------------------------------

const ENTRIES = [
  // Names its form on the preview alone.
  { key: "@acme/note-artifact::preview", resolution: "required", packageName: "@acme/note-artifact", slot: "preview", representations: ["text/plain"] },
  { key: "@acme/image-artifact::detail", resolution: "required", packageName: "@acme/image-artifact", slot: "detail", representations: ["image/*"] },
  { key: "@acme/snap-artifact::detail", resolution: "guardedOptional", packageName: "@acme/snap-artifact", slot: "detail", representations: ["application/x-snap"] },
  { key: "@acme/image-artifact::preview", resolution: "required", packageName: "@acme/image-artifact", slot: "preview", representations: ["image/*"] },
];
const ALLOW = new Set(["text/markdown", "text/x-markdown", "text/plain", "image/png", "image/webp", "application/pdf"]);

test("a wildcard binds ONLY the safe-transport MIMEs it matches, never the raw pattern", () => {
  const bound = boundRepresentationProviders(ENTRIES, ALLOW, CLASSES, "detail");
  assert.deepEqual([...bound.keys()].sort(), ["image/png", "image/webp"]);
  // A raw pattern would over-reach: a system base points at the preview route,
  // which 415s an unallowlisted MIME, so `image/*` must NOT claim image/bmp.
  assert.equal(bound.get("image/bmp"), undefined);
});

test("a guardedOptional provider is NOT assumed bound (it binds per org, from install rows)", () => {
  const bound = boundRepresentationProviders(ENTRIES, new Set([...ALLOW, "application/x-snap"]), CLASSES, "detail");
  assert.equal(bound.get("application/x-snap"), undefined);
});

test("a form a base names exactly on its own preview is bound without the allowlist (cinatra#4847)", () => {
  const base = { resolution: "required", packageName: "@acme/report-artifact" };
  const other = { resolution: "required", packageName: "@acme/other-artifact" };
  const entries = [
    { ...base, slot: "detail", representations: ["application/*", "font/*", "text/*"] },
    { ...base, slot: "preview", representations: ["application/x-report", "application/*", "font/woff2", "text/html"] },
    { ...base, resolution: "guardedOptional", slot: "preview", representations: ["application/x-optional"] },
    { ...other, slot: "detail", representations: ["application/x-shell"] },
  ];
  // Neither the wildcard, the unserved class, the script-capable form, the optional
  // preview nor the form of a detail view alone binds anything.
  assert.deepEqual([...boundRepresentationProviders(entries, new Set(), CLASSES, "detail")], [["application/x-report", base.packageName]]);
  assert.deepEqual([...floorGate.inlineFormsOf(entries, new Set(), CLASSES, other.packageName)], []);
  assert.throws(() => boundRepresentationProviders(entries, new Set(), undefined, "detail"), InfraError);
});

test("a base names a form with an asterisk in a parameter, and none by a wildcard with a parameter", () => {
  const named = ['application/x-report; note="A * B"', 'application/*; note="A"', 'application/x-*; note="A"'];
  const entries = [{ packageName: "@acme/report-artifact", resolution: "required", slot: "preview", representations: named }];
  assert.deepEqual([...floorGate.inlineFormsOf(entries, new Set(), CLASSES, "@acme/report-artifact")], named.slice(0, 1));
});

test("a form whose parameter ends like a wildcard covers itself and no other form", () => {
  const [named, other] = ["application/x-report; profile=image/*", "application/x-report; profile=image/png"];
  const entries = ["detail", "preview"].map((slot) => ({ packageName: "@acme/report-artifact", resolution: "required", slot, representations: [named] }));
  // The other form is listed, so only the matching keeps it out.
  assert.deepEqual([...boundRepresentationProviders(entries, [other], CLASSES, "detail")], [[named, "@acme/report-artifact"]]);
});

test("one rule tells an exact form from a wildcard, by type and subtype alone", () => {
  for (const exact of ["application/x-report; profile=image/*", "image/png", "image/svg+xml", 'application/x-report; note="A * B"', 'audio/ogg; note="a/*"']) {
    assert.equal(isExactMimePattern(exact), true, exact);
  }
  for (const other of ["*/*", "image/*", "*/x-report", "application/x-*-report", "application/*-report", 'image/*; note="A"', '*/*; note="A"', "text", "/plain", "text/", 'text; note="a/b"', '; note="a/b"', ""]) {
    assert.equal(isExactMimePattern(other), false, other);
  }
});

test("a type whose form is bound only by its base's own declaration is no floor type", () => {
  const form = "application/x-report";
  const base = { packageName: "@acme/report-artifact", resolution: "required", representations: [form] };
  const entries = ["preview", "detail"].map((slot) => ({ ...base, slot, key: `${base.packageName}::${slot}` }));
  const packs = [{ packageName: "@acme/thing-artifact", types: ["@acme/thing-artifact:thing"], accepts: { file: { mimeTypes: [form] } } }];
  assert.equal(classify(packs, entries.slice(1)).floorTypes.length, 1);
  assert.equal(classify(packs, entries).floorTypes.length, 0);
});

test("only the slot the review path resolves at is projected", () => {
  const bound = boundRepresentationProviders(ENTRIES, ALLOW, CLASSES, "detail");
  for (const pkg of bound.values()) assert.equal(pkg, "@acme/image-artifact");
  // The form that only a preview names is bound there, and not at `detail`.
  assert.equal(bound.has("text/plain"), false);
  assert.equal(boundRepresentationProviders(ENTRIES, ALLOW, CLASSES, "preview").get("text/plain"), "@acme/note-artifact");
});

// ---------------------------------------------------------------------------
// Inventory.
// ---------------------------------------------------------------------------

test("the identity winner is the type id's NAMESPACE, not the declaring pack", () => {
  assert.equal(typeNamespace("@cinatra-ai/text-artifact:artifact"), "@cinatra-ai/text-artifact");
  assert.equal(typeNamespace("@cinatra-ai/drupal:node"), "@cinatra-ai/drupal");
  assert.equal(typeNamespace("not-a-type"), null);
});

test("declared form MIMEs cover file, connectorRef and the dashboard form", () => {
  assert.deepEqual(
    declaredFormMimes({ file: { mimeTypes: ["text/markdown"] }, connectorRef: { resolvedMimeTypes: ["text/html"] }, dashboard: true }, "application/vnd.x+json"),
    ["text/markdown", "text/html", "application/vnd.x+json"],
  );
});

test("a cross-namespace claim is still a live type; a malformed id is skipped as the bridge skips it", () => {
  const inv = inventoryTypes(
    [
      { packageName: "@acme/drupal-artifacts", types: ["@acme/drupal:node", "bare-id"], accepts: { connectorRef: { resolvedMimeTypes: ["text/html"] } } },
    ],
    "application/vnd.x+json",
  );
  assert.deepEqual(inv.map((e) => e.type), ["@acme/drupal:node"]);
  assert.deepEqual(inv[0].formMimes, ["text/html"]);
});

// ---------------------------------------------------------------------------
// The classifier — the review path's ladder, rung for rung.
// ---------------------------------------------------------------------------

const RULES = {
  mimeAllowlist: ALLOW,
  transportClasses: CLASSES,
  dashboardMime: "application/vnd.cinatra.dashboard+json",
};
const classify = (packs, generatedEntries = []) => classifyDeclaredTypes({ ...RULES, packs, generatedEntries });

test("RED — a type with no renderer and a form no rung renders IS a floor type", () => {
  const { floorTypes } = classify([
    { packageName: "@acme/thing-artifact", types: ["@acme/thing-artifact:thing"], accepts: { file: { mimeTypes: ["application/x-acme"] } } },
  ]);
  assert.deepEqual(floorTypes.map((f) => f.type), ["@acme/thing-artifact:thing"]);
});

// cinatra#3319 acceptance 2: "The floor audit no longer counts a host form
// handler as coverage." The host's own text and markdown viewers retired, so a
// declared text form no installed pack provides for is what a reader would
// actually meet — the floor — and the gate says so.
test("a declared text form NO pack provides for is a floor, not host coverage", () => {
  const { floorTypes, rows } = classify([
    { packageName: "@acme/note-artifact", types: ["@acme/note-artifact:note"], accepts: { file: { mimeTypes: ["text/markdown"] } } },
  ]);
  assert.deepEqual(floorTypes.map((f) => f.type), ["@acme/note-artifact:note"]);
  assert.ok(
    rows.every((r) => !String(r.rung).startsWith("form")),
    "no row may be classified through a host form rung any more",
  );
});

test("the gate reads no host handler map and no consumed form rung at all", async () => {
  const gate = await import("../artifact-review-floor-gate.mjs");
  assert.equal(gate.readHandlerMap, undefined);
  assert.equal(gate.readConsumedFormArms, undefined);
  assert.ok(!("handlerMap" in gate.CANONICAL_SOURCES));
  assert.ok(!src("scripts/audit/artifact-review-floor-gate.mjs").includes("pick-handler.ts"));
});

test("a pack with no renderer is not counted when a BOUND system provider covers its form", () => {
  const { floorTypes, rows } = classify(
    [
      { packageName: "@acme/shot-artifact", types: ["@acme/shot-artifact:shot"], accepts: { file: { mimeTypes: ["image/png"] } } },
      { packageName: "@acme/image-artifact", types: ["@acme/image-artifact:image"], accepts: { file: { mimeTypes: ["image/png"] } } },
    ],
    ENTRIES,
  );
  assert.deepEqual(floorTypes, []);
  assert.equal(rows.find((r) => r.type === "@acme/shot-artifact:shot").via, "@acme/image-artifact");
});

test("RED — a form outside the safe-transport set is NOT covered by a wildcard provider", () => {
  const { floorTypes } = classify(
    [{ packageName: "@acme/bmp-artifact", types: ["@acme/bmp-artifact:bmp"], accepts: { file: { mimeTypes: ["image/bmp"] } } }],
    ENTRIES,
  );
  assert.deepEqual(floorTypes.map((f) => f.type), ["@acme/bmp-artifact:bmp"], "image/* must not claim a MIME the preview route refuses");
});

test("a declared form a PACK's display covers is still coverage", () => {
  const { floorTypes, rows } = classify(
    [{ packageName: "@acme/note-artifact", types: ["@acme/note-artifact:note"], accepts: { file: { mimeTypes: ["text/markdown"] } } }],
    [
      {
        key: "@cinatra-ai/markdown-artifact::detail",
        resolution: "required",
        packageName: "@cinatra-ai/markdown-artifact",
        slot: "detail",
        representations: ["text/markdown"],
      },
    ],
  );
  assert.deepEqual(floorTypes, []);
  assert.equal(rows[0].rung, "representation");
});

test("the semantic rung is evaluated at the BASE identity — the type id's namespace definer", () => {
  // The CLAIMING pack ships a detail renderer, but the type lives in another
  // namespace, so at the base identity (no assertion on the row) the winner is
  // that namespace, which ships nothing here. Fail-closed: counted.
  const cross = classify(
    [{ packageName: "@acme/drupal-artifacts", types: ["@acme/drupal:node"], accepts: { connectorRef: { resolvedMimeTypes: ["text/html"] } } }],
    [{ key: "@acme/drupal-artifacts::detail", resolution: "required", packageName: "@acme/drupal-artifacts", slot: "detail", representations: ["text/html"] }],
  );
  assert.deepEqual(cross.floorTypes.map((f) => f.type), ["@acme/drupal:node"]);

  // The control: the SAME pack, owning the type, wins the semantic rung.
  const owned = classify(
    [{ packageName: "@acme/drupal-artifacts", types: ["@acme/drupal-artifacts:node"], accepts: { connectorRef: { resolvedMimeTypes: ["text/html"] } } }],
    [{ key: "@acme/drupal-artifacts::detail", resolution: "required", packageName: "@acme/drupal-artifacts", slot: "detail", representations: ["text/html"] }],
  );
  assert.deepEqual(owned.floorTypes, []);
  assert.equal(owned.rows[0].rung, "semantic");
});

test("a type whose declaring packs name no representation form at all is a floor type", () => {
  const { floorTypes } = classify([
    { packageName: "@acme/void-artifact", types: ["@acme/void-artifact:void"], accepts: {} },
  ]);
  assert.deepEqual(floorTypes.map((f) => f.type), ["@acme/void-artifact:void"]);
});

// ---------------------------------------------------------------------------
// Baseline arithmetic.
// ---------------------------------------------------------------------------

test("a new floor type is `added`; a type that stopped flooring is `stale`", () => {
  const d = diffAgainstBaseline([{ type: "b" }, { type: "c" }], { floorTypes: [{ type: "a" }, { type: "b" }] });
  assert.deepEqual(d.added, ["c"]);
  assert.deepEqual(d.stale, ["a"]);
});

test("the committed baseline may only shrink against the base branch", () => {
  assert.deepEqual(baselineGrowth({ floorTypes: [{ type: "a" }, { type: "z" }] }, { floorTypes: [{ type: "a" }] }), ["z"]);
  assert.deepEqual(baselineGrowth({ floorTypes: [{ type: "a" }] }, { floorTypes: [{ type: "a" }, { type: "z" }] }), []);
});

// cinatra#4311: the committed baseline holds exactly one floor type, the Drupal
// page pointer, and its reason says why it stays there: the pointer is drawn as
// the generic floor by design and is never a review target. The gate reads
// neither text, so this test holds them.
test("the committed baseline holds only the Drupal page pointer, drawn as the generic floor by design", () => {
  const baseline = JSON.parse(src(BASELINE_REL));
  assert.deepEqual(baseline.floorTypes.map((e) => e.type), ["@cinatra-ai/drupal-artifacts:node-pointer"]);
  const reason = baseline.floorTypes[0].reason;
  assert.ok(reason.includes("drawn as the generic floor by design"), reason);
  assert.ok(reason.includes("never a review target"), reason);
  assert.ok(!reason.includes("decided outside plan"), reason);
  assert.ok(!baseline.$comment.includes("finishes at none"), baseline.$comment);
});

// ---------------------------------------------------------------------------
// A DECLARED one-for-one rename (cinatra#4366). A pack that renames a floor
// type's id moves one entry: the old id leaves, the new id arrives. Without a
// declaration that is one `grew` id, and the shrink-only guard refuses it. The
// baseline's `renames` list admits exactly that move and nothing wider: the old
// id must stand in the BASE baseline and leave the committed one, the new id
// must inherit the old entry's floor disposition (package and form), and an
// undeclared add is refused exactly as before.
// ---------------------------------------------------------------------------

const OLD = { type: "@acme/drupal:node", package: "@acme/drupal-artifacts", mime: "text/html" };
const NEW = { type: "@acme/drupal-artifacts:node-pointer", package: "@acme/drupal-artifacts", mime: "text/html" };
const KEEP = { type: "@acme/dash:board", package: "@acme/dash", mime: "application/x-dash" };
const RENAME = { from: OLD.type, to: NEW.type, reason: "the pack moved the type into its own namespace" };
const BASE = { floorTypes: [KEEP, OLD] };

test("RED-FIRST — a DECLARED one-for-one rename does not grow the baseline", () => {
  assert.deepEqual(baselineGrowth({ floorTypes: [KEEP, NEW], renames: [RENAME] }, BASE), []);
});

test("an UNDECLARED rename is still refused as growth", () => {
  assert.deepEqual(baselineGrowth({ floorTypes: [KEEP, NEW] }, BASE), [NEW.type]);
  assert.deepEqual(baselineGrowth({ floorTypes: [KEEP, NEW], renames: [] }, BASE), [NEW.type]);
});

test("an undeclared ADD beside a declared rename is still refused", () => {
  const extra = { type: "@acme/other:thing", package: "@acme/other", mime: "text/html" };
  assert.deepEqual(
    baselineGrowth({ floorTypes: [KEEP, NEW, extra], renames: [RENAME] }, BASE),
    [extra.type],
  );
});

test("a rename whose old id is NOT on the base floor admits nothing", () => {
  assert.deepEqual(
    baselineGrowth({ floorTypes: [KEEP, NEW], renames: [RENAME] }, { floorTypes: [KEEP] }),
    [NEW.type],
  );
});

test("the new id must INHERIT the old id's floor disposition (package and form)", () => {
  const otherPackage = { ...NEW, package: "@acme/someone-else" };
  const otherForm = { ...NEW, mime: "application/x-other" };
  assert.deepEqual(baselineGrowth({ floorTypes: [KEEP, otherPackage], renames: [RENAME] }, BASE), [NEW.type]);
  assert.deepEqual(baselineGrowth({ floorTypes: [KEEP, otherForm], renames: [RENAME] }, BASE), [NEW.type]);
});

test("the LIVE floor entry of the new id must carry the inherited disposition too", () => {
  const committed = { floorTypes: [KEEP, NEW], renames: [RENAME] };
  assert.deepEqual(baselineGrowth(committed, BASE, [KEEP, NEW]), []);
  assert.deepEqual(baselineGrowth(committed, BASE, [KEEP, { ...NEW, mime: "application/x-other" }]), [NEW.type]);
  assert.deepEqual(baselineGrowth(committed, BASE, [KEEP, { ...NEW, package: "@acme/someone-else" }]), [NEW.type]);
});

test("the rename list is read FAIL-CLOSED: a malformed or non-one-for-one list is INFRA", () => {
  const read = (renames, floorTypes = [KEEP, NEW]) => floorGate.readDeclaredRenames({ floorTypes, renames });
  assert.deepEqual(read(undefined), []);
  assert.deepEqual(read([RENAME]), [RENAME]);
  assert.throws(() => read({}), InfraError);
  assert.throws(() => read([{ from: OLD.type, to: NEW.type }]), InfraError); // no reason
  assert.throws(() => read([{ ...RENAME, from: "" }]), InfraError);
  assert.throws(() => read([{ ...RENAME, from: NEW.type }]), InfraError); // from === to
  assert.throws(() => read([{ ...RENAME, extra: 1 }]), InfraError);
  // One old id to two new ids (the count would grow) and two old ids to one.
  const two = { type: "@acme/drupal-artifacts:node-two", package: NEW.package, mime: NEW.mime };
  assert.throws(() => read([RENAME, { ...RENAME, to: two.type }], [KEEP, NEW, two]), InfraError);
  assert.throws(() => read([RENAME, { ...RENAME, from: "@acme/drupal:other" }]), InfraError);
  // The old id may not stay beside the new one, and the new id must be on the floor.
  assert.throws(() => read([RENAME], [KEEP, OLD, NEW]), InfraError);
  assert.throws(() => read([RENAME], [KEEP]), InfraError);
});

test("baselineGrowth refuses a malformed rename list rather than ignoring it", () => {
  assert.throws(() => baselineGrowth({ floorTypes: [KEEP, NEW], renames: [{ from: OLD.type }] }, BASE), InfraError);
});

test("the shipped baseline's rename list is well formed", () => {
  const shipped = JSON.parse(src(BASELINE_REL));
  assert.doesNotThrow(() => floorGate.readDeclaredRenames(shipped));
});

/** A throwaway git repo holding the gate's canonical sources and a base baseline. */
function renameRepo(baseBaseline) {
  const repo = mkdtempSync(join(tmpdir(), "floor-gate-rename-"));
  for (const rel of Object.values(CANONICAL_SOURCES)) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), src(rel));
  }
  mkdirSync(join(repo, "scripts", "audit"), { recursive: true });
  writeFileSync(join(repo, BASELINE_REL), JSON.stringify(baseBaseline, null, 2));
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "base");
  return repo;
}

function runGateAgainstBase(repo, extRoot, committed) {
  writeFileSync(join(repo, BASELINE_REL), JSON.stringify(committed, null, 2));
  try {
    const stdout = execFileSync(
      process.execPath,
      [GATE, "--repo-root", repo, "--extensions-root", extRoot, "--allow-partial-fleet"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ARTIFACT_REVIEW_FLOOR_BASE: "HEAD" } },
    );
    return { status: 0, stdout, stderr: "" };
  } catch (e) {
    return { status: e.status, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

test("END TO END — the renamed pack passes ONLY with the rename declared", () => {
  const ext = fixtureTree([
    {
      dir: "drupal-artifacts",
      name: "@acme/drupal-artifacts",
      artifact: { accepts: { connectorRef: { resolvedMimeTypes: ["text/html"] } }, objectTypes: [{ type: NEW.type, claim: "dedicated" }] },
    },
  ]);
  const repo = renameRepo({ floorTypes: [OLD] });
  try {
    const undeclared = runGateAgainstBase(repo, ext, { floorTypes: [NEW] });
    assert.equal(undeclared.status, 1, undeclared.stderr);
    assert.match(undeclared.stderr, /GREW vs the base branch/);

    const declared = runGateAgainstBase(repo, ext, { floorTypes: [NEW], renames: [RENAME] });
    assert.equal(declared.status, 0, declared.stderr);
    assert.match(declared.stdout, /OK/);

    const malformed = runGateAgainstBase(repo, ext, { floorTypes: [NEW], renames: [{ from: OLD.type, to: NEW.type }] });
    assert.equal(malformed.status, 2, malformed.stderr);
  } finally {
    rmSync(ext, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("the shrink-only guard FAILS CLOSED on a base ref it cannot read", () => {
  assert.throws(() => readBaseBaseline(REPO_ROOT, "no/such/ref/at/all", BASELINE_REL), InfraError);
});

test("an absent baseline on the base branch is the first landing, not a failure", () => {
  assert.equal(readBaseBaseline(REPO_ROOT, "HEAD", "scripts/audit/no-such-baseline-file.json"), null);
});

// ---------------------------------------------------------------------------
// End to end.
// ---------------------------------------------------------------------------

test("RED-FIRST end to end — a fixture type with no renderer fails the gate", () => {
  const root = fixtureTree([
    { dir: "acme-artifact", name: "@acme/acme-artifact", artifact: { accepts: { file: { mimeTypes: ["application/x-acme"] } }, objectTypes: [{ type: "@acme/acme-artifact:thing", claim: "dedicated" }] } },
  ]);
  const empty = join(root, "empty-baseline.json");
  writeFileSync(empty, JSON.stringify({ floorTypes: [] }));
  try {
    const r = runGate(["--extensions-root", root, "--baseline", empty, "--repo-root", REPO_ROOT, "--allow-partial-fleet"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /NEWLY land on the metadata floor/);
    assert.match(r.stderr, /\+ @acme\/acme-artifact:thing/);
    assert.match(r.stdout, /1 of 1 artifact type would land on the metadata floor/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale baseline entry fails the gate (the baseline only shrinks)", () => {
  const root = fixtureTree([
    { dir: "note-artifact", name: "@acme/note-artifact", artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } }, objectTypes: [{ type: "@acme/note-artifact:note", claim: "dedicated" }] } },
  ]);
  const stale = join(root, "stale-baseline.json");
  writeFileSync(stale, JSON.stringify({ floorTypes: [{ type: "@acme/gone:type" }] }));
  try {
    const r = runGate(["--extensions-root", root, "--baseline", stale, "--repo-root", REPO_ROOT, "--allow-partial-fleet"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no longer land/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unmaterialized extension tree is INFRA (exit 2), never a silent pass", () => {
  const root = mkdtempSync(join(tmpdir(), "floor-gate-empty-"));
  try {
    const r = runGate(["--extensions-root", root, "--repo-root", REPO_ROOT]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /not materialized/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--json puts nothing but the JSON document on stdout", (t) => {
  if (discoverArtifactPacks(join(REPO_ROOT, "extensions")).length === 0) {
    t.skip("companion extension tree not materialized in this checkout");
    return;
  }
  const r = runGate(["--repo-root", REPO_ROOT, "--json"]);
  const parsed = JSON.parse(r.stdout);
  assert.equal(typeof parsed.count, "number");
  assert.equal(parsed.count, parsed.floorTypes.length);
});

test("GREEN — the shipped fleet equals the committed baseline and reports its count", (t) => {
  if (discoverArtifactPacks(join(REPO_ROOT, "extensions")).length === 0) {
    t.skip("companion extension tree not materialized in this checkout");
    return;
  }
  const r = runGate(["--repo-root", REPO_ROOT]);
  assert.match(r.stdout, /artifact types would land on the metadata floor/);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OK — no new fallbacks/);
  const baseline = JSON.parse(src(BASELINE_REL));
  // A plain substring check: building a RegExp from a type id would need every
  // metacharacter escaped, and a half-escaped one is worse than none.
  for (const e of baseline.floorTypes) assert.ok(r.stdout.includes(`floor: ${e.type}`), e.type);
});

// ---------------------------------------------------------------------------
// THE BUILD MAP IS THE AUTHORITY for a bundled pack (a dropped `ui` never
// reaches it), so a manifest declaration alone never credits a renderer.
// ---------------------------------------------------------------------------

test("RED — a manifest that DECLARES a renderer absent from the build map is not credited", () => {
  // The malformed / ABI-incompatible `ui` shape: the bridge keeps the pack's
  // types and DROPS the ui, so production resolves no semantic renderer. Reading
  // the manifest would pass this type; reading the build map counts it.
  const pack = {
    packageName: "@acme/bad-artifact",
    types: ["@acme/bad-artifact:thing"],
    accepts: { file: { mimeTypes: ["application/x-acme"] } },
  };
  assert.deepEqual(classify([pack], []).floorTypes.map((f) => f.type), ["@acme/bad-artifact:thing"]);
  // The control: the same pack once the generator emits its renderer.
  const built = [{ key: "@acme/bad-artifact::detail", resolution: "required", packageName: "@acme/bad-artifact", slot: "detail", representations: [] }];
  assert.deepEqual(classify([pack], built).floorTypes, []);
});

test("RED end to end — a manifest-only renderer declaration still fails the gate", () => {
  const root = fixtureTree([
    {
      dir: "bad-artifact",
      name: "@acme/bad-artifact",
      artifact: {
        accepts: { file: { mimeTypes: ["application/x-acme"] } },
        objectTypes: [{ type: "@acme/bad-artifact:thing", claim: "dedicated" }],
        ui: { abiVersion: 1, sdkAbiRange: "^2.4.0", renderers: { detail: { entry: "./src/renderers/detail.tsx", propsApiVersion: 1 } } },
      },
    },
  ]);
  const empty = join(root, "b.json");
  writeFileSync(empty, JSON.stringify({ floorTypes: [] }));
  try {
    const r = runGate(["--extensions-root", root, "--baseline", empty, "--repo-root", REPO_ROOT, "--allow-partial-fleet"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /@acme\/bad-artifact:thing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Reachable winners — an assertion can REMOVE the base renderer.
// ---------------------------------------------------------------------------

test("the reachable winners are the base identity PLUS every pack that claims the type", () => {
  const packs = [
    { packageName: "@acme/o-artifact", types: ["@acme/o-artifact:t"], accepts: {} },
    { packageName: "@acme/c-artifact", types: ["@acme/o-artifact:t"], accepts: {} },
  ];
  assert.deepEqual(reachableWinners("@acme/o-artifact:t", packs), ["@acme/c-artifact", "@acme/o-artifact"]);
});

test("RED — the OWNER renders but a live foreign CLAIMANT does not: the type is counted", () => {
  // The counterexample an assertion makes reachable: an unasserted row presents
  // as the owner and renders; a row asserted onto the claimant resolves no
  // semantic renderer, and its form has no lower rung. Evaluating the base
  // identity ALONE would pass this type.
  const entries = [
    { key: "@acme/o-artifact::detail", resolution: "required", packageName: "@acme/o-artifact", slot: "detail", representations: [] },
  ];
  const owned = { packageName: "@acme/o-artifact", types: ["@acme/o-artifact:t"], accepts: { file: { mimeTypes: ["application/x-acme"] } } };
  const claimant = { packageName: "@acme/c-artifact", types: ["@acme/o-artifact:t"], accepts: { file: { mimeTypes: ["application/x-acme"] } } };

  assert.deepEqual(classify([owned], entries).floorTypes, [], "owner alone: renders");
  assert.deepEqual(
    classify([owned, claimant], entries).floorTypes.map((f) => f.type),
    ["@acme/o-artifact:t"],
    "a live rendererless claimant makes the floor reachable",
  );
});

test("the semantic rung is TYPE-EXACT — a pack's renderer does not cover a type it never claims", () => {
  const entries = [
    { key: "@acme/o-artifact::detail", resolution: "required", packageName: "@acme/o-artifact", slot: "detail", representations: [] },
  ];
  // The pack ships a detail renderer, but for a DIFFERENT type it claims; the
  // type under test is registered by its namespace with no renderer of its own.
  const packs = [
    { packageName: "@acme/o-artifact", types: ["@acme/o-artifact:other"], accepts: { file: { mimeTypes: ["application/x-acme"] } } },
    { packageName: "@acme/w-artifact", types: ["@acme/o-artifact:t"], accepts: { file: { mimeTypes: ["application/x-acme"] } } },
  ];
  assert.deepEqual(classify(packs, entries).floorTypes.map((f) => f.type), ["@acme/o-artifact:t"]);
});

// ---------------------------------------------------------------------------
// Materialization completeness.
// ---------------------------------------------------------------------------

// cinatra#5466: the locks carry no kind today, so every pinned pack is expected
// on disk; the ending of its name decides nothing.
test("the expected fleet is every pinned lock entry that declares no kind, whatever its name ends in", () => {
  const pinned = new Set();
  for (const rel of ["cinatra-required-extensions.lock.json", "cinatra-dev-extensions.lock.json"]) {
    for (const e of JSON.parse(src(rel)).packages ?? []) if (e.kind === undefined) pinned.add(e.packageName);
  }
  assert.deepEqual([...expectedArtifactPackNames(REPO_ROOT)].sort(), [...pinned].sort());
});

test("a lock entry's declared kind decides; one without a kind is checked for presence on disk (cinatra#5466)", () => {
  const repo = mkdtempSync(join(tmpdir(), "floor-gate-lock-kind-"));
  const tree = mkdtempSync(join(tmpdir(), "floor-gate-lock-tree-"));
  try {
    writeFileSync(
      join(repo, "cinatra-required-extensions.lock.json"),
      JSON.stringify({
        packages: [
          { packageName: "@example-org/vellith" },
          { packageName: "@example-org/quill", kind: "artifact" },
          { packageName: "@example-org/vellith-artifact", kind: "connector" },
        ],
      }),
    );
    const expected = expectedArtifactPackNames(repo);
    assert.deepEqual([...expected].sort(), ["@example-org/quill", "@example-org/vellith"]);
    // A present pack counts whatever kind its manifest declares; only the
    // absent one is missing.
    mkdirSync(join(tree, "example-org", "vellith"), { recursive: true });
    writeFileSync(
      join(tree, "example-org", "vellith", "package.json"),
      JSON.stringify({ name: "@example-org/vellith", cinatra: { kind: "connector" } }),
    );
    assert.deepEqual(missingArtifactPacks(expected, floorGate.discoverPackNames(tree)), ["@example-org/quill"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(tree, { recursive: true, force: true });
  }
});

test("a materialized pack that declares no objectTypes is PRESENT, not missing", () => {
  assert.deepEqual(missingArtifactPacks(new Set(["@a/x-artifact"]), new Set(["@a/x-artifact"])), []);
  assert.deepEqual(missingArtifactPacks(new Set(["@a/x-artifact"]), new Set()), ["@a/x-artifact"]);
});

test("RED — a PARTIALLY materialized tree is INFRA (exit 2), never a pass", () => {
  const root = fixtureTree([
    { dir: "note-artifact", name: "@acme/note-artifact", artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } }, objectTypes: [{ type: "@acme/note-artifact:note", claim: "dedicated" }] } },
  ]);
  try {
    const r = runGate(["--extensions-root", root, "--repo-root", REPO_ROOT]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /PARTIALLY materialized/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the on-disk scan names every artifact pack dir, typed or not", (t) => {
  const shipped = join(REPO_ROOT, "extensions");
  if (discoverArtifactPacks(shipped).length === 0) {
    t.skip("companion extension tree not materialized in this checkout");
    return;
  }
  const names = discoverArtifactPackNames(shipped);
  assert.ok(names.size >= discoverArtifactPacks(shipped).length);
});

// cinatra#5466: discovery reads each pack's kind from its manifest, never from
// the ending of its name or directory.
test("discovery takes a made-up pack by the kind its manifest declares, whatever its name ends in", () => {
  const root = mkdtempSync(join(tmpdir(), "floor-gate-kind-"));
  const pack = (dir, name, kind) => {
    mkdirSync(join(root, "example-org", dir), { recursive: true });
    writeFileSync(
      join(root, "example-org", dir, "package.json"),
      JSON.stringify({
        name,
        cinatra: {
          kind,
          artifact: { accepts: { file: { mimeTypes: ["text/markdown"] } }, objectTypes: [{ type: `${name}:note`, claim: "dedicated" }] },
        },
      }),
    );
  };
  pack("vellith", "@example-org/vellith", "artifact");
  pack("vellith-connector", "@example-org/vellith-connector", "artifact");
  pack("vellith-artifact", "@example-org/vellith-artifact", "connector");
  try {
    const expected = ["@example-org/vellith", "@example-org/vellith-connector"];
    assert.deepEqual([...discoverArtifactPackNames(root)].sort(), expected);
    assert.deepEqual(discoverArtifactPacks(root).map((p) => p.packageName), expected);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Remaining parser fail-closed pins.
// ---------------------------------------------------------------------------

test("the generated-map reader REFUSES table residue it cannot account for", () => {
  const doctored =
    "export const GENERATED_ARTIFACT_RENDERERS: Record<string, GeneratedArtifactRendererEntry> = {\n" +
    '  "@x/y::detail": { resolution: "required", "packageName":"@x/y","slot":"detail","representations":[] },\n' +
    "  ...EXTRA_RENDERERS,\n};";
  assert.throws(() => readGeneratedRendererEntries(doctored), InfraError);
});
