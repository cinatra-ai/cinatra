/**
 * MOUNTING the dynamic seam end-to-end (epic #1620 M1 Slice A/B — cinatra#1630,
 * plan §2.4–§2.5, AC-1/AC-5/AC-7). The SHARED display primitive is the piece
 * that WIRES the resolved dispatch into an actual mount: it classifies the
 * loadable path and routes a build-map claimant to `ExtensionRendererSlot`
 * (SSR fast path) and a runtime-installed claimant to the main-realm
 * `DynamicRendererLoader` with a server-serialized descriptor + bound freshness
 * preflight — and floors (never blank) when the binding vanished.
 *
 * `resolveRuntimeRendererForRoute` attaches the server-known PRE-IMPORT floor
 * reason (peer/ABI/archived/quarantine) as descriptor side data, so an
 * incompatible renderer degrades BEFORE `import()` — never a misleading
 * requires-rebuild.
 */
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdmittedClientBundleTuple } from "@cinatra-ai/sdk-extensions/artifact-client-bundle";

// A live install row is not reachable in the unit graph — the mount's route
// resolver + preflight both consult the lifecycle gate; treat the fixture package
// as installed/active so the dynamic path is exercised, not floored on lifecycle.
vi.mock("@/lib/artifacts/artifact-extension-access", () => ({
  isArtifactExtensionWriteAllowed: async () => true,
}));

// A build-map key for the build-map branch; the runtime key is deliberately
// ABSENT from this map (zero host rebuild) and lives only in the runtime registry.
const BUILD_MAP_KEY = "@fixture/built-ext::detail";
vi.mock("@/lib/generated/artifact-renderers", () => ({
  GENERATED_ARTIFACT_RENDERERS: {
    "@fixture/built-ext::detail": {
      resolution: "guardedOptional",
      packageName: "@fixture/built-ext",
      slot: "detail",
      representations: [],
      propsApiVersion: 1,
      edit: { kind: "read-only" as const, channelVersion: 1, reason: "read-only-surface" as const },
      load: async () => ({ default: () => null }),
    },
  },
}));

import { runtimeAssetRegistry } from "@/lib/artifacts/runtime-renderer-registry";
import type { ArtifactRendererProps } from "@/lib/artifacts/artifact-renderer-props";
import { ArtifactDisplayMountPoint } from "../artifact-display-mount";
import { classifyArtifactDisplayMount } from "../renderer-resolution";
import { resolveRuntimeRendererForRoute } from "../runtime-renderer-route";
import { ExtensionRendererSlot } from "../extension-renderer-slot";
import { DynamicRendererLoader } from "../dynamic-renderer-loader";
import { RendererDegradedNotice } from "../renderer-degraded-notice";

const PKG = "@example/structured-note-artifact";
const DIGEST = "a".repeat(128);

