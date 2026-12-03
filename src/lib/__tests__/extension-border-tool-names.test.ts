// THE TOOL-NAME BORDER (cinatra#4531): core does not call an extension's tool by its name.
//
// WHERE THE NAMES COME FROM. Not from the extensions' source text and not from a
// declaration the extensions keep for this check: the test boots the host's own
// registration in-process and reads what the extensions REALLY register.
//   1. The boot wiring of src/instrumentation.node.ts (its `@/lib/register-*`
//      side-effect imports) runs, then `loadStaticBundleExtensions` (the boot loader)
//      activates every pinned extension: each `register(ctx)` writes its
//      `ctx.mcp.registerTool` tools into the host registry with the owning package
//      (`listExtensionMcpTools`).
//   2. The connector MCP modules and primitive handlers of the generated manifest
//      (`GENERATED_CONNECTOR_MCP_MODULES`, `GENERATED_CONNECTOR_PRIMITIVE_HANDLERS`)
//      are loaded as the host loads them; each tool is owned by the entry it came from.
//   3. The host's MCP server is assembled as the product assembles it: `createMcpRuntimeServer`
//      (the one builder of the mount, the delegated-chat plan and an agent run's served
//      names) with the host's registration pass (`registerAllCapabilities`). Its capability
//      plan records every `registerTool` call at the server's one choke point, the reserved
//      built-ins the runtime server adds after the pass (`system_screen_lookup`) included,
//      with the outcome of each. The primitive-handler road (`collectAllPrimitiveHandlers`)
//      is read beside it. Only SERVED names count (`plan.servable`, the handler map's keys);
//      a refused, collision-skipped or duplicate attempt is nobody's. Who registered a served
//      name (namesByRegistrant): an entry stamped with an extension's provenance
//      (`dispatchTarget.kind` `extension-*`, `ownerPackage`) is that extension's; an entry
//      without a stamp is a connector's when the connector's module or handler factory of the
//      generated manifest produces the name, and core's otherwise. Extension names that core
//      also serves are core's.
// Only the outer edges are stubbed: the database (the root suite's stub, and the two
// lifecycle reads of the boot loader below, which answer "every bundled record is live").
//
// WHAT IS READ IN CORE. Every string token of the files the border gate's leaf rule
// reads (scripts/ci/core-extension-border-gate.mjs: the product roots `src/` and
// `packages/`, the same file kinds, skipped folders and exclusions), through the gate's
// own reader `exactStringLiterals`. A token counts only when it is EXACTLY one
// extension tool name; a longer token that contains the name does not.
// THE PROPERTY-NAME READING (cinatra#5355, stage 1): in the same files, the unquoted
// property names of object literal members (a property, a shorthand property, a method, a
// getter or a setter) written as an identifier (`gmail_aliases_list: "discovery"`), a
// numeric literal or a bigint literal, by the key JavaScript gives them (`0x10` and `0x10n`
// read as `16`, `0.0` as `0`), through the gate's reader `objectLiteralPropertyNames`,
// counted the same way. A quoted name and a computed name that is a string or a template
// without a substitution are string tokens already and stay with the first reading, so
// each place is reported once. An object literal that is an assignment target
// (`({ a: x } = s)`, a `for (... of/in ...)` target, nested or wrapped) is a destructuring
// pattern and is not read; a default value inside it is an object being built and is read.
// THE PREFIX READING (cinatra#5355, stage 2): in the same files, every token of the two readings
// above (a string token in any quote, a template without a substitution, JSX text, a quoted or
// computed string property name, an unquoted property name) that is a name prefix only one
// extension's tools carry, through the gate's `exclusiveToolNamePrefixOwners`: the token ends
// where a name part ends (its last character is no letter and no digit, as in `gmail_`), at least
// one extension tool name starts with it and is longer, no name core registers starts with it, and
// all tools that start with it have one owner. A token that ends inside a name part (`gmail`,
// `crm_list`) is an ordinary word or slug and is not read. A prefix crossing is decided only with
// every pinned extension on disk (`decidableFresh` in scripts/audit/lib/tool-names-stale-entries.mjs):
// without them, another extension that carries the prefix can be the missing one.
//
// THE RECORDED LIST beside this file (extension-border-tool-names.recorded.json) holds
// the crossings core has today: file, tool name and the issue that removes it; an entry of
// the property-name reading says so (`"reading": "property-name"`). It only shrinks: a
// crossing not on it fails, an entry whose crossing is gone fails until it is removed, and
// the list may not gain an entry against the base branch (scripts/audit/lib/floor-base-guard.mjs).
// The list's `readings` names the readings it ratchets. As in the border gate's ledger
// (its `rules`), a reading the base's list does not name is seeded once by the change that
// adds it, and a reading the base names never gains an entry; a list without `readings`
// ratchets the string reading only. The readings are append-only against the base.
//
// STATED LIMITS (not read): a tool name built at run time (`${prefix}_send`); a name held
// in a variable, in a type, interface or class member, or as any other computed name
// (`[0]`, `[-1]`, `[key]`); an unquoted name in destructuring patterns, in declarations,
// parameters and assignments (a quoted name there is a string token and is read by the
// first reading); a name in a regular expression; the tools of external
// MCP toolboxes (their names come from the remote site at run time); the tools the host
// derives from published agents (read from the database); the tools of an extension version
// other than the pinned one (a retained version or a run's resolved version, read from the
// install state at run time). For the prefix reading also: a
// prefix that is the head of a template with a substitution (`` `gmail_${verb}` ``) or that is
// built, cut or held in a variable; a prefix that ends inside a name part; a prefix judged
// against tools of external toolboxes or published agents (the judgement reads the registered
// tools only).
//
// NEXT STAGE (cinatra#5355, not read yet): the keys and values of core's JSON files (today the
// only one that holds extension tool names is the generated
// src/lib/authz/__generated__/inventory.json, which the product walk skips as generated), a
// prefix as the head of a template with a substitution, the ability ids of a site plugin (a
// remote site's tools, not registered by a pinned extension), and the wrapper tool names in
// packages/objects/src/taxonomy.ts (string tokens already read; no pinned extension registers
// them today).
//
// WHEN THE PINNED SET IS NOT ON DISK. The stale-entry check ("the crossing is gone") is
// decided from the names the extensions register, so it can only be decided when every
// extension the pin files name (cinatra-required-extensions.lock.json,
// cinatra-dev-extensions.lock.json) is present at `extensions/<scope>/<name>/package.json`,
// the place the sync verifies. With a pinned extension missing (the presence-degraded
// build keeps only `cinatra.extensions`), a name that nobody declares is not proof that
// the crossing is gone, so an entry is reported as gone only when its core file no longer
// holds the name as an exact string token at all. The check for NEW crossings runs in
// both cases; in the full tree the stale check is unchanged. The rules live in
// scripts/audit/lib/tool-names-stale-entries.mjs.
//
// The repository case needs the materialized `extensions/` tree (`node
// scripts/ci/sync-dev-extensions.mjs --pinned`). Without it the case is skipped,
// unless CINATRA_REQUIRE_EXTENSIONS=1, which turns a missing tree into a failure.
//
// red-first-pin: counts a name only when an extension registers it and core does not
// red-first-pin: compares the crossings with the recorded list both ways
// red-first-pin: the recorded list may not grow against the base
// red-first-pin: the recorded list does not grow against the base branch
// red-first-pin: seeds the prefix reading once, and then never lets it grow
// red-first-pin: decides a gone prefix entry with missing extensions by its token alone
// red-first-pin: core, served
// red-first-pin: core, refused
// red-first-pin: core, duplicate (the second attempt is refused)
// red-first-pin: extension, served
// red-first-pin: extension, refused
// red-first-pin: extension, duplicate of another extension's name (the second attempt is refused)
// red-first-pin: extension, colliding with a core name (shadowed: not served as the extension's)
// red-first-pin: a connector module's registration (no stamp) is the connector's by the manifest's record, and refused it is nobody's
// red-first-pin: on the primitive-handler road a served key a connector's handler factory produces is the connector's, any other is core's

