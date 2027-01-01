/**
 * The review-surface `resolveMount` REPRESENTATION FALLBACK (cinatra#2044 S6
 * L-A). Proves the artifact-side ports binder, when NO semantic renderer wins
 * for a review target, consults the org-scoped representation-provider dispatch
 * at the `detail` slot (exactly as the non-review detail route does) so an
 * EXTENSION representation renderer serves the review target instead of the
 * "review target unavailable" floor.
 *
 * The motivating case: a review target whose type has no semantic renderer and
 * whose file form is a record of its own (here a made-up type and form). Before
 * this slice it floored; with a representation renderer registered for its MIME
 * it now MOUNTS. Keyed purely on `(orgId, mime)` + the opaque generatedKey —
 * never on an extension package identity (coupling-ban G1).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EffectiveIdentity } from "@cinatra-ai/objects/effective-identity";
import {
  semanticRendererRegistry,
  representationProviderRegistry,
} from "@cinatra-ai/objects/artifact-renderer-registry";
import type { AdmittedClientBundleTuple } from "@cinatra-ai/sdk-extensions/artifact-client-bundle";

import type { ActorContext } from "@/lib/authz/actor-context";
import type { ArtifactSummary } from "@/lib/artifacts/artifact-service";
import { runtimeAssetRegistry } from "@/lib/artifacts/runtime-renderer-registry";
import { _resetFirstPartySeedForTests } from "../renderer-resolution";
import { bindArtifactReviewPorts } from "../review-target-prepare";
import { _resetActivatedGenerationsForTests } from "@/lib/artifacts/system-artifact-renderer-registrar";

const ORG = "org_2044_s6_la";
const RECORD_MIME = "application/vnd.acme.record+json";
const RECORD_TYPE = "@cinatra-ai/objects:made-up-record";
const REP_PKG = "@acme/record-rep-artifact";
const SEM_PKG = "@acme/record-sem-artifact";

const actor = { actorType: "human", userId: "u" } as unknown as ActorContext;

// The canonical install store, as a stand-in: with `everyDisplay` on, the
// organisation has installed every pack the resolver asks about.
const installs = vi.hoisted(() => ({ everyDisplay: false }));
vi.mock("@cinatra-ai/extensions/canonical-store", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readInstalledExtensionsByPackageNames: async (names: string[]) =>
    new Map(
      (installs.everyDisplay ? names : []).map((packageName) => [
        packageName,
        [
          {
            id: `install-${packageName}`,
            kind: "artifact",
            status: "active",
            version: "0.1.0",
            organizationId: "org_2044_s6_la",
            updatedAt: new Date("2027-01-01T00:00:00.000Z"),
          },
        ],
      ]),
    ),
}));

function tuple(over: Partial<AdmittedClientBundleTuple> = {}): AdmittedClientBundleTuple {
  return {
    packageName: REP_PKG,
    slot: "detail",
    digest: "a".repeat(128),
    entry: "client/detail.js",
    propsApiVersion: 1,
    sdkAbiRange: "^2.4.0",
    reactPeerRange: "^19.0.0",
    reactDomPeerRange: "^19.0.0",
    tokenModuleAbi: "1.0.0",
    ...over,
  };
}

const okActivate = { materialize: async () => {}, verify: async () => true };

/** A minimal ArtifactSummary — resolveMount reads only objectType + identity.
 * Both identities carry the same value here: `artifact-service` projects the
 * presentation identity FROM the effective one unless an assertion re-presents
 * the row, and cinatra#2931 made the review path resolve off the presentation
 * identity (the one the detail page has always used). */
function summary(objectType: string, identity: EffectiveIdentity): ArtifactSummary {
  return {
    artifactId: "art_1",
    objectType,
    effectiveIdentity: identity,
    presentationIdentity: identity,
  } as unknown as ArtifactSummary;
}

function mountFor(objectType: string, identity: EffectiveIdentity, mime: string) {
  const { resolveMount } = bindArtifactReviewPorts({ orgId: ORG, actor });
  return resolveMount({ artifact: summary(objectType, identity), mime, propsApiVersion: 1 });
}

