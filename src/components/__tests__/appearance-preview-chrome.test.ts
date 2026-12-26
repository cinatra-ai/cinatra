// ---------------------------------------------------------------------------
// cinatra#4731: THE THEME BUILDER'S PREVIEW FRAME CARRIES NO APP CHROME.
//
// The appearance screen frames `/configuration/appearance/preview` (the design
// fixtures page) and paints the draft palette into it. The frame shows the
// components only; a sidebar and a breadcrumb bar inside it would be a second
// app inside the first. The bypass is an exact pathname: the appearance screen
// itself and every other route under /configuration keep the shell, and the
// preview route keeps its own admin gate.
// ---------------------------------------------------------------------------

import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { bypassesAppShellForPathname } from "@/components/app-shell";
import { APPEARANCE_PREVIEW_PATH } from "../../lib/theme/preview-frame";

describe("the appearance preview frame renders without the app shell", () => {
  it("bypasses the shell at the path the screen frames", () => {
    expect(APPEARANCE_PREVIEW_PATH).toBe("/configuration/appearance/preview");
    expect(bypassesAppShellForPathname(APPEARANCE_PREVIEW_PATH)).toBe(true);
  });

  it("does not extend the bypass to the screen or to anything nearby", () => {
    for (const route of [
      "/configuration",
      "/configuration/appearance",
      "/configuration/appearance/preview/extra",
      "/configuration/appearance/previews",
      "/design-fixtures",
    ]) {
      expect(bypassesAppShellForPathname(route)).toBe(false);
    }
  });

  it("keeps the admin gate on the framed page", () => {
    const page = readFileSync(
      path.join(__dirname, "../../app/configuration/appearance/preview/page.tsx"),
      "utf8",
    );
    expect(page).toMatch(/await requireAdminSession\(\)/);
  });
});
