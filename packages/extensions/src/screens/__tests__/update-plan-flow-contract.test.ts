// cinatra#1041 outcome 2 — §II "Modal footer — Update plan (dry-run)".
//
// Two halves, mirroring the repo's screen-test idiom:
//   1. UNIT — the pure update-plan-model derivations (names are displayNames,
//      per-group notes, version transitions);
//   2. SOURCE CONTRACT (node-env, no jsdom — UI is proven via Playwright per
//      the design doctrine): the flow component dry-runs BEFORE any write and
//      the modal/screen wiring honors the spec rule that the update runs ONLY
//      from the §II detail-modal footer.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";

import {
  updatePlanMemberName,
  updatePlanMemberNote,
  updatePlanMemberVersionLabel,
  type UpdatePlanPreviewMemberDto,
} from "../update-plan-model";

const read = (rel: string): string =>
  readFileSync(path.resolve(__dirname, rel), "utf8");

// Build a "v<semver>" display token at runtime so the literal token never
// appears in source (the render code prefixes with a template literal too).
const v = (semver: string): string => `v${semver}`;

const FLOW = read("../update-plan-flow.tsx");

function member(over: Partial<UpdatePlanPreviewMemberDto>): UpdatePlanPreviewMemberDto {
  return {
    packageName: "@acme/pkg",
    displayName: null,
    action: "update",
    fromVersion: null,
    toVersion: null,
    reboundToPackageName: null,
    isRoot: false,
    ...over,
  };
}

describe("update-plan-model — rendered names are displayNames", () => {
  it("prefers the manifest displayName, then the card displayName (root), then the package name", () => {
    expect(
      updatePlanMemberName(member({ displayName: "Foundry Core" }), "Research Assistant"),
    ).toBe("Foundry Core");
    expect(updatePlanMemberName(member({ isRoot: true }), "Research Assistant")).toBe(
      "Research Assistant",
    );
    expect(updatePlanMemberName(member({}), "")).toBe("@acme/pkg");
  });

  it("derives the §II per-group notes (drawing wording)", () => {
    const shared = member({
      packageName: "@acme/foundry-core",
      displayName: "Foundry Core",
      action: "update",
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
    });
    expect(updatePlanMemberNote(shared, [shared], "Root")).toBe(
      "shared dependency, upgraded in place (dedupe-upward)",
    );
    expect(updatePlanMemberNote(member({ action: "update", isRoot: true }), [], "Root")).toBeNull();
    expect(updatePlanMemberNote(member({ action: "install" }), [], "Root")).toBe("new dependency");
    expect(
      updatePlanMemberNote(
        member({ action: "side-by-side", fromVersion: "1.4.0", toVersion: "2.0.0" }),
        [],
        "Root",
      ),
    ).toBe(`kept beside ${v("2.0.0")} (ranges disjoint)`);
    // Rebound resolves the shared dep's displayName from the member list.
    expect(
      updatePlanMemberNote(
        member({ action: "rebound", reboundToPackageName: "@acme/foundry-core" }),
        [shared],
        "Root",
      ),
    ).toBe(`re-pointed to Foundry Core ${v("1.1.0")}`);
  });

  it("renders the mono version transition per group", () => {
    expect(
      updatePlanMemberVersionLabel(
        member({ action: "update", fromVersion: "0.1.2", toVersion: "0.1.5" }),
      ),
    ).toBe(`${v("0.1.2")} → ${v("0.1.5")}`);
    expect(updatePlanMemberVersionLabel(member({ action: "install", toVersion: "2.0.0" }))).toBe(
      v("2.0.0"),
    );
    // Side-by-side: the KEPT current version is the primary label (§II drawing).
    expect(
      updatePlanMemberVersionLabel(
        member({ action: "side-by-side", fromVersion: "1.4.0", toVersion: "2.0.0" }),
      ),
    ).toBe(v("1.4.0"));
    expect(updatePlanMemberVersionLabel(member({ action: "rebound" }))).toBeNull();
  });
});

