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
//
// THE RECORDED LIST beside this file (extension-border-tool-names.recorded.json) holds
// the crossings core has today: file, tool name and the issue that removes it. It only
// shrinks: a crossing not on it fails, an entry whose crossing is gone fails until it is
// removed, and the list may not gain an entry against the base branch
// (scripts/audit/lib/floor-base-guard.mjs).
//
// STATED LIMITS (not read): a tool name built at run time (`${prefix}_send`), held in an
// identifier or object key without quotes, or written in a regular expression; the tools
// of external MCP toolboxes (their names come from the remote site at run time); the
// tools the host derives from published agents (read from the database).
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
// red-first-expect: Cannot find module
// red-first-pin: counts a name only when an extension registers it and core does not
// red-first-pin: a name that core registers more often than the extension roads is core's
// red-first-pin: compares the crossings with the recorded list both ways
// red-first-pin: the recorded list may not grow against the base
// red-first-pin: the recorded list does not grow against the base branch

import { describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

vi.mock("@/lib/static-bundle-lifecycle", () => ({ ensureStaticBundleLifecycleAnchors: async () => undefined }));
vi.mock("@cinatra-ai/extensions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readEffectiveStatusByPackageNames: async (names: string[]) => new Map(names.map((n) => [n, "active" as const])),
}));

const REPO_ROOT = path.join(__dirname, "..", "..", "..");
const RECORDED_FILE = "src/lib/__tests__/extension-border-tool-names.recorded.json";
const TEST_FILE = "src/lib/__tests__/extension-border-tool-names.test.ts";

type Gate = {
  PRODUCT_ROOTS: string[];
  walkProductFiles: (dir: string, acc?: string[], repoRoot?: string | null) => string[];
  exactStringLiterals?: (o: { file: string; text: string }) => { value: string; line: number }[];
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
};
/** The stale-entry rules live in scripts/audit/lib/tool-names-stale-entries.mjs. */
const staleLib = async () => (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/audit/lib/tool-names-stale-entries.mjs")).href)) as unknown as StaleLib;

type Crossing = { file: string; name: string; owners: string[]; lines: number[] };
type RecordedEntry = { file: string; name: string; issue: string };

const keyOf = (e: { file: string; name: string }) => `${e.file}::${e.name}`;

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

/** Every string token of the given core files that is exactly an extension tool name. */
export function findToolNameCrossings(files: readonly { file: string; text: string }[], owners: ReadonlyMap<string, string[]>): Crossing[] {
  const read = requireReader();
  const byKey = new Map<string, Crossing>();
  for (const { file, text } of files) {
    for (const { value, line } of read({ file, text })) {
      const own = owners.get(value);
      if (!own) continue;
      const key = keyOf({ file, name: value });
      const hit = byKey.get(key) ?? { file, name: value, owners: own, lines: [] };
      hit.lines.push(line);
      byKey.set(key, hit);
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

export function parseRecorded(text: string): RecordedEntry[] {
  const doc = JSON.parse(text) as { entries?: unknown };
  if (!Array.isArray(doc.entries)) throw new Error("the recorded list has no `entries` array");
  return doc.entries.map((e: RecordedEntry) => {
    if (typeof e?.file !== "string" || typeof e?.name !== "string" || !/^cinatra#\d+$/.test(String(e?.issue))) {
      throw new Error(`a recorded entry needs file, name and issue (cinatra#<n>): ${JSON.stringify(e)}`);
    }
    return { file: e.file, name: e.name, issue: e.issue };
  });
}

export function recordedGrowth(base: readonly RecordedEntry[], head: readonly RecordedEntry[]): string[] {
  const known = new Set(base.map(keyOf));
  return head.map(keyOf).filter((k) => !known.has(k)).sort();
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
    expect(recordedGrowth(base, [])).toEqual([]);
    expect(recordedGrowth(base, [...base, { file: "src/b.ts", name: "acme_send", issue: "cinatra#1" }])).toEqual(["src/b.ts::acme_send"]);
    expect(() => parseRecorded('{"entries":[{"file":"src/a.ts","name":"x"}]}')).toThrow(/issue/);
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
    const mod = (await loadFactory(slug, entry))({}) as { registerCapabilities: (s: never) => unknown };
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

function coreFiles(): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  for (const root of gate.PRODUCT_ROOTS) {
    for (const abs of gate.walkProductFiles(path.join(REPO_ROOT, root), [], REPO_ROOT)) {
      out.push({ file: path.relative(REPO_ROOT, abs).split(path.sep).join("/"), text: readFileSync(abs, "utf8") });
    }
  }
  return out;
}

describe.skipIf(!HAS_EXTENSIONS && !REQUIRE_EXTENSIONS)("tool-name border: the repository", () => {
  it("core names no extension tool outside the recorded list, and the list holds no gone entry", async () => {
    expect(HAS_EXTENSIONS, "CINATRA_REQUIRE_EXTENSIONS=1 but extensions/<scope>/<name>/package.json is absent: the sync did not run").toBe(true);
    requireReader();
    const { registrations, coreNames } = await readRegisteredTools();
    const owners = extensionToolOwners(registrations, coreNames);
    expect(owners.size, "the extensions register tools (the universe is not empty)").toBeGreaterThan(0);

    const files = coreFiles();
    const crossings = findToolNameCrossings(files, owners);
    const recorded = parseRecorded(readFileSync(path.join(REPO_ROOT, RECORDED_FILE), "utf8"));
    const { fresh, stale: undecided } = compareWithRecorded(crossings, recorded);
    const missingPinned = await pinnedExtensionsMissingOnDisk();
    const { decidableStale } = await staleLib();
    const stale = decidableStale(undecided, files, missingPinned, requireReader());
    expect(
      fresh.map((c) => `${c.file}:${c.lines.join(",")} names "${c.name}" (${c.owners.join(", ")})`),
      "core calls an extension's tool by its name; behaviour follows what the extension registers, never its tool names",
    ).toEqual([]);
    expect(stale.map((r) => `${keyOf(r)} (${r.issue})`), `the crossing is gone: remove the entry from ${RECORDED_FILE}`).toEqual([]);
  }, 300_000);

  it("the recorded list does not grow against the base branch", () => {
    const head = parseRecorded(readFileSync(path.join(REPO_ROOT, RECORDED_FILE), "utf8"));
    const result = floorGuard.compareFloorWithBase({
      gate: "extension-border-tool-names",
      floorPath: RECORDED_FILE,
      headFloor: head,
      parse: (text: string) => parseRecorded(text),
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
