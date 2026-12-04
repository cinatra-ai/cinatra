/**
 * The pack a conformance manifest is graded in (cinatra#4728).
 *
 *   pnpm exec vitest run tests/e2e/__tests__/conformance-manifest-pack.test.ts
 *
 * A 1.0.x manifest predates packs and reads as retro. A later schema names its
 * pack. A surface id is unique within one pack.
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const LOADER = path.resolve(__dirname, "../design/conformance/manifest-loader.ts");

async function loader() {
  expect(existsSync(LOADER), "the conformance manifest loader must exist").toBe(true);
  return import("../design/conformance/manifest-loader");
}

const manifest = (spec: string, schemaVersion: string, ids: string[], pack?: string) => ({
  schemaVersion,
  spec,
  pack,
  surfaces: ids.map((id) => ({ id, fields: [], actions: [], states: [] })),
});

describe("manifestPack", () => {
  it("reads a 1.0.x manifest without a pack as retro", async () => {
    const { manifestPack } = await loader();
    expect(manifestPack(manifest("specs/app.html", "1.0.0", []))).toBe("retro");
  });

  it("takes the pack a later manifest names, and refuses a later manifest without one", async () => {
    const { manifestPack } = await loader();
    expect(manifestPack(manifest("specs/neutral/app.html", "1.1.0", [], "neutral"))).toBe("neutral");
    expect(manifestPack(manifest("specs/app.html", "1.1.0", [], "retro"))).toBe("retro");
    expect(() => manifestPack(manifest("specs/app.html", "1.1.0", []))).toThrow(/names no pack/);
  });

  it("refuses a pack the application does not ship", async () => {
    const { manifestPack, MANIFEST_PACKS } = await loader();
    expect([...MANIFEST_PACKS]).toEqual(["neutral", "retro"]);
    expect(() => manifestPack(manifest("specs/app.html", "1.1.0", [], "sepia"))).toThrow(/unknown pack "sepia"/);
  });

  it("every committed manifest reads as retro, except the neutral drawing of the application", async () => {
    const { loadSpecPins, loadPinnedManifests, loadUnpinnedManifests, manifestPack } = await loader();
    const pins = loadSpecPins();
    const all = [...loadPinnedManifests(pins).map((pm) => pm.manifest), ...loadUnpinnedManifests(pins)];
    expect(all.length).toBeGreaterThan(0);
    const neutral = all.filter((m) => manifestPack(m) === "neutral").map((m) => m.spec);
    expect(neutral, "the neutral manifests committed today (design#277)").toEqual(["specs/neutral/app.html"]);
    for (const m of all) if (!neutral.includes(m.spec)) expect(manifestPack(m), m.spec).toBe("retro");
  });

  it("lists a manifest in a pack folder the way a pin would name it", async () => {
    const { listCommittedManifestFiles } = await loader();
    const files = listCommittedManifestFiles();
    expect(files).toContain("app.json");
    expect(files).toContain("neutral/app.json");
    expect(files).toEqual([...files].sort());
  });
});

describe("refuseDuplicatePackSurfaces", () => {
  it("allows one surface id once per pack", async () => {
    const { refuseDuplicatePackSurfaces } = await loader();
    expect(() =>
      refuseDuplicatePackSurfaces([
        manifest("specs/app.html", "1.0.0", ["status-pills"]),
        manifest("specs/neutral/app.html", "1.1.0", ["status-pills"], "neutral"),
      ]),
    ).not.toThrow();
  });

  it("refuses a surface id graded twice in one pack", async () => {
    const { refuseDuplicatePackSurfaces } = await loader();
    expect(() =>
      refuseDuplicatePackSurfaces([
        manifest("specs/app.html", "1.0.0", ["status-pills"]),
        manifest("specs/app-components.html", "1.1.0", ["status-pills"], "retro"),
      ]),
    ).toThrow(/graded twice in the retro pack/);
  });

  it("holds for the committed manifests", async () => {
    const { loadSpecPins, loadPinnedManifests, loadUnpinnedManifests, refuseDuplicatePackSurfaces } = await loader();
    const pins = loadSpecPins();
    expect(() =>
      refuseDuplicatePackSurfaces([...loadPinnedManifests(pins).map((pm) => pm.manifest), ...loadUnpinnedManifests(pins)]),
    ).not.toThrow();
  });
});
