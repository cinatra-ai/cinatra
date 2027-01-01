// @vitest-environment jsdom
// cinatra#6747: the default Card now has a 24px radius. Notices follow Alert,
// other small boxes keep their 14px, and retro restores its own card corner.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { MatchesCronPicker } from "@/app/configuration/skills/_matches-cron-picker";
import { WebhooksTable } from "@/app/configuration/webhooks/_components/webhooks-table";
import { MarketplaceDetailModalFixtures } from "@/app/design-fixtures/marketplace-detail-modal/modal-fixtures";
import { SidebarFixture } from "@/app/design-fixtures/sidebar-fixture";
import { SetupAnthropicProviderStep } from "@/app/setup/model/anthropic-provider-step";
import { Alert } from "@/components/ui/alert";
import { AgenticRunPanel } from "../../../packages/agents/src/agentic-run-panel";
import { ImportAgentForm } from "../../../packages/agents/src/import-form";
import { LifecycleCardSurfaceProvider } from "../../../packages/agents/src/lifecycle-card-runtime";
import { SubAgentNode } from "../../../packages/agents/src/orchestrator-sub-agent-node";
import { PublishDecisionCard } from "../../../packages/agents/src/publish-decision-card-view";
import { ExtensionResolutionPanel } from "../../../packages/extensions/src/screens/extension-resolution-panel";

