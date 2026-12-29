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
//   3. The host's MCP registration pass (`registerAllCapabilities`) runs against a
//      recording server. A name that pass registers more often than the extension
//      roads account for is registered by core itself and is not an extension's.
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
// computed string property name, an unquoted property name) that is a prefix of extension tool
// names, through the gate's `isExtensionToolNamePrefix`. Two sets, both of names the host SERVES,
// read from the host's own pass (servedToolNames): on the MCP road, the servable entries of the
// capability plan of the host's server assembled as the product assembles it, each registration
// attempt one entry in call order; on the primitive-handler road, the keys of the served handler
// map. S is every served name. E is a served name that an extension's own registration produced:
// an entry the host stamped for an extension's replayed tool, the entry of a call a connector
// module made (the modules the product's own loader builds with the host's options), or a handler
// key whose served handler is the connector map's. A name the product skips for an extension (a
// reserved or already registered name), a refused attempt and core's own registration are not in
// E. A token is a prefix when it ends where a name part ends (its last character is no letter and
// no digit, as in `gmail_`), a name in E starts with it and is longer, and no name in S outside E
// starts with it. Who owns the names does not matter: a prefix that several extensions share is a
// prefix. A token that ends inside a name part (`gmail`, `crm_list`) is an ordinary word or slug
// and is not read. A prefix entry of the recorded list carries the `count` of its tokens in the
// file: more fails as growth, fewer is stale and fails until the count is lowered. The prefix
// reading is judged only with every pinned extension on disk; otherwise its case is skipped by
// name and nothing of it is judged.
// A TOOL NAME BUILT AT RUN TIME (cinatra#5490, a stage of the prefix reading): the prefix reading
// also reads the head text of every template with a substitution, tagged or not (`acme_` of
// `` `acme_${verb}` ``), in the same files, with `typescript`'s `createSourceFile`
// (`templateHeads` of scripts/ci/lib/template-heads.mjs), by the same rule and the same two sets. A concatenation whose head is a string
// literal (`"acme_" + verb`) is read already: the literal is a whole string token of the first
// reading. The real names use one separator, `_`; the rule takes any character that is no letter
// and no digit, so a head ends exactly at a name-part boundary, and a head that a name core serves
// also starts with (`blog_`, `email_` today) is no finding.
// THE JSON-KEY READING (cinatra#5355, stage 3): the JSON files the gate's JSON rules read (`.json`
// files of `src/` and `packages/` by isProductJsonFile, with the generated inventories and the
// design fixture tree skipped; the root's direct children by rootJsonFiles; `config/` by
// configJsonFiles), through the gate's reader `jsonObjectKeys`: every object key at any depth and
// inside arrays, as `JSON.parse` gives it (a byte order mark dropped; a tsconfig or jsconfig through
// TypeScript's config reader), counted as the string reading counts a token. A JSON file that does
// not parse fails the check with its name. The other readings do not read JSON files, and this
// reading reads no source file. No JSON file in these places holds an extension tool name as a key
// today, so the reading lands with no recorded entry.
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
// STATED LIMITS (not read): a tool name built at run time other than from a fixed head that is a
// prefix (below); a name held in a variable, in a type, interface or class member, or as any other
// computed name
// (`[0]`, `[-1]`, `[key]`); an unquoted name in destructuring patterns, in declarations,
// parameters and assignments (a quoted name there is a string token and is read by the
// first reading); a name in a regular expression; the tools of external
// MCP toolboxes (their names come from the remote site at run time); the tools the host
// derives from published agents (read from the database); the tools of an extension version
// other than the pinned one (below). For the prefix reading also: a prefix held in a variable
// (`` `${p}_${verb}` ``, `p + verb`), or cut; a prefix built from two parts (`"gmail" + "_" + verb`,
// `` `gmail${"_"}${verb}` ``); a separator inside the substitution (`` `gmail${sep}${verb}` ``); a
// fixed part after a substitution (`` `${ns}gmail_${verb}` ``); a name assembled by `concat()`,
// `join()` or `+=`; a head that is a whole tool name with a suffix after it; a prefix that ends
// inside a name part. For the json-key reading also: a string value, a number, a
// boolean and null; of a key written twice in one object only the last (as `JSON.parse` keeps it);
// JSON outside the places above (`scripts/`, `migrations/`, `public/`, the skipped generated
// inventories) and JSON5 or YAML.
//
// THE ROADS BY WHICH THE HOST SERVES AN EXTENSION'S TOOL NAME (the scope of the prefix reading's
// sets; the repository holds the pinned version of each extension only):
//   - MCP server, default plan (`registerAllCapabilities` without a request context; the mount for
//     a plain bearer or a chat delegation, `buildDelegatedChatCapabilityPlan` behind the chat
//     assistant, and the delegated-widget mode, each a subset of it): READ (servedOnMcpRoad).
//   - In-process self-invoker (`buildHostSelfPrimitiveHandlers`, the default part: platform and
//     connector modules and the default extension replay): READ.
//   - Primitive-handler map (`collectAllPrimitiveHandlers`: the chat assistant's function tools,
//     src/app/api/agents/passthrough/route.ts, the agents package's actions and handlers, the
//     objects port): READ.
//   - Run-bound serving: an agent run's verified run id (src/lib/mcp-server.ts:500
//     `listAgentRunServedReadOnlyToolNames`, the mount for an agent-run delegation) appends the versioned-
//     only names of the version the run's dependent pins (src/lib/extension-edge-bound-serving.ts:917-927).
//     LIMIT: the dependent comes from the run's database row (`readAgentRunById`, :368) and its
//     install row's dependency edges, and the version's names from the version-keyed registry,
//     which only a non-default record of the runtime package store fills
//     (src/lib/runtime-package-loader.ts:705 `beginVersionKeyedRegistration`); the repository holds
//     neither (the locks pin one version per extension).
//   - Self-invoker retained union (src/lib/mcp-server.ts:614 `listServableVersionKeyedMcpTools`):
//     LIMIT, the same version-keyed registry.
//   - External MCP toolboxes (src/lib/external-mcp-toolbox-loader.server.ts): LIMIT, their tool
//     names come from the remote site at run time.
//   - Published agents' tools (packages/agents/src/mcp/agent-tools-registry.ts,
//     `readPublishedAgentTemplates`): LIMIT, read from the database.
//
// NEXT STAGE (not read yet, outside cinatra#5355's three positions): a string value of a JSON file
// (today only the generated src/lib/authz/__generated__/inventory.json holds extension tool names
// as values, and the product walk skips it as generated); the ability ids of a site plugin (a
// remote site's tools); the wrapper tool names in packages/objects/src/taxonomy.ts (string tokens
// already read; no extension registers them today); and a count per entry for the string,
// property-name and json-key readings, which record
// one entry per file and name, so a further token of a recorded name in the same file passes
// (for example a second `gmail_aliases_list:` key beside the one at
// packages/mcp-server/src/capability-plan.ts:220).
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
// red-first-pin: a name that core registers more often than the extension roads is core's
// red-first-pin: compares the crossings with the recorded list both ways
// red-first-pin: the recorded list may not grow against the base
// red-first-pin: the recorded list does not grow against the base branch
// red-first-pin: a prefix entry needs a count, and the count may not grow against the base
// red-first-pin: an extension's stamped registration is an extension's; refused it is nobody's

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

