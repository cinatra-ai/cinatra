// @vitest-environment jsdom
//
// Chrome face (cinatra#4289): the components drawing sets its interface
// chrome in its sans face, `--font-sans: "Archivo"`, commented "UI chrome"
// (specs/app-components.html:41). The application's own `--font-sans` is
// Inter for body text, and Archivo is the `--font-display` token. The
// components are stock files (cinatra#5902), so the face of each primitive
// below is a rule of the retro stylesheet:
//
//   status pill      `.pill`  font-family: var(--font-sans); 12px; 600   (:216)
//   Button           `.btn`   font: 500 13px var(--font-sans)            (:234)
//   toolbar buttons  inline   font: 500 12.5px var(--font-sans)          (:486)
//
//   pnpm exec vitest run src/components/ui/__tests__/chrome-face-archivo-4289.test.tsx
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";

// The button is the stock shadcn file (cinatra#5902). Its retro face is a rule
// of the retro stylesheet on the marker class that each button element holds.
import { BUTTON_KEY, retroAdditive, retroAdditiveOn } from "./retro-stylesheet-rules";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@/components/ui/toolbar";

afterEach(cleanup);

describe("cinatra#4289: chrome primitives take the drawing's Archivo face", () => {
  it("sets the status pill in the display face (Archivo)", () => {
    const { container } = render(<StatusPill status="running">Running</StatusPill>);
    const pill = container.firstElementChild as HTMLElement;
    expect(pill.getAttribute("data-slot")).toBe("status-pill");
    expect(retroAdditive("status-pill")).toContain("font-family: var(--font-display);");
    expect(pill.className).not.toContain("font-mono");
  });

  it("sets the Button in the display face (Archivo)", () => {
    const { getByRole } = render(<Button>Save</Button>);
    const cls = getByRole("button").className;
    expect(cls).toContain("group/button");
    expect(retroAdditiveOn(BUTTON_KEY)).toBe("font-family: var(--font-display);");
    expect(cls).not.toContain("font-mono");
  });

  it("sets the toolbar button in the display face (Archivo)", () => {
    const { getByRole } = render(
      <Toolbar>
        <ToolbarGroup>
          <ToolbarButton active>All</ToolbarButton>
        </ToolbarGroup>
      </Toolbar>,
    );
    // A toolbar button is the stock button, so it takes the face of the button.
    const cls = getByRole("button", { name: "All" }).className;
    expect(cls).toContain("group/button");
    expect(retroAdditiveOn(BUTTON_KEY)).toBe("font-family: var(--font-display);");
    expect(cls).not.toContain("font-mono");
  });

  it("sets an asChild toolbar button (a link) in the display face (Archivo)", () => {
    const { getByRole } = render(
      <Toolbar>
        <ToolbarButton asChild>
          <a href="/upload">Upload</a>
        </ToolbarButton>
      </Toolbar>,
    );
    expect(getByRole("link", { name: "Upload" }).className).toContain("group/button");
  });
});
