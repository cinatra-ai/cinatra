import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installedUpstreamFolder, namesSpec, newestShippedSpec, specSchemaDir, upstreamProblems } from "./upstream-spec-support";

const load = () => import("../a2ui-messages");
const declared = (): string =>
  JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8"))
    .devDependencies["@a2ui/web_core"];

function fixture(version: string, dirs: string[], files: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "a2ui-fixture-"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ version }));
  for (const d of dirs) mkdirSync(path.join(root, "src", d), { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(path.join(root, "src", f), text);
  return root;
}

describe("A2UI copy and declared upstream version agree", () => {
  it("states the upstream package version it was taken from, equal to the declared one", async () => {
    const m = await load();
    expect(m.A2UI_UPSTREAM_PACKAGE_VERSION).toBe(declared());
  });

  it("states the spec version as a bare number", async () => {
    const m = await load();
    expect(String(m.A2UI_SPEC_VERSION)).toMatch(/^\d+\.\d+$/);
  });

  it("types every message variant's version from the one derived envelope type", () => {
    // The vitest run does not type-check, so read the declarations as text:
    // each of the six variants must use the derived type, never a literal.
    const source = readFileSync(fileURLToPath(new URL("../a2ui-messages.ts", import.meta.url)), "utf8");
    const versionLines = source.split("\n").filter((line) => line.startsWith("  version:"));
    expect(versionLines).toEqual(Array(6).fill("  version: A2UiEnvelopeVersion;"));
  });

  it("installed upstream package is the declared version and ships the stated spec", async (ctx) => {
    const m = await load();
    const folder = installedUpstreamFolder(import.meta.url);
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    expect(upstreamProblems(folder!, declared(), m.A2UI_SPEC_VERSION)).toEqual([]);
  });
});

describe("the A2UI copy is the newest spec the declared upstream package ships", () => {
  const folder = installedUpstreamFolder(import.meta.url);
  const need = (ctx: { skip: (note: string) => void }) => {
    if (!folder) {
      if (process.env.CI) expect.fail("@a2ui/web_core is not installed; CI must install it");
      ctx.skip("@a2ui/web_core is not installed here");
    }
    return folder!;
  };
  const schema = (f: string, file: string) => JSON.parse(readFileSync(path.join(specSchemaDir(f), file), "utf8"));

  it("states the newest spec the installed package ships", async (ctx) => {
    const m = await load();
    expect(newestShippedSpec(need(ctx))).toBe(m.A2UI_SPEC_VERSION);
  });

  it("has the spec's envelope version, message kinds and basic catalog id", async (ctx) => {
    const m = await load();
    const f = need(ctx);
    const messages = schema(f, "agent_to_renderer.json");
    const variants = (messages.oneOf as { $ref: string }[]).map((r) => messages.$defs[r.$ref.split("/").pop()!]);
    // Each variant requires its kind and the version; its version is the one constant.
    expect(variants.map((v) => v.required.filter((k: string) => k !== "version")).flat()).toEqual([...m.A2UI_MESSAGE_TYPES]);
    expect(new Set(variants.map((v) => v.properties.version.const))).toEqual(new Set([m.A2UI_ENVELOPE_VERSION]));
    expect(m.A2UI_BASIC_CATALOG_ID).toBe(schema(f, "catalogs/basic/catalog.json").catalogId);
  });

  it("the announced capability states the copy's spec version and no registry address", async () => {
    const m = await load();
    const source = readFileSync(fileURLToPath(new URL("../../../../src/lib/mcp-instructions.ts", import.meta.url)), "utf8");
    const block = source.slice(source.indexOf("    a2ui: {"), source.indexOf("    },", source.indexOf("    a2ui: {")));
    expect(block).toContain(`      version: "${m.A2UI_SPEC_VERSION}",`);
    expect(block).not.toContain("registryEndpoint");
    expect(block).not.toContain("compatibleVersions");
  });
});

describe("newestShippedSpec", () => {
  it("is the highest spec with a schema folder, compared by number", () => {
    expect(newestShippedSpec(fixture("1.2.3", ["v0_8/schemas", "v0_9/schemas", "v1_0/schemas"]))).toBe("1.0");
    expect(newestShippedSpec(fixture("1.2.3", ["v0_9/schemas", "v0_10/schemas"]))).toBe("0.10");
  });

  it("ignores a spec folder without schemas and other folders", () => {
    expect(newestShippedSpec(fixture("1.2.3", ["v0_9/schemas", "v1_1", "catalog"]))).toBe("0.9");
  });

  it("is null when the package ships no spec", () => {
    expect(newestShippedSpec(fixture("1.2.3", ["catalog"]))).toBeNull();
  });
});

describe("upstreamProblems", () => {
  const named = (spec: string) => `X["S"] = "v${spec}";`;

  it("accepts a release with only the schema folder, and one with a spec versions file", () => {
    expect(upstreamProblems(fixture("1.2.3", ["v0_9/schemas"]), "1.2.3", "0.9")).toEqual([]);
    const withList = fixture("1.2.3", ["v0_9/schemas"], { "spec_versions.js": named("0.9") });
    expect(upstreamProblems(withList, "1.2.3", "0.9")).toEqual([]);
  });

  it("reports a version that differs from the declared one", () => {
    expect(upstreamProblems(fixture("1.2.4", ["v0_9/schemas"]), "1.2.3", "0.9")).toHaveLength(1);
  });

  it("reports a spec the package does not ship", () => {
    expect(upstreamProblems(fixture("1.2.3", ["v0_8/schemas"]), "1.2.3", "0.9")).toHaveLength(1);
    const otherList = fixture("1.2.3", ["v0_9/schemas"], { "spec_versions.js": named("1.0") });
    expect(upstreamProblems(otherList, "1.2.3", "0.9")).toHaveLength(1);
  });
});

describe("namesSpec", () => {
  const spec = "0.9";
  const quoted = (q: string, s: string) => `X = ${q}${s}${q};`;

  it("finds the spec in single or double quotes, with or without a leading v", () => {
    for (const q of ["'", '"']) {
      expect(namesSpec(quoted(q, spec), spec)).toBe(true);
      expect(namesSpec(quoted(q, `v${spec}`), spec)).toBe(true);
    }
  });

  it("does not find the spec inside a longer one, after it or before it", () => {
    for (const q of ["'", '"']) {
      for (const other of [`${spec}.1`, `1${spec}`, `${spec}0`]) {
        expect(namesSpec(quoted(q, other), spec)).toBe(false);
        expect(namesSpec(quoted(q, `v${other}`), spec)).toBe(false);
      }
    }
  });

  it("does not find a spec that is not quoted on both sides, or read a dot as any character", () => {
    expect(namesSpec(`X = ${spec};`, spec)).toBe(false);
    expect(namesSpec(`X = "${spec}';`, spec)).toBe(false);
    expect(namesSpec(quoted('"', "0x9"), spec)).toBe(false);
  });
});
