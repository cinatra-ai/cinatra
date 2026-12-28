/**
 * ISOLATION regression (epic #1620 M1 Slice B — cinatra#1630, Codex convergence):
 * the system-artifact-renderer registrar projects its "system" set + provider
 * bindings from the generated build map, which carries an entry for EVERY bundled
 * `kind:"artifact"` extension that declares `cinatra.artifact.ui.renderers` — NOT
 * only system ones (`resolution: "required"` == `systemExtensions`; every other
 * bundled artifact is `resolution: "guardedOptional"`).
 *
 * Without a `resolution` filter a bundled NON-system (`guardedOptional`) artifact
 * renderer would leak into the system set: auto-bound as a representation provider
 * for EVERY org (activate-without-install) AND exempted from capability teardown
 * (survive-uninstall). This suite mocks the generated map to include both a
 * `required` and a `guardedOptional` artifact and proves the guardedOptional is
 * excluded from BOTH the system-package set and the provider-spec projection.
 *
 * A SEPARATE file (not the real-map suite) because `vi.mock` is module-scoped.
 */
import { describe, expect, it, vi } from "vitest";

// Mock the generated build map: one `required` system base and one bundled
// `guardedOptional` (non-system) artifact renderer, both declaring `image/*`.
vi.mock("@/lib/generated/artifact-renderers", () => ({
  GENERATED_ARTIFACT_RENDERERS: {
    "@example/picture-artifact::detail": {
      resolution: "required",
      packageName: "@example/picture-artifact",
      slot: "detail",
      representations: ["image/*"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    // Made-up system bases for the inline-form rule (cinatra#4847): a new form,
    // a form that can run script, and a download shell (detail only).
    "@example/report-artifact::preview": {
      resolution: "required",
      packageName: "@example/report-artifact",
      slot: "preview",
      representations: ["application/x-example-report"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/page-artifact::preview": {
      resolution: "required",
      packageName: "@example/page-artifact",
      slot: "preview",
      representations: ["text/html"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/page-artifact::detail": {
      resolution: "required",
      packageName: "@example/page-artifact",
      slot: "detail",
      representations: ["text/html"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/archive-artifact::detail": {
      resolution: "required",
      packageName: "@example/archive-artifact",
      slot: "detail",
      representations: ["application/x-example-archive"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@vendor/marketplace-artifact::detail": {
      resolution: "guardedOptional",
      packageName: "@vendor/marketplace-artifact",
      slot: "detail",
      representations: ["image/*"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
  },
}));

import {
  systemArtifactRendererPackages,
  isSystemArtifactRendererPackage,
  systemRepresentationProviderSpecs,
} from "@/lib/artifacts/system-artifact-renderer-registrar";
import { isInlineTransportEligible } from "@/app/artifacts/[id]/renderer-resolution";

const SYSTEM = "@example/picture-artifact";
const NON_SYSTEM = "@vendor/marketplace-artifact";

describe("registrar projects ONLY resolution:required entries as system bases", () => {
  it("the system-package set includes the required base and EXCLUDES the bundled guardedOptional artifact", () => {
    const pkgs = systemArtifactRendererPackages();
    expect(pkgs).toContain(SYSTEM);
    expect(pkgs.has(NON_SYSTEM)).toBe(false);
    // isSystemArtifactRendererPackage gates the teardown exemption — a
    // guardedOptional artifact must NOT be exempt from uninstall.
    expect(isSystemArtifactRendererPackage(SYSTEM)).toBe(true);
    expect(isSystemArtifactRendererPackage(NON_SYSTEM)).toBe(false);
  });

  it("the provider-spec projection binds the required base but NEVER the guardedOptional one", () => {
    const specs = systemRepresentationProviderSpecs();
    // The required base projects at least one allowlisted-MIME spec.
    expect(specs.some((s) => s.packageName === SYSTEM)).toBe(true);
    // The guardedOptional artifact — same `image/*` representation — is never
    // auto-bound as a system provider (would be activate-without-install).
    expect(specs.some((s) => s.packageName === NON_SYSTEM)).toBe(false);
  });
});

describe("a system base is bound to the forms it declares inline (cinatra#4847)", () => {
  const ORG = "org_declared_inline_4847";

  it("serves a new form a made-up base names on its preview renderer, with no line in core", () => {
    expect(systemRepresentationProviderSpecs()).toContainEqual({
      packageName: "@example/report-artifact",
      pattern: "application/x-example-report",
      slot: "preview",
    });
    expect(isInlineTransportEligible(ORG, "application/x-example-report")).toBe(true);
  });

  it("refuses a form that can run script although a base declares it", () => {
    expect(systemRepresentationProviderSpecs().some((s) => s.packageName === "@example/page-artifact")).toBe(false);
    expect(isInlineTransportEligible(ORG, "text/html")).toBe(false);
  });

  it("opens no bytes for a base that only ships a detail renderer for the form", () => {
    expect(isInlineTransportEligible(ORG, "application/x-example-archive")).toBe(false);
  });
});
