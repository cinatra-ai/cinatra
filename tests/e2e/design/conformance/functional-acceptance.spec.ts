/**
 * Manifest-driven functional-acceptance conformance gate (cinatra#985,
 * design-conformance L2b).
 *
 * Consumes the PINNED conformance manifests (conformance-pins.json — generated from
 * the annotated design specs, published at
 * docs.cinatra.ai/references/design/conformance/) and asserts, per covered
 * surface, on the production-equivalent standalone boot:
 *
 *   - required fields render bound to the right data,
 *   - actions produce their specified outcomes,
 *   - required state variants exist.
 *
 * Gate semantics:
 *   - A manifest surface with no driver (contract.ts) and no allowlist entry
 *     (allowlist.json — shrink-only, CI-ratcheted) is a RED.
 *   - A pin/manifest hash mismatch is a distinct "PIN INTEGRITY" red; a
 *     published byte hash outside the accepted set is an "UPSTREAM DRIFT" red
 *     (active once conformance-pins.json flips source to "published").
 *   - Pixel-diff + axe (design-fixtures.spec.ts) remain supporting evidence,
 *     never the sole gate.
 *
 * Packs (cinatra#4728, cinatra#5614): a manifest names the theme
 * pack its drawing is graded in (a 1.0.0 manifest reads as retro). The suite
 * opens every page in the default pack, `neutral`
 * (tests/e2e/config/design.config.ts), so the default pack's manifests are graded
 * under the project's own state; the surfaces of a manifest graded in another
 * pack (retro) run inside one describe per pack whose `test.use` sets that
 * pack's cookie (tests/e2e/design/pack-state.ts), so a drawing is always read
 * against the pack it was drawn in. The pack-independent checks (the
 * allowlist, the composer family, pin integrity, duplicate surfaces) run once.
 */
import { test, expect } from "@playwright/test";

import {
  loadAllowlist,
  loadPinnedManifests,
  MANIFEST_PACKS,
  manifestPack,
  refuseDuplicatePackSurfaces,
  loadSpecPins,
  loadUnpinnedManifests,
  sha256Hex,
  upstreamByteHashes,
  predecessorNotice,
  type ConformanceManifest,
  type ManifestPack,
  type ManifestSurface,
} from "./manifest-loader";
import {
  COMPOSER_FAMILY_DEFERRED_ASPECTS,
  COMPOSER_FAMILY_DRIVERS,
  ensureSeeded,
  HARNESS_PATH,
  SURFACE_DRIVERS,
} from "./contract";
import { DESIGN_SUITE_DEFAULT_PACK, designSuitePackState } from "../pack-state";

const pins = loadSpecPins();
const manifests = loadPinnedManifests(pins);
const unpinnedManifests = loadUnpinnedManifests(pins);

// Packs (cinatra#4728): a surface id is unique within one pack, and every
// manifest names a pack the application ships (manifestPack throws otherwise).
// The surfaces of each pack are generated below under that pack's state.
refuseDuplicatePackSurfaces([...manifests.map((pm) => pm.manifest), ...unpinnedManifests]);
const inPack = <T extends { manifest: ConformanceManifest } | ConformanceManifest>(items: T[], pack: ManifestPack): T[] =>
  items.filter((item) => manifestPack("manifest" in item ? item.manifest : item) === pack);
const allowlist = loadAllowlist();
const allowBySurface = new Map(allowlist.map((entry) => [entry.surface, entry]));

const allSurfaceIds = new Set(
  manifests.flatMap((pm) => pm.manifest.surfaces.map((s) => s.id)),
);
const surfaceById = new Map(
  manifests.flatMap((pm) => pm.manifest.surfaces.map((s) => [s.id, s] as const)),
);

/** Aspect keys a manifest surface declares ("field:x" / "action:x" / "state:x"). */
function surfaceAspects(surface: { fields: Array<{ field: string }>; actions: Array<{ action: string }>; states: string[] }): Set<string> {
  return new Set([
    ...surface.fields.map((f) => `field:${f.field}`),
    ...surface.actions.map((a) => `action:${a.action}`),
    ...surface.states.map((s) => `state:${s}`),
  ]);
}