import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const RECORDED_FILE = "src/lib/__tests__/extension-border-tool-names.recorded.json";
const TEST_FILE = "src/lib/__tests__/extension-border-tool-names.test.ts";

type Reader = (o: { file: string; text: string }) => { value: string; line: number }[];
type Gate = {
  PRODUCT_ROOTS: string[];
  walkProductFiles: (dir: string, acc?: string[], repoRoot?: string | null) => string[];
  exactStringLiterals?: Reader;
  objectLiteralPropertyNames?: Reader;
  exclusiveToolNamePrefixOwners?: (token: string, owners: ReadonlyMap<string, string[]>, coreNames: ReadonlySet<string>) => string[] | null;
};
type FloorGuard = {
  compareFloorWithBase: (o: Record<string, unknown>) => { status: string; ok: boolean; ref?: string; lines: string[] };
  readFileAtBase: (repoRoot: string, ref: string, file: string) => { ok: boolean; reason?: string };
};
const gate = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const floorGuard = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/floor-base-guard.mjs")).href)) as unknown as FloorGuard;

type StaleLib = {
  missingPinnedExtensions: (pinned: Iterable<string>, hasManifest: (scope: string, name: string) => boolean) => string[];
  decidableStale: (
    stale: readonly RecordedEntry[],
    files: readonly { file: string; text: string }[],
    missingPinned: readonly string[],
    readLiterals: (o: { file: string; text: string }) => { value: string; line: number }[],
  ) => RecordedEntry[];
  decidableFresh?: (fresh: readonly Crossing[], missingPinned: readonly string[]) => Crossing[];
};
/** The stale-entry rules live in scripts/audit/lib/tool-names-stale-entries.mjs. */
const staleLib = async () => (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as unknown as StaleLib;

/** The readings of the check: the string tokens (stage of cinatra#4531), the unquoted
 *  property names of object literals and the name prefixes one extension's tools carry (cinatra#5355). */
const READINGS = ["string", "property-name", "prefix"] as const;
type ReadingId = (typeof READINGS)[number];
type Crossing = { file: string; name: string; owners: string[]; lines: number[]; reading?: ReadingId };
type RecordedEntry = { file: string; name: string; issue: string; reading?: ReadingId };
type RecordedDoc = { readings: ReadingId[] | null; entries: RecordedEntry[] };

const readingOf = (e: { reading?: ReadingId }): ReadingId => e.reading ?? "string";
const keyOf = (e: { file: string; name: string; reading?: ReadingId }) =>
  readingOf(e) === "string" ? `${e.file}::${e.name}` : `${e.file}::${e.name} (${readingOf(e)})`;

/** name -> owners, for every name an extension registers and core does not. */
export function extensionToolOwners(
  extensionRegistrations: readonly { name: string; owner: string }[],
  coreNames: ReadonlySet<string>,
): Map<string, string[]> {
  const owners = new Map<string, string[]>();
  for (const { name, owner } of extensionRegistrations) {
    if (coreNames.has(name)) continue;
    const list = owners.get(name) ?? [];
    if (!list.includes(owner)) owners.set(name, [...list, owner].sort());
  }
  return owners;
}

/** One entry of the host's capability plan, as far as the derivation reads it. */
type PlanEntry = {
  registeredName: string;
  ownerPackage: string | null;
  dispatchTarget: { kind: string } | null;
  identityFailure: string | null;
};
type PlanLike = { entries: readonly PlanEntry[]; servable: readonly PlanEntry[] };

/** Who registered each name the host SERVES, on its two tool roads.
 *  The MCP road: the entries of the assembled server's capability plan that `registerTool` accepted
 *  (`plan.servable`). The registrant of an entry is read from its own fields: an entry whose
 *  `dispatchTarget.kind` is `extension-default` or `extension-versioned` carries the provenance the
 *  host stamps on an extension's replayed registration, and its `ownerPackage` is that extension. An
 *  entry without a stamp is planned under the host's identity (`ownerPackage` = the host package,
 *  `dispatchTarget.kind` = `host`); the plan does not tell core from a connector module there, so the
 *  source the product records decides: a name a connector MCP module of the generated manifest
 *  registers (`connectorModuleNames`, slug-keyed) is that connector's, any other is core's. An entry
 *  whose identity failed (`identityFailure`) names no registrant and counts as core's, so it can only
 *  suppress a finding, never make one.
 *  The primitive-handler road (`collectAllPrimitiveHandlers`): a served key a connector primitive
 *  handler factory of the generated manifest produces (`connectorHandlerNames`) is that connector's,
 *  any other key is core's.
 *  A refused, collision-skipped or duplicate attempt is not served and belongs to neither set. */
export function namesByRegistrant(input: {
  plan: PlanLike;
  connectorModuleNames: ReadonlyMap<string, readonly string[]>;
  servedHandlerNames: Iterable<string>;
  connectorHandlerNames: ReadonlyMap<string, readonly string[]>;
}): { coreNames: Set<string>; registrations: { name: string; owner: string }[] } {
  const coreNames = new Set<string>();
  const registrations: { name: string; owner: string }[] = [];
  for (const e of input.plan.servable) {
    const name = e.registeredName;
    if (e.identityFailure === null && e.ownerPackage && /^extension-/.test(e.dispatchTarget?.kind ?? "")) {
      registrations.push({ name, owner: e.ownerPackage });
    } else if (e.identityFailure === null && input.connectorModuleNames.has(name)) {
      for (const slug of input.connectorModuleNames.get(name)!) registrations.push({ name, owner: slug });
    } else {
      coreNames.add(name);
    }
  }
  for (const name of input.servedHandlerNames) {
    const slugs = input.connectorHandlerNames.get(name);
    if (slugs) for (const slug of slugs) registrations.push({ name, owner: slug });
    else coreNames.add(name);
  }
  return { coreNames, registrations };
}

function requireReader() {
  expect(typeof gate.exactStringLiterals, "the border gate exports exactStringLiterals").toBe("function");
  return gate.exactStringLiterals!;
}

function requirePropertyNameReader() {
  expect(typeof gate.objectLiteralPropertyNames, "the border gate exports objectLiteralPropertyNames").toBe("function");
  return gate.objectLiteralPropertyNames!;
}

function requirePrefixOwners() {
  expect(typeof gate.exclusiveToolNamePrefixOwners, "the border gate exports exclusiveToolNamePrefixOwners").toBe("function");
  return gate.exclusiveToolNamePrefixOwners!;
}

/** The gate's reader of one reading. The prefix reading reads the tokens of both other readings. */
function readerOf(reading: ReadingId): Reader {
  if (reading === "string") return requireReader();
  if (reading === "property-name") return requirePropertyNameReader();
  const strings = requireReader();
  const names = requirePropertyNameReader();
  return (o) => [...strings(o), ...names(o)];
}

/** Every string token and every unquoted object-literal property name of the given core files
 *  that is exactly an extension tool name, and every such token that is a name prefix only one
 *  extension's tools carry (`coreNames`: the names core registers). */
export function findToolNameCrossings(
  files: readonly { file: string; text: string }[],
  owners: ReadonlyMap<string, string[]>,
  coreNames: ReadonlySet<string> = new Set(),
): Crossing[] {
  const byKey = new Map<string, Crossing>();
  const prefixOwners = requirePrefixOwners();
  for (const reading of READINGS) {
    const read = readerOf(reading);
    for (const { file, text } of files) {
      for (const { value, line } of read({ file, text })) {
        const own = reading === "prefix" ? prefixOwners(value, owners, coreNames) : owners.get(value);
        if (!own) continue;
        const hit: Crossing = byKey.get(keyOf({ file, name: value, reading })) ?? {
          file,
          name: value,
          owners: own,
          lines: [],
          ...(reading === "string" ? {} : { reading }),
        };
        hit.lines.push(line);
        byKey.set(keyOf(hit), hit);
      }
    }
  }
  return [...byKey.values()].sort((a, b) => keyOf(a).localeCompare(keyOf(b)));
}

export function compareWithRecorded(crossings: readonly Crossing[], recorded: readonly RecordedEntry[]) {
  const found = new Set(crossings.map(keyOf));
  const known = new Set(recorded.map(keyOf));
  return {
    fresh: crossings.filter((c) => !known.has(keyOf(c))),
    stale: recorded.filter((r) => !found.has(keyOf(r))),
  };
}

const isReading = (r: unknown): r is ReadingId => (READINGS as readonly unknown[]).includes(r);

/** The recorded list with its `readings` (null when the list has none). */
export function parseRecordedDoc(text: string): RecordedDoc {
  const doc = JSON.parse(text) as { entries?: unknown; readings?: unknown };
  if (!Array.isArray(doc.entries)) throw new Error("the recorded list has no `entries` array");
  let readings: ReadingId[] | null = null;
  if (doc.readings !== undefined) {
    if (!Array.isArray(doc.readings) || !doc.readings.every(isReading)) {
      throw new Error(`the recorded list's \`readings\` names a reading the check does not have: ${JSON.stringify(doc.readings)}`);
    }
    readings = doc.readings;
  }
  const entries = doc.entries.map((e: RecordedEntry) => {
    if (typeof e?.file !== "string" || typeof e?.name !== "string" || !/^cinatra#\d+$/.test(String(e?.issue))) {
      throw new Error(`a recorded entry needs file, name and issue (cinatra#<n>): ${JSON.stringify(e)}`);
    }
    if (e.reading !== undefined && (!isReading(e.reading) || e.reading === "string")) {
      throw new Error(`a recorded entry names an unknown reading (leave it out for the string reading): ${JSON.stringify(e)}`);
    }
    return { file: e.file, name: e.name, issue: e.issue, ...(e.reading ? { reading: e.reading } : {}) };
  });
  return { readings, entries };
}

export function parseRecorded(text: string): RecordedEntry[] {
  return parseRecordedDoc(text).entries;
}

/** The growth of the list against the base. A reading the base ratchets (its `readings`, or the
 *  string reading alone when the base has none) gains no entry and is not dropped; an entry of a
 *  reading the base does not ratchet is the one-time seed of the change that adds the reading. */
export function recordedGrowth(base: RecordedDoc, head: RecordedDoc): string[] {
  const ratcheted = new Set<ReadingId>(base.readings ?? ["string"]);
  const known = new Set(base.entries.map(keyOf));
  const grown: string[] = [];
  for (const r of ratcheted) {
    if (!(head.readings ?? ["string"]).includes(r)) grown.push(`a reading of the base is gone at the head (the readings are append-only): ${r}`);
  }
  for (const e of head.entries) {
    if (!known.has(keyOf(e)) && ratcheted.has(readingOf(e))) grown.push(keyOf(e));
  }
  return grown.sort();
}

describe("tool-name border: the comparison (made-up packages)", () => {
  it("counts a name only when an extension registers it and core does not", () => {
    const owners = extensionToolOwners(
      [
        { name: "acme_widget_send", owner: "@zz-vendor/acme-connector" },
        { name: "acme_widget_send", owner: "@zz-vendor/acme-connector" },
        { name: "shared_list", owner: "@zz-vendor/acme-connector" },
      ],
      new Set(["shared_list"]),
    );
    expect([...owners]).toEqual([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
  });

  it("reports an exact literal and not a longer literal that contains the name", () => {
    const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
    const text = [
      'const a = "acme_widget_send";',
      "const b = `acme_widget_send`;",
      'const c = "acme_widget_send_v2";',
      'const d = "call acme_widget_send now";',
      "const e = `${x}_widget_send`;",
      "// acme_widget_send in a comment",
    ].join("\n");
    const found = findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners);
    expect(found).toEqual([{ file: "src/lib/zz-core.ts", name: "acme_widget_send", owners: ["@zz-vendor/acme-connector"], lines: [1, 2] }]);
  });

  it("does not report a name core registers itself", () => {
    const owners = extensionToolOwners([{ name: "shared_list", owner: "@zz-vendor/acme-connector" }], new Set(["shared_list"]));
    expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text: 'run("shared_list");' }], owners)).toEqual([]);
  });

  it("compares the crossings with the recorded list both ways", () => {
    const crossings: Crossing[] = [
      { file: "src/a.ts", name: "acme_send", owners: ["@zz/acme-connector"], lines: [3] },
      { file: "src/b.ts", name: "acme_send", owners: ["@zz/acme-connector"], lines: [9] },
    ];
    const { fresh, stale } = compareWithRecorded(crossings, [
      { file: "src/a.ts", name: "acme_send", issue: "cinatra#1" },
      { file: "src/c.ts", name: "acme_send", issue: "cinatra#1" },
    ]);
    expect(fresh.map(keyOf)).toEqual(["src/b.ts::acme_send"]);
    expect(stale.map(keyOf)).toEqual(["src/c.ts::acme_send"]);
  });

  it("the recorded list may not grow against the base", () => {
    const base = [{ file: "src/a.ts", name: "acme_send", issue: "cinatra#1" }];
    const doc = (entries: RecordedEntry[], readings: ReadingId[] | null = null): RecordedDoc => ({ readings, entries });
    expect(recordedGrowth(doc(base), doc([]))).toEqual([]);
    expect(recordedGrowth(doc(base), doc([...base, { file: "src/b.ts", name: "acme_send", issue: "cinatra#1" }]))).toEqual(["src/b.ts::acme_send"]);
    expect(() => parseRecorded('{"entries":[{"file":"src/a.ts","name":"x"}]}')).toThrow(/issue/);
  });

  it("finds an extension tool name written as an unquoted or a quoted property name", () => {
    requirePropertyNameReader();
    const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
    const text = [
      'const a = { acme_widget_send: "discovery" };',
      'const b = { "acme_widget_send": "discovery" };',
      "const c = { acme_widget_send };",
      "const d = { acme_widget_send() { return 1; } };",
    ].join("\n");
    expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners)).toEqual([
      { file: "src/lib/zz-core.ts", name: "acme_widget_send", owners: ["@zz-vendor/acme-connector"], lines: [2] },
      { file: "src/lib/zz-core.ts", name: "acme_widget_send", owners: ["@zz-vendor/acme-connector"], lines: [1, 3, 4], reading: "property-name" },
    ]);
  });

  it("finds an extension tool name written as a numeric property name, by the key JavaScript gives it", () => {
    requirePropertyNameReader();
    const own = ["@zz-vendor/digit-connector"];
    const owners = new Map([["0", own], ["16", own], ["1000", own], ["0.5", own]]);
    const text = ["const a = { 0: h };", "const b = { 0.0: h };", "const c = { 0x10: h };", "const d = { 1e3: h };", "const e = { 1_000: h };", "const f = { .5: h };"].join("\n");
    expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners)).toEqual([
      { file: "src/lib/zz-core.ts", name: "0", owners: own, lines: [1, 2], reading: "property-name" },
      { file: "src/lib/zz-core.ts", name: "0.5", owners: own, lines: [6], reading: "property-name" },
      { file: "src/lib/zz-core.ts", name: "1000", owners: own, lines: [4, 5], reading: "property-name" },
      { file: "src/lib/zz-core.ts", name: "16", owners: own, lines: [3], reading: "property-name" },
    ]);
  });

  it("finds an extension tool name written as a bigint property name, by the key JavaScript gives it", () => {
    requirePropertyNameReader();
    const own = ["@zz-vendor/digit-connector"];
    const owners = new Map([["7", own], ["16", own]]);
    const text = ["const a = { 7n: h };", "const b = { 0x10n: h };"].join("\n");
    expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners)).toEqual([
      { file: "src/lib/zz-core.ts", name: "16", owners: own, lines: [2], reading: "property-name" },
      { file: "src/lib/zz-core.ts", name: "7", owners: own, lines: [1], reading: "property-name" },
    ]);
  });

  it("reports each place once, whatever form its property name has", () => {
    requirePropertyNameReader();
    const own = ["@zz-vendor/acme-connector"];
    const owners = new Map([["acme_widget_send", own], ["0", own]]);
    const text = [
      "const a = { acme_widget_send: h };",
      'const b = { "acme_widget_send": h };',
      'const c = { ["acme_widget_send"]: h };',
      "const d = { [`acme_widget_send`]: h };",
      "const e = { 0: h };",
      'const f = { "0": h };',
    ].join("\n");
    const found = findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners);
    const places = found.flatMap((c) => c.lines.map((line) => `${c.name}@${line}`));
    expect(places.sort()).toEqual(["0@5", "0@6", "acme_widget_send@1", "acme_widget_send@2", "acme_widget_send@3", "acme_widget_send@4"]);
  });

  describe("an object literal that is an assignment target is not read", () => {
    const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
    const found = (text: string) => {
      requirePropertyNameReader();
      return findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners);
    };
    it("on the left side of an assignment", () => {
      expect(found("({ acme_widget_send: x } = s);")).toEqual([]);
      expect(found("({ acme_widget_send } = s);")).toEqual([]);
    });
    it("on the left side of a compound or logical assignment", () => {
      expect(found("({ acme_widget_send: x } ||= s);")).toEqual([]);
      expect(found("({ acme_widget_send: x } += s);")).toEqual([]);
    });
    it("nested in an object target", () => {
      expect(found("({ a: { acme_widget_send: x } } = s);")).toEqual([]);
      expect(found("({ ...{ acme_widget_send: x } } = s);")).toEqual([]);
    });
    it("nested in an array target", () => {
      expect(found("[{ acme_widget_send: x }] = s;")).toEqual([]);
      expect(found("[a, ...{ acme_widget_send: x }] = s;")).toEqual([]);
    });
    it("as the target of for-of", () => {
      expect(found("for ({ acme_widget_send: x } of list) {}")).toEqual([]);
    });
    it("as the target of for-in", () => {
      expect(found("for ({ acme_widget_send: x } in o) {}")).toEqual([]);
    });
    it("wrapped in parentheses, as, satisfies or a non-null mark", () => {
      expect(found("(({ acme_widget_send: x }) = s);")).toEqual([]);
      expect(found("(({ acme_widget_send: x } as T) = s);")).toEqual([]);
      expect(found("(({ acme_widget_send: x } satisfies T) = s);")).toEqual([]);
      expect(found("(({ acme_widget_send: x }!) = s);")).toEqual([]);
    });
    it("a default value inside a target is an object being built and is read", () => {
      expect(found("({ a = { acme_widget_send: 1 } } = s);").map((c) => c.lines)).toEqual([[1]]);
      expect(found("({ a: x = { acme_widget_send: 1 } } = s);").map((c) => c.lines)).toEqual([[1]]);
      expect(found("[x = { acme_widget_send: 1 }] = s;").map((c) => c.lines)).toEqual([[1]]);
      expect(found("({ acme_widget_send: x } = { acme_widget_send: 1 });").map((c) => c.lines)).toEqual([[1]]);
    });
  });

  it("does not read a property name that is no extension tool, or a name outside an object literal", () => {
    requirePropertyNameReader();
    const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
    const text = [
      'const a = { zz_other_tool: "discovery", acme_widget_send_v2: 1 };',
      "type T = { acme_widget_send: string };",
      "const { acme_widget_send: x } = y;",
      "y.acme_widget_send();",
    ].join("\n");
    expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], owners)).toEqual([]);
  });

  it("does not read a property name in a test file", () => {
    requirePropertyNameReader();
    const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
    const root = mkdtempSync(path.join(tmpdir(), "zz-tool-names-"));
    try {
      mkdirSync(path.join(root, "src", "lib", "__tests__"), { recursive: true });
      writeFileSync(path.join(root, "src", "lib", "__tests__", "zz-core.test.ts"), 'const a = { acme_widget_send: "x" };\n');
      writeFileSync(path.join(root, "src", "lib", "zz-core.spec.ts"), 'const a = { acme_widget_send: "x" };\n');
      writeFileSync(path.join(root, "src", "lib", "zz-core.ts"), 'const a = { acme_widget_send: "x" };\n');
      const files = gate.walkProductFiles(path.join(root, "src"), [], root).map((abs) => ({
        file: path.relative(root, abs).split(path.sep).join("/"),
        text: readFileSync(abs, "utf8"),
      }));
      expect(findToolNameCrossings(files, owners).map(keyOf)).toEqual(["src/lib/zz-core.ts::acme_widget_send (property-name)"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a recorded property-name entry whose crossing is gone as stale", () => {
    requirePropertyNameReader();
    const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
    const files = [{ file: "src/lib/zz-core.ts", text: 'const a = { other_key: "x" };\nrun("acme_widget_send");' }];
    const recorded = parseRecorded(
      JSON.stringify({
        readings: ["string", "property-name"],
        entries: [
          { file: "src/lib/zz-core.ts", name: "acme_widget_send", issue: "cinatra#1" },
          { file: "src/lib/zz-core.ts", name: "acme_widget_send", issue: "cinatra#1", reading: "property-name" },
        ],
      }),
    );
    const { fresh, stale } = compareWithRecorded(findToolNameCrossings(files, owners), recorded);
    expect(fresh).toEqual([]);
    expect(stale.map(keyOf)).toEqual(["src/lib/zz-core.ts::acme_widget_send (property-name)"]);
  });

  it("seeds a reading the base list does not name once, and then never lets it grow", () => {
    requirePropertyNameReader();
    const str = { file: "src/a.ts", name: "acme_send", issue: "cinatra#1" };
    const prop: RecordedEntry = { file: "src/b.ts", name: "acme_send", issue: "cinatra#1", reading: "property-name" };
    const prop2: RecordedEntry = { file: "src/c.ts", name: "acme_send", issue: "cinatra#1", reading: "property-name" };
    const both: ReadingId[] = ["string", "property-name"];
    // The base has no `readings`: it ratchets the string reading; the property-name entries are the seed.
    expect(recordedGrowth({ readings: null, entries: [str] }, { readings: both, entries: [str, prop] })).toEqual([]);
    // A string entry is still growth in the seeding change.
    expect(recordedGrowth({ readings: null, entries: [str] }, { readings: both, entries: [str, { ...str, file: "src/d.ts" }, prop] })).toEqual(["src/d.ts::acme_send"]);
    // Once the base names the reading it gains no entry, also after its last entry left.
    expect(recordedGrowth({ readings: both, entries: [str, prop] }, { readings: both, entries: [str, prop, prop2] })).toEqual(["src/c.ts::acme_send (property-name)"]);
    expect(recordedGrowth({ readings: both, entries: [str] }, { readings: both, entries: [str, prop] })).toEqual(["src/b.ts::acme_send (property-name)"]);
    // A reading of the base is never dropped.
    expect(recordedGrowth({ readings: both, entries: [str] }, { readings: null, entries: [str] })).toEqual([
      "a reading of the base is gone at the head (the readings are append-only): property-name",
    ]);
    expect(() => parseRecordedDoc('{"readings":["zz"],"entries":[]}')).toThrow(/reading/);
    expect(() => parseRecordedDoc('{"entries":[{"file":"src/a.ts","name":"x","issue":"cinatra#1","reading":"zz"}]}')).toThrow(/reading/);
  });

  describe("the prefix reading: a name prefix only one extension's tools carry", () => {
    const own = ["@zz-vendor/acme-connector"];
    const owners = new Map([
      ["acme_widget_send", own],
      ["acme_widget_list", own],
      ["beta_send", ["@zz-vendor/beta-connector"]],
    ]);
    const prefixes = (text: string, file = "src/lib/zz-core.ts", ownerMap: ReadonlyMap<string, string[]> = owners, core: ReadonlySet<string> = new Set()) =>
      findToolNameCrossings([{ file, text }], ownerMap, core)
        .filter((c) => c.reading === "prefix")
        .map((c) => `${c.name}@${c.lines.join(",")}`);

    it("finds a prefix in double quotes", () => {
      expect(prefixes('if (name.startsWith("acme_")) run();')).toEqual(["acme_@1"]);
    });
    it("finds a prefix in single quotes", () => {
      expect(prefixes("if (name.startsWith('acme_')) run();")).toEqual(["acme_@1"]);
    });
    it("finds a prefix in a template without a substitution", () => {
      expect(prefixes("if (name.startsWith(`acme_`)) run();")).toEqual(["acme_@1"]);
    });
    it("finds a prefix in a list of prefixes", () => {
      expect(prefixes('const p = { slug: "x", prefixes: ["acme_"] };')).toEqual(["acme_@1"]);
    });
    it("finds a prefix written as a quoted property name", () => {
      expect(prefixes('const p = { "acme_": "x" };')).toEqual(["acme_@1"]);
    });
    it("finds a prefix written as a computed string property name", () => {
      expect(prefixes('const p = { ["acme_"]: "x" };')).toEqual(["acme_@1"]);
    });
    it("finds a prefix written as an unquoted property name", () => {
      expect(prefixes('const p = { acme_: "x" };')).toEqual(["acme_@1"]);
    });
    it("finds a prefix written as JSX text", () => {
      expect(prefixes("const p = <b>acme_</b>;", "src/lib/zz-core.tsx")).toEqual(["acme_@1"]);
    });
    it("finds a prefix of more than one name part", () => {
      expect(prefixes('n.startsWith("acme_widget_");')).toEqual(["acme_widget_@1"]);
    });
    it("finds a prefix that ends in another separator than _", () => {
      const dotted = new Map([["acme.widget.send", own]]);
      expect(prefixes('n.startsWith("acme.");', undefined, dotted)).toEqual(["acme.@1"]);
    });
    it("reports the prefix with its owners, and one extension named by package and by folder is one owner", () => {
      const both = new Map([
        ["acme_widget_send", ["@zz-vendor/acme-connector"]],
        ["acme_widget_list", ["acme-connector"]],
      ]);
      expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text: 'n.startsWith("acme_");' }], both)).toEqual([
        { file: "src/lib/zz-core.ts", name: "acme_", owners: ["@zz-vendor/acme-connector", "acme-connector"], lines: [1], reading: "prefix" },
      ]);
    });

    it("does not read a token that ends inside a name part (an ordinary word or slug)", () => {
      expect(prefixes('const a = "acme"; const b = "acme_widget"; const c = { acme: 1 };')).toEqual([]);
    });
    it("does not read a prefix inside a longer string, or the head of a template with a substitution", () => {
      expect(prefixes('const a = "use acme_ tools"; const b = `acme_${verb}`;')).toEqual([]);
    });
    it("does not read a prefix that the tools of two extensions carry", () => {
      const shared = new Map([
        ["acme_send", ["@zz-vendor/acme-connector"]],
        ["acme_list", ["@zz-vendor/beta-connector"]],
      ]);
      expect(prefixes('n.startsWith("acme_");', undefined, shared)).toEqual([]);
    });
    it("does not read a prefix that a name core registers carries", () => {
      expect(prefixes('n.startsWith("acme_");', undefined, owners, new Set(["acme_core_status"]))).toEqual([]);
    });
    it("does not read a prefix that no tool carries", () => {
      expect(prefixes('n.startsWith("zz_"); n.startsWith("permissions_");')).toEqual([]);
    });
    it("reads a whole tool name once, by the string reading", () => {
      const tail = new Map([["acme_", own], ["acme_send", own]]);
      expect(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text: 'run("acme_");' }], tail).map(keyOf)).toEqual(["src/lib/zz-core.ts::acme_"]);
    });

    it("reports a recorded prefix entry whose crossing is gone as stale", () => {
      const recorded = parseRecorded(
        JSON.stringify({
          readings: ["string", "property-name", "prefix"],
          entries: [
            { file: "src/lib/zz-core.ts", name: "acme_", issue: "cinatra#1", reading: "prefix" },
            { file: "src/lib/zz-core.ts", name: "beta_", issue: "cinatra#1", reading: "prefix" },
          ],
        }),
      );
      const files = [{ file: "src/lib/zz-core.ts", text: 'n.startsWith("acme_"); n.startsWith("gamma_");' }];
      const { fresh, stale } = compareWithRecorded(findToolNameCrossings(files, owners), recorded);
      expect(fresh).toEqual([]);
      expect(stale.map(keyOf)).toEqual(["src/lib/zz-core.ts::beta_ (prefix)"]);
    });

    it("seeds the prefix reading once, and then never lets it grow", () => {
      const prefix: RecordedEntry = { file: "src/a.ts", name: "acme_", issue: "cinatra#1", reading: "prefix" };
      const before: ReadingId[] = ["string", "property-name"];
      const after: ReadingId[] = ["string", "property-name", "prefix"];
      expect(recordedGrowth({ readings: before, entries: [] }, { readings: after, entries: [prefix] })).toEqual([]);
      expect(recordedGrowth({ readings: after, entries: [] }, { readings: after, entries: [prefix] })).toEqual(["src/a.ts::acme_ (prefix)"]);
    });
  });
});