afterEach(() => {
  semanticRendererRegistry._clearForTests();
  representationProviderRegistry._clearForTests(true);
  runtimeAssetRegistry._clearForTests();
  _resetFirstPartySeedForTests();
  _resetActivatedGenerationsForTests();
  installs.everyDisplay = false;
});

describe("cinatra#2044 S6 L-A — resolveMount representation fallback", () => {
  it("no semantic renderer + a representation provider for the form → MOUNTS (not the floor)", async () => {
    // A representation renderer registered for the record's MIME at `detail`,
    // bound in the runtime asset registry (zero host rebuild).
    representationProviderRegistry.registerProvider(ORG, {
      packageName: REP_PKG,
      pattern: RECORD_MIME,
      slot: "detail",
      generation: 1,
    });
    expect((await runtimeAssetRegistry.admitAndActivate({ tuple: tuple(), generation: 1, ...okActivate })).ok).toBe(true);

    // The record type has NO semantic winner (identity floors to no-primary).
    const mount = await mountFor(RECORD_TYPE, { kind: "no-primary" }, RECORD_MIME);
    expect(mount.kind).toBe("runtime");
    if (mount.kind !== "runtime") return;
    expect(mount.packageName).toBe(REP_PKG);
    expect(mount.descriptor.tuple.packageName).toBe(REP_PKG);
  });

  it("no semantic renderer AND no representation provider → floor UNCHANGED (no-semantic-renderer)", async () => {
    const mount = await mountFor(RECORD_TYPE, { kind: "no-primary" }, RECORD_MIME);
    // THE FLOOR NOW NAMES ITS TYPE'S PACKAGE, and the heading above still holds:
    // this row reaches the FLOOR rather than a display. `specs/app-artifact-review.html`
    // §V words the diagnostic as "package · slot · reason", and the package is
    // known at the terminal arm — the row's own type id is `@cinatra-ai/objects:made-up-record`,
    // which the host's one normalization reduces to the package below.
    expect(mount).toEqual({ kind: "floor", slot: "detail", packageName: "@cinatra-ai/objects", reason: "no-semantic-renderer" });
  });

  it("a representation provider present but NOT built in this build → requires-rebuild floor (never blank)", async () => {
    // Provider registered but its runtime binding never activated → not loadable.
    representationProviderRegistry.registerProvider(ORG, {
      packageName: REP_PKG,
      pattern: RECORD_MIME,
      slot: "detail",
      generation: 1,
    });
    const mount = await mountFor(RECORD_TYPE, { kind: "no-primary" }, RECORD_MIME);
    expect(mount).toEqual({ kind: "floor", slot: "detail", packageName: REP_PKG, reason: "requires-rebuild" });
  });

  // Every display an organisation can install from this build is installed, so
  // the floor is what the build offers for the form, not an empty registry.
  it("with every installable display installed, the retired page fields form reaches only the floor (#9088)", async () => {
    installs.everyDisplay = true;
    const mount = await mountFor(RECORD_TYPE, { kind: "no-primary" }, "application/vnd.cinatra.cms-fields+json");
    expect(mount).toEqual({ kind: "floor", slot: "detail", packageName: "@cinatra-ai/objects", reason: "no-semantic-renderer" });
  });

  it("SEMANTIC precedence holds — a winning semantic renderer is used, the representation provider is NOT consulted", async () => {
    const TYPE = `${SEM_PKG}:artifact`;
    semanticRendererRegistry.register({ objectTypeId: TYPE, packageName: SEM_PKG });
    await runtimeAssetRegistry.admitAndActivate({
      tuple: tuple({ packageName: SEM_PKG }),
      generation: 1,
      ...okActivate,
    });
    // A representation provider ALSO covers the MIME — it must lose to the semantic winner.
    representationProviderRegistry.registerProvider(ORG, {
      packageName: REP_PKG,
      pattern: RECORD_MIME,
      slot: "detail",
      generation: 1,
    });
    await runtimeAssetRegistry.admitAndActivate({ tuple: tuple(), generation: 1, ...okActivate });

    const mount = await mountFor(TYPE, { kind: "extension", extension: SEM_PKG }, RECORD_MIME);
    expect(mount.kind).toBe("runtime");
    if (mount.kind !== "runtime") return;
    expect(mount.packageName).toBe(SEM_PKG);
  });
});
