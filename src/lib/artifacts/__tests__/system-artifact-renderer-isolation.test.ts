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
    // A base for the served-class rule (cinatra#4847).
    "@example/listed-artifact::preview": {
      resolution: "required",
      packageName: "@example/listed-artifact",
      slot: "preview",
      representations: ["application/pdf", "font/woff2", "text/html"],
      propsApiVersion: 1,
      load: async () => ({}),
    },
    "@example/listed-artifact::detail": {
      resolution: "required",
      packageName: "@example/listed-artifact",
      slot: "detail",
      representations: ["application/pdf", "font/woff2", "text/html"],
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

// The host list with two made-up additions: a form of a transport class without a
// byte cap, and a form that can run script. The caps are the real ones.
const stored = vi.hoisted(() => ({ mime: "" }));
const blob = vi.hoisted(() => ({ open: vi.fn(), openRange: vi.fn() }));
vi.mock("@/lib/artifacts/artifact-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/artifacts/artifact-read")>();
  return {
    ...actual,
    PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS: new Set([
      ...actual.PREVIEW_INLINE_MIME_ALLOWLIST_FOR_TESTS,
      "font/woff2",
      "text/html",
    ]),
    resolveArtifactVersionForServe: () => ({ storageKey: "k", mime: stored.mime, sizeBytes: 5, originKind: "upload" }),
  };
});
// The real preview route over the real registrar and registry: only the session,
// the stored row and the blob are made up.
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: async () => ({ user: { id: "u" }, session: { activeOrganizationId: "org_route_4847" } }),
  requireActorContext: async () => ({ principalType: "User", principalId: "u" }),
}));
vi.mock("@/lib/artifacts/artifact-service", () => ({ getArtifact: () => ({ artifactId: "a1" }) }));
vi.mock("@/lib/artifacts/artifact-refs-store", () => ({ isRepresentationPinned: () => false }));
vi.mock("@/lib/artifacts/local-disk-blob-store", () => ({
  createLocalDiskBlobStore: () => ({ openByStorageKey: blob.open, openRangeByStorageKey: blob.openRange }),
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

describe("a listed form binds only when the preview route serves it (cinatra#4847)", () => {
  async function answer(mime: string) {
    stored.mime = mime;
    blob.open.mockReset().mockImplementation(async () => ({ stream: new Response("bytes").body, sizeBytes: 5 }));
    blob.openRange.mockReset();
    const res = await GET(new Request("http://localhost/preview"), {
      params: Promise.resolve({ artifactId: "a1", versionId: "v1" }),
    });
    return `${res.status} ${res.headers.get("Content-Disposition")?.split(";")[0] ?? "none"}`;
  }

  it("binds the listed form with a cap, and neither the one without a cap nor the script-capable one", () => {
    const listed = systemRepresentationProviderSpecs().filter((s) => s.packageName === "@example/listed-artifact");
    expect(listed.map((s) => `${s.pattern} ${s.slot}`).sort()).toEqual(["application/pdf detail", "application/pdf preview"]);
  });

  it("the real preview route serves the bound form inline", async () => {
    expect(await answer("application/pdf")).toBe("200 inline");
    expect(blob.open).toHaveBeenCalledTimes(1);
  });

  it.each(["font/woff2", "text/html"])("the real preview route answers 415 for %s and opens no bytes", async (mime) => {
    expect(await answer(mime)).toBe("415 none");
    expect(blob.open).not.toHaveBeenCalled();
    expect(blob.openRange).not.toHaveBeenCalled();
  });
});