// Keep server actions, live integrations and the modal inside each fixture out
// of the render. In particular, leave the picker's Collapsible intact.
vi.mock("@/app/configuration/skills/actions", () => ({ setScheduleAction: vi.fn() }));
vi.mock("@/lib/llm-provider-surfaces", () => ({
  getLlmProviderSurface: () => ({ getConfiguredConnection: async () => null }),
}));
vi.mock("@/lib/setup-readiness-saga", () => ({ isAnthropicUploadOptInStanding: () => false }));
vi.mock("@cinatra-ai/extensions/screens/marketplace-detail-modal", () => ({
  MarketplaceDetailModal: () => null,
}));
vi.mock("next/navigation", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/navigation")>(),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("../../../packages/agents/src/supplied-install-actions", () => ({}));
vi.mock("../../../packages/agents/src/run-actions", () => ({}));
vi.mock("../../../packages/agents/src/run-window-actions", () => ({}));
vi.mock("../../../packages/agents/src/server-actions", () => ({}));
vi.mock("../../../packages/agents/src/hitl-actions", () => ({}));
vi.mock("../../../packages/agents/src/a2a-actions", () => ({}));
vi.mock("../../../packages/agents/src/agent-hitl-screen-actions", () => ({}));
vi.mock("../../../packages/agents/src/publish-decision-card-actions", () => ({}));
vi.mock("../../../packages/agents/src/run-completion-affordances", () => ({
  RunCompletionCard: () => null,
  StartNewRunButton: () => null,
}));

const read = (rel: string) => readFileSync(join(process.cwd(), rel), "utf8");

// Select independently of both corner attributes, including on wrapper components.
function drawn(node: ReactNode, selector = ":scope > *") {
  const root = document.createElement("div");
  root.innerHTML = renderToStaticMarkup(node);
  const matches = root.querySelectorAll(selector);
  expect(matches, selector).toHaveLength(1);
  return matches[0];
}

function corners(classes: string) {
  return classes.split(/\s+/).filter((token) => token.startsWith("rounded-"));
}

function expectBox(element: Element) {
  expect(element.getAttribute("data-corner")).toBe("box");
  expect(corners(element.className)).toEqual(["rounded-xl"]);
}

function alertCorners() {
  const classes = corners(drawn(<Alert />, '[role="alert"]').className);
  expect(classes).toHaveLength(1);
  return classes;
}

function expectNotice(element: Element) {
  expect(corners(element.className)).toEqual(alertCorners());
  expect(element.hasAttribute("data-corner")).toBe(false);
}

const extension = {
  packageRef: "@example/search@1.0.0",
  version: "1.0.0",
  vendor: "Example",
  status: "active",
  extensionsHref: "/configuration/extensions",
} as const;

const publishCard = (
  <LifecycleCardSurfaceProvider host="run_card">
    <PublishDecisionCard
      runId="run"
      read={{
        refreshing: false,
        reload: vi.fn(),
        state: {
          state: "approved",
          deciderName: null,
          agentName: "Publisher",
          runId: "run",
          rows: [{ kind: "list", label: "Posts", columns: ["Title"], items: [["Draft"]], total: 1 }],
        },
      }}
    />
  </LifecycleCardSurfaceProvider>
);

describe("boxes keep their 14px and their retro mark", () => {
  it("selected extension archive row", async () => {
    const form = render(<ImportAgentForm installScope={{
      installTargets: [],
      ownerEntityNames: {},
      activeOrgId: "org-1",
      availability: { state: "ready", defaultValue: "workspace" },
    }} />);
    const file = new File([], "extension.zip", { type: "application/zip" });
    // Keep the row pending so the test needs no archive or install preview.
    file.arrayBuffer = () => new Promise<ArrayBuffer>(() => {});
    try {
      fireEvent.change(form.container.querySelector('input[type="file"]')!, {
        target: { files: [file] },
      });
      const row = await form.findByRole("listitem", { name: "dropzone-file-list-item" });
      expect(row.tagName).toBe("LI");
      expect(corners(row.className)).toEqual(["rounded-none"]);
      expect(row.querySelector(".rounded-card")).toBeNull();
      expect(row.children).toHaveLength(1);
      const box = row.children[0];
      expect(box.tagName).toBe("DIV");
      expectBox(box);
      expect(box.textContent).toContain(file.name);
    } finally {
      form.unmount();
    }
  });

  it("final transcript row", () => {
    expectBox(drawn(
      <AgenticRunPanel
        runId="run"
        initialStatus="stopped"
        initialError={null}
        initialMessages={[{
          id: "answer", runId: "run", sequence: 1, role: "assistant", messageType: "final",
          toolCallId: null, toolName: null, createdAt: "2026-08-26T01:40:17.000Z",
          body: { messageType: "final", role: "assistant", text: "Done" },
        }]}
      />,
      '[data-run-transcript-row="final"]',
    ));
  });

  it("orchestrator sub-agent node", () => {
    expectBox(drawn(
      <SubAgentNode
        agentId="parent" instanceId="instance" packageName="@example/search"
        displayName="Search" subAgentSlug="search" displayStatus="completed"
        childRunId="child" error={null} readinessHint={null} startedAt={null} completedAt={null}
      />,
    ));
  });

  it("publish decision list table frame", () => {
    expectBox(drawn(publishCard, '[data-publish-row-kind="list"] > div:has(table)'));
  });

  it("resolved extension panel", () => {
    expectBox(drawn(<ExtensionResolutionPanel {...extension} name="Search" />));
  });

  it("skill matches schedule collapsible", () => {
    expectBox(drawn(
      <MatchesCronPicker initial={{ enabled: false, cronExpression: null, timezone: "UTC" }} />,
      '[data-slot="collapsible"]',
    ));
  });

  it("webhooks table frame", () => {
    expectBox(drawn(<WebhooksTable rows={[{
      scope: "example/blog/post", vendor: "example", slug: "blog", hook: "post", label: "Post",
    }]} />, ":scope > div:has(table)"));
  });

  it.each(["populated", "empty"])("marketplace modal fixture (%s)", (state) => {
    expectBox(drawn(<MarketplaceDetailModalFixtures />, `[data-testid="modal-fixture-${state}"]`));
  });

  it.each([
    ["expanded", 280],
    ["collapsed", 72],
    ["mobile sheet", 288],
  ] as const)("sidebar frame (%s)", (_, width) => {
    expectBox(drawn(<SidebarFixture />, `[class~="w-[${width}px]"]`));
  });

  it("Anthropic upload consent label", async () => {
    expectBox(drawn(
      await SetupAnthropicProviderStep({}),
      'label:has([data-testid="setup-anthropic-consent"])',
    ));
  });

  // The detail hero left the list above with its header, which nothing drew.
  // red-first-expect: the header of the retired detail page is still there
  it("has no detail hero to mark: the header of the retired detail page is removed", () => {
    const header = join(process.cwd(), "src/components/marketplace-detail-header.tsx");
    expect(existsSync(header), "the header of the retired detail page is still there").toBe(false);
  });

  it("retro.css gives a marked box the retro card corner", () => {
    expect(read("packages/design/src/retro.css")).toMatch(
      /\[data-theme="retro"\] \[data-corner="box"\] \{\s*border-radius: var\(--radius-card\);/,
    );
  });
});

describe("notices follow Alert without a box mark", () => {
  it("settled publish decision", () => {
    expectNotice(drawn(publishCard, '[data-conformance-id="publish-card-approved"]'));
  });

  it("extension not found", () => {
    expectNotice(drawn(<ExtensionResolutionPanel {...extension} name="" />));
  });

  // Only literal divs qualify here. Check the whole opening tag for a mark.
  function sourceNotice(file: string, pattern: RegExp) {
    const tag = read(`packages/agents/src/${file}.tsx`).match(pattern)?.[1] ?? "";
    expect(tag).toMatch(/^<div\s/);
    expect(tag).not.toContain("data-corner");
    expect(corners(tag.match(/className="([^"]+)"/)?.[1] ?? "")).toEqual(alertCorners());
  }

  // Reaching the active preview requires launching a child run inside the live stepper.
  it("active dev preview", () => {
    sourceNotice("orchestrator-stepper-panel", /(<div\s[^>]*>)\s*<div[^>]*>\s*<span>\s*Dev preview ·/);
  });

  // Loading exists only during the stepper's asynchronous dev preview launch.
  it("loading dev preview", () => {
    sourceNotice("orchestrator-stepper-panel", /(<div\s[^>]*>)\s*<LoadingSpinner[^>]*>\s*<span[^>]*>Starting dev preview/);
  });

  // TriggerScreen resolves server-side run access and scheduling before drawing this notice.
  it("finished run", () => {
    sourceNotice("instance-screens", /(<div\s[^>]*data-run-finished-notice=""[^>]*>)/);
  });

  // AgentApprovalDetailScreen loads the viewer and approval record before choosing the read-only branch.
  it("read-only approval status", () => {
    sourceNotice("screens", /(<div\s[^>]*>)\s*\{isPending \? \(\s*"This request is awaiting/);
  });
});