describe("tool-name border: whose names the host serves, read from the real plan builder (made-up registrations)", () => {
  type Server = { registerTool: (name: string, config: unknown, cb: () => unknown) => unknown };
  const VALID = () => ({ inputSchema: z.object({}) });
  // A raw JSON Schema: no Standard Schema, so the SDK's registerTool rejects it at registration.
  const REJECTED = () => ({ inputSchema: { type: "object" } });
  /** The config an extension's replayed registration carries: the provenance the host stamps. */
  const stamped = async (pkg: string, name: string, base: Record<string, unknown>) => {
    const { primitiveProvenanceStamp } = await import("@cinatra-ai/mcp-server/capability-plan");
    return {
      ...base,
      ...primitiveProvenanceStamp({
        ownerPackage: pkg,
        resolvedVersion: "1.0.0",
        dispatchTarget: { kind: "extension-default", packageName: pkg, version: "1.0.0", name },
      }),
    };
  };
  /** Registers like the product's pass: a refused registration is caught and the pass goes on. */
  const tryRegister = (server: Server, name: string, config: unknown) => {
    try {
      server.registerTool(name, config, () => ({ content: [] }));
    } catch {
      // refused: the plan records the outcome
    }
  };
  /** The plan the product's builder (`createMcpRuntimeServer`) hands over for these registrations. */
  const planOf = async (register: (server: Server) => Promise<void>): Promise<PlanLike> => {
    const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
    let plan: PlanLike | undefined;
    await createMcpRuntimeServer({
      name: "zz-mcp-server",
      version: "0.0.0",
      registerCapabilities: (server) => register(server as unknown as Server),
      onCapabilityPlan: (p) => {
        plan = p;
      },
    });
    expect(plan).toBeDefined();
    return plan!;
  };
  const sets = (plan: PlanLike, extra: Partial<Parameters<typeof namesByRegistrant>[0]> = {}) => {
    const { coreNames, registrations } = namesByRegistrant({
      plan,
      connectorModuleNames: new Map(),
      servedHandlerNames: [],
      connectorHandlerNames: new Map(),
      ...extra,
    });
    return { coreNames, owners: extensionToolOwners(registrations, coreNames) };
  };
  const ACME = "@zz-vendor/acme-connector";

  // registrant x outcome -> core set / extension set
  const table: { row: string; register: (s: Server) => Promise<void>; core: string[]; extension: [string, string[]][] }[] = [
    { row: "core, served", register: async (s) => tryRegister(s, "zz_core_status", VALID()), core: ["zz_core_status"], extension: [] },
    { row: "core, refused", register: async (s) => tryRegister(s, "zz_core_bad", REJECTED()), core: [], extension: [] },
    {
      row: "core, duplicate (the second attempt is refused)",
      register: async (s) => {
        tryRegister(s, "zz_core_twice", VALID());
        tryRegister(s, "zz_core_twice", VALID());
      },
      core: ["zz_core_twice"],
      extension: [],
    },
    { row: "extension, served", register: async (s) => tryRegister(s, "acme_send", await stamped(ACME, "acme_send", VALID())), core: [], extension: [["acme_send", [ACME]]] },
    { row: "extension, refused", register: async (s) => tryRegister(s, "acme_bad", await stamped(ACME, "acme_bad", REJECTED())), core: [], extension: [] },
    {
      row: "extension, duplicate of another extension's name (the second attempt is refused)",
      register: async (s) => {
        tryRegister(s, "acme_send", await stamped(ACME, "acme_send", VALID()));
        tryRegister(s, "acme_send", await stamped("@zz-vendor/beta-connector", "acme_send", VALID()));
      },
      core: [],
      extension: [["acme_send", [ACME]]],
    },
    {
      row: "extension, colliding with a core name (shadowed: not served as the extension's)",
      register: async (s) => {
        tryRegister(s, "zz_core_status", VALID());
        tryRegister(s, "zz_core_status", await stamped(ACME, "zz_core_status", VALID()));
      },
      core: ["zz_core_status"],
      extension: [],
    },
  ];
  for (const { row, register, core, extension } of table) {
    it(`${row}`, async () => {
      const { coreNames, owners } = sets(await planOf(register));
      // The runtime server's own reserved built-in is core's in every row.
      expect([...coreNames].sort()).toEqual([...core, "system_screen_lookup"].sort());
      expect([...owners]).toEqual(extension);
    });
  }

  it("a connector module's registration (no stamp) is the connector's by the manifest's record, and refused it is nobody's", async () => {
    const plan = await planOf(async (s) => {
      tryRegister(s, "zz_mod_list", VALID());
      tryRegister(s, "zz_mod_bad", REJECTED());
    });
    const { coreNames, owners } = sets(plan, { connectorModuleNames: new Map([["zz_mod_list", ["acme-connector"]], ["zz_mod_bad", ["acme-connector"]]]) });
    expect([...coreNames]).toEqual(["system_screen_lookup"]);
    expect([...owners]).toEqual([["zz_mod_list", ["acme-connector"]]]);
  });

  it("on the primitive-handler road a served key a connector's handler factory produces is the connector's, any other is core's", async () => {
    const plan = await planOf(async () => undefined);
    const { coreNames, owners } = sets(plan, {
      servedHandlerNames: ["acme_handler_get", "zz_core_handler_get"],
      connectorHandlerNames: new Map([["acme_handler_get", ["acme-connector"]]]),
    });
    expect([...coreNames].sort()).toEqual(["system_screen_lookup", "zz_core_handler_get"]);
    expect([...owners]).toEqual([["acme_handler_get", ["acme-connector"]]]);
  });

  it("a served extension tool beside a refused one of the same extension: the prefix in core is a finding", async () => {
    const plan = await planOf(async (s) => {
      tryRegister(s, "acme_send", await stamped(ACME, "acme_send", VALID()));
      tryRegister(s, "acme_bad", await stamped(ACME, "acme_bad", REJECTED()));
    });
    const { coreNames, owners } = sets(plan);
    const files = [{ file: "src/lib/zz-core.ts", text: 'if (name.startsWith("acme_")) run();' }];
    expect(findToolNameCrossings(files, owners, coreNames).map(keyOf)).toEqual(["src/lib/zz-core.ts::acme_ (prefix)"]);
  });

  it("an extension name that collides with a core name is core's: neither the name nor its prefix is a finding", async () => {
    const plan = await planOf(async (s) => {
      tryRegister(s, "zz_core_status", VALID());
      tryRegister(s, "zz_core_status", await stamped(ACME, "zz_core_status", VALID()));
      tryRegister(s, "zz_core_send", await stamped(ACME, "zz_core_send", VALID()));
    });
    const { coreNames, owners } = sets(plan);
    const files = [{ file: "src/lib/zz-core.ts", text: 'run("zz_core_status"); n.startsWith("zz_core_");' }];
    expect(findToolNameCrossings(files, owners, coreNames).map(keyOf)).toEqual([]);
  });
});

