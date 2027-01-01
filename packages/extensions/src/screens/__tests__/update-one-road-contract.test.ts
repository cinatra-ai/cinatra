// An update has ONE road: the form and the action of "Update now" on the
// Marketplace card. The settings of an extension use them too (cinatra#9267).
//
// What the two places show and do is rendered and pressed in the root suite's
// extension-settings-update-row.test.tsx. Here stands what the source must not
// do: the details dialog and the list of installed extensions start no update.
//
// This file held the dry-run plan of cinatra#1041 before. The dialog lost its
// footer in cinatra#2406, so the plan had no button any more, and the link from
// the settings led to a dialog without an update. The design owner decided on
// 2027-01-01 that "Update" updates right there, so the plan and the link are gone.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as path from "node:path";

const read = (rel: string): string => readFileSync(path.resolve(__dirname, rel), "utf8");

const MODAL = read("../marketplace-detail-modal.tsx");
const CATALOG = read("../registry-catalog-screen.tsx");
const SETTINGS_VIEW = read("../extension-settings-view.tsx");

describe("an update has one road", () => {
  it("the modal footer is gone: the details dialog starts no update", () => {
    expect(MODAL).not.toContain("ModalFooterCta");
    expect(MODAL).not.toMatch(/update\w*Action/i);
  });
  it("the list of installed extensions starts no update", () => {
    expect(CATALOG).not.toMatch(/update\w*FormAction/i);
    expect(CATALOG).not.toContain("Update now</Button>");
    // The card's actions stay exactly Settings + More details.
    expect(CATALOG).toContain("renderDetailModal(row, isArchived)");
  });
  it("no link opens a dialog for an update", () => {
    expect(CATALOG).not.toMatch(/searchParams\?\.update/i);
    expect(CATALOG).not.toContain("defaultOpen");
    expect(SETTINGS_VIEW).not.toContain("?update=");
  });
  it("the settings row has no form of its own", () => {
    expect(SETTINGS_VIEW).not.toContain("<form action={actions.update}>");
  });
});