test.describe("conformance manifest consumption", () => {
  test("allowlist entries reference real manifest surfaces/aspects and are not double-covered", () => {
    for (const entry of allowlist) {
      expect(
        allSurfaceIds.has(entry.surface),
        `allowlist.json names "${entry.surface}", which no pinned manifest declares — remove the stale entry (the ratchet only shrinks)`,
      ).toBe(true);
      const driver = SURFACE_DRIVERS[entry.surface];
      if (entry.aspects === undefined) {
        // Whole-surface exemption (pre-#986 shape): a driver means it must go.
        expect(
          driver === undefined,
          `"${entry.surface}" has BOTH a driver (contract.ts) and a whole-surface allowlist entry — delete it from allowlist.json (shrink the ratchet)`,
        ).toBe(true);
        continue;
      }
      // Aspect-level exemption (cinatra#986): the surface must be otherwise
      // covered, every aspect must exist on the manifest surface, and the
      // driver must NOT also assert an exempted aspect (double cover).
      expect(
        driver !== undefined,
        `"${entry.surface}" has an aspect-level allowlist entry but NO driver — aspect entries only narrow an otherwise-covered surface`,
      ).toBe(true);
      expect(entry.aspects.length, `"${entry.surface}" aspects[] must not be empty`).toBeGreaterThan(0);
      const declared = surfaceAspects(surfaceById.get(entry.surface)!);
      for (const aspect of entry.aspects) {
        expect(
          declared.has(aspect),
          `allowlist.json exempts "${entry.surface}" aspect "${aspect}", which the pinned manifest does not declare — remove the stale aspect (the ratchet only shrinks)`,
        ).toBe(true);
        const [kind, ...rest] = aspect.split(":");
        const name = rest.join(":");
        const covered =
          kind === "field"
            ? driver!.fields[name] !== undefined
            : kind === "action"
              ? driver!.actions[name] !== undefined
              : driver!.states[name] !== undefined;
        expect(
          covered,
          `"${entry.surface}" aspect "${aspect}" has BOTH a driver assertion (contract.ts) and an allowlist exemption — delete the aspect from allowlist.json (shrink the ratchet)`,
        ).toBe(false);
      }
    }
  });

  /**
   * A driven surface drives EVERY aspect it declares, or says which it does not.
   *
   * On an unpinned manifest a declared aspect with no driver entry is skipped in
   * silence, so a surface can be counted as covered while part of its contract
   * is never tested — and then red the moment the drawing is pinned. This makes
   * the composer family's omissions explicit: an aspect is either driven or
   * named on the wave's declared-deferral list, and adding a driver later
   * without clearing the list is a failure too.
   */
  test("every composer-family aspect is driven or declared deferred", () => {
    const declaredById = new Map(
      [...manifests.map((pm) => pm.manifest), ...unpinnedManifests].flatMap((manifest) =>
        manifest.surfaces.map((surface) => [surface.id, surface] as const),
      ),
    );
    const isDriven = (
      driver: (typeof COMPOSER_FAMILY_DRIVERS)[string],
      aspect: string,
    ): boolean => {
      const [kind, ...rest] = aspect.split(":");
      const name = rest.join(":");
      if (kind === "field") return driver.fields[name] !== undefined;
      if (kind === "action") return driver.actions[name] !== undefined;
      return driver.states[name] !== undefined;
    };

    for (const [surfaceId, driver] of Object.entries(COMPOSER_FAMILY_DRIVERS)) {
      const surface = declaredById.get(surfaceId);
      expect(
        surface !== undefined,
        `contract.ts drives "${surfaceId}", which no committed manifest declares`,
      ).toBe(true);
      const deferred = new Set(COMPOSER_FAMILY_DEFERRED_ASPECTS[surfaceId] ?? []);
      for (const aspect of surfaceAspects(surface!)) {
        expect(
          isDriven(driver, aspect) || deferred.has(aspect),
          `"${surfaceId}" declares ${aspect}, which has no driver in contract.ts and is not on the wave's declared-deferral list — an unpinned manifest SKIPS it in silence and the pin gate then reds on it`,
        ).toBe(true);
      }
    }

    for (const [surfaceId, aspects] of Object.entries(COMPOSER_FAMILY_DEFERRED_ASPECTS)) {
      const surface = declaredById.get(surfaceId);
      expect(
        surface !== undefined,
        `the declared-deferral list names "${surfaceId}", which no committed manifest declares`,
      ).toBe(true);
      const driver = COMPOSER_FAMILY_DRIVERS[surfaceId];
      expect(
        driver !== undefined,
        `the declared-deferral list names "${surfaceId}", which this family does not drive — a deferral only narrows a driven surface`,
      ).toBe(true);
      const declared = surfaceAspects(surface!);
      for (const aspect of aspects) {
        expect(
          declared.has(aspect),
          `the declared-deferral list names "${surfaceId}" aspect "${aspect}", which the manifest does not declare — remove the stale entry`,
        ).toBe(true);
        expect(
          isDriven(driver!, aspect),
          `"${surfaceId}" aspect "${aspect}" is BOTH driven and declared deferred — delete it from the deferral list`,
        ).toBe(false);
      }
    }
  });
});


