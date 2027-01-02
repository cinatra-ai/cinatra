/**
 * The pack a conformance manifest is graded in (cinatra#4728).
 *
 *   pnpm exec vitest run tests/e2e/__tests__/conformance-manifest-pack.test.ts
 *
 * A 1.0.x manifest predates packs and reads as retro. A later schema names its
 * pack: the design source's `shadcn-neutral` is the application's default pack
 * `neutral` (cinatra#5614). A surface id is unique within one pack.
 */
import { existsSync, readFileSync } from "node:fs";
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
    expect(manifestPack(manifest("specs/shadcn-neutral/app.html", "1.1.0", [], "shadcn-neutral"))).toBe("neutral");
    expect(manifestPack(manifest("specs/app.html", "1.1.0", [], "retro"))).toBe("retro");
    expect(() => manifestPack(manifest("specs/app.html", "1.1.0", []))).toThrow(/names no pack/);
  });

  it("refuses a pack the application does not ship, and the design source's older pack neutral", async () => {
    const { manifestPack, MANIFEST_PACKS } = await loader();
    expect([...MANIFEST_PACKS]).toEqual(["neutral", "retro"]);
    expect(() => manifestPack(manifest("specs/app.html", "1.1.0", [], "sepia"))).toThrow(/unknown pack "sepia"/);
    expect(() => manifestPack(manifest("specs/neutral/app.html", "1.1.0", [], "neutral"))).toThrow(/unknown pack "neutral"/);
  });

  it("maps the default theme the way the pack map names it", async () => {
    const { MANIFEST_PACK_IDS } = await loader();
    const packMap = JSON.parse(readFileSync(path.resolve(__dirname, "../../../scripts/design/pack-map.json"), "utf8"));
    expect(MANIFEST_PACK_IDS[packMap.contract.pack]).toBe("neutral");
    expect(Object.values(MANIFEST_PACK_IDS).sort()).toEqual(["neutral", "retro"]);
  });

  it("every committed manifest is graded in retro or the default pack", async () => {
    const { loadSpecPins, loadPinnedManifests, loadUnpinnedManifests, manifestPack } = await loader();
    const pins = loadSpecPins();
    const all = [...loadPinnedManifests(pins).map((pm) => pm.manifest), ...loadUnpinnedManifests(pins)];
    expect(all.length).toBeGreaterThan(0);
    const neutral = all.filter((m) => manifestPack(m) === "neutral").map((m) => m.spec);
    expect(neutral.length, "the default pack grades at least the drawing of the application").toBeGreaterThan(0);
    for (const spec of neutral) expect(spec).toMatch(/^specs\/shadcn-neutral\//);
    for (const m of all) if (!neutral.includes(m.spec)) expect(manifestPack(m), m.spec).toBe("retro");
  });

  it("keeps exactly one twin in the other pack for each top-level drawing", async () => {
    const { listCommittedManifestFiles, loadSpecPins, loadPinnedManifests, manifestPack } = await loader();
    const pins = loadSpecPins();
    const pinned = new Set(pins.manifests.map((pin) => pin.file));
    const files = listCommittedManifestFiles();
    const top = files.filter((file) => !file.includes("/"));
    expect(top).toContain("app.json");
    for (const pm of loadPinnedManifests(pins)) {
      expect(manifestPack(pm.manifest), pm.pin.id).toBe("neutral");
    }
    const twins = top.map((file) => pinned.has(file) ? `retro/${file}` : `shadcn-neutral/${file}`);
    expect(files.filter((file) => file.includes("/"))).toEqual(twins.sort());
    expect(files).toEqual([...files].sort());
  });
});

describe("refuseDuplicatePackSurfaces", () => {
  it("allows one surface id once per pack", async () => {
    const { refuseDuplicatePackSurfaces } = await loader();
    expect(() =>
      refuseDuplicatePackSurfaces([
        manifest("specs/app.html", "1.0.0", ["status-pills"]),
        manifest("specs/shadcn-neutral/app.html", "1.1.0", ["status-pills"], "shadcn-neutral"),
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

describe("published manifest check", () => {
  it("is not skipped for any of the five published pins", async () => {
    const { loadSpecPins } = await loader();
    const published = loadSpecPins().manifests.filter((pin) => pin.source === "published").map((pin) => pin.id);
    expect(published).toEqual(
      expect.arrayContaining(["app", "app-components", "app-extensions", "app-connectors", "app-notifications"]),
    );
  });

  it("gives the checker's notice only when the predecessor alone matches", async () => {
    const { loadSpecPins, predecessorNotice } = await loader();
    const previous = JSON.parse(readFileSync(path.resolve(__dirname, "../design/conformance-predecessors.json"), "utf8"));
    for (const pin of loadSpecPins().manifests) {
      expect(predecessorNotice(pin, previous[pin.id].manifestSha256)).toBe(`Matched only by predecessor: ${pin.id}`);
      expect(predecessorNotice(pin, pin.manifestSha256)).toBeNull();
      expect(predecessorNotice(pin, "0".repeat(64))).toBeNull();
    }
  });
});
