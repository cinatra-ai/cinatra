import { describe, expect, it } from "vitest";

import {
  KNOWN_RENDERABLE_VIEW_TYPES,
  isKnownRenderableViewType,
  parseRenderableView,
} from "../renderable-views/index";

// cinatra#4847: no core code and no pinned extension produced the change
// proposal view, so it is removed. A payload of that former type is now an
// unknown view and parses to null (the renderer draws its safe fallback).
const FORMER_PROPOSAL = {
  viewType: "content_change_proposal",
  schemaVersion: 1,
  rich: false,
  fields: [{ field: "title", before: "Old", after: "New" }],
  proposalId: "wp-42-prop-1",
};

describe("the change proposal view is removed (cinatra#4847)", () => {
  it("is not a registered view type", () => {
    expect(KNOWN_RENDERABLE_VIEW_TYPES).not.toContain("content_change_proposal");
    expect(isKnownRenderableViewType("content_change_proposal")).toBe(false);
  });

  it("a payload of the former type parses to null", () => {
    expect(parseRenderableView(FORMER_PROPOSAL)).toBeNull();
  });
});