/**
 * The DISTINCT aspects a manifest surface declares.
 *
 * A drawing may annotate the same aspect more than once on one surface, and
 * legitimately: §I draws the "waiting to be told which review, or given back"
 * example as TWO rows, and both carry the same `focus-review-composer -> bound`
 * control, so the generated manifest lists that action twice
 * (app-lifecycle-cards, `review-composer-unbound-card`). Two identical
 * declarations are ONE contract — the same act with the same outcome — so they
 * generate one test. Left as-is they are two tests with the same title, which
 * Playwright refuses outright, and the whole suite fails to load.
 *
 * Only EXACT duplicates collapse. A genuinely polymorphic action (the
 * notifications spec's whole-card "activate": -> navigated with an href,
 * -> toggled without) keeps both declarations, because they are two contracts.
 *
 * The key is the aspect's WHOLE identity, tuple-encoded. A field is identified
 * by (field, source) and an action by (action, outcome) — never by the name
 * alone: two declarations of one field name bound to two DIFFERENT sources are
 * two contracts, and collapsing them on the name would delete one of them
 * outright, including under a PINNED manifest where every declared aspect is a
 * required test. Tuple-encoded rather than concatenated because neither a field
 * source nor an outcome is forbidden to contain the separator.
 */
function distinctBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
}

/**
 * The per-surface acceptance battery (cinatra#985), generated for ONE manifest
 * surface.
 *
 * `requireEveryAspect` is what tells a PINNED manifest from a staged manifest
 * outside the pin gate (cinatra#3156, epic #3155). For a pinned manifest it
 * is TRUE and the gate semantics are unchanged to the letter: a surface with no
 * driver and no allowlist entry throws, and an annotated field/action/state with
 * no assertion in contract.ts throws. For a manifest conformance-pins.json does
 * not name it is FALSE: the aspects a driver DOES declare still run and are
 * still reconciled against the manifest (a driver asserting the wrong source or
 * the wrong outcome is the same red it has always been), and an aspect no wave
 * has landed yet simply has no test. Nothing is exempted by that — the pin is
 * what turns the ratchet on, and the pin is precisely what the epic withholds
 * until every surface of that drawing is covered.
 */
