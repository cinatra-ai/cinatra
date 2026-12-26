// @vitest-environment jsdom
//
// The Sharing tab's heading and intro sentence (cinatra#3968, UI grade of the
// pull request that moved the panels out of the SDK).
//
// The ratified drawing (design/specs/app-connectors.html §II, the Sharing tab)
// draws a "Connection sharing" heading and the sentence "Choose who can use
// each of your saved connections. Shared use always acts through your
// connected account and is audited." at the top of the tab, above the roll-up
// card and the list. The panels component draws them itself, so the product
// route and the conformance harness draw the same words, once per tab.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import {
  ConnectorSharingPanels,
  type ConnectorSharingPanelView,
} from "../connector-sharing-panels";
import { ConnectorSharingFixture } from "@/app/design-fixtures/conformance/connector-sharing-fixture";
import type {
  PermissionsPanelProps,
  PermissionsPanelResult,
} from "@cinatra-ai/sdk-ui/permissions-panel";

const HEADING = "Connection sharing";
const INTRO =
  "Choose who can use each of your saved connections. Shared use always acts through your connected account and is audited.";

const sectionSrc = readFileSync(
  join(__dirname, "..", "connection-sharing-section.tsx"),
  "utf8",
);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const OK: PermissionsPanelResult = { ok: true };

function permissions(i: number): PermissionsPanelProps {
  return {
    canEdit: true,
    initialPolicy: {
      runListVisibility: ["owner"],
      runDataVisibility: ["owner"],
      runExecuteVisibility: ["owner"],
      allowRunSharing: true,
    },
    owner: { userId: `owner-${i}`, name: `Owner ${i}`, email: `owner-${i}@example.com`, image: null },
    coOwners: [],
    availableScopes: { orgs: [], projects: [], canGrantWorkspace: true },
    currentUserId: `owner-${i}`,
    allowSharing: true,
    selfRemoveRedirect: "/connectors",
    actions: {
      savePolicy: async () => OK,
      searchCandidates: async () => ({ ok: true as const, results: [], hasMore: false }),
      addCoOwner: async () => OK,
      removeCoOwner: async () => OK,
    },
  };
}

function panel(i: number): ConnectorSharingPanelView {
  return {
    key: `p${i}`,
    name: `connection-${i}`,
    url: `key-${i}`,
    scopeConstraint: null,
    permissions: permissions(i),
  };
}

async function render(node: React.ReactElement) {
  await act(async () => {
    root.render(node);
  });
}

/** Every element whose own text is exactly `text`. */
function exactText(text: string): Element[] {
  return [...container.querySelectorAll("*")].filter(
    (el) => el.children.length === 0 && el.textContent?.trim() === text,
  );
}

function follows(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

/** The heading and the intro, each drawn once, the intro beneath the heading. */
function headingAndIntro(): { heading: Element; intro: Element } {
  const headings = exactText(HEADING);
  const intros = exactText(INTRO);
  expect(headings).toHaveLength(1);
  expect(intros).toHaveLength(1);
  expect(headings[0].tagName).toBe("H2");
  expect(follows(headings[0], intros[0])).toBe(true);
  return { heading: headings[0], intro: intros[0] };
}

describe("ConnectorSharingPanels — the tab's heading and intro (§II)", () => {
  it("draws the heading and the sentence once, above the roll-up and the list", async () => {
    await render(<ConnectorSharingPanels panels={[panel(0), panel(1)]} pageShape="many" />);
    const { intro } = headingAndIntro();
    const rollup = container.querySelector('[data-conformance-id="connector-sharing-rollup"]')!;
    const firstPanel = container.querySelector('[data-conformance-id="connector-sharing"]')!;
    expect(rollup).toBeTruthy();
    expect(follows(intro, rollup)).toBe(true);
    expect(follows(intro, firstPanel)).toBe(true);
  });

  it("draws them once on a single-shape page too, above the first panel", async () => {
    await render(<ConnectorSharingPanels panels={[panel(0), panel(1)]} />);
    const { intro } = headingAndIntro();
    const firstPanel = container.querySelector('[data-conformance-id="connector-sharing"]')!;
    expect(follows(intro, firstPanel)).toBe(true);
  });

  it("draws them in the conformance harness's mount, above the roll-up and the list", async () => {
    await render(<ConnectorSharingFixture variant="populated" />);
    const { intro } = headingAndIntro();
    const rollup = container.querySelector('[data-conformance-id="connector-sharing-rollup"]')!;
    const firstPanel = container.querySelector('[data-conformance-id="connector-sharing"]')!;
    expect(rollup).toBeTruthy();
    expect(follows(intro, rollup)).toBe(true);
    expect(follows(intro, firstPanel)).toBe(true);
  });

  it("leaves the product route's section without a second copy", () => {
    expect(sectionSrc).toContain("<ConnectorSharingPanels");
    expect(sectionSrc).not.toContain(`>${HEADING}</h2>`);
    expect(sectionSrc).not.toContain("{CONNECTOR_SHARING_INTRO}");
  });
});