describe("tool-name border: the stale check when pinned extensions are missing (made-up packages)", () => {
  const has = (present: string[]) => (scope: string, name: string) => present.includes(`@${scope}/${name}`);
  const recorded: RecordedEntry[] = [
    { file: "src/a.ts", name: "acme_send", issue: "cinatra#1" },
    { file: "src/c.ts", name: "acme_list", issue: "cinatra#1" },
  ];
  const files = [{ file: "src/a.ts", text: 'run("acme_send");' }, { file: "src/c.ts", text: 'run("other_thing");' }];
  const reader = (o: { file: string; text: string }) => requireReader()(o);

  it("reads a pinned extension as missing when its manifest is not on disk", async () => {
    const { missingPinnedExtensions } = await staleLib();
    const pinned = ["@zz/acme-connector", "@zz/beta-connector", "not-scoped"];
    expect(missingPinnedExtensions(pinned, has(["@zz/acme-connector", "@zz/beta-connector"]))).toEqual(["not-scoped"]);
    expect(missingPinnedExtensions(pinned, has(["@zz/acme-connector"]))).toEqual(["@zz/beta-connector", "not-scoped"]);
    expect(missingPinnedExtensions(["@zz/acme-connector"], has(["@zz/acme-connector"]))).toEqual([]);
  });

  it("does not report an entry as gone when it cannot be decided", async () => {
    const { decidableStale } = await staleLib();
    const stale = compareWithRecorded([], [recorded[0]]).stale;
    expect(decidableStale(stale, files, ["@zz/beta-connector"], reader)).toEqual([]);
  });

  it("still reports an entry whose core file no longer names the tool, or is gone", async () => {
    const { decidableStale } = await staleLib();
    const stale = compareWithRecorded([], [...recorded, { file: "src/gone.ts", name: "acme_send", issue: "cinatra#1" }]).stale;
    expect(decidableStale(stale, files, ["@zz/beta-connector"], reader).map(keyOf)).toEqual(["src/c.ts::acme_list", "src/gone.ts::acme_send"]);
  });

  it("does not count a longer token that contains the name as the name", async () => {
    const { decidableStale } = await staleLib();
    const stale = compareWithRecorded([], [recorded[0]]).stale;
    const longer = [{ file: "src/a.ts", text: 'run("acme_send_v2");' }];
    expect(decidableStale(stale, longer, ["@zz/beta-connector"], reader).map(keyOf)).toEqual(["src/a.ts::acme_send"]);
  });

  it("still finds a new crossing", async () => {
    const { decidableStale } = await staleLib();
    const owners = new Map([["acme_send", ["@zz/acme-connector"]]]);
    const newFiles = [{ file: "src/new.ts", text: 'run("acme_send");' }];
    const found = findToolNameCrossings(newFiles, owners);
    const { fresh, stale } = compareWithRecorded(found, []);
    expect(fresh.map(keyOf)).toEqual(["src/new.ts::acme_send"]);
    expect(decidableStale(stale, newFiles, ["@zz/beta-connector"], reader)).toEqual([]);
  });

  it("decides a new prefix crossing only with every pinned extension on disk", async () => {
    const { decidableFresh } = await staleLib();
    expect(typeof decidableFresh, "tool-names-stale-entries.mjs exports decidableFresh").toBe("function");
    const fresh: Crossing[] = [
      { file: "src/a.ts", name: "acme_send", owners: ["@zz/acme-connector"], lines: [1] },
      { file: "src/a.ts", name: "acme_send", owners: ["@zz/acme-connector"], lines: [2], reading: "property-name" },
      { file: "src/a.ts", name: "acme_", owners: ["@zz/acme-connector"], lines: [3], reading: "prefix" },
    ];
    expect(decidableFresh!(fresh, []).map(keyOf)).toEqual(fresh.map(keyOf));
    expect(decidableFresh!(fresh, ["@zz/beta-connector"]).map(keyOf)).toEqual(["src/a.ts::acme_send", "src/a.ts::acme_send (property-name)"]);
  });

  it("decides a gone prefix entry with missing extensions by its token alone", async () => {
    const { decidableStale } = await staleLib();
    const stale: RecordedEntry[] = [
      { file: "src/a.ts", name: "acme_", issue: "cinatra#1", reading: "prefix" },
      { file: "src/c.ts", name: "acme_", issue: "cinatra#1", reading: "prefix" },
    ];
    const prefixFiles = [{ file: "src/a.ts", text: "const p = { acme_: 1 };" }, { file: "src/c.ts", text: 'run("acme");' }];
    expect(decidableStale(stale, prefixFiles, ["@zz/beta-connector"], readerOf("prefix")).map(keyOf)).toEqual(["src/c.ts::acme_ (prefix)"]);
  });

  it("with every pinned extension on disk, every stale entry is reported as before", async () => {
    const { decidableStale, missingPinnedExtensions } = await staleLib();
    const stale = compareWithRecorded([], recorded).stale;
    expect(decidableStale(stale, files, [], reader).map(keyOf)).toEqual(["src/a.ts::acme_send", "src/c.ts::acme_list"]);
    expect(decidableStale(stale, files, missingPinnedExtensions(["@zz/acme-connector"], has(["@zz/acme-connector"])), reader)).toEqual(stale);
  });
});

