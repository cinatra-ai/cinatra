/**
 * `isInlineTransportEligible` — the preview BYTE route's capability-resolved
 * eligibility (cinatra#1630 AC-2). Exercised against the REAL arbitration
 * registries + the real generated build map (the four system `-artifact` bases),
 * so the security boundary is proven, not mocked:
 *
 *  - a `preview`-slot provider (a system media base, OR an admitted marketplace
 *    provider — capability EXPANSION) opens the byte route;
 *  - a detail-ONLY SYSTEM base (text) opens it — but a THIRD-PARTY
 *    detail-only renderer does NOT (shipping a detail view must not silently grant
 *    byte authority);
 *  - the markdown/text first-party floor stays eligible;
 *  - an unbound MIME (e.g. image/bmp, video/quicktime, application/zip) is
 *    ineligible; and retiring a marketplace provider FAILS CLOSED;
 *  - eligibility is org-scoped.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  semanticRendererRegistry,
  representationProviderRegistry,
} from "@cinatra-ai/objects/artifact-renderer-registry";

import { isInlineTransportEligible, _resetFirstPartySeedForTests } from "../renderer-resolution";

const ORG = "org_elig";
const OTHER_ORG = "org_other";
const THIRD_PARTY = "@acme/thing-artifact"; // NOT in the generated map ⇒ not a system base

afterEach(() => {
  semanticRendererRegistry._clearForTests();
  representationProviderRegistry._clearForTests(true);
  _resetFirstPartySeedForTests();
});

describe("isInlineTransportEligible — capability-resolved byte-route eligibility", () => {
  it("admits a system PREVIEW-slot base (image) — reconciled self-healing, no explicit setup", () => {
    // The four system bases reconcile inside the resolve; image-artifact ships a
    // `preview` renderer, so image/png is preview-eligible for any org.
    expect(isInlineTransportEligible(ORG, "image/png")).toBe(true);
    expect(isInlineTransportEligible(ORG, "application/pdf")).toBe(true);
  });

  it("admits the audio and video bases through the forms they name on `preview` (cinatra#4847)", () => {
    // red-first-expect: expected undefined to be 'extension'
    for (const mime of ["audio/mpeg", "video/mp4"]) {
      expect(isInlineTransportEligible(ORG, mime)).toBe(true);
      expect(representationProviderRegistry.resolve(ORG, mime, "preview")?.tier).toBe("extension");
      expect(representationProviderRegistry.resolve(ORG, mime, "detail")?.tier).toBe("extension");
    }
  });

  it("admits a detail-ONLY system base (text) via the system-detail branch (preview slot is genuinely empty)", () => {
    // The text base ships no preview renderer, and no first-party default stands in for
    // CSV — so eligibility MUST come from the SYSTEM-detail branch. Prove BOTH: eligible,
    // yet the preview slot resolves to nothing, while the detail slot resolves the base.
    expect(isInlineTransportEligible(ORG, "text/csv")).toBe(true);
    expect(representationProviderRegistry.resolve(ORG, "text/csv", "preview")).toBeNull();
    expect(representationProviderRegistry.resolve(ORG, "text/csv", "detail")?.tier).toBe("extension");
  });

  it("keeps the markdown/text first-party floor eligible", () => {
    expect(isInlineTransportEligible(ORG, "text/plain")).toBe(true);
    expect(isInlineTransportEligible(ORG, "text/markdown")).toBe(true);
  });

  it("rejects an unbound MIME (fail closed) — bmp/quicktime/zip are never serveable", () => {
    // Within a system wildcard family but OUTSIDE the safe-transport bound, and a
    // wholly unhandled type: no effective provider ⇒ 415.
    expect(isInlineTransportEligible(ORG, "image/bmp")).toBe(false);
    expect(isInlineTransportEligible(ORG, "video/quicktime")).toBe(false);
    expect(isInlineTransportEligible(ORG, "application/zip")).toBe(false);
  });

  it("does NOT grant byte authority to a THIRD-PARTY detail-only renderer (Codex B)", () => {
    // A non-system extension shipping ONLY a `detail` provider must not open the
    // byte route — only `preview` providers or the host's own system bases do.
    representationProviderRegistry.registerProvider(ORG, {
      packageName: THIRD_PARTY,
      pattern: "application/acme",
      slot: "detail",
      generation: 1,
    });
    expect(isInlineTransportEligible(ORG, "application/acme")).toBe(false);
  });

  it("admits a THIRD-PARTY PREVIEW provider — capability expansion with no host edit", () => {
    representationProviderRegistry.registerProvider(ORG, {
      packageName: THIRD_PARTY,
      pattern: "application/acme",
      slot: "preview",
      generation: 1,
    });
    expect(isInlineTransportEligible(ORG, "application/acme")).toBe(true);
  });

  it("FAILS CLOSED when a marketplace preview provider is retired (revocation-via-lifecycle)", () => {
    representationProviderRegistry.registerProvider(ORG, {
      packageName: THIRD_PARTY,
      pattern: "application/acme",
      slot: "preview",
      generation: 1,
    });
    expect(isInlineTransportEligible(ORG, "application/acme")).toBe(true);

    representationProviderRegistry.retireProvidersByPackage(THIRD_PARTY);
    // The reconcile inside the resolve re-heals SYSTEM bases only (not @acme), so
    // the retired marketplace provider stays gone ⇒ the stale preview URL 415s.
    expect(isInlineTransportEligible(ORG, "application/acme")).toBe(false);
  });

  it("is org-scoped — a marketplace preview provider in one org does not leak to another", () => {
    representationProviderRegistry.registerProvider(ORG, {
      packageName: THIRD_PARTY,
      pattern: "application/acme",
      slot: "preview",
      generation: 1,
    });
    expect(isInlineTransportEligible(ORG, "application/acme")).toBe(true);
    expect(isInlineTransportEligible(OTHER_ORG, "application/acme")).toBe(false);
  });

  // Required MIME-base expansion (epic #1883 A1). The four new system bases are
  // in the real generated map. text-artifact + json-artifact are INLINE (their
  // detail renderers fetch urls.preview): text/csv is byte-eligible through the
  // safe-transport allowlist, application/json also through the `preview` renderer
  // of its base. zip-artifact + document-artifact
  // are DOWNLOAD SHELLS (their detail renderers never touch urls.preview), so
  // their MIMEs stay OUT of the allowlist and remain byte-INELIGIBLE — a system
  // base shipping a detail renderer does NOT auto-open the byte route unless the
  // type is on the allowlist or on its own `preview` renderer.
  it("admits the forms of the inline text and JSON bases (text/csv, application/json)", () => {
    expect(isInlineTransportEligible(ORG, "text/csv")).toBe(true);
    expect(isInlineTransportEligible(ORG, "application/json")).toBe(true);
    // The pre-existing text floor stays eligible; text-artifact now also backs them.
    expect(isInlineTransportEligible(ORG, "text/plain")).toBe(true);
    expect(isInlineTransportEligible(ORG, "text/markdown")).toBe(true);
  });

  it("keeps the download-shell bases (zip, office documents) byte-INELIGIBLE (not allowlisted)", () => {
    // zip-artifact is now a system base declaring `application/zip`, yet the type
    // is NOT in the safe-transport allowlist and the base names it on no `preview`
    // renderer, so no provider binds ⇒ 415. This is
    // the download-shell contract (the renderer serves `actions.download`, never
    // `urls.preview`).
    expect(isInlineTransportEligible(ORG, "application/zip")).toBe(false);
    expect(isInlineTransportEligible(ORG, "application/x-zip-compressed")).toBe(false);
    for (const office of [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.oasis.opendocument.text",
    ]) {
      expect(isInlineTransportEligible(ORG, office), office).toBe(false);
    }
  });
});
