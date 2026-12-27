// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { RenderableViewCard, RENDERABLE_VIEW_COMPONENTS } from "../renderer";

afterEach(cleanup);

// cinatra#4847: the change proposal card is removed. A payload of the former
// type draws the safe fallback, with no apply control.
const FORMER_PROPOSAL = {
  viewType: "content_change_proposal",
  schemaVersion: 1,
  rich: false,
  fields: [{ field: "title", before: "Old title", after: "New title" }],
  proposalId: "wp-42-prop-1",
};

describe("the change proposal card is removed (cinatra#4847)", () => {
  it("has no component in the view registry", () => {
    expect(Object.keys(RENDERABLE_VIEW_COMPONENTS)).not.toContain("content_change_proposal");
  });

  it("a payload of the former type draws the fallback and no apply control", () => {
    const { container } = render(<RenderableViewCard data={FORMER_PROPOSAL} />);
    expect(container.querySelector('[data-view-type="__fallback__"]')).toBeTruthy();
    expect(container.querySelector('[data-view-type="content_change_proposal"]')).toBeNull();
    expect(container.querySelector("[data-apply-intent]")).toBeNull();
    expect(container.textContent).not.toContain("New title");
  });
});