function describeSurface(surface: ManifestSurface, requireEveryAspect: boolean): void {
  const driver = SURFACE_DRIVERS[surface.id];
  const allowEntry = allowBySurface.get(surface.id);
  // Aspect-level exemptions (cinatra#986): "field:x"/"action:x"/"state:x"
  // keys of an aspects[] allowlist entry skip ONLY those aspects; every
  // other annotated aspect still requires an assertion (red otherwise).
  const allowedAspects = new Set(allowEntry?.aspects ?? []);
  const wholeSurfaceAllowed = allowEntry !== undefined && allowEntry.aspects === undefined;

  if (wholeSurfaceAllowed && !driver) {
    if (!requireEveryAspect) return;
    test(`${surface.id} — allowlisted, not yet covered (coverage ratchet)`, () => {
      test.skip(true, `shrink-only allowlist: ${allowEntry!.reason}`);
    });
    return;
  }

  if (!driver) {
    // An unpinned manifest has no ratchet yet: a surface no wave has reached is
    // simply not generated. It becomes a RED the moment its manifest is pinned.
    if (!requireEveryAspect) return;
    test(`${surface.id} — UNMAPPED manifest surface`, () => {
      throw new Error(
        `Manifest surface "${surface.id}" has no driver in tests/e2e/design/conformance/contract.ts and no allowlist entry. ` +
          `Either add functional-acceptance coverage (driver + harness mount + testid contract) — allowlist.json is shrink-only and may NOT gain entries.`,
      );
    });
    return;
  }

  test.describe(surface.id, () => {
    // ONE surface's battery is the unit the functional-acceptance project
    // spreads over its workers (tests/e2e/config/design.config.ts): these tests
    // run in order on one worker and are retried one by one. No surface shares
    // a state with another that a second worker could race: every write a
    // driver makes is answered at the network boundary of its own page, and the
    // seeded namespace below is converged before any worker starts.
    test.describe.configure({ mode: "default" });

    if (driver.seeded) {
      // Idempotent, converging provisioning of the run-namespaced seed
      // kit (cinatra#986) — memoized per worker; retries converge again. Once
      // the global setup (tests/e2e/design/seed-setup.ts) has converged it,
      // this finds every row in place and writes nothing.
      test.beforeAll(async () => {
        await ensureSeeded();
      });
    }

    test.beforeEach(async ({ page }) => {
      // A surface this worker already knows to be absent is not loaded
      // (cinatra#6974). The test's own checks still run, and the guard inside
      // its assertion then skips it with the same reason.
      if (await driver.knownAbsent?.(page)) return;
      await page.goto(driver.path, { waitUntil: "domcontentloaded" });
    });

    test("surface renders", async ({ page }) => {
      await driver.present(page, driver.root(page));
    });

    for (const field of distinctBy(surface.fields, (f) => JSON.stringify([f.field, f.source]))) {
      const fieldDriver = driver.fields[field.field];
      if (!fieldDriver && !requireEveryAspect) continue;
      test(`field "${field.field}" renders bound to ${field.source}`, async ({ page }) => {
        test.skip(
          allowedAspects.has(`field:${field.field}`),
          `shrink-only allowlist (aspect field:${field.field}): ${allowEntry?.reason}`,
        );
        if (!fieldDriver) {
          throw new Error(
            `Manifest field "${field.field}" (= ${field.source}) on surface "${surface.id}" has no field driver in contract.ts — an annotated field binding with no assertion counts as UNCOVERED (cinatra#986)`,
          );
        }
        if (fieldDriver.source !== field.source) {
          throw new Error(
            `Driver for "${surface.id}.${field.field}" asserts source "${fieldDriver.source}" but the pinned manifest binds "${field.source}" — reconcile contract.ts with the manifest`,
          );
        }
        await fieldDriver.assert(page, driver.root(page));
      });
    }

    for (const action of distinctBy(surface.actions, (a) => JSON.stringify([a.action, a.outcome]))) {
      const actionEntry = driver.actions[action.action];
      if (!actionEntry && !requireEveryAspect) continue;
      test(`action "${action.action}" -> ${action.outcome}`, async ({ page }) => {
        test.skip(
          allowedAspects.has(`action:${action.action}`),
          `shrink-only allowlist (aspect action:${action.action}): ${allowEntry?.reason}`,
        );
        if (!actionEntry) {
          throw new Error(
            `Manifest action "${action.action}" on surface "${surface.id}" has no action driver in contract.ts — an annotated action with no assertion counts as UNCOVERED (cinatra#986)`,
          );
        }
        // An action name is usually one outcome, but a genuinely
        // polymorphic action (the notifications spec is whole-card
        // "activate": -> navigated with an href, -> toggled without) is
        // declared as an ARRAY of driver entries, matched by outcome.
        const candidates = Array.isArray(actionEntry) ? actionEntry : [actionEntry];
        const actionDriver = candidates.find((d) => d.outcome === action.outcome);
        if (!actionDriver) {
          throw new Error(
            `Driver for "${surface.id}.${action.action}" declares outcome(s) [${candidates
              .map((d) => d.outcome)
              .join(", ")}] but the pinned manifest specifies "${action.outcome}" — reconcile contract.ts with the manifest`,
          );
        }
        await actionDriver.run(page, driver.root(page));
      });
    }

    for (const state of distinctBy(surface.states, (variant) => variant)) {
      const assertState = driver.states[state];
      if (!assertState && !requireEveryAspect) continue;
      test(`state variant "${state}" exists`, async ({ page }) => {
        test.skip(
          allowedAspects.has(`state:${state}`),
          `shrink-only allowlist (aspect state:${state}): ${allowEntry?.reason}`,
        );
        if (!assertState) {
          throw new Error(
            `Manifest state "${state}" on surface "${surface.id}" has no state driver in contract.ts — an annotated state variant with no assertion counts as UNCOVERED (cinatra#986)`,
          );
        }
        await assertState(page, driver.root(page));
      });
    }
  });
}

/**
 * The batteries of ONE pack: every pinned manifest of that pack (ratchet on),
 * then every committed-but-unpinned one (ratchet off), in the order above.
 * Called inside the describe that holds that pack's state, so a page a driver
 * opens is drawn in the pack the manifest was generated for.
 */