// The connector roads, observed where the product builds them (cinatra#5355, the prefix reading):
// every module the product's own `loadConnectorMcpModules` builds (with the options the host passes
// it) registers inside `asConnectorModule`, and the handler map the product's own
// `loadConnectorPrimitiveHandlers` returns is kept. Nothing else changes.
const roads = vi.hoisted(() => {
  const state = { connectorModule: 0, connectorHandlers: [] as Record<string, unknown>[], selfModuleNames: new Set<string>() };
  const asConnectorModule = async (fn: () => unknown) => {
    state.connectorModule++;
    try {
      return await fn();
    } finally {
      state.connectorModule--;
    }
  };
  return { state, asConnectorModule };
});
vi.mock("@/lib/connector-mcp-registration.server", async (importOriginal) => {
  const real = await importOriginal<{
    loadConnectorMcpModules: (o?: unknown) => Promise<{ registerCapabilities: (s: unknown) => unknown }[]>;
    loadConnectorPrimitiveHandlers: () => Promise<Record<string, unknown>>;
  }>();
  return {
    ...real,
    loadConnectorMcpModules: async (options?: unknown) =>
      (await real.loadConnectorMcpModules(options)).map((mod) => ({
        registerCapabilities: (server: unknown) => roads.asConnectorModule(() => mod.registerCapabilities(server)),
      })),
    loadConnectorPrimitiveHandlers: async () => {
      const handlers = await real.loadConnectorPrimitiveHandlers();
      roads.state.connectorHandlers.push(handlers);
      return handlers;
    },
  };
});

// The self-invoker's capture (buildHostSelfPrimitiveHandlers) records the names a connector module
// registers there, the same way.
vi.mock("@/lib/extension-mcp-registry", async (importOriginal) => {
  const real = await importOriginal<{ createSelfPrimitiveRecordingServer: (...a: unknown[]) => { registerTool: (...a: unknown[]) => unknown } }>();
  return {
    ...real,
    createSelfPrimitiveRecordingServer: (...args: unknown[]) => {
      const server = real.createSelfPrimitiveRecordingServer(...args);
      const register = server.registerTool;
      server.registerTool = (...a: unknown[]) => {
        if (roads.state.connectorModule > 0) roads.state.selfModuleNames.add(a[0] as string);
        return register(...a);
      };
      return server;
    },
  };
});

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const RECORDED_FILE = "src/lib/__tests__/extension-border-tool-names.recorded.json";
const TEST_FILE = "src/lib/__tests__/extension-border-tool-names.test.ts";

type Reader = (o: { file: string; text: string }) => { value: string; line: number }[];
type Gate = {
  PRODUCT_ROOTS: string[];
  walkProductFiles: (dir: string, acc?: string[], repoRoot?: string | null, accept?: (name: string) => boolean) => string[];
  isProductJsonFile: (name: string) => boolean;
  rootJsonFiles: (repoRoot: string) => string[];
  configJsonFiles: (repoRoot: string) => string[];
  jsonObjectKeys?: Reader;
  exactStringLiterals?: Reader;
  objectLiteralPropertyNames?: Reader;
  isExtensionToolNamePrefix?: (token: string, extensionNames: ReadonlySet<string>, servedNames: ReadonlySet<string>) => boolean;
  DECLARATION_FILE_RE: RegExp;
  FIXTURE_OR_TEST_HELPER_MODULE_RE: RegExp;
};
type FloorGuard = {
  compareFloorWithBase: (o: Record<string, unknown>) => { status: string; ok: boolean; ref?: string; lines: string[] };
  readFileAtBase: (repoRoot: string, ref: string, file: string) => { ok: boolean; reason?: string };
};
const gate = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/ci/core-extension-border-gate.mjs")).href)) as unknown as Gate;
const floorGuard = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/floor-base-guard.mjs")).href)) as unknown as FloorGuard;
/** The template-head reading (cinatra#5490). Read like the gate's readers: a module that does not
 *  load leaves its reader missing, and the cases that need it fail on `requireTemplateHeads`. */
const TEMPLATE_HEADS_FILE = "scripts/ci/lib/template-heads.mjs";
const templateHeadsModule = await import(pathToFileURL(path.join(REPO_ROOT, TEMPLATE_HEADS_FILE)).href).then(
  (mod: { templateHeads?: Reader }) => ({ templateHeads: mod.templateHeads, loadError: null as string | null }),
  (error: unknown) => ({ templateHeads: undefined as Reader | undefined, loadError: String(error) }),
);

