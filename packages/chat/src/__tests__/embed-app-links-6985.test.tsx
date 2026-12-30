// @vitest-environment jsdom
//
// A link to an app page opens in a new tab in the embedded conversation, and in
// place on /chat (cinatra#6985). Read off the REAL conversation column of both
// hosts, because the notice stands beside the composer, outside the message
// list that declares the broker credential.
//
// red-first-pin: the refusal notice's link stays in place on /chat
// red-first-pin: app links in a message stay in place on /chat
// red-first-pin: keeps a same-page anchor, a mail address and an external link as they are
import React from "react";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/chat",
  useSearchParams: () => new URLSearchParams(),
}));

// The server actions of the cards are not what this file reads.
vi.mock("../../../agents/src/run-recommendation-actions", () => ({
  getRunRecommendationHoldStateAction: async () => ({ state: "none" }),
  confirmRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
  skipRunRecommendationAction: async () => ({ ok: true, dispatched: true }),
}));
vi.mock("../../../agents/src/agent-hitl-screen-actions", () => ({
  getAgentHitlScreenStateAction: () => Promise.resolve({ state: "none" }),
}));
vi.mock("../../../agents/src/hitl-actions", () => ({
  approveReviewTask: vi.fn(async () => undefined),
  rejectReviewTask: vi.fn(async () => undefined),
}));
vi.mock("../../../agents/src/server-actions", () => ({
  getRunRecommendedSkillsAction: async () => [],
  getSkillsForAgentAction: async () => [],
  getFieldRendererContextForAgentBuilderAction: async () => ({}),
  confirmRunSkillSelectionAction: async () => ({ ok: true }),
}));
vi.mock("../pending-call-actions", () => ({
  listPendingToolConfirmations: async () => ({ rows: [] }),
  decidePendingToolCall: async () => ({ ok: true }),
}));
vi.mock("../undo-actions", () => ({
  recentUndoableChangeSetForRunAction: async () => ({
    changeSetId: null,
  }),
}));
vi.mock("@/components/data-safety/undo-toast", () => ({
  undoDeepLink: (id: string) => `/objects?undo=${id}`,
}));
vi.mock("../inline-agent-run-card", () => ({
  InlineAgentRunCard: () => null,
}));

import { Button } from "@/components/ui/button";
import { useChatAttachments } from "../use-chat-attachments";
import { installWidgetServiceStub, mountSurface, type SurfaceName } from "./conversation-column-harness";

const MARKETPLACE = "/configuration/marketplace?accepts=application%2Fzip";
let services: ReturnType<typeof installWidgetServiceStub>;
let serviceFetch: typeof fetch;

// The message list is loaded lazily; load it before the first mount.
beforeAll(async () => {
  await import("../chat-messages-view");
}, 120_000);

beforeEach(() => {
  services = installWidgetServiceStub();
  serviceFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).startsWith("/api/artifacts/upload")
      ? new Response(
          JSON.stringify({ mime: "application/zip", marketplaceHref: MARKETPLACE }),
          { status: 415, headers: { "Content-Type": "application/json" } },
        )
      : serviceFetch(input, init)) as typeof fetch;
});
afterEach(() => {
  cleanup();
  services.restore();
});

const zip = () => new File(["x"], "bundle.zip", { type: "application/zip" });

function expectNewTab(link: Element | null) {
  expect(link).not.toBeNull();
  expect(link!.getAttribute("target")).toBe("_blank");
  const rel = (link!.getAttribute("rel") ?? "").split(" ");
  expect(rel).toContain("noopener");
  expect(rel).toContain("noreferrer");
}

function expectInPlace(link: Element | null) {
  expect(link).not.toBeNull();
  expect(link!.getAttribute("target")).toBeNull();
}

async function messageLinks(surface: SurfaceName) {
  const { container } = await mountSurface(surface, {
    messages: [
      { id: "u1", role: "user", content: "Where?" },
      {
        id: "a1",
        role: "assistant",
        content: [
          "See [the campaign](/campaigns/c-1), [the skills](/skills), [this part](#part),",
          "[a mail](mailto:help@example.com) and [the docs](https://example.com/docs).",
        ].join(" "),
      },
      // A turn with an ordered trace is drawn by another component.
      {
        id: "a2",
        role: "assistant",
        content: "Then [the agents](/agents).",
        parts: [{ kind: "text", content: "Then [the agents](/agents)." }],
      },
    ],
  });
  await waitFor(() => expect(container.querySelector('a[href="/skills"]')).not.toBeNull());
  return (href: string) => container.querySelector(`a[href="${href}"]`);
}

describe("links to app pages in the embedded conversation (cinatra#6985)", () => {
  it("opens the refusal notice's link in a new tab in the widget's own column", async () => {
    const { container } = await mountSurface("widget");
    const input = container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    await act(async () => {
      fireEvent.change(input!, { target: { files: [zip()] } });
    });
    await waitFor(() =>
      expect(container.querySelector(`a[href="${MARKETPLACE}"]`)).not.toBeNull(),
    );
    expectNewTab(container.querySelector(`a[href="${MARKETPLACE}"]`));
  });

  it("the refusal notice's link stays in place on /chat", async () => {
    // `/chat` passes this hook no transport (`chat-page.tsx`).
    function ChatNotice() {
      const { handleAttachmentsSelected, refusalNoticeOf } = useChatAttachments({ current: null });
      return (
        <>
          <Button onClick={() => void handleAttachmentsSelected([zip()])}>attach</Button>
          {refusalNoticeOf(null)}
        </>
      );
    }
    const { container, getByText } = render(<ChatNotice />);
    fireEvent.click(getByText("attach"));
    await waitFor(() =>
      expect(container.querySelector(`a[href="${MARKETPLACE}"]`)).not.toBeNull(),
    );
    expectInPlace(container.querySelector(`a[href="${MARKETPLACE}"]`));
  });

  it("opens app links in a message in a new tab", async () => {
    const link = await messageLinks("widget");
    expectNewTab(link("/campaigns/c-1"));
    expectNewTab(link("/skills"));
    expectNewTab(link("/agents"));
  });

  it("app links in a message stay in place on /chat", async () => {
    const link = await messageLinks("chat");
    expectInPlace(link("/campaigns/c-1"));
    expectInPlace(link("/skills"));
    expectInPlace(link("/agents"));
  });

  it("keeps a same-page anchor, a mail address and an external link as they are", async () => {
    const link = await messageLinks("widget");
    expectInPlace(link("#part"));
    expectInPlace(link("mailto:help@example.com"));
    expect(link("https://example.com/docs")!.getAttribute("target")).toBe("_blank");
  });
});
