// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

// Unmount between tests: repeated renders of the same fixture otherwise pile
// up in the shared jsdom body and text queries match duplicates.
afterEach(cleanup);

// Import through the reusable renderer barrel (S3 #1219 boundary) so the S4
// views are pinned as part of the PUBLIC embed entry every surface consumes.
import {
  RenderableViewCard,
  ArtifactPreviewCard,
  CitationGroupCard,
  ChangeHistoryCard,
} from "../renderer";
import {
  validRenderableViewFixtures as valid,
  hostileRenderableViewFixtures as hostile,
} from "../renderable-views/fixtures";
import { parseRenderableView } from "@cinatra-ai/agent-ui-protocol/renderable-views";

// Helper: parse a fixture into its typed view (fixtures are raw wire payloads).
function parsedOr<T>(raw: unknown): T {
  const p = parseRenderableView(raw);
  if (p === null) throw new Error("fixture expected to be valid");
  return p as T;
}

describe("per-view render (each registered renderable renders its content)", () => {
  it("artifact_preview — renders name as a safe link", () => {
    const { getByText } = render(
      <ArtifactPreviewCard view={parsedOr(valid.artifact_preview)} />,
    );
    const link = getByText("quarterly-report.pdf") as HTMLAnchorElement;
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("https://example.com/quarterly-report.pdf");
  });

  it("citation_group — renders sources; unlinked source has no anchor", () => {
    const { getByText } = render(
      <CitationGroupCard view={parsedOr(valid.citation_group)} />,
    );
    expect((getByText("Cinatra docs") as HTMLElement).tagName).toBe("A");
    expect((getByText("An unlinked source") as HTMLElement).tagName).not.toBe("A");
  });

  it("change_history — renders entries + undoable badge", () => {
    const { getByText, getAllByText } = render(
      <ChangeHistoryCard view={parsedOr(valid.change_history)} />,
    );
    expect(getByText("Updated the page title")).toBeTruthy();
    expect(getAllByText("undoable").length).toBe(1);
  });
});

describe("dispatcher (RenderableViewCard) validates + dispatches + falls back", () => {
  it("dispatches a valid payload to its registered component", () => {
    const { container } = render(<RenderableViewCard data={valid.artifact_preview} />);
    expect(container.querySelector('[data-view-type="artifact_preview"]')).toBeTruthy();
  });

  it("renders the fallback for an unknown viewType (names it)", () => {
    const { container, getByText } = render(
      <RenderableViewCard data={hostile.unknown_view} />,
    );
    expect(container.querySelector('[data-view-type="__fallback__"]')).toBeTruthy();
    expect(getByText(/some_future_view_v9/)).toBeTruthy();
  });

  it("renders the fallback for a forward-incompatible schemaVersion of a known view", () => {
    const { container } = render(
      <RenderableViewCard data={hostile.future_version_change_history} />,
    );
    expect(container.querySelector('[data-view-type="__fallback__"]')).toBeTruthy();
  });

  it("renders the fallback for a plain (non-view) data part, no rawViewType leak", () => {
    const { container } = render(<RenderableViewCard data={hostile.plain_data_part} />);
    expect(container.querySelector('[data-view-type="__fallback__"]')).toBeTruthy();
  });

  it("does not throw on null / primitive / array payloads", () => {
    for (const bad of [null, undefined, 5, "s", [], true]) {
      expect(() => render(<RenderableViewCard data={bad} />)).not.toThrow();
    }
  });
});

describe("XSS hardening (hostile payloads render inert)", () => {
  it("a <script>-bearing history label renders as text, not a live element", () => {
    const { container } = render(
      <RenderableViewCard data={hostile.script_in_history_label} />,
    );
    // No live <script> node injected…
    expect(container.querySelector("script")).toBeNull();
    // …and the payload survives as visible text.
    expect(container.textContent).toContain("<script>alert('xss')</script>");
  });

  it("a javascript: artifact href is dropped (no anchor href) and name text is inert", () => {
    const { container } = render(
      <RenderableViewCard data={hostile.javascript_href_artifact} />,
    );
    // Sanitized to undefined at parse → the name is plain text, no anchor.
    expect(container.querySelector("a")).toBeNull();
    // The <img ...> name string is a text node, not an injected element.
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});