function hasInstalledExtensions(root: string): boolean {
  const dir = path.join(root, "extensions");
  if (!existsSync(dir)) return false;
  return readdirSync(dir).some((scope) => {
    const scopeDir = path.join(dir, scope);
    try {
      return readdirSync(scopeDir).some((name) => existsSync(path.join(scopeDir, name, "package.json")));
    } catch {
      return false;
    }
  });
}

/** The extensions both pin files name, against `extensions/<scope>/<name>/package.json`. */
async function pinnedExtensionsMissingOnDisk(): Promise<string[]> {
  const mod = (await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/src/cinatra-dev-extensions.mjs")).href)) as {
    loadDevExtensionPins: (repoRoot: string) => Map<string, unknown>;
  };
  const pinned = [...mod.loadDevExtensionPins(REPO_ROOT).keys()];
  expect(pinned.length, "the pin files name extensions").toBeGreaterThan(0);
  const { missingPinnedExtensions } = await staleLib();
  return missingPinnedExtensions(pinned, (scope, name) => existsSync(path.join(REPO_ROOT, "extensions", scope, name, "package.json")));
}

const REQUIRE_EXTENSIONS = process.env.CINATRA_REQUIRE_EXTENSIONS === "1";
const HAS_EXTENSIONS = hasInstalledExtensions(REPO_ROOT);

