// Pins the SINGLE-canonical artifact cinatra-key allowlist
// (`ARTIFACT_ALLOWED_CINATRA_KEYS`) — the source of truth the three host
// consumers import instead of re-listing (cinatra#979 addendum). Guards the
// cinatra#1570 widening: `vendor` is admitted (cross-kind presentation
// metadata for the installed-card byline) while the allowlist stays a narrow,
// closed set that continues to reject anything unknown.

import { describe, it, expect } from "vitest";
import { ARTIFACT_ALLOWED_CINATRA_KEYS } from "../artifact-contract";

describe("ARTIFACT_ALLOWED_CINATRA_KEYS", () => {
  it("admits the cross-kind vendor key (cinatra#1570 installed-card byline)", () => {
    expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has("vendor")).toBe(true);
  });

  it("admits the chat renderable-view carrier key (cinatra#1626 — the artifact kind is the initial cinatra.views carrier)", () => {
    expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has("views")).toBe(true);
  });

  it("admits the field-renderer binding carrier key (ruling 133-1 / epic #1620 / #1625 — the artifact pack hosts the relocated email HITL field-renderer bindings)", () => {
    expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has("fieldRenderers")).toBe(true);
  });

  it("admits the dashboard-contribution carrier key (cinatra#1896 / epic #1883 — the artifact kind is the SOLE dashboardContribution carrier, re-homed off the retired agent carrier)", () => {
    expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has("dashboardContribution")).toBe(true);
  });

  it("admits the cross-kind self-declared logo key (cinatra#2469 — every extension kind may self-define cinatra.logo)", () => {
    expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has("logo")).toBe(true);
  });

  it("keeps the three self-describing card-identity keys admitted TOGETHER (logo + displayName + vendor)", () => {
    // The card identity is one triple on `NormalizedExtensionRecord`
    // ({logo, displayName, vendor}); admitting only two of the three is the
    // asymmetry cinatra#2469 closed. Pin them as a set so a future narrowing
    // cannot silently drop one back out.
    for (const key of ["logo", "displayName", "vendor"]) {
      expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has(key), key).toBe(true);
    }
  });

  it("admits exactly the expected closed set (narrowly additive)", () => {
    expect([...ARTIFACT_ALLOWED_CINATRA_KEYS].sort()).toEqual(
      [
        "apiVersion",
        "artifact",
        "dashboardContribution",
        "declaredTables",
        "dependencies",
        "displayName",
        "fieldRenderers",
        "kind",
        "logo",
        "roles",
        "secretSettingsFields",
        "vendor",
        "views",
      ].sort(),
    );
  });

  it("continues to reject unknown / drift keys", () => {
    for (const unknown of [
      "toolAccess",
      "oas",
      "serverEntry",
      "migrationsDir",
      "vendored", // near-miss of `vendor` — must NOT be admitted
      "vendors",
      "logos", // near-misses of `logo` (cinatra#2469) — must NOT be admitted
      "logoUrl",
      "logoSvg",
    ]) {
      expect(ARTIFACT_ALLOWED_CINATRA_KEYS.has(unknown)).toBe(false);
    }
  });
});
