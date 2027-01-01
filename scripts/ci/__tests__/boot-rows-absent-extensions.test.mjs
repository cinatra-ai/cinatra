// cinatra#5362 stage 1: a boot with only the required extensions writes no
// database row named after an extension that is not installed. This file pins
// the pure row reader (scripts/ci/boot-rows-absent-extensions.mjs) with made-up
// packages only, that it reads names the border gate's way (one shared leaf
// reading), and that prod-boot-e2e.sh runs it on the fresh database's rows.
//
// The modules are imported dynamically so this file LOADS on a tree that lacks
// them and fails there by assertion.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { PULL_REQUEST_RUN, dropContentAtBase, makeFloorRepo } from "../../audit/__tests__/floor-base-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = resolve(HERE, "..", "boot-rows-absent-extensions.mjs");
const LEAF_READING = resolve(HERE, "..", "lib", "pack-leaf-reading.mjs");
const BORDER_GATE = resolve(HERE, "..", "core-extension-border-gate.mjs");
const SCRIPT = resolve(HERE, "..", "prod-boot-e2e.sh");
const LIST = resolve(HERE, "..", "boot-rows-absent-extensions.list.json");

const mod = await import(MODULE).catch(() => ({}));
const lib = await import(LEAF_READING).catch(() => ({}));

const REQUIRED = "@madeup-vendor/needed-pack-connector";
const ABSENT = "@madeup-vendor/plane-connector";
const ABSENT_AGENT = "@madeup-other/spare-flow-agent";
const required = new Set([REQUIRED]);
const absent = new Set([ABSENT, ABSENT_AGENT]);
const anchor = { table: "cinatra.installed_extension", row: { package_name: REQUIRED } };

const findings = (rows) => {
  expect(typeof mod.rowFindings).toBe("function");
  return mod.rowFindings(rows, absent);
};

describe("boot-rows-absent-extensions (cinatra#5362)", () => {
  it("flags a row value that names a made-up absent extension by its scoped name", () => {
    const rows = [{ table: "cinatra.settings", row: { key: "provider", value: { package: ABSENT } } }];
    expect(findings(rows)).toEqual([`cinatra.settings /value/package -> ${ABSENT}`]);
  });

  it("flags a JSON key, a value inside a text column that holds JSON, and writes array indexes as *", () => {
    const rows = [
      { table: "cinatra.jobs", row: { config: JSON.stringify({ "spare-flow-agent": true }) } },
      { table: "cinatra.jobs", row: { list: ["x", `/api/plane-connector/sync`] } },
    ];
    expect(findings(rows)).toEqual([
      `cinatra.jobs /config/spare-flow-agent (key) -> ${ABSENT_AGENT}`,
      `cinatra.jobs /list/* -> ${ABSENT}`,
    ]);
  });

  it("does not flag a row that names a required extension, or an ordinary word that holds a short name", () => {
    const rows = [
      anchor,
      { table: "cinatra.notes", row: { a: "plane", b: "airplane connector", c: "plane-connector-like", d: "spare-flow" } },
    ];
    expect(findings(rows)).toEqual([]);
  });

  it("judges the findings against the list: unlisted and stale places fail, listed ones pass", () => {
    expect(typeof mod.judge).toBe("function");
    const rows = [anchor, { table: "cinatra.settings", row: { v: ABSENT } }];
    const key = `cinatra.settings /v -> ${ABSENT}`;
    const unlisted = mod.judge({ rows, required, absent, listed: {} });
    expect(unlisted.ok).toBe(false);
    expect(unlisted.lines.join("\n")).toContain(`    ${JSON.stringify(key)}: "<repo#N>",`);
    expect(mod.judge({ rows, required, absent, listed: { [key]: "cinatra#1" } }).ok).toBe(true);
    const stale = mod.judge({ rows: [anchor], required, absent, listed: { [key]: "cinatra#1" } });
    expect(stale.ok).toBe(false);
    expect(stale.stale).toEqual([key]);
  });

  it("fails closed on a dump that reads nothing", () => {
    expect(typeof mod.judge).toBe("function");
    expect(() => mod.judge({ rows: [], required, absent, listed: {} })).toThrow(/no row/);
    expect(() => mod.judge({ rows: [{ table: "a.b", row: { v: "x" } }], required, absent, listed: {} })).toThrow(/required extension/);
    expect(() => mod.parseRows("cinatra.t\tnot json")).toThrow(/not a JSON row/);
    expect(() => mod.parseRows("no-tab-here")).toThrow(/<schema>\.<table>/);
  });

  it("derives the absent set from the two locks: the full set minus the required one", () => {
    expect(typeof mod.lockSets).toBe("function");
    const dir = mkdtempSync(join(tmpdir(), "boot-rows-"));
    const lock = (names) => JSON.stringify({ packages: names.map((packageName) => ({ packageName })) });
    writeFileSync(join(dir, "cinatra-required-extensions.lock.json"), lock([REQUIRED]));
    writeFileSync(join(dir, "cinatra-dev-extensions.lock.json"), lock([ABSENT, REQUIRED]));
    const sets = mod.lockSets(dir);
    expect([...sets.required]).toEqual([REQUIRED]);
    expect([...sets.absent]).toEqual([ABSENT]);
  });

  it("reads names with the border gate's own leaf reading, not a second one", async () => {
    const gate = await import(BORDER_GATE);
    expect(typeof lib.packLeafNames).toBe("function");
    expect(gate.packLeafNames).toBe(lib.packLeafNames);
    expect(gate.leafParts).toBe(lib.leafParts);
  });

  it("the committed list parses", () => {
    expect(typeof mod.parseList).toBe("function");
    expect(typeof mod.parseList(readFileSync(LIST, "utf8"))).toBe("object");
  });

  it("prod-boot-e2e.sh runs the reader on the fresh database's rows", () => {
    expect(readFileSync(SCRIPT, "utf8")).toContain(
      'node "${CHECK_DIR}/boot-rows-absent-extensions.mjs" --repo-root "${CHECK_DIR}/../.." <<<"$BOOT_ROWS"',
    );
  });
});