function describePack(pack: ManifestPack): void {
  test(`the harness opens in the ${pack} pack`, async ({ page }) => {
    await page.goto(HARNESS_PATH, { waitUntil: "domcontentloaded" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", pack);
  });

  for (const pm of inPack(manifests, pack)) {
    test.describe(`conformance:${pm.pin.id} (${pm.manifest.spec})`, () => {
      test("spec pin integrity — committed manifest matches conformance-pins.json", () => {
        expect(
          pm.repoSha256,
          `PIN INTEGRITY: manifests/${pm.pin.file} bytes do not hash to conformance-pins.json manifestSha256 — the committed copy must be the VERBATIM generated artifact; re-copy the generated artifact from the design-system source of truth (published under docs.cinatra.ai/references/design/conformance/) and update the pin in the same commit`,
        ).toBe(pm.pin.manifestSha256);
        expect(
          pm.manifest.contentHash,
          `PIN INTEGRITY: manifests/${pm.pin.file} embeds contentHash ${pm.manifest.contentHash} but conformance-pins.json pins ${pm.pin.specContentHash} — the pin no longer names the spec bytes this manifest was generated from`,
        ).toBe(pm.pin.specContentHash);
        // Two shapes (design#277, cinatra#4728): 1.0.0 without pack reads as retro; 1.1.0 names its pack.
        expect(["1.0.0", "1.1.0"], "unsupported manifest schemaVersion").toContain(pm.manifest.schemaVersion);
        expect(pm.manifest.pack === undefined ? "1.0.0" : "1.1.0", "pack field and schemaVersion disagree").toBe(pm.manifest.schemaVersion);
        expect(() => manifestPack(pm.manifest), "the manifest names no known pack").not.toThrow();
      });

      test("published manifest matches the spec pin (upstream drift)", async ({ request }) => {
        test.skip(
          pm.pin.source !== "published",
          `repo-pin fallback active (source: "repo") until the docs wave publishes ${pm.publishedUrl}; flip source to "published" in conformance-pins.json — no code change`,
        );
        const res = await request.get(pm.publishedUrl);
        expect(res.ok(), `could not fetch published manifest ${pm.publishedUrl} (HTTP ${res.status()})`).toBe(true);
        const publishedSha256 = sha256Hex(await res.body());
        expect(
          upstreamByteHashes(pm.pin),
          `UPSTREAM DRIFT: ${pm.publishedUrl} matches neither the pin nor any temporary predecessor for ${pm.pin.id}. Review the spec change, update manifests/${pm.pin.file} and both hashes, and adjust coverage together.`,
        ).toContain(publishedSha256);
        const notice = predecessorNotice(pm.pin, publishedSha256);
        if (notice) {
          test.info().annotations.push({ type: "notice", description: notice });
          console.log(`::notice::${notice}`);
        }
      });

      for (const surface of pm.manifest.surfaces) {
        describeSurface(surface, true);
      }
    });
  }

  // Unpinned drawings include retro copies (cinatra#3156). One wave at a time lands the
  // drivers for a drawing; the drawing joins the pin gate above only once EVERY
  // one of its surfaces is covered (epic #3155, independent pinning). Until then
  // this is where a landed wave proves itself: the same battery, on the same
  // harness, generated for the surfaces that have a driver today.
  for (const manifest of inPack(unpinnedManifests, pack)) {
    test.describe(`conformance:unpinned (${manifest.spec})`, () => {
      test("committed manifest is a readable conformance artifact", () => {
        // Two shapes (design#277, cinatra#4728): 1.0.0 without pack reads as retro; 1.1.0 names its pack.
        expect(["1.0.0", "1.1.0"], "unsupported manifest schemaVersion").toContain(manifest.schemaVersion);
        expect(manifest.pack === undefined ? "1.0.0" : "1.1.0", "pack field and schemaVersion disagree").toBe(manifest.schemaVersion);
        expect(manifestPack(manifest), "the manifest is generated for another pack").toBe(pack);
        expect(manifest.surfaces.length, "a manifest with no surfaces is not a contract").toBeGreaterThan(0);
      });

      for (const surface of manifest.surfaces) {
        describeSurface(surface, false);
      }
    });
  }
}

// The default pack runs under the project's own state (the `neutral` cookie in
// tests/e2e/config/design.config.ts). Every other pack the application ships
// gets one describe whose `test.use` swaps the cookie for that pack; it is
// generated only when a committed manifest is graded in that pack, so the
// test list names no pack the suite has nothing to prove in.
describePack(DESIGN_SUITE_DEFAULT_PACK);
for (const pack of MANIFEST_PACKS) {
  if (pack === DESIGN_SUITE_DEFAULT_PACK) continue;
  if (inPack(manifests, pack).length === 0 && inPack(unpinnedManifests, pack).length === 0) continue;
  test.describe(`pack:${pack}`, () => {
    test.use({
      storageState: async ({ baseURL }, use) => {
        await use(designSuitePackState(pack, baseURL!));
      },
    });
    describePack(pack);
  });
}
