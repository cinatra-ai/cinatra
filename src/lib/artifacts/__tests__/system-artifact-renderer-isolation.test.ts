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
    // a form that can run script, a download shell (detail only), and a form of
    // a transport class the preview route does not serve.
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
      representations: ["text/html", "application/xhtml+xml"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/page-artifact::detail": {
      resolution: "required",
      packageName: "@example/page-artifact",
      slot: "detail",
      // The last form is another package's declaration, so it binds nothing here.
      representations: ["text/html", "application/xhtml+xml", "application/x-example-report"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/archive-artifact::detail": {
      resolution: "required",
      packageName: "@example/archive-artifact",
      slot: "detail",
      // The second form is another package's declaration, so it binds nothing here.
      representations: ["application/x-example-archive", "application/x-example-report"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/font-artifact::preview": {
      resolution: "required",
      packageName: "@example/font-artifact",
      slot: "preview",
      representations: ["font/woff2"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/font-artifact::detail": {
      resolution: "required",
      packageName: "@example/font-artifact",
      slot: "detail",
      representations: ["font/woff2"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    // Its preview is not a system one, so it does not count as a declaration.
    "@example/mixed-artifact::detail": {
      resolution: "required",
      packageName: "@example/mixed-artifact",
      slot: "detail",
      representations: ["application/x-example-mixed"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/mixed-artifact::preview": {
      resolution: "guardedOptional",
      packageName: "@example/mixed-artifact",
      slot: "preview",
      representations: ["application/x-example-mixed"],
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

// The real preview route over the real registrar and registry: only the session,
// the stored row and the blob are made up.
const stored = vi.hoisted(() => ({ mime: "" }));
const blob = vi.hoisted(() => ({ open: vi.fn(), openRange: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u" }, session: { activeOrganizationId: "org_route_4847" } }),
  requireActorContext: async () => ({ principalType: "User", principalId: "u" }),
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({ getArtifact: () => ({ artifactId: "a1" }) }));
vi.mock("@/lib/artifacts/artifact-refs-store", () => ({ isRepresentationPinned: () => false }));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({
    openByStorageKey: blob.open,
    openRangeByStorageKey: blob.openRange,
  }),
}));
vi.mock("@/lib/artifacts/artifact-read", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/artifact-read")>()),
  resolveArtifactVersionForServe: () => ({ storageKey: "k", mime: stored.mime, sizeBytes: 5, originKind: "upload" }),
}));
vi.mock("@/lib/artifacts/system-artifact-renderer-registrar", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/artifacts/system-artifact-renderer-registrar")>()),
  ensureActivatedRepresentationProviders: async () => {},
}));

import { GET } from "@/app/api/artifacts/[artifactId]/versions/[versionId]/preview/route";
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

  it("binds no form the preview route does not serve, although a base declares it", () => {
    expect(systemRepresentationProviderSpecs().some((s) => s.packageName === "@example/font-artifact")).toBe(false);
    expect(isInlineTransportEligible(ORG, "font/woff2")).toBe(false);
  });

  it("counts a declaration for its own package only", () => {
    const report = systemRepresentationProviderSpecs().filter((s) => s.pattern === "application/x-example-report");
    expect([...new Set(report.map((s) => s.packageName))]).toEqual(["@example/report-artifact"]);
  });

  // Written out: the five image forms of the host list and the declared one.
  const SERVED = [
    "application/x-example-report",
    "image/gif",
    "image/jpeg",
    "image/png",
    "image/svg+xml",
    "image/webp",
  ];
  // Declared, but each refused for its own reason: an unserved transport class,
  // script-capable, detail only, and a preview that is not a system one.
  const REFUSED = [
    "font/woff2",
    "text/html",
    "application/xhtml+xml",
    "application/x-example-archive",
    "application/x-example-mixed",
  ];

  async function answer(mime: string) {
    stored.mime = mime;
    blob.open.mockReset().mockImplementation(async () => ({ stream: new Response("bytes").body, sizeBytes: 5 }));
    blob.openRange.mockReset();
    const res = await GET(new Request("http://localhost/preview"), {
      params: Promise.resolve({ artifactId: "a1", versionId: "v1" }),
    });
    return `${res.status} ${res.headers.get("Content-Disposition")?.split(";")[0] ?? "none"}`;
  }

  it("binds exactly the served forms", () => {
    expect([...new Set(systemRepresentationProviderSpecs().map((s) => s.pattern))].sort()).toEqual(SERVED);
  });

  it.each(SERVED)("the real preview route serves %s inline", async (mime) => {
    expect(await answer(mime)).toBe("200 inline");
    expect(blob.open).toHaveBeenCalledTimes(1);
  });

  it.each(REFUSED)("the real preview route answers 415 for %s and opens no bytes", async (mime) => {
    expect(isInlineTransportEligible(ORG, mime)).toBe(false);
    expect(await answer(mime)).toBe("415 none");
    expect(blob.open).not.toHaveBeenCalled();
    expect(blob.openRange).not.toHaveBeenCalled();
  });
});