describe("boot-rows-absent-extensions, the catalog (cinatra#5362 stage 2)", () => {
  const MANIFEST = resolve(HERE, "..", "..", "..", "packages", "sdk-extensions", "src", "manifest.ts");
  const LONGER = "@madeup-vendor/plane-connector-extra-connector";
  const obj = (kind, schema, table, name) => ({ kind, schema, table, name });
  const names = async () => {
    const m = await import(MANIFEST);
    return { tablePrefix: m.extensionTablePrefix, roleName: m.extensionDatabaseRoleName };
  };
  const catalog = async (objects) => {
    expect(typeof mod.catalogFindings).toBe("function");
    return mod.catalogFindings(objects, { packs: new Set([REQUIRED, LONGER, ...absent]), absent, ...(await names()) });
  };

  it("flags an object named by the product's own name of a made-up absent extension, one key per object", async () => {
    const m = await import(MANIFEST);
    const table = `${m.extensionTablePrefix(ABSENT)}items`;
    expect(
      await catalog([
        obj("table", "public", "", table),
        obj("index", "public", "", `${table}_idx`),
        obj("role", "", "", m.extensionDatabaseRoleName(ABSENT)),
        obj("column", "public", "notes", "spare-flow-agent"),
      ]),
    ).toEqual([
      `column public.notes.spare-flow-agent -> ${ABSENT_AGENT}`,
      `index public.${table}_idx -> ${ABSENT}`,
      `role ${m.extensionDatabaseRoleName(ABSENT)} -> ${ABSENT}`,
      `table public.${table} -> ${ABSENT}`,
    ]);
  });

  it("gives a name to the package of the longest prefix, and reads no required package or ordinary word", async () => {
    const m = await import(MANIFEST);
    expect(
      await catalog([
        obj("table", "public", "", `${m.extensionTablePrefix(LONGER)}items`),
        obj("table", "public", "", `${m.extensionTablePrefix(REQUIRED)}items`),
        obj("table", "public", "", "plane_connector_settings"),
        obj("column", "public", "x", "airplane"),
      ]),
    ).toEqual([]);
  });

  it("counts objects of one kind that share a name (an overloaded function)", async () => {
    const m = await import(MANIFEST);
    const fn = `${m.extensionTablePrefix(ABSENT)}touch`;
    expect(await catalog([obj("function", "public", "", fn), obj("function", "public", "", fn)])).toEqual([
      `function public.${fn} -> ${ABSENT} (x2)`,
    ]);
  });

  it("judges nothing from an empty catalog or one that lacks a table the rows came from", async () => {
    expect(typeof mod.judge).toBe("function");
    const n = await names();
    const base = { rows: [anchor], required, absent, listed: {}, names: n };
    expect(() => mod.judge({ ...base, catalog: [] })).toThrow(/no object/);
    expect(() => mod.judge({ ...base, catalog: [obj("schema", "", "", "cinatra")] })).toThrow(/lacks 1 table/);
    const m = await import(MANIFEST);
    const verdict = mod.judge({
      ...base,
      catalog: [obj("table", "cinatra", "", "installed_extension"), obj("table", "public", "", `${m.extensionTablePrefix(ABSENT)}items`)],
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.unlisted).toEqual([`table public.${m.extensionTablePrefix(ABSENT)}items -> ${ABSENT}`]);
  });

  it("splits the dump in rows and catalog objects, and refuses a malformed catalog line", () => {
    expect(typeof mod.splitDump).toBe("function");
    const { rowsText, catalog: objects } = mod.splitDump(`cinatra.t\t{}\ncatalog\ttable\tcinatra\t\tt`);
    expect(rowsText).toBe("cinatra.t\t{}");
    expect(objects).toEqual([obj("table", "cinatra", "", "t")]);
    expect(() => mod.splitDump("catalog\tnot-a-kind\ts\t\tn")).toThrow(/not a catalog object/);
  });

  it("judges every other package when the product refuses a name form for one (a 49-byte slug owns no role)", async () => {
    expect(typeof mod.catalogFindings).toBe("function");
    const m = await import(MANIFEST);
    const long = `@cinatra-ai/${"x".repeat(39)}-connector`;
    expect(long.length - "@cinatra-ai/".length).toBe(49);
    expect(() => m.extensionDatabaseRoleName(long)).toThrow(/63-byte/);
    const wide = new Set([...absent, long]);
    const args = { packs: new Set([REQUIRED, ...wide]), absent: wide, tablePrefix: m.extensionTablePrefix, roleName: m.extensionDatabaseRoleName };
    const clean = [obj("table", "cinatra", "", "installed_extension")];
    expect(() => mod.catalogFindings(clean, args)).not.toThrow();
    expect(mod.catalogFindings(clean, args)).toEqual([]);
    const table = `${m.extensionTablePrefix(ABSENT)}items`;
    expect(mod.catalogFindings([...clean, obj("table", "public", "", table)], args)).toEqual([`table public.${table} -> ${ABSENT}`]);
    const verdict = mod.judge({ rows: [anchor], required, absent: wide, listed: {}, catalog: clean, names: await names() });
    expect(verdict.ok).toBe(true);
  });

  it("nested prefixes: the product's grant decides the owner, else a name a required package also matches is ambiguous", async () => {
    expect(typeof mod.catalogFindings).toBe("function");
    const m = await import(MANIFEST);
    const owner = "@madeup-vendor/plane-connector";
    const nested = "@madeup-vendor/plane-connector-extra-connector";
    const args = { packs: new Set([owner, nested, ABSENT_AGENT]), absent: new Set([nested, ABSENT_AGENT]), tablePrefix: m.extensionTablePrefix, roleName: m.extensionDatabaseRoleName };
    const name = `${m.extensionTablePrefix(owner)}extra_connector_items`;
    expect(name).toBe(`${m.extensionTablePrefix(nested)}items`);
    const table = (grantees) => ({ ...obj("table", "public", "", name), grantees });
    expect(mod.catalogFindings([table([])], args)).toEqual([]);
    expect(mod.catalogFindings([table([m.extensionDatabaseRoleName(owner)])], args)).toEqual([]);
    expect(mod.catalogFindings([table([m.extensionDatabaseRoleName(nested)])], args)).toEqual([`table public.${name} -> ${nested}`]);
    const alone = `${m.extensionTablePrefix(ABSENT_AGENT)}runs`;
    expect(mod.catalogFindings([obj("table", "public", "", alone)], args)).toEqual([`table public.${alone} -> ${ABSENT_AGENT}`]);
  });

  it("a leaf a required package shares under another scope is ambiguous, in the rows and in the catalog", async () => {
    expect(typeof mod.unsharedLeaves).toBe("function");
    const m = await import(MANIFEST);
    const twin = "@madeup-other/plane-connector";
    expect(mod.rowFindings([{ table: "cinatra.notes", row: { v: "plane-connector" } }], absent, new Set([twin]))).toEqual([]);
    const args = { packs: new Set([twin, ...absent]), absent, tablePrefix: m.extensionTablePrefix, roleName: m.extensionDatabaseRoleName };
    expect(mod.catalogFindings([obj("column", "public", "notes", "plane-connector")], args)).toEqual([]);
  });

  it("reads the grantees of a catalog line", () => {
    expect(typeof mod.splitDump).toBe("function");
    expect(() => mod.splitDump("catalog\ttable\tpublic\t\tt\tr1,r2")).not.toThrow();
    expect(mod.splitDump("catalog\ttable\tpublic\t\tt\tr1,r2").catalog).toEqual([{ ...obj("table", "public", "", "t"), grantees: ["r1", "r2"] }]);
  });

  it("fails closed when the product's name functions cannot be loaded", async () => {
    expect(typeof mod.loadNameFunctions).toBe("function");
    await expect(mod.loadNameFunctions(mkdtempSync(join(tmpdir(), "boot-rows-no-manifest-")))).rejects.toThrow();
  });

  it("prod-boot-e2e.sh appends the catalog dump to the rows it pipes to the reader", () => {
    const text = readFileSync(SCRIPT, "utf8");
    expect(text).toContain('BOOT_CATALOG=$(docker exec "$PG" psql -U postgres -d postgres -tA -v ON_ERROR_STOP=1 -c "$CATALOG_SQL")');
    expect(text).toContain(`BOOT_ROWS+=$'\\n'"\${BOOT_CATALOG}"`);
  });
});

describe("boot-rows-absent-extensions, package names that are not installed (cinatra#5362 stage 3)", () => {
  const REPO = resolve(HERE, "..", "..", "..");
  const LONE = "@madeup-vendor/lone-thing";
  const WORKSPACE = "@madeup-vendor/workspace-thing";
  const RESERVED = "@madeup-vendor/reserved-assistant";
  const isScopedName = (v) => /^@[^/]+\/[^/]+$/.test(v);
  const opts = { workspace: new Set([WORKSPACE]), reserved: RESERVED, isScopedName };
  const find = (rows) => {
    expect(typeof mod.notInstalledFindings).toBe("function");
    return mod.notInstalledFindings([anchor, ...rows], opts);
  };

  it("a package name that is neither installed nor a workspace package nor the reserved identity is a finding", () => {
    expect(find([{ table: "cinatra.agent_templates", row: { id: "t1", package_name: LONE } }])).toEqual([
      `cinatra.agent_templates /package_name -> ${LONE} (not installed)`,
    ]);
  });

  it("an installed package, a workspace package, the reserved identity and a value that is no scoped name are not", () => {
    expect(
      find([
        { table: "cinatra.agent_templates", row: { package_name: REQUIRED } },
        { table: "cinatra.agent_templates", row: { package_name: WORKSPACE } },
        { table: "cinatra.agent_templates", row: { package_name: RESERVED } },
        { table: "cinatra.agent_templates", row: { package_name: "plain-name" } },
        { table: "cinatra.notes", row: { title: LONE } },
      ]),
    ).toEqual([]);
  });

  it("reads a packageName inside a row's JSON value, also in a text column that holds JSON", () => {
    expect(
      find([
        { table: "cinatra.skills", row: { payload: JSON.stringify({ source: { packageName: LONE } }) } },
        { table: "cinatra.jobs", row: { data: { items: [{ packageName: LONE }] } } },
      ]),
    ).toEqual([
      `cinatra.jobs /data/items/*/packageName -> ${LONE} (not installed)`,
      `cinatra.skills /payload/source/packageName -> ${LONE} (not installed)`,
    ]);
  });

  it("judges nothing when no package is installed, and fails an unlisted finding with its full key", () => {
    expect(typeof mod.notInstalledFindings).toBe("function");
    const base = { required, absent, listed: {} };
    expect(() => mod.judge({ ...base, rows: [{ table: "cinatra.x", row: { v: REQUIRED } }], packageNames: opts })).toThrow(/installed_extension/);
    const verdict = mod.judge({ ...base, rows: [anchor, { table: "cinatra.agent_templates", row: { package_name: LONE } }], packageNames: opts });
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toContain(`"cinatra.agent_templates /package_name -> ${LONE} (not installed)": "<repo#N>",`);
  });

  it("a list that cannot be read on the base fails, also without the script", () => {
    const f = makeFloorRepo({ base: { [mod.LIST_REL]: { findings: {} } }, head: {} });
    try {
      dropContentAtBase(f.root, mod.LIST_REL);
      const r = mod.checkBase({ repoRoot: f.root, env: PULL_REQUEST_RUN, listed: { "cinatra.example /name -> @madeup-vendor/lone": "cinatra#1" } });
      expect(r.ok).toBe(false);
      expect(r.lines[0]).toContain(`${mod.LIST_REL} cannot be read on the base "origin/main"`);
    } finally {
      f.cleanup();
    }
  });

  it("a new not-installed finding fails when the script on the base cannot be read", () => {
    const f = makeFloorRepo({ base: { [mod.LIST_REL]: { findings: {} }, [mod.SCRIPT_REL]: "// fixture script\n" }, head: {} });
    try {
      dropContentAtBase(f.root, mod.SCRIPT_REL);
      const listed = { "cinatra.example /name -> @madeup-vendor/lone (not installed)": "cinatra#1" };
      const r = mod.checkBase({ repoRoot: f.root, env: PULL_REQUEST_RUN, listed });
      expect(r.ok).toBe(false);
      expect(r.lines[0]).toContain(`${mod.SCRIPT_REL} cannot be read on the base "origin/main"`);
    } finally {
      f.cleanup();
    }
  });

  it("reads the workspace names and core's reserved assistant identity from the checkout", () => {
    expect(typeof mod.workspacePackageNames).toBe("function");
    const workspace = mod.workspacePackageNames(REPO);
    expect(workspace.has("@cinatra-ai/agents")).toBe(true);
    const reserved = mod.reservedAssistantPackageName(REPO);
    expect(isScopedName(reserved)).toBe(true);
    expect(workspace.has(reserved), "the reserved identity is no workspace package").toBe(false);
  });
});
