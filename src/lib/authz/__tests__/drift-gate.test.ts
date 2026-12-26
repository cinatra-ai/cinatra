/**
 * Bidirectional authz invariant coverage.
 *
 * Asserts:
 *   1. Every primitive in `__generated__/inventory.json` has a
 *      classification in `inventory-augment.ts`.
 *   2. Every classification's `(resourceType, action)` exists in the central
 *      registry (`registry.ts`).
 *   3. Every CarveOut entry's `(primitiveName, boundary)` either targets an
 *      enforced primitive OR a documented future enforcement.
 *   4. No CarveOut is stale — every entry's `primitiveName` has an mcp row in
 *      the generated inventory (the bypass is real, not a leftover note; a
 *      passthrough row is no MCP primitive).
 *   5. The generated inventory is up-to-date with the source tree (running
 *      the builder in `--check` mode produces no diff).
 *   6. The inventory holds core rows and rows of the packs the required lock
 *      pins only: a changed core or required tool without its row fails the
 *      check, and an optional pack's tool produces no row (cinatra#5325).
 *
 * Coverage should also assert that every recorded carve-out has a matching
 * `requireAccess(..., { carveOut: ... })` call site in code. Until then we
 * check the carve-out side only.
 */
import { afterAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { CLASSIFICATION_ENTRIES, lookupClassification, type Action } from "../registry";
import { PRIMITIVE_CLASSIFICATIONS } from "../inventory-augment";
import * as augmentModule from "../inventory-augment";
import { CARVE_OUTS } from "../carve-out";
import type { ResourceType } from "../resource-ref";

const REPO_ROOT = resolve(__dirname, "../../../..");
const INVENTORY_PATH = resolve(REPO_ROOT, "src/lib/authz/__generated__/inventory.json");

type InventoryFile = {
  generatedBy: string;
  primitives: { primitiveName: string; file: string; road?: string }[];
};

// cinatra#4895: a passthrough row is classified in its own map, which the MCP
// boundary never reads; every other row in the MCP map.
type RowClassification = { resourceType: string; action: string; status: string };
const PASSTHROUGH_CLASSIFICATIONS = ((augmentModule as Record<string, unknown>).PASSTHROUGH_TOOL_CLASSIFICATIONS ??
  {}) as Record<string, RowClassification>;

/** The own entry of `name` in `map`: an inherited key (`constructor`, `toString`, `__proto__`) is no entry. */
function ownEntry<T>(map: Record<string, T>, name: string): T | undefined {
  return Object.hasOwn(map, name) ? map[name] : undefined;
}

// cinatra#4895: a "register_ctx" row is a tool a pack registers in its
// `register(ctx)` through `ctx.mcp.registerTool`. At run time it takes its host
// classification when the host map has one, else the classification the MCP
// boundary synthesizes for an effective extension tool
// (src/lib/authz/mcp-boundary.ts, `decideMcpBoundary`). The gate reads it the
// same way, so no host entry is needed (one would change run time).
const EXTENSION_TOOL_CLASSIFICATION: RowClassification = { resourceType: "platform", action: "execute", status: "enforced" };

function classificationOfRow(p: { primitiveName: string; road?: string }): unknown {
  if (p.road === "passthrough") return ownEntry(PASSTHROUGH_CLASSIFICATIONS, p.primitiveName);
  if (p.road === "register_ctx") return ownEntry(PRIMITIVE_CLASSIFICATIONS, p.primitiveName) ?? EXTENSION_TOOL_CLASSIFICATION;
  return ownEntry(PRIMITIVE_CLASSIFICATIONS, p.primitiveName);
}

function loadInventory(): InventoryFile {
  return JSON.parse(readFileSync(INVENTORY_PATH, "utf8"));
}

describe("authz invariant coverage", () => {
  it("every inventory primitive has a classification entry", () => {
    const inv = loadInventory();
    const missing: string[] = [];
    for (const p of inv.primitives) {
      if (!classificationOfRow(p)) missing.push(p.primitiveName);
    }
    if (missing.length > 0) {
      // De-duplicate before reporting: one primitive may appear N times in
      // the inventory (different files) but only one classification entry.
      const unique = [...new Set(missing)].sort();
      throw new Error(
        `Missing classification for ${unique.length} primitive(s) in src/lib/authz/inventory-augment.ts:\n` +
          unique.map((n) => `  - ${n}`).join("\n"),
      );
    }
    expect(missing).toEqual([]);
  });

  it("a name counts as classified only by an own entry, never by an inherited key", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      for (const road of ["mcp", "passthrough"]) {
        expect(classificationOfRow({ primitiveName: name, road }), `${name} on ${road}`).toBeUndefined();
      }
      // An own entry of that name does count.
      const own = JSON.parse(`{"${name}": {"resourceType": "artifact", "action": "read", "status": "x"}}`);
      expect(ownEntry(own, name), `own ${name}`).toEqual({ resourceType: "artifact", action: "read", status: "x" });
    }
  });

  it("every classification's (resourceType, action) exists in the registry", () => {
    const orphans: string[] = [];
    for (const [name, cls] of [
      ...Object.entries(PRIMITIVE_CLASSIFICATIONS),
      ...Object.entries(PASSTHROUGH_CLASSIFICATIONS),
      // The classification a register_ctx row without a host entry takes at run time.
      ["(register_ctx synthesized)", EXTENSION_TOOL_CLASSIFICATION] as const,
    ]) {
      const reg = lookupClassification(cls.resourceType as ResourceType, cls.action as Action);
      if (!reg) orphans.push(`${name} → ${cls.resourceType}::${cls.action}`);
    }
    if (orphans.length > 0) {
      throw new Error(
        `Classification(s) reference an unknown (resourceType, action) — registry.ts needs an entry:\n` +
          orphans.map((o) => `  - ${o}`).join("\n"),
      );
    }
    expect(orphans).toEqual([]);
  });

  it("every inventory row records its road, and a passthrough classification names a passthrough row", () => {
    const inv = loadInventory();
    const roadless = inv.primitives
      .filter((p) => p.road !== "mcp" && p.road !== "passthrough" && p.road !== "register_ctx")
      .map((p) => `${p.primitiveName} (${p.file})`);
    expect(roadless).toEqual([]);
    const passthroughRows = new Set(
      inv.primitives.filter((p) => p.road === "passthrough").map((p) => p.primitiveName),
    );
    const stale = Object.keys(PASSTHROUGH_CLASSIFICATIONS).filter((n) => !passthroughRows.has(n));
    expect(stale).toEqual([]);
    const badStatus = Object.entries(PASSTHROUGH_CLASSIFICATIONS)
      .filter(([, c]) => c.status !== "passthrough_route" && c.status !== "host_handler_via_passthrough")
      .map(([n]) => n);
    expect(badStatus).toEqual([]);
    // A name forwarded to its host handler carries the host classification of
    // its mcp row, read from the host map.
    const mcpRows = new Set(inv.primitives.filter((p) => p.road === "mcp").map((p) => p.primitiveName));
    const driftedFromHost = Object.entries(PASSTHROUGH_CLASSIFICATIONS)
      .filter(([, c]) => c.status === "host_handler_via_passthrough")
      .filter(([n, c]) => {
        const host = ownEntry(PRIMITIVE_CLASSIFICATIONS, n);
        return !mcpRows.has(n) || !host || host.resourceType !== c.resourceType || host.action !== c.action;
      })
      .map(([n]) => n);
    expect(driftedFromHost).toEqual([]);
  });

  it("every CarveOut targets a real primitive (no stale entries)", () => {
    const inv = loadInventory();
    // A carve-out bypasses the MCP boundary, so it must name an MCP primitive:
    // a row on the mcp road (cinatra#4895), not a passthrough row.
    const known = new Set(inv.primitives.filter((p) => p.road === "mcp").map((p) => p.primitiveName));
    const stale = CARVE_OUTS.filter((c) => !known.has(c.primitiveName));
    if (stale.length > 0) {
      throw new Error(
        `Stale CarveOut entries — primitive not found in inventory (carve-out removed without removing the entry):\n` +
          stale.map((c) => `  - ${c.primitiveName} (boundary=${c.boundary})`).join("\n"),
      );
    }
    expect(stale).toEqual([]);
  });

  it("every CarveOut's (resourceType, action) exists in the registry", () => {
    const bad = CARVE_OUTS.filter(
      (c) => !lookupClassification(c.resourceType, c.action),
    );
    if (bad.length > 0) {
      throw new Error(
        `CarveOut(s) reference an unknown (resourceType, action):\n` +
          bad.map((c) => `  - ${c.primitiveName} → ${c.resourceType}::${c.action}`).join("\n"),
      );
    }
    expect(bad).toEqual([]);
  });

  it("registry has no duplicate entries", () => {
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const entry of CLASSIFICATION_ENTRIES) {
      const key = `${entry.resourceType}::${entry.action}`;
      if (seen.has(key)) dupes.push(key);
      seen.add(key);
    }
    expect(dupes).toEqual([]);
  });

  it("every ResourceType in the union has at least one registry entry", () => {
    // A new resource type added to the ResourceType union WITHOUT a
    // classification entry fails CI. We parse the union from resource-ref.ts
    // statically so adding a member there forces a registry entry here.
    const refPath = resolve(REPO_ROOT, "src/lib/authz/resource-ref.ts");
    const body = readFileSync(refPath, "utf8");
    const m = body.match(/export type ResourceType =([\s\S]*?);/);
    expect(m, "ResourceType union not found").toBeTruthy();
    const unionMembers = [...m![1].matchAll(/"([a-z_]+)"/g)].map((mm) => mm[1]);
    const covered = new Set(CLASSIFICATION_ENTRIES.map((e) => e.resourceType));
    // "platform" + "administration" + "audit" are sentinels / platform-level;
    // they carry registry entries too, but we allow a small documented set to
    // be read-only sentinels with at least one entry. Assert every union
    // member has >=1 entry.
    const uncovered = unionMembers.filter((rt) => !covered.has(rt as never));
    if (uncovered.length > 0) {
      throw new Error(
        `ResourceType(s) without any registry classification entry:\n` +
          uncovered.map((rt) => `  - ${rt}`).join("\n"),
      );
    }
    expect(uncovered).toEqual([]);
  });

  it("delegated-chat policy overrides equal the typed CarveOut entries at delegated_chat_token boundary", () => {
    // Static parse of the policy file; we deliberately avoid importing the
    // policy module to keep the invariant test dependency-free.
    const POLICY_PATH = resolve(REPO_ROOT, "packages/mcp-server/src/delegated-chat-tool-policy.ts");
    const body = readFileSync(POLICY_PATH, "utf8");
    const m = body.match(/ALLOWED_PROPOSAL_OVERRIDE\s*=\s*new\s+Set<string>\(\[([\s\S]*?)\]\)/);
    expect(m, "ALLOWED_PROPOSAL_OVERRIDE block not found").toBeTruthy();
    const block = m![1];
    const policyNames = [...block.matchAll(/"([a-z_][a-z0-9_]*)"/g)].map((mm) => mm[1]).sort();
    const carveNames = CARVE_OUTS.filter((c) => c.boundary === "delegated_chat_token")
      .map((c) => c.primitiveName)
      .sort();
    expect(policyNames).toEqual(carveNames);
  });

  it("delegated-WIDGET policy exceptions equal the typed CarveOut entries at delegated_widget_token boundary", () => {
    // The mirror of the chat parity case above (cinatra#2935, lifecycle-b W5d).
    // The widget policy's exceptions are exact-name admissions written ABOVE its
    // verb backstop — that is the bypass — so the static parse reads the
    // `isDelegatedWidgetMcpToolAllowed` early-return lines rather than a Set.
    // Same dependency-free convention: parse the file, never import it.
    const POLICY_PATH = resolve(
      REPO_ROOT,
      "packages/mcp-server/src/delegated-widget-tool-policy.ts",
    );
    const body = readFileSync(POLICY_PATH, "utf8");
    const fn = body.match(
      /export function isDelegatedWidgetMcpToolAllowed[\s\S]*?\n\}/,
    );
    expect(fn, "isDelegatedWidgetMcpToolAllowed not found").toBeTruthy();
    // Each bypass reads `if (name === CONST && allowed.has(name)) return true;`
    // — resolve the CONST to its literal from the module's own declaration.
    const consts = [
      ...fn![0].matchAll(/name === ([A-Z_]+) && allowed\.has\(name\)/g),
    ].map((mm) => mm[1]);
    const policyNames = consts
      .map((c) => {
        const decl = body.match(
          new RegExp(`export const ${c} = "([a-z_][a-z0-9_]*)"`),
        );
        expect(decl, `${c} has no string literal declaration`).toBeTruthy();
        return decl![1];
      })
      .sort();
    const carveNames = CARVE_OUTS.filter((c) => c.boundary === "delegated_widget_token")
      .map((c) => c.primitiveName)
      .sort();
    // The lent action is admitted on BOTH policies and its CarveOut is recorded
    // at the chat boundary, so it is excluded here — the widget ledger covers
    // the exceptions that exist ONLY on the widget perimeter.
    const chatNames = new Set(
      CARVE_OUTS.filter((c) => c.boundary === "delegated_chat_token").map((c) => c.primitiveName),
    );
    expect(policyNames.filter((n) => !chatNames.has(n))).toEqual(carveNames);
  });

  it("generated inventory carries no volatile timestamp (deterministic byte-gated artifact)", () => {
    // Recurrence guard. A `generatedAt` date in this byte-compared file made the
    // RBAC inventory check fail the day after every commit (the file was committed
    // on day N with generatedAt=N; --check on day N+1 regenerated it with N+1 and
    // saw a diff). It was repeatedly "fixed" by re-regenerating — a band-aid.
    // The real fix is keeping the emitted JSON free of volatile fields. If a
    // future change re-introduces a date/timestamp, this fails immediately.
    const parsed = JSON.parse(readFileSync(INVENTORY_PATH, "utf8")) as Record<string, unknown>;
    const volatileKeys = Object.keys(parsed).filter((k) => /generatedat|timestamp|date|time/i.test(k));
    expect(volatileKeys).toEqual([]);
  });

  describe("the inventory holds core rows and rows of required packs only (cinatra#5325)", () => {
    // A tree with a core tool, a pack the required lock pins and a pack it does
    // not pin. The file is written with the optional pack absent, the way the
    // required-only job sees the tree; the optional pack is added afterwards.
    const SERVER_REGISTER = ["server", "registerTool"].join(".");
    const CTX_REGISTER = ["ctx", "mcp", "registerTool"].join(".");
    const SCOPE = "@example-org";
    const REQUIRED_PACK = `extensions/${SCOPE}/fixture-required`;
    const OPTIONAL_PACK = `extensions/${SCOPE}/fixture-optional`;
    const CORE_FILE = "src/lib/fixture-mcp.ts";
    const coreFile = (name: string) =>
      [
        "export function register(server: { registerTool: (...a: unknown[]) => void }) {",
        `  ${SERVER_REGISTER}("${name}", {}, async () => ({}));`,
        "}",
        "",
      ].join("\n");
    const packFile = (name: string) =>
      [
        "type Ctx = { mcp: { registerTool: (tool: unknown) => void } };",
        "export function register(ctx: Ctx): void {",
        `  ${CTX_REGISTER}({ name: "${name}", handler: async () => ({}) });`,
        "}",
        "",
      ].join("\n");
    const BASE: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "esnext", moduleResolution: "bundler" } }),
      "cinatra-required-extensions.lock.json": JSON.stringify({
        schemaVersion: 1,
        packages: [{ packageName: `${SCOPE}/fixture-required` }],
      }),
      "src/app/api/agents/passthrough/route.ts": 'const ALLOWED_TOOLS = new Set(["fixture_route_tool"]);\n',
      [CORE_FILE]: coreFile("fixture_core_tool"),
      [`${REQUIRED_PACK}/package.json`]: JSON.stringify({ name: `${SCOPE}/fixture-required` }),
      [`${REQUIRED_PACK}/src/register.ts`]: packFile("fixture_required_tool"),
    };
    const OPTIONAL: Record<string, string> = {
      [`${OPTIONAL_PACK}/package.json`]: JSON.stringify({ name: `${SCOPE}/fixture-optional` }),
      [`${OPTIONAL_PACK}/src/register.ts`]: packFile("fixture_optional_tool"),
      [`${OPTIONAL_PACK}/src/mcp.ts`]: coreFile("fixture_optional_mcp_tool"),
    };
    const BUILDER = resolve(REPO_ROOT, "scripts/build-authz-inventory.mjs");
    const dirs: string[] = [];
    afterAll(() => {
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    });

    function put(dir: string, files: Record<string, string>) {
      for (const [rel, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), body);
      }
    }
    /** A tree whose committed inventory the builder wrote with the optional pack absent. */
    function committedTree(): string {
      const dir = mkdtempSync(join(tmpdir(), "authz-drift-required-"));
      dirs.push(dir);
      put(dir, BASE);
      mkdirSync(join(dir, "src/lib/authz/__generated__"), { recursive: true });
      execFileSync(process.execPath, [BUILDER, "--root", dir], { stdio: "pipe" });
      put(dir, OPTIONAL);
      return dir;
    }
    /** The builder's --check on `dir`: "" when it passes, else its stderr. */
    function checkFailure(dir: string): string {
      try {
        execFileSync(process.execPath, [BUILDER, "--root", dir, "--check"], { stdio: "pipe" });
        return "";
      } catch (err) {
        return String((err as { stderr?: Buffer }).stderr ?? "") || "failed";
      }
    }
    const rowNames = (dir: string) =>
      (JSON.parse(readFileSync(join(dir, "src/lib/authz/__generated__/inventory.json"), "utf8")) as InventoryFile).primitives
        .map((p) => p.primitiveName)
        .sort();

    it("an optional pack's tool produces no row, so its presence does not change the file", () => {
      const dir = committedTree();
      expect(checkFailure(dir)).toBe("");
      execFileSync(process.execPath, [BUILDER, "--root", dir], { stdio: "pipe" });
      expect(rowNames(dir)).toEqual(["fixture_core_tool", "fixture_required_tool", "fixture_route_tool"]);
    });

    it("a changed core tool without its row fails the check", () => {
      const dir = committedTree();
      expect(checkFailure(dir)).toBe("");
      put(dir, { [CORE_FILE]: coreFile("fixture_core_tool_renamed") });
      expect(checkFailure(dir)).toContain("is stale");
    });

    it("a changed required pack's tool without its row fails the check", () => {
      const dir = committedTree();
      expect(checkFailure(dir)).toBe("");
      put(dir, { [`${REQUIRED_PACK}/src/register.ts`]: packFile("fixture_required_tool_renamed") });
      expect(checkFailure(dir)).toContain("is stale");
    });

    // A line that moves is no authorization change: the file records no line,
    // so lines added above a declaration leave it byte-identical.
    it("lines added above a declaration leave the file byte-identical and the check passing", () => {
      const dir = committedTree();
      const inventory = join(dir, "src/lib/authz/__generated__/inventory.json");
      const before = readFileSync(inventory, "utf8");
      const pad = "// a comment\n\n// another comment\n";
      put(dir, {
        [CORE_FILE]: pad + coreFile("fixture_core_tool"),
        [`${REQUIRED_PACK}/src/register.ts`]: pad + packFile("fixture_required_tool"),
        "src/app/api/agents/passthrough/route.ts": pad + 'const ALLOWED_TOOLS = new Set([\n  "fixture_route_tool",\n]);\n',
      });
      expect(checkFailure(dir)).toBe("");
      execFileSync(process.execPath, [BUILDER, "--root", dir], { stdio: "pipe" });
      expect(readFileSync(inventory, "utf8")).toBe(before);
    });

    it("a row holds the name, the file and the road, and no line", () => {
      const dir = committedTree();
      const rows = (JSON.parse(readFileSync(join(dir, "src/lib/authz/__generated__/inventory.json"), "utf8")) as InventoryFile)
        .primitives;
      expect(rows.length).toBe(3);
      for (const row of rows) expect(Object.keys(row)).toEqual(["primitiveName", "file", "road"]);
    });

    it.each([
      ["a tool is added", (dir: string) => put(dir, { "src/lib/fixture-mcp-added.ts": coreFile("fixture_added_tool") })],
      ["a tool is removed", (dir: string) => put(dir, { [CORE_FILE]: "export const nothing = 1;\n" })],
      [
        "a tool moves to another file",
        (dir: string) => {
          rmSync(join(dir, CORE_FILE));
          put(dir, { "src/lib/fixture-mcp-moved.ts": coreFile("fixture_core_tool") });
        },
      ],
      [
        "a tool changes road",
        (dir: string) =>
          put(dir, {
            "src/app/api/agents/passthrough/route.ts": "const ALLOWED_TOOLS = new Set<string>([]);\n",
            "src/lib/fixture-mcp-road.ts": coreFile("fixture_route_tool"),
          }),
      ],
    ])("the check fails when %s without the file being rebuilt", (_case, change) => {
      const dir = committedTree();
      expect(checkFailure(dir)).toBe("");
      change(dir);
      expect(checkFailure(dir)).toContain("is stale");
    });
  });

  it("inventory file is up to date with the source tree (build script --check)", () => {
    // Running the builder under --check exits 0 if the file matches; any
    // drift produces exit 1 + a stderr line that the test surfaces.
    let failure: string | null = null;
    try {
      execFileSync(process.execPath, [resolve(REPO_ROOT, "scripts/build-authz-inventory.mjs"), "--check"], {
        stdio: ["ignore", "pipe", "pipe"],
        cwd: REPO_ROOT,
      });
    } catch (err) {
      const e = err as { stderr?: Buffer | string; stdout?: Buffer | string };
      const stderr = (e.stderr ?? "").toString();
      const stdout = (e.stdout ?? "").toString();
      failure = `authz inventory is stale. Run \`pnpm authz:inventory\` to refresh.\nstdout=${stdout}\nstderr=${stderr}`;
    }
    expect(failure).toBeNull();
  });
});