/** A server that records each registered tool name and accepts every other call. */
function recordingServer(onTool: (name: string) => void): never {
  return new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "registerTool") return (name: string) => void onTool(name);
        if (prop === "then") return undefined;
        return () => undefined;
      },
    },
  ) as never;
}

async function loadFactory(slug: string, entry: { load: () => Promise<unknown>; factory: string }) {
  const { isDegradedExtensionLoad } = await import("@/lib/extension-load-guard");
  const ns = await entry.load();
  if (isDegradedExtensionLoad(ns)) throw new Error(`"${slug}": the pinned module did not load (${ns.reason})`);
  const factory = (ns as Record<string, unknown>)[entry.factory];
  if (typeof factory !== "function") throw new Error(`"${slug}": "${entry.factory}" is not an exported function`);
  return factory as (...args: unknown[]) => unknown;
}

/** Every tool the extensions register, with its owner, and the names core registers itself: who
 *  registered each name the host serves (namesByRegistrant). */
async function readRegisteredTools() {
  // The boot wiring that runs before activation, as src/instrumentation.node.ts imports it.
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);

  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const results = await loadStaticBundleExtensions();
  const failed = results.filter((r) => r.status === "failed");
  expect(failed.map((r) => `${r.packageName}: ${String((r as { error?: unknown }).error ?? (r as { reason?: string }).reason)}`)).toEqual([]);

  // The registration source the product records for a registration without a stamp: the
  // slug-keyed connector entries of the generated manifest, each loaded as the host loads it.
  const { GENERATED_CONNECTOR_MCP_MODULES, GENERATED_CONNECTOR_PRIMITIVE_HANDLERS } = await import("@/lib/generated/extensions.server");
  const add = (map: Map<string, string[]>, name: string, slug: string) => map.set(name, [...(map.get(name) ?? []), slug]);
  const connectorModuleNames = new Map<string, string[]>();
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_MCP_MODULES)) {
    const mod = (await loadFactory(slug, entry))({}) as { registerCapabilities: (s: never) => unknown };
    await mod.registerCapabilities(recordingServer((name) => add(connectorModuleNames, name, slug)));
  }
  const connectorHandlerNames = new Map<string, string[]>();
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_PRIMITIVE_HANDLERS)) {
    const handlers = (await loadFactory(slug, entry))() as Record<string, unknown>;
    for (const name of Object.keys(handlers)) add(connectorHandlerNames, name, slug);
  }

  // The MCP road: the host's server assembled the way the product assembles it,
  // `createMcpRuntimeServer` (the one builder of the mount, the delegated-chat plan and an agent
  // run's served names) with the host's registration pass. Its capability plan records every
  // `registerTool` call at the server's one choke point, the reserved built-ins the runtime server
  // registers after the pass included, with the outcome of each.
  const { registerAllCapabilities } = await import("@/lib/mcp-server");
  const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
  let plan: PlanLike | undefined;
  await createMcpRuntimeServer({
    name: "cinatra-mcp-server",
    version: "0.2.0",
    registerCapabilities: registerAllCapabilities,
    onCapabilityPlan: (p) => {
      plan = p;
    },
  });
  expect(plan, "the runtime server hands over its capability plan").toBeDefined();
  // The primitive-handler road: the map the chat assistant's function tools and the agent
  // passthrough serve (`collectAllPrimitiveHandlers`).
  const { collectAllPrimitiveHandlers } = await import("@/lib/primitive-handlers");
  const servedHandlerNames = Object.keys(await collectAllPrimitiveHandlers());
  return { ...namesByRegistrant({ plan: plan!, connectorModuleNames, servedHandlerNames, connectorHandlerNames }), packs: results.length };
}

