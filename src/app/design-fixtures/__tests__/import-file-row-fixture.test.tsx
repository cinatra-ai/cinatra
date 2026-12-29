// @vitest-environment jsdom
// cinatra#6724: a capture cannot choose a file, so /design-fixtures draws the
// import form's row of a chosen file without a click.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import DesignFixturesPage from "../page";

vi.mock("@cinatra-ai/agents/supplied-install-actions", () => ({}));
vi.mock("../../../../packages/agents/src/supplied-install-actions", () => ({}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/design-fixtures",
}));

describe("/design-fixtures draws the import form's file row", () => {
  // red-first-expect: the fixtures page draws no chosen file row
  it("shows the row of a chosen file with its 14px box mark", () => {
    const root = document.createElement("div");
    root.innerHTML = renderToStaticMarkup(<DesignFixturesPage />);
    const rows = root.querySelectorAll('#import-file-row [data-corner="box"]');
    expect(rows, "the fixtures page draws no chosen file row").toHaveLength(1);
    expect(rows[0].classList.contains("rounded-xl")).toBe(true);
    expect(rows[0].textContent).toContain("example-agent-1.0.0.zip");
    // The page's axe gate refuses a progress bar without a name.
    expect(rows[0].querySelector('[role="progressbar"]')?.getAttribute("aria-label"))
      .toBe("example-agent-1.0.0.zip");
  });
});