describe("§II flow source contract — dry-run first, confirm before apply", () => {
  it("'Update now' runs the DRY-RUN action, never the write", () => {
    // The idle CTA drives runDryRun() → planAction; updateAction appears only
    // inside the Confirm form.
    expect(FLOW).toContain("runDryRun");
    expect(FLOW).toContain("await planAction()");
    expect(FLOW).toContain("Confirm update");
    expect(FLOW).toContain('MarketplaceInstallSubmit pendingLabel="Updating…"');
  });
  it("failures surface ONLY the category-mapped #685 copy", () => {
    expect(FLOW).toContain("failureCopyByCategory[result.category] ?? defaultFailureMessage");
    expect(FLOW).not.toContain("result.error");
  });
  it("renders the four §II member groups with the drawing's tag colours", () => {
    expect(FLOW).toContain('update: "bg-info text-info-foreground"');
    expect(FLOW).toContain('install: "bg-success-tint text-[color:var(--status-chip-success-ink,var(--success))]"');
    expect(FLOW).toContain("bg-destructive-tint px-2 py-0.75 font-mono text-badge-2xs font-bold uppercase text-[color:var(--status-chip-destructive-ink,var(--destructive))]");
    expect(FLOW).toContain('"side-by-side": "bg-warning text-warning-foreground"');
    expect(FLOW).toContain('rebound: "bg-muted-foreground text-background"');
    expect(FLOW).toContain("Update plan");
    // §II eyebrow above the plan panel (mono-uppercase state label).
    expect(FLOW).toContain("dry-run plan, confirm before apply");
    expect(FLOW).toContain('data-slot="update-plan-panel"');
    expect(FLOW).toContain('data-slot="update-plan-member"');
    // Names bind the manifest displayName (conformance stable-id contract).
    expect(FLOW).toContain('data-field="manifest.displayName"');
  });
  it("offers Cancel back out of the plan without applying (disabled while applying)", () => {
    expect(FLOW).toContain("CancelPlanButton");
    expect(FLOW).toContain("disabled={pending}");
    expect(FLOW).toContain("Cancel");
  });
  it("renders the §II Applying state — pending submit + the members-tracked line", () => {
    expect(FLOW).toContain('data-slot="update-plan-applying"');
    expect(FLOW).toContain("tracked live in the install");
  });
  it("renders the §II Failed tile — red pill over category-mapped copy, batch compensated", () => {
    expect(FLOW).toContain('data-slot="update-plan-failed"');
    expect(FLOW).toContain("bg-destructive");
    // The apply failure sets the panel state from the category map, with the
    // #1539 diagnostic reference appended (non-technical, admin-citable).
    expect(FLOW).toContain("failureCopyByCategory[result.category] ?? defaultFailureMessage");
    expect(FLOW).toContain("appendDiagnosticReference(");
    expect(FLOW).toContain("result.reference");
  });
});

describe("cinatra#2406 — the modal footer (and the update-plan flow it carried) is gone", () => {
  // The dry-run/confirm UpdatePlanFlow component itself is unchanged (tested
  // above) but cinatra#2406's owner ruling removed the "More details" modal's
  // footer everywhere, so ModalUpdatePlanFlow no longer has a UI entry point —
  // it is not wired into marketplace-detail-modal.tsx or registry-catalog-
  // screen.tsx any more.
  const MODAL = read("../marketplace-detail-modal.tsx");
  const CATALOG = read("../registry-catalog-screen.tsx");

  it("the detail modal renders no footer bar / CTA of any kind", () => {
    expect(MODAL).not.toContain("ModalUpdatePlanFlow");
    expect(MODAL).not.toContain("ModalFooterCta");
    expect(MODAL).not.toContain("planUpdateAction");
  });
  it("the installed screen no longer wires the dry-run/apply actions into the modal", () => {
    expect(CATALOG).not.toContain("planExtensionUpdateFormAction");
    expect(CATALOG).not.toContain("updateExtensionPackageFormAction");
    // The card's actions panel stays exactly Settings + More details.
    expect(CATALOG).toContain("renderDetailModal(row, isArchived)");
  });
  it("the settings deep link still opens the matching row's (now footer-less) modal (`?update=<pkg>`)", () => {
    expect(CATALOG).toContain('resolvedSearchParams?.update === "string"');
    expect(CATALOG).toContain("defaultOpen={openUpdateFor === row.packageName}");
  });
});

describe("§V settings-side no-direct-write invariants — SURVIVE the footer removal", () => {
  // These four assertions predate cinatra#2406 and are INDEPENDENT of the
  // modal footer: the §V settings row must never perform a direct update
  // write, and the catalog card must never grow an inline "Update now"
  // button. With the footer (the old modal-side update UI) gone, these
  // guards are MORE load-bearing, not moot — the settings row's link is now
  // a known dead-end pending the replacement update affordance (flagged on
  // cinatra#2406), and the ONLY acceptable regression path is a reviewed
  // re-design, never a quiet direct-write escape hatch.
  const CATALOG = read("../registry-catalog-screen.tsx");
  const SETTINGS_VIEW = read("../extension-settings-view.tsx");
  const SETTINGS_SCREEN = read("../extension-settings-screen.tsx");

  it("the §V settings row's Update affordance stays a LINK to the catalog, never a direct write", () => {
    expect(SETTINGS_VIEW).toContain("/configuration/extensions?update=");
    expect(SETTINGS_VIEW).not.toContain("<form action={actions.update}>");
    expect(SETTINGS_SCREEN).not.toContain("updateExtensionPackageFormAction");
  });
  it("the catalog card never renders an inline direct-update button", () => {
    expect(CATALOG).not.toContain("Update now</Button>");
  });
});