type StaleLib = {
  missingPinnedExtensions: (pinned: Iterable<string>, hasManifest: (scope: string, name: string) => boolean) => string[];
  decidableStale: (
    stale: readonly RecordedEntry[],
    files: readonly { file: string; text: string }[],
    missingPinned: readonly string[],
    readLiterals: (o: { file: string; text: string }) => { value: string; line: number }[],
  ) => RecordedEntry[];
};
/** The stale-entry rules live in scripts/audit/lib/tool-names-stale-entries.mjs. */
const staleLib = async () => (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as unknown as StaleLib;

/** The readings of the check: the string tokens (stage of cinatra#4531), the unquoted
 *  property names of object literals, the prefixes of extension tool names and the object keys of
 *  JSON files (cinatra#5355). */
const READINGS = ["string", "property-name", "prefix", "json-key"] as const;
/** The json-key reading reads the JSON files; the other readings read the source files. */
const readsFile = (reading: ReadingId, file: string) => (reading === "json-key") === file.endsWith(".json");
type ReadingId = (typeof READINGS)[number];
type Crossing = { file: string; name: string; owners: string[]; lines: number[]; reading?: ReadingId };
/** `count`: the number of tokens a prefix entry records in its file (the prefix reading only). */
type RecordedEntry = { file: string; name: string; issue: string; reading?: ReadingId; count?: number };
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

/** The names core registers itself: the host pass registered the name more often than
 *  the connector modules and the replayed extension tools account for. */
export function coreRegisteredNames(
  passCounts: ReadonlyMap<string, number>,
  moduleCounts: ReadonlyMap<string, number>,
  replayed: ReadonlySet<string>,
): Set<string> {
  const core = new Set<string>();
  for (const [name, count] of passCounts) {
    if (count - (moduleCounts.get(name) ?? 0) - (replayed.has(name) ? 1 : 0) > 0) core.add(name);
  }
  return core;
}

function requireReader() {
  expect(typeof gate.exactStringLiterals, "the border gate exports exactStringLiterals").toBe("function");
  return gate.exactStringLiterals!;
}

function requirePropertyNameReader() {
  expect(typeof gate.objectLiteralPropertyNames, "the border gate exports objectLiteralPropertyNames").toBe("function");
  return gate.objectLiteralPropertyNames!;
}

function requirePrefixRule() {
  expect(typeof gate.isExtensionToolNamePrefix, "the border gate exports isExtensionToolNamePrefix").toBe("function");
  return gate.isExtensionToolNamePrefix!;
}

function requireJsonKeyReader() {
  expect(typeof gate.jsonObjectKeys, "the border gate exports jsonObjectKeys").toBe("function");
  return gate.jsonObjectKeys!;
}

/** The gate's reader of one reading. The prefix reading reads the tokens of the string and
 *  property-name readings and the head of each template with a substitution (templateHeads). */
function readerOf(reading: ReadingId): Reader {
  if (reading === "string") return requireReader();
  if (reading === "property-name") return requirePropertyNameReader();
  if (reading === "json-key") return requireJsonKeyReader();
  const strings = requireReader();
  const names = requirePropertyNameReader();
  return (o) => [...strings(o), ...names(o), ...coreTemplateHeads(o)];
}

/** The template heads (scripts/ci/lib/template-heads.mjs, cinatra#5490) of one core file, with the
 *  gate readers' exclusions: a declaration file, a fixture or test helper module is not read; a file
 *  that does not parse already fails in `exactStringLiterals`. */
function coreTemplateHeads(o: { file: string; text: string }): { value: string; line: number }[] {
  const read = requireTemplateHeads();
  if (gate.DECLARATION_FILE_RE.test(o.file) || gate.FIXTURE_OR_TEST_HELPER_MODULE_RE.test(o.file)) return [];
  return read(o);
}

function requireTemplateHeads() {
  const { templateHeads, loadError } = templateHeadsModule;
  expect(typeof templateHeads, `${TEMPLATE_HEADS_FILE} exports templateHeads${loadError ? ` (it does not load: ${loadError})` : ""}`).toBe("function");
  return templateHeads!;
}

/** The two sets of the prefix reading: `extension`, the names an extension's registration really
 *  serves; `served`, every name the host serves (servedToolNames). */
type PrefixSets = { extension: ReadonlySet<string>; served: ReadonlySet<string> };

/** Every string token and every unquoted object-literal property name of the given core files
 *  that is exactly an extension tool name; with `prefixSets` also every such token that is a
 *  prefix of served extension tool names (the prefix reading). */
export function findToolNameCrossings(
  files: readonly { file: string; text: string }[],
  owners: ReadonlyMap<string, string[]>,
  prefixSets?: PrefixSets,
): Crossing[] {
  const byKey = new Map<string, Crossing>();
  const isPrefix = prefixSets ? requirePrefixRule() : null;
  for (const reading of READINGS) {
    if (reading === "prefix" && !isPrefix) continue;
    const read = readerOf(reading);
    for (const { file, text } of files) {
      if (!readsFile(reading, file)) continue;
      for (const { value, line } of read({ file, text })) {
        const own = reading === "prefix" ? (isPrefix!(value, prefixSets!.extension, prefixSets!.served) ? [] : undefined) : owners.get(value);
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

/** A crossing not on the list, or (an entry with a `count`) with more tokens than recorded, is
 *  fresh; an entry whose crossing is gone, or (with a `count`) has fewer tokens, is stale. */
export function compareWithRecorded(crossings: readonly Crossing[], recorded: readonly RecordedEntry[]) {
  const found = new Map(crossings.map((c) => [keyOf(c), c.lines.length]));
  const known = new Map(recorded.map((r) => [keyOf(r), r.count]));
  return {
    fresh: crossings.filter((c) => {
      if (!known.has(keyOf(c))) return true;
      const count = known.get(keyOf(c));
      return count !== undefined && c.lines.length > count;
    }),
    stale: recorded.filter((r) => {
      if (!found.has(keyOf(r))) return true;
      return r.count !== undefined && found.get(keyOf(r))! < r.count;
    }),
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
    if (e.reading === "prefix" ? !(Number.isInteger(e.count) && e.count! > 0) : e.count !== undefined) {
      throw new Error(`a prefix entry needs a count (a positive integer), and only a prefix entry has one: ${JSON.stringify(e)}`);
    }
    return { file: e.file, name: e.name, issue: e.issue, ...(e.reading ? { reading: e.reading } : {}), ...(e.count !== undefined ? { count: e.count } : {}) };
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
  const known = new Map(base.entries.map((e) => [keyOf(e), e.count]));
  const grown: string[] = [];
  for (const r of ratcheted) {
    if (!(head.readings ?? ["string"]).includes(r)) grown.push(`a reading of the base is gone at the head (the readings are append-only): ${r}`);
  }
  for (const e of head.entries) {
    if (!ratcheted.has(readingOf(e))) continue;
    if (!known.has(keyOf(e))) grown.push(keyOf(e));
    else if (e.count !== undefined && e.count > (known.get(keyOf(e)) ?? 0)) grown.push(`${keyOf(e)} (${known.get(keyOf(e))} -> ${e.count})`);
  }
  return grown.sort();
}

function missingWidgetTools(allowed: readonly string[], served: ReadonlySet<string>): string[] {
  return allowed.filter((name) => !served.has(name));
}

it("reports the allowed name missing from MCP registration", () => {
  expect(missingWidgetTools(["available", "missing"], new Set(["available"]))).toEqual(["missing"]);
});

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

  it("a name that core registers more often than the extension roads is core's", () => {
    const core = coreRegisteredNames(
      new Map([
        ["core_only", 1],
        ["module_only", 1],
        ["replayed_only", 1],
        ["module_and_core", 2],
      ]),
      new Map([
        ["module_only", 1],
        ["module_and_core", 1],
      ]),
      new Set(["replayed_only"]),
    );
    expect([...core].sort()).toEqual(["core_only", "module_and_core"]);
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
});

describe("tool-name border: the prefix reading (made-up packages)", () => {
  const ext = (...names: string[]) => new Set(names);
  const prefixes = (text: string, extension: ReadonlySet<string> = ext("acme_widget_send", "acme_widget_list"), served: ReadonlySet<string> = extension, file = "src/lib/zz-core.ts") =>
    findToolNameCrossings([{ file, text }], new Map(), { extension, served })
      .filter((c) => c.reading === "prefix")
      .map((c) => `${c.name}@${c.lines.join(",")}`);

  it("reads a token that ends where a name part ends, and not one that ends inside a name part", () => {
    expect(prefixes('n.startsWith("acme_"); n.startsWith("acme_widget_");')).toEqual(["acme_@1", "acme_widget_@1"]);
    expect(prefixes('const a = "acme"; const b = "acme_widget"; const c = { acme: 1 };')).toEqual([]);
    expect(prefixes('n.startsWith("acme.");', ext("acme.widget.send"))).toEqual(["acme.@1"]);
  });
  it("needs an extension tool name that starts with the token and is longer", () => {
    expect(prefixes('n.startsWith("zz_"); n.startsWith("acme_widget_send_");')).toEqual([]);
  });
  it("is no finding when a served name that is no extension tool starts with it (system_screen_ and system_screen_lookup)", () => {
    const extension = ext("system_screen_export");
    expect(prefixes('n.startsWith("system_screen_");', extension, new Set(["system_screen_export"]))).toEqual(["system_screen_@1"]);
    expect(prefixes('n.startsWith("system_screen_");', extension, new Set(["system_screen_export", "system_screen_lookup"]))).toEqual([]);
  });
  it("is a finding when the tools of several extensions share the prefix: who owns a name does not matter", () => {
    // acme_send and acme_list come from two different extensions; the sets carry no owner.
    expect(prefixes('n.startsWith("acme_");', ext("acme_send", "acme_list"))).toEqual(["acme_@1"]);
  });
  describe("the sets come from what the host serves (the real plan builder, made-up registrations)", () => {
    type Reg = { registerTool: (n: string, c: unknown, h: () => unknown) => unknown };
    const attempt = (server: Reg, name: string, inputSchema: unknown, config: Record<string, unknown> = {}) => {
      try {
        server.registerTool(name, { inputSchema, ...config }, () => ({ content: [] }));
      } catch {
        // refused: the plan records the outcome, as the product's pass catches it
      }
    };
    const stamp = async (pkg: string, name: string) =>
      (await import("@cinatra-ai/mcp-server/capability-plan")).primitiveProvenanceStamp({
        ownerPackage: pkg,
        resolvedVersion: "1.0.0",
        dispatchTarget: { kind: "extension-default", packageName: pkg, version: "1.0.0", name },
      });

    it("two connector modules: the served name is an extension's, the refused duplicate and a refused schema are nobody's", async () => {
      const sets = await servedOnMcpRoad(async (server: Reg) => {
        await roads.asConnectorModule(() => attempt(server, "acme_send", z.object({})));
        await roads.asConnectorModule(() => {
          attempt(server, "acme_send", z.object({}));
          attempt(server, "acme_bad", { type: "object" });
        });
      });
      expect([[...sets.extension].sort(), [...sets.served].sort()]).toEqual([["acme_send"], ["acme_send", "system_screen_lookup"]]);
      expect(prefixes('n.startsWith("acme_");', sets.extension, sets.served)).toEqual(["acme_@1"]);
    });
    it("an extension's stamped registration is an extension's; refused it is nobody's", async () => {
      const sets = await servedOnMcpRoad(async (server: Reg) => {
        attempt(server, "acme_send", z.object({}), await stamp("@zz-vendor/acme-connector", "acme_send"));
        attempt(server, "acme_bad", { type: "object" }, await stamp("@zz-vendor/acme-connector", "acme_bad"));
      });
      expect([[...sets.extension].sort(), [...sets.served].sort()]).toEqual([["acme_send"], ["acme_send", "system_screen_lookup"]]);
    });
    it("a name core registers first is core's, whoever claims it later", async () => {
      const sets = await servedOnMcpRoad(async (server: Reg) => {
        attempt(server, "acme_status", z.object({}));
        await roads.asConnectorModule(() => attempt(server, "acme_status", z.object({})));
        attempt(server, "acme_status", z.object({}), await stamp("@zz-vendor/acme-connector", "acme_status"));
        await roads.asConnectorModule(() => attempt(server, "acme_send", z.object({})));
      });
      expect([[...sets.extension].sort(), [...sets.served].sort()]).toEqual([["acme_send"], ["acme_send", "acme_status", "system_screen_lookup"]]);
      expect(prefixes('n.startsWith("acme_");', sets.extension, sets.served)).toEqual([]);
    });
  });

  describe("reads the prefix in every token form", () => {
    for (const [form, text, file] of [
      ["double quotes", 'n.startsWith("acme_");'],
      ["single quotes", "n.startsWith('acme_');"],
      ["a template without a substitution", "n.startsWith(`acme_`);"],
      ["a quoted property name", 'const p = { "acme_": 1 };'],
      ["a computed string property name", 'const p = { ["acme_"]: 1 };'],
      ["an unquoted property name", "const p = { acme_: 1 };"],
      ["JSX text", "const p = <b>acme_</b>;", "src/lib/zz-core.tsx"],
    ] as const) {
      it(form, () => expect(prefixes(text, undefined, undefined, file)).toEqual(["acme_@1"]));
    }
    it("not inside a longer string", () => {
      expect(prefixes('const a = "use acme_ tools";')).toEqual([]);
    });
  });

  describe("a tool name built at run time (cinatra#5490): the head of a template, a string literal of a + chain", () => {
    const zorblax = ext("zorblax_send");
    it("the head of a template with a substitution is a finding", () => {
      expect(prefixes("const name = `zorblax_${x}`;", zorblax)).toEqual(["zorblax_@1"]);
      expect(prefixes("const name = tag`zorblax_${x}`;", zorblax)).toEqual(["zorblax_@1"]);
      expect(prefixes("const name = `zorblax_${x}_${y}`;", zorblax)).toEqual(["zorblax_@1"]);
    });
    it("the string literal at the head of a + chain is a finding, read once", () => {
      expect(prefixes('const name = "zorblax_" + x;', zorblax)).toEqual(["zorblax_@1"]);
      expect(prefixes("const name = 'zorblax_' + x + '_v';", zorblax)).toEqual(["zorblax_@1"]);
    });
    it("a head longer or shorter than the prefix is no finding", () => {
      expect(prefixes("const a = `zorblax_s${x}`; const b = `zorblax${x}`; const c = `zorbla${x}`; const d = `zorblax_send_${x}`;", zorblax)).toEqual([]);
      expect(prefixes('const a = "zorblax" + x; const b = "zorblax_s" + x;', zorblax)).toEqual([]);
    });
    it("a fixed part after a substitution, or an empty head, is no finding (a stated limit)", () => {
      expect(prefixes("const a = `${ns}zorblax_${x}`; const b = `${a}_${b}`;", zorblax)).toEqual([]);
    });
    it("a head that a name core serves also starts with is no finding", () => {
      expect(prefixes("const name = `zorblax_${x}`;", zorblax, new Set(["zorblax_send", "zorblax_status"]))).toEqual([]);
    });
    it("a template without a substitution stays with the token reading, read once", () => {
      expect(prefixes("const name = `zorblax_`;", zorblax)).toEqual(["zorblax_@1"]);
    });
    it("a template head in a declaration file or a fixture module is not read", () => {
      expect(prefixes("const name = `zorblax_${x}`;", zorblax, undefined, "src/lib/zz-core.d.ts")).toEqual([]);
      expect(prefixes("const name = `zorblax_${x}`;", zorblax, undefined, "src/lib/fixtures.ts")).toEqual([]);
    });
  });

  describe("the recorded count of a prefix entry", () => {
    const sets = { extension: ext("acme_widget_send"), served: ext("acme_widget_send") };
    const entry: RecordedEntry = { file: "src/lib/zz-core.ts", name: "acme_", issue: "cinatra#1", reading: "prefix", count: 1 };
    const compare = (text: string) => compareWithRecorded(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text }], new Map(), sets), [entry]);
    it("matches: neither fresh nor stale", () => {
      const { fresh, stale } = compare('const a = { prefixes: ["acme_"] };');
      expect([fresh.map(keyOf), stale.map(keyOf)]).toEqual([[], []]);
    });
    it("a further token of a recorded prefix in the same file fails as growth", () => {
      const { fresh, stale } = compare('const a = { prefixes: ["acme_"] };\nconst b = { prefixes: ["acme_"] };');
      expect([fresh.map(keyOf), stale.map(keyOf)]).toEqual([["src/lib/zz-core.ts::acme_ (prefix)"], []]);
    });
    it("fewer tokens than recorded is stale until the count is lowered", () => {
      const { fresh, stale } = compareWithRecorded(findToolNameCrossings([{ file: "src/lib/zz-core.ts", text: 'n.startsWith("acme_");' }], new Map(), sets), [{ ...entry, count: 2 }]);
      expect([fresh.map(keyOf), stale.map(keyOf)]).toEqual([[], ["src/lib/zz-core.ts::acme_ (prefix)"]]);
    });
    it("a prefix entry needs a count, and the count may not grow against the base", () => {
      const doc = (entries: RecordedEntry[]): RecordedDoc => ({ readings: ["string", "property-name", "prefix"], entries });
      expect(recordedGrowth(doc([entry]), doc([{ ...entry, count: 2 }]))).toEqual(["src/lib/zz-core.ts::acme_ (prefix) (1 -> 2)"]);
      expect(recordedGrowth(doc([{ ...entry, count: 2 }]), doc([entry]))).toEqual([]);
      expect(recordedGrowth({ readings: ["string", "property-name"], entries: [] }, doc([entry]))).toEqual([]);
      expect(() => parseRecordedDoc(JSON.stringify(doc([{ ...entry, count: undefined }])))).toThrow(/count/);
      expect(() => parseRecordedDoc(JSON.stringify(doc([{ file: "src/a.ts", name: "x", issue: "cinatra#1", count: 1 }])))).toThrow(/count/);
    });
  });
});

describe("tool-name border: the json-key reading (made-up packages)", () => {
  const owners = new Map([["acme_widget_send", ["@zz-vendor/acme-connector"]]]);
  const keys = (text: string, file = "src/lib/zz-core.json") =>
    findToolNameCrossings([{ file, text }], owners)
      .filter((c) => c.reading === "json-key")
      .map(keyOf);
  const FOUND = ["src/lib/zz-core.json::acme_widget_send (json-key)"];

  it("finds an extension tool name as a key at the top level", () => {
    expect(keys('{ "acme_widget_send": "discovery" }')).toEqual(FOUND);
  });
  it("finds it as a key of a nested object", () => {
    expect(keys('{ "tools": { "policy": { "acme_widget_send": true } } }')).toEqual(FOUND);
  });
  it("finds it as a key of an object inside an array", () => {
    expect(keys('{ "rows": [{ "a": 1 }, { "acme_widget_send": 1 }] }')).toEqual(FOUND);
    expect(keys('[[{ "acme_widget_send": null }]]')).toEqual(FOUND);
  });
  it("reads the key JSON.parse gives: an escaped key, any key order, any whitespace and a byte order mark", () => {
    expect(keys('{"b":1,"acme\\u005fwidget_send":2}')).toEqual(FOUND);
    expect(keys('\uFEFF{\n\t"z": 0,\r\n  "acme_widget_send"  :  0\n}\n')).toEqual(FOUND);
  });
  it("reads a tsconfig with comments and trailing commas as tsc does", () => {
    expect(keys('{ // a comment\n "acme_widget_send": 1, }', "packages/zz/tsconfig.json")).toEqual(["packages/zz/tsconfig.json::acme_widget_send (json-key)"]);
  });
  it("does not read a value, a longer key, or a key that is no extension tool", () => {
    expect(keys('{ "name": "acme_widget_send", "acme_widget_send_v2": 1, "zz_other": ["acme_widget_send"] }')).toEqual([]);
  });
  it("reads JSON files only, and the other readings do not read them", () => {
    expect(keys('const a = { acme_widget_send: 1 };', "src/lib/zz-core.ts")).toEqual([]);
    expect(findToolNameCrossings([{ file: "src/lib/zz-core.json", text: '{ "acme_widget_send": "acme_widget_send" }' }], owners).map(keyOf)).toEqual(FOUND);
  });
  it("fails on a JSON file that does not parse, with its name", () => {
    expect(() => keys('{ "acme_widget_send": 1, }')).toThrow(/src\/lib\/zz-core\.json does not parse as JSON/);
  });
  it("reports a recorded json-key entry whose key is gone as stale, and a new one as fresh", () => {
    const recorded: RecordedEntry[] = [{ file: "src/lib/zz-core.json", name: "acme_widget_send", issue: "cinatra#1", reading: "json-key" }];
    const gone = compareWithRecorded(findToolNameCrossings([{ file: "src/lib/zz-core.json", text: '{ "other": 1 }' }], owners), recorded);
    expect([gone.fresh.map(keyOf), gone.stale.map(keyOf)]).toEqual([[], FOUND]);
    const moved = compareWithRecorded(findToolNameCrossings([{ file: "config/zz.json", text: '{ "acme_widget_send": 1 }' }], owners), recorded);
    expect([moved.fresh.map(keyOf), moved.stale.map(keyOf)]).toEqual([["config/zz.json::acme_widget_send (json-key)"], FOUND]);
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

/** The pinned extensions not on disk, read once (the presence-degraded build keeps only the required ones). */
const MISSING_PINNED: string[] = HAS_EXTENSIONS
  ? await (async () => {
      const mod = (await import(pathToFileURL(path.join(REPO_ROOT, "packages/cli/src/cinatra-dev-extensions.mjs")).href)) as {
        loadDevExtensionPins: (repoRoot: string) => Map<string, unknown>;
      };
      const { missingPinnedExtensions } = await staleLib();
      return missingPinnedExtensions([...mod.loadDevExtensionPins(REPO_ROOT).keys()], (scope, name) =>
        existsSync(path.join(REPO_ROOT, "extensions", scope, name, "package.json")),
      );
    })()
  : [];

/** The host options a connector module factory receives, in the shape the host passes them
 *  (`ConnectorModuleHostOptions` of src/lib/connector-mcp-registration.server.ts: a `resolveActor`),
 *  for every module this file builds itself. */
function connectorModuleHostOptions() {
  return { resolveActor: async () => ({ userId: undefined as string | undefined, orgId: undefined as string | undefined }) };
}

/** The host's registration is read once per run: the boot loader activates each extension once. */
let registeredToolsRead: ReturnType<typeof readRegisteredTools> | undefined;
const registeredTools = () => (registeredToolsRead ??= readRegisteredTools());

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

/** Every tool the extensions register, with its owner, and the names core registers itself. */
async function readRegisteredTools() {
  // The boot wiring that runs before activation, as src/instrumentation.node.ts imports it.
  const boot = readFileSync(path.join(REPO_ROOT, "src/instrumentation.node.ts"), "utf8");
  for (const [, spec] of boot.matchAll(/^import\s+"(@\/lib\/register-[^"]+)";/gm)) await import(/* @vite-ignore */ spec);

  const { loadStaticBundleExtensions } = await import("@/lib/static-bundle-loader");
  const results = await loadStaticBundleExtensions();
  const failed = results.filter((r) => r.status === "failed");
  expect(failed.map((r) => `${r.packageName}: ${String((r as { error?: unknown }).error ?? (r as { reason?: string }).reason)}`)).toEqual([]);

  const { listExtensionMcpTools, getEffectiveExtensionMcpTool } = await import("@/lib/extension-mcp-registry");
  const registrations: { name: string; owner: string }[] = listExtensionMcpTools().map((t) => ({ name: t.name, owner: t.packageName }));

  const { GENERATED_CONNECTOR_MCP_MODULES, GENERATED_CONNECTOR_PRIMITIVE_HANDLERS } = await import("@/lib/generated/extensions.server");
  const moduleCounts = new Map<string, number>();
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_MCP_MODULES)) {
    const mod = (await loadFactory(slug, entry))(connectorModuleHostOptions()) as { registerCapabilities: (s: never) => unknown };
    await mod.registerCapabilities(
      recordingServer((name) => {
        registrations.push({ name, owner: slug });
        moduleCounts.set(name, (moduleCounts.get(name) ?? 0) + 1);
      }),
    );
  }
  for (const [slug, entry] of Object.entries(GENERATED_CONNECTOR_PRIMITIVE_HANDLERS)) {
    const handlers = (await loadFactory(slug, entry))() as Record<string, unknown>;
    for (const name of Object.keys(handlers)) registrations.push({ name, owner: slug });
  }

  const { registerAllCapabilities } = await import("@/lib/mcp-server");
  const passCounts = new Map<string, number>();
  await registerAllCapabilities(recordingServer((name) => passCounts.set(name, (passCounts.get(name) ?? 0) + 1)));
  const replayed = new Set([...passCounts.keys()].filter((name) => getEffectiveExtensionMcpTool(name)));
  return { registrations, coreNames: coreRegisteredNames(passCounts, moduleCounts, replayed), packs: results.length };
}

/** One plan entry, as far as the prefix reading reads it. */
type ServedPlanEntry = { registeredName: string; reserved: boolean; identityFailure: string | null; dispatchTarget: { kind: string } | null };

/** The two sets of the prefix reading on the MCP road, for one registration pass `register`, read
 *  from the host's server assembled as the product assembles it (`createMcpRuntimeServer`, the one
 *  builder of the mount, the delegated-chat plan and an agent run's served names). Its capability
 *  plan records each `registerTool` call as one entry, in call order, with its outcome; the reserved
 *  built-ins the runtime server registers after the pass come last. `served`: every name of a
 *  servable entry. `extension`: the name of a servable entry that an extension's registration
 *  produced: an entry the host stamped for an extension's replayed tool (`dispatchTarget.kind`
 *  `extension-*`, no `identityFailure`), or the entry of a call a connector module made (the module
 *  runs inside `asConnectorModule`). A name the product skips for an extension (a reserved or
 *  already registered name) has no extension entry; a refused attempt is not servable; core's own
 *  registration of a name is never an extension's entry. */
export async function servedOnMcpRoad(register: (server: never) => unknown): Promise<{ extension: Set<string>; served: Set<string> }> {
  const { createMcpRuntimeServer } = await import("@cinatra-ai/mcp-server");
  const byModule: boolean[] = [];
  let plan: { entries: readonly ServedPlanEntry[]; servable: readonly ServedPlanEntry[] } | undefined;
  await createMcpRuntimeServer({
    name: "cinatra-mcp-server",
    version: "0.2.0",
    registerCapabilities: async (server) => {
      const counted = new Proxy(server, {
        get(target, prop) {
          if (prop === "registerTool") {
            return (...args: unknown[]) => {
              byModule.push(roads.state.connectorModule > 0);
              return (target.registerTool as (...a: unknown[]) => unknown)(...args);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await register(counted as never);
    },
    onCapabilityPlan: (p) => {
      plan = p;
    },
  });
  expect(plan, "the runtime server hands over its capability plan").toBeDefined();
  const attempts = plan!.entries.filter((e) => !e.reserved);
  expect(attempts.length, "each registerTool call of the pass is one plan entry").toBe(byModule.length);
  const servable = new Set(plan!.servable);
  const extension = new Set<string>();
  attempts.forEach((e, i) => {
    if (!servable.has(e)) return;
    const stamped = e.identityFailure === null && /^extension-/.test(e.dispatchTarget?.kind ?? "");
    if (stamped || byModule[i]) extension.add(e.registeredName);
  });
  return { extension, served: new Set(plan!.servable.map((e) => e.registeredName)) };
}

/** The two sets of the prefix reading over the roads the host serves tools on that the repository
 *  holds (the scope table in the header): the MCP road with the host's registration pass
 *  (`registerAllCapabilities`, the default plan); the self-invoker's map
 *  (`buildHostSelfPrimitiveHandlers`), where a captured name is an extension's when its planned
 *  entry carries the host's extension stamp or a connector module registered it; and the
 *  primitive-handler map the chat assistant's function tools and the agent passthrough serve
 *  (`collectAllPrimitiveHandlers`), where a served key is an extension's when the served handler is
 *  the one the connector handler map produced. */
async function servedToolNames(): Promise<PrefixSets> {
  const { registerAllCapabilities, buildHostSelfPrimitiveHandlers } = await import("@/lib/mcp-server");
  const mcp = await servedOnMcpRoad(registerAllCapabilities as never);
  roads.state.selfModuleNames.clear();
  const captured = (await buildHostSelfPrimitiveHandlers()) as Map<string, { planned: ServedPlanEntry }>;
  for (const [name, { planned }] of captured) {
    mcp.served.add(name);
    const stamped = planned.identityFailure === null && /^extension-/.test(planned.dispatchTarget?.kind ?? "");
    if (stamped || roads.state.selfModuleNames.has(name)) mcp.extension.add(name);
  }
  roads.state.connectorHandlers.length = 0;
  const { collectAllPrimitiveHandlers } = await import("@/lib/primitive-handlers");
  const handlers = (await collectAllPrimitiveHandlers()) as Record<string, unknown>;
  const connector = roads.state.connectorHandlers.at(-1) ?? {};
  const extension = new Set(mcp.extension);
  for (const [name, handler] of Object.entries(handlers)) if (connector[name] === handler) extension.add(name);
  return { extension, served: new Set([...mcp.served, ...Object.keys(handlers)]) };
}

/** The core files the readings read: the source files of the product roots, and the JSON files the
 *  gate's JSON rules read (`src/` and `packages/` by isProductJsonFile, the root's direct children
 *  by rootJsonFiles, `config/` by configJsonFiles). */
function coreFiles(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const add = (abs: string) => out.push({ file: path.relative(REPO_ROOT, abs).split(path.sep).join("/"), text: readFileSync(abs, "utf8") });
  for (const root of gate.PRODUCT_ROOTS) {
    for (const abs of gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT)) add(abs);
    for (const abs of gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT, gate.isProductJsonFile)) add(abs);
  }
  for (const file of gate.rootJsonFiles(REPO_ROOT)) add(path.join(REPO_ROOT, file));
  for (const abs of gate.configJsonFiles(REPO_ROOT)) add(abs);
  return out;
}

describe.skipIf(!HAS_EXTENSIONS && !REQUIRE_EXTENSIONS)("tool-name border: the repository", () => {
  it("serves every delegated widget tool on the MCP server", async () => {
    await registeredTools();
    const { registerAllCapabilities } = await import("@/lib/mcp-server");
    const { delegatedWidgetAllowedToolNames } = await import("@cinatra-ai/mcp-server/delegated-widget-tool-policy");
    const { listAssistantWidgetBindings } = await import("@/lib/assistant-widget-handles");
    // The in-process handler map can contain names the widget cannot reach.
    const { served } = await servedOnMcpRoad(registerAllCapabilities as never);
    const missing = listAssistantWidgetBindings().flatMap(({ handle }) =>
      missingWidgetTools(delegatedWidgetAllowedToolNames(handle), served).map((name) => `${handle}: ${name}`),
    );
    expect(missing, `Unregistered widget tools: ${missing.join(", ")}`).toEqual([]);
  }, 300_000);

  it("core names no extension tool outside the recorded list, and the list holds no gone entry", async () => {
    expect(HAS_EXTENSIONS, "CINATRA_REQUIRE_EXTENSIONS=1 but extensions/<scope>/<name>/package.json is absent: the sync did not run").toBe(true);
    requireReader();
    const { registrations, coreNames } = await registeredTools();
    const owners = extensionToolOwners(registrations, coreNames);
    expect(owners.size, "the extensions register tools (the universe is not empty)").toBeGreaterThan(0);

    const files = coreFiles();
    const crossings = findToolNameCrossings(files, owners);
    const recordedDoc = parseRecordedDoc(readFileSync(path.join(REPO_ROOT, RECORDED_FILE), "utf8"));
    expect(recordedDoc.readings, `${RECORDED_FILE} names every reading of the check in \`readings\``).toEqual([...READINGS]);
    // The prefix reading is judged by its own case below, with every pinned extension on disk.
    const recorded = recordedDoc.entries.filter((r) => readingOf(r) !== "prefix");
    const { fresh, stale: undecided } = compareWithRecorded(crossings, recorded);
    const missingPinned = await pinnedExtensionsMissingOnDisk();
    const { decidableStale } = await staleLib();
    // Each entry is decided with the reader of its own reading.
    const stale = READINGS.filter((reading) => reading !== "prefix").flatMap((reading) =>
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

  it.skipIf(MISSING_PINNED.length > 0)(
    "the prefix reading matches the recorded list token for token (judged only with every pinned extension on disk: a missing extension's names would change the sets)",
    async () => {
      await registeredTools();
      const sets = await servedToolNames();
      expect(sets.extension.size, "the extensions serve tools (the set is not empty)").toBeGreaterThan(0);
      const crossings = findToolNameCrossings(coreFiles(), new Map(), sets).filter((c) => c.reading === "prefix");
      const recorded = parseRecordedDoc(readFileSync(path.join(REPO_ROOT, RECORDED_FILE), "utf8")).entries.filter((r) => readingOf(r) === "prefix");
      const { fresh, stale } = compareWithRecorded(crossings, recorded);
      expect(
        fresh.map((c) => `${c.file}:${c.lines.join(",")} "${c.name}" (${c.lines.length} tokens)`),
        `core names a prefix of extension tool names, or more tokens of one than ${RECORDED_FILE} records`,
      ).toEqual([]);
      expect(
        stale.map((r) => `${keyOf(r)} (recorded ${r.count}, ${r.issue})`),
        `the prefix is gone or has fewer tokens: lower or remove the entry in ${RECORDED_FILE}`,
      ).toEqual([]);
    },
    300_000,
  );

  it("an extension that claims core's reserved name serves nothing under it: system_screen_ is no finding", async () => {
    await registeredTools();
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    const { registerAllCapabilities } = await import("@/lib/mcp-server");
    const pkg = "@zz-vendor/screen-connector";
    for (const name of ["system_screen_lookup", "system_screen_export"]) {
      registerExtensionMcpTool(pkg, { name, inputSchema: z.object({}), handler: async () => ({}) });
    }
    try {
      const sets = await servedOnMcpRoad(registerAllCapabilities as never);
      expect([sets.extension.has("system_screen_lookup"), sets.extension.has("system_screen_export"), sets.served.has("system_screen_lookup")]).toEqual([false, true, true]);
      const files = [{ file: "src/lib/zz-core.ts", text: 'n.startsWith("system_screen_");' }];
      expect(findToolNameCrossings(files, new Map(), sets).map(keyOf)).toEqual([]);
    } finally {
      removeExtensionMcpToolsForPackage(pkg);
    }
  }, 300_000);

  it("the self-invoker's map is read: an extension tool it serves while the MCP road refuses its schema is an extension's", async () => {
    await registeredTools();
    const { registerExtensionMcpTool, removeExtensionMcpToolsForPackage } = await import("@/lib/extension-mcp-registry");
    const pkg = "@zz-vendor/self-connector";
    // A raw JSON Schema: the MCP road's schema admission skips it; the in-process self-invoker serves it.
    registerExtensionMcpTool(pkg, { name: "zz_self_send", inputSchema: { type: "object" }, handler: async () => ({}) });
    try {
      const sets = await servedToolNames();
      expect([sets.extension.has("zz_self_send"), sets.served.has("zz_self_send")]).toEqual([true, true]);
      const files = [{ file: "src/lib/zz-core.ts", text: 'n.startsWith("zz_self_");' }];
      expect(findToolNameCrossings(files, new Map(), sets).map(keyOf)).toEqual(["src/lib/zz-core.ts::zz_self_ (prefix)"]);
    } finally {
      removeExtensionMcpToolsForPackage(pkg);
    }
  }, 300_000);

  it("a connector module is built with the host's options: a tool it registers only with resolveActor is an extension's", async () => {
    await registeredTools();
    const generated = (await import("@/lib/generated/extensions.server")).GENERATED_CONNECTOR_MCP_MODULES as Record<string, unknown>;
    const { registerAllCapabilities } = await import("@/lib/mcp-server");
    generated["zz-acme-connector"] = {
      resolution: "guardedOptional",
      factory: "createZzAcmeModule",
      load: async () => ({
        createZzAcmeModule: (options?: { resolveActor?: unknown }) => ({
          registerCapabilities: (server: { registerTool: (n: string, c: unknown, h: () => unknown) => unknown }) => {
            if (typeof options?.resolveActor === "function") server.registerTool("zz_acme_send", { inputSchema: z.object({}) }, async () => ({ content: [] }));
          },
        }),
      }),
    };
    try {
      const sets = await servedOnMcpRoad(registerAllCapabilities as never);
      expect(sets.extension.has("zz_acme_send")).toBe(true);
      const files = [{ file: "src/lib/zz-core.ts", text: 'n.startsWith("zz_acme_");' }];
      expect(findToolNameCrossings(files, new Map(), sets).map(keyOf)).toEqual(["src/lib/zz-core.ts::zz_acme_ (prefix)"]);
    } finally {
      delete generated["zz-acme-connector"];
    }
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