function tuple(over: Partial<AdmittedClientBundleTuple> = {}): AdmittedClientBundleTuple {
  return {
    packageName: PKG,
    slot: "detail",
    digest: DIGEST,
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

function props(propsApiVersion = 1): ArtifactRendererProps {
  return {
    propsApiVersion,
    edit: { kind: "read-only" as const, channelVersion: 1, reason: "read-only-surface" as const },
    artifact: {
      id: "art_1",
      title: "t",
      objectType: `${PKG}:artifact`,
      mime: "application/json",
      size: 3,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      ownerLevel: "organization",
      visibility: "organization",
      sourceUrl: null,
    },
    representation: { revisionId: "rev_1", mime: "application/json" },
    urls: { preview: "/p", download: "/d" },
    identity: { kind: "extension", extension: PKG },
    actions: { download: "/d", openInSource: null },
    // The content channel (enabler 0.3, cinatra#3027). This fixture predates it
    // and draws from the byte hrefs above, so it carries the NAMED absence — the
    // same answer the props builder yields for a caller that has not built a
    // projection.
    content: { kind: "none", channelVersion: 1, representationRevisionId: "rev_1", reason: "absent" },
  };
}

afterEach(() => {
  runtimeAssetRegistry._clearForTests();
});

/** The page's own floor pixels, so the mount point is driven exactly as the
 * artifact page drives it. */
function renderFloor({ packageName, slot, reason }: { packageName: string | null; slot: string; reason: string }) {
  return packageName && reason === "requires-rebuild" ? (
    <>
      <RendererDegradedNotice
        packageName={packageName}
        slot={slot as "detail"}
        failureClass="not-built"
      />
      {"FLOOR"}
    </>
  ) : (
    "FLOOR"
  );
}

/** Resolve + mount, the way both roads do it. */
async function mountFor(args: { packageName: string; generatedKey: string; props: ArtifactRendererProps | null }) {
  const mount = await classifyArtifactDisplayMount({
    dispatch: "semantic",
    packageName: args.packageName,
    generatedKey: args.generatedKey,
    propsApiVersion: 1,
  });
  return ArtifactDisplayMountPoint({ mount, props: args.props, fallback: null, renderFloor });
}

describe("the shared display primitive — classifies + mounts the loadable path", () => {
  it("build-map claimant → mounts the server-only ExtensionRendererSlot (SSR fast path)", async () => {
    const el = (await mountFor({
      packageName: "@fixture/built-ext",
      generatedKey: BUILD_MAP_KEY,
      props: props(),
    })) as ReactElement;
    expect(el.type).toBe(ExtensionRendererSlot);
    expect((el.props as { generatedKey: string }).generatedKey).toBe(BUILD_MAP_KEY);
  });

  it("runtime-admitted claimant → mounts the main-realm DynamicRendererLoader with the serialized descriptor + bound preflight", async () => {
    await runtimeAssetRegistry.admitAndActivate({ tuple: tuple(), generation: 1, ...okActivate });
    const key = runtimeAssetRegistry.keyFor(PKG, "detail");

    const el = (await mountFor({ packageName: PKG, generatedKey: key, props: props() })) as ReactElement;

    expect(el.type).toBe(DynamicRendererLoader);
    const p = el.props as {
      descriptor: { tuple: AdmittedClientBundleTuple; reason?: string };
      preflight: () => Promise<unknown>;
    };
    // The exact admitted tuple is serialized down; a healthy tuple carries NO
    // pre-import floor reason (peer/ABI/lifecycle all green → import proceeds).
    expect(p.descriptor.tuple).toEqual(tuple());
    expect(p.descriptor.reason).toBeUndefined();
    expect(typeof p.preflight).toBe("function");
  });

  it("a retired runtime binding (archive race between dispatch and mount) → never blank floor", async () => {
    await runtimeAssetRegistry.admitAndActivate({ tuple: tuple(), generation: 1, ...okActivate });
    const key = runtimeAssetRegistry.keyFor(PKG, "detail");
    runtimeAssetRegistry.retireByPackage(PKG); // revocation-via-lifecycle (ruling 8)

    const el = (await mountFor({ packageName: PKG, generatedKey: key, props: props() })) as ReactElement;

    // A fragment: the requires-rebuild notice + the generic floor (never blank).
    const kids = (el.props as { children: ReactElement[] }).children;
    expect(kids[0].type).toBe(RendererDegradedNotice);
    expect((kids[0].props as { failureClass: string }).failureClass).toBe("not-built");
    expect(kids[1]).toBe("FLOOR");
  });
});

describe("resolveRuntimeRendererForRoute — attaches the server-known pre-import floor reason", () => {
  it("healthy admitted binding → descriptor with NO reason (import proceeds)", async () => {
    await runtimeAssetRegistry.admitAndActivate({ tuple: tuple(), generation: 1, ...okActivate });
    const desc = await resolveRuntimeRendererForRoute(runtimeAssetRegistry.keyFor(PKG, "detail"), 1);
    expect(desc).not.toBeNull();
    expect(desc!.reason).toBeUndefined();
  });

  it("React-peer-incompatible tuple → `react-peer-incompatible` BEFORE import (not requires-rebuild)", async () => {
    // Host react is 19.x; a renderer pinning ^18 must degrade with a distinct
    // peer reason, computed server-side against the live host React version.
    const incompatible = tuple({ reactPeerRange: "^18.0.0", reactDomPeerRange: "^18.0.0" });
    await runtimeAssetRegistry.admitAndActivate({ tuple: incompatible, generation: 1, ...okActivate });
    const desc = await resolveRuntimeRendererForRoute(runtimeAssetRegistry.keyFor(PKG, "detail"), 1);
    expect(desc!.reason).toBe("react-peer-incompatible");
  });

  it("a renderer BEHIND the host still imports — the ratchet, not the flag day", async () => {
    // PER-DISPLAY VERSION NEGOTIATION (enabler 0.4 of `PLAN: Agents Lifecycle
    // (C)`, cinatra#3027). This case used to floor: the check was strict
    // equality, so "host at v2, renderer pinned v1" was an ABI floor — and the
    // day the host emitted a new version every existing display went dark at
    // once. The host's supported WINDOW now admits it at its own version.
    await runtimeAssetRegistry.admitAndActivate({ tuple: tuple(), generation: 1, ...okActivate });
    const desc = await resolveRuntimeRendererForRoute(runtimeAssetRegistry.keyFor(PKG, "detail"), 2);
    expect(desc!.reason).toBeUndefined();
  });

  it("a renderer AHEAD of the host → `abi-incompatible` BEFORE import", async () => {
    // The refusal that remains: a display declaring a props version this host
    // cannot build a snapshot at. Nothing about the display is wrong — the
    // deployment is behind it — and it floors rather than being handed a shape
    // it never agreed to.
    await runtimeAssetRegistry.admitAndActivate({
      tuple: tuple({ propsApiVersion: 3 }),
      generation: 1,
      ...okActivate,
    });
    const desc = await resolveRuntimeRendererForRoute(runtimeAssetRegistry.keyFor(PKG, "detail"), 2);
    expect(desc!.reason).toBe("abi-incompatible");
  });

  it("no live runtime binding → null (caller floors as requires-rebuild)", async () => {
    expect(await resolveRuntimeRendererForRoute(runtimeAssetRegistry.keyFor(PKG, "detail"), 1)).toBeNull();
  });
});

describe("ExtensionRendererSlot — the snapshot the display negotiated, or none", () => {
  it("mounts the renderer when the negotiated version IS the snapshot's version", async () => {
    const el = (await ExtensionRendererSlot({
      generatedKey: BUILD_MAP_KEY,
      packageName: "@fixture/built-ext",
      slot: "detail",
      props: props(1),
      fallback: "FLOOR",
    })) as ReactElement;
    // The renderer itself, not a fragment carrying a degrade notice.
    expect(el.type).not.toBe(RendererDegradedNotice);
  });

  it("HANDS an admitted older display the older snapshot, and still mounts it", async () => {
    // PER-DISPLAY VERSION NEGOTIATION (enabler 0.4 of `PLAN: Agents Lifecycle
    // (C)`, cinatra#3027) has two halves: admit the display at its own version,
    // AND build the snapshot at that version. This seam receives a snapshot
    // already built, and until the host ceiling moved it could only honour the
    // first half — so it degraded, which was a no-op while the window held a
    // single version.
    //
    // WAVE 3 OF `PLAN: Agents Lifecycle (D) — Review` (cinatra#3091) MOVES THE
    // CEILING, and the degrade stops being a no-op the moment it does: every
    // build-map display in the fleet declares v1, so a bare inequality here
    // would floor ALL of them on the deploy that shipped v2 — precisely the
    // flag day the window exists to prevent, arriving through the seam instead
    // of through the loader.
    //
    // So the pin moves from "refuse" to the stronger statement the enabler
    // actually asks for: the seam NARROWS the snapshot to the negotiated
    // version and mounts. Nothing is loosened — the old assertion allowed the
    // display to receive nothing, and this one requires it to receive exactly
    // the v1 shape, with the v2 field absent rather than merely unread.
    const el = (await ExtensionRendererSlot({
      generatedKey: BUILD_MAP_KEY,
      packageName: "@fixture/built-ext",
      slot: "detail",
      props: props(2),
      fallback: "FLOOR",
    })) as ReactElement;
    expect(el.type).not.toBe(RendererDegradedNotice);
    const mounted = el.props as ArtifactRendererProps;
    expect(mounted.propsApiVersion).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(mounted, "bytes")).toBe(false);
  });

  it("still DEGRADES when the negotiated version is above the snapshot's own", async () => {
    // Narrowing is safe; widening would be a guess at a field the host never
    // built. This arm is the fail-closed half and it stays.
    const el = (await ExtensionRendererSlot({
      generatedKey: BUILD_MAP_KEY,
      packageName: "@fixture/built-ext",
      slot: "detail",
      props: { ...props(1), propsApiVersion: 0 } as ArtifactRendererProps,
      fallback: "FLOOR",
    })) as ReactElement;
    const kids = (el.props as { children: ReactElement[] }).children;
    expect(kids[0].type).toBe(RendererDegradedNotice);
    expect((kids[0].props as { failureClass: string }).failureClass).toBe("abi-incompatible");
    expect(kids[1]).toBe("FLOOR");
  });
});