function coreFiles(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const root of gate.PRODUCT_ROOTS) {
    for (const abs of gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT)) {
      out.push({ file: path.relative(REPO_ROOT, abs).split(path.sep).join("/"), text: readFileSync(abs, "utf8") });
    }
  }
  return out;
}

/** The host's registration is read once per run: the boot loader activates each extension once. */
let registeredToolsRead: ReturnType<typeof readRegisteredTools> | undefined;
const registeredTools = () => (registeredToolsRead ??= readRegisteredTools());

describe.skipIf(!HAS_EXTENSIONS && !REQUIRE_EXTENSIONS)("tool-name border: the repository", () => {
  it("core's names are every name the host's assembled MCP server registers: a prefix a core tool carries is no finding", async () => {
    requirePrefixOwners();
    const { coreNames } = await registeredTools();
    // A made-up extension tool beside the runtime server's own reserved built-in `system_screen_lookup`,
    // which the runtime server registers after the registration pass.
    const owners = new Map([["system_screen_export", ["@zz-vendor/acme-connector"]]]);
    const files = [{ file: "src/lib/zz-core.ts", text: 'if (name.startsWith("system_screen_")) run();' }];
    // Without core's names the prefix would be the made-up extension's alone.
    expect(findToolNameCrossings(files, owners).map(keyOf)).toEqual(["src/lib/zz-core.ts::system_screen_ (prefix)"]);
    expect(findToolNameCrossings(files, owners, coreNames).map(keyOf), "core registers a tool that starts with the prefix").toEqual([]);
  }, 300_000);

  it("core names no extension tool outside the recorded list, and the list holds no gone entry", async () => {
    expect(HAS_EXTENSIONS, "CINATRA_REQUIRE_EXTENSIONS=1 but extensions/<scope>/<name>/package.json is absent: the sync did not run").toBe(true);
    requireReader();
    const { registrations, coreNames } = await registeredTools();
    const owners = extensionToolOwners(registrations, coreNames);
    expect(owners.size, "the extensions register tools (the universe is not empty)").toBeGreaterThan(0);

    const files = coreFiles();
    const crossings = findToolNameCrossings(files, owners, coreNames);
    const recordedDoc = parseRecordedDoc(readFileSync(path.join(REPO_ROOT, RECORDED_FILE), "utf8"));
    expect(recordedDoc.readings, `${RECORDED_FILE} names every reading of the check in \`readings\``).toEqual([...READINGS]);
    const recorded = recordedDoc.entries;
    const { fresh: undecidedFresh, stale: undecided } = compareWithRecorded(crossings, recorded);
    const missingPinned = await pinnedExtensionsMissingOnDisk();
    const { decidableStale, decidableFresh } = await staleLib();
    expect(typeof decidableFresh, "tool-names-stale-entries.mjs exports decidableFresh").toBe("function");
    const fresh = decidableFresh!(undecidedFresh, missingPinned);
    // Each entry is decided with the reader of its own reading.
    const stale = READINGS.flatMap((reading) =>
      decidableStale(
        undecided.filter((r) => readingOf(r) === reading),
        files,
        missingPinned,
        readerOf(reading),
      ),
    );
    expect(
      fresh.map((c) => `${c.file}:${c.lines.join(",")} names "${c.name}" (${c.owners.join(", ")})`),
      "core calls an extension's tool by its name; behaviour follows what the extension registers, never its tool names",
    ).toEqual([]);
    expect(stale.map((r) => `${keyOf(r)} (${r.issue})`), `the crossing is gone: remove the entry from ${RECORDED_FILE}`).toEqual([]);
  }, 300_000);

  it("the recorded list does not grow against the base branch", () => {
    const head = parseRecordedDoc(readFileSync(path.join(REPO_ROOT, RECORDED_FILE), "utf8"));
    const result = floorGuard.compareFloorWithBase({
      gate: "extension-border-tool-names",
      floorPath: RECORDED_FILE,
      headFloor: head,
      parse: (text: string) => parseRecordedDoc(text),
      grown: recordedGrowth,
      repoRoot: REPO_ROOT,
    });
    // The change that introduces this test has neither file on its base: its list is the seed.
    if (result.status === "unreadable" && result.ref) {
      const list = floorGuard.readFileAtBase(REPO_ROOT, result.ref, RECORDED_FILE);
      const test = floorGuard.readFileAtBase(REPO_ROOT, result.ref, TEST_FILE);
      if (!list.ok && !test.ok && !/did not resolve/.test(list.reason ?? "")) return;
    }
    expect(result.ok, result.lines.join("\n")).toBe(true);
  });
});
