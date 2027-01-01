// @vitest-environment jsdom
// S5 (cinatra#1221) Lane B — the renderer trust-boundary seams the embed adds:
//   §6h: scheme-allowlist the reducer-fed citation Link href (CitationsList).
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { CitationsList } from "../ag-ui-interactive";

afterEach(cleanup);

describe("§6h — CitationsList scheme allowlist", () => {
  it("renders a safe https citation as an active link", () => {
    const { container } = render(
      <CitationsList citations={[{ url: "https://good.example.com/x", title: "Good", index: 0 }]} />,
    );
    const a = container.querySelector("a");
    expect(a).not.toBeNull();
    expect(a?.getAttribute("href")).toBe("https://good.example.com/x");
  });

  it("renders a javascript: citation as INERT text — never an active href", () => {
    const { container, getByText } = render(
      // eslint-disable-next-line no-script-url
      <CitationsList citations={[{ url: "javascript:alert(1)", title: "Evil", index: 0 }]} />,
    );
    // No anchor carrying the dangerous scheme.
    const anchors = Array.from(container.querySelectorAll("a"));
    expect(anchors.some((a) => (a.getAttribute("href") ?? "").includes("javascript:"))).toBe(false);
    // The label still shows (as text).
    expect(getByText("Evil")).toBeTruthy();
  });

  it("drops a protocol-relative citation to inert text", () => {
    const { container } = render(
      <CitationsList citations={[{ url: "//evil.example.com/x", title: "PR", index: 0 }]} />,
    );
    expect(container.querySelector("a")).toBeNull();
  });
});

describe("§6e — the apply-intent card is removed", () => {
  it("the renderable-views index exports no content change proposal card", async () => {
    const views = await import("../../renderable-views/index");
    expect(Object.keys(views)).not.toContain("ContentChangeProposalCard");
  });
});
