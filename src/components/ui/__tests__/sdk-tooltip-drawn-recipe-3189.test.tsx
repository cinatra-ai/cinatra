// @vitest-environment jsdom
//
// The SDK's Tooltip (packages/sdk-ui/src/ui/tooltip.tsx) against the components
// drawing's "Tooltip / Popover" section (cinatra#3189, G4 tooltip).
//
//   pnpm exec vitest run src/components/ui/__tests__/sdk-tooltip-drawn-recipe-3189.test.tsx
//
// The SDK copy is live in the application: the SDK's AccessCombobox renders
// it, and the application re-exports that component. Both tooltips are the
// stock shadcn file now (cinatra#5902). The retro stylesheet draws the recipe
// of the drawing for the slot and its stock classes, and
// tooltip-drawing-conformance.test.tsx holds those rules. So this file holds
// one fact: the SDK tooltip renders the slot and the classes of the host
// tooltip, and the same rules draw it.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import {
  Tooltip as HostTooltip,
  TooltipContent as HostTooltipContent,
  TooltipProvider as HostTooltipProvider,
  TooltipTrigger as HostTooltipTrigger,
} from "@/components/ui/tooltip";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../../../../packages/sdk-ui/src/ui/tooltip";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false;
if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => {};
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};

afterEach(cleanup);

function renderTooltip(className?: string): HTMLElement {
  render(
    <TooltipProvider>
      <Tooltip open>
        <TooltipTrigger>Share</TooltipTrigger>
        <TooltipContent className={className}>Only members of this workspace</TooltipContent>
      </Tooltip>
    </TooltipProvider>,
  );
  return document.querySelector('[data-slot="tooltip-content"]') as HTMLElement;
}

function renderHostTooltip(): HTMLElement {
  render(
    <HostTooltipProvider>
      <HostTooltip open>
        <HostTooltipTrigger>Share</HostTooltipTrigger>
        <HostTooltipContent>Only members of this workspace</HostTooltipContent>
      </HostTooltip>
    </HostTooltipProvider>,
  );
  return document.querySelector('[data-slot="tooltip-content"]') as HTMLElement;
}

describe("the SDK tooltip is the tooltip of the host", () => {
  it("renders the slot and the classes of the host tooltip", () => {
    const host = renderHostTooltip().className;
    cleanup();
    const sdk = renderTooltip();
    expect(sdk.getAttribute("data-slot")).toBe("tooltip-content");
    expect(sdk.className).toBe(host);
  });

  it("adds no shadow to the arrow", () => {
    const arrow = renderTooltip().querySelector("svg");
    expect((arrow?.getAttribute("class") ?? "").split(/\s+/).filter((token) => /(^|:)shadow(-|$)/.test(token))).toEqual([]);
  });

  it("keeps the ink ground, the cream type and the 12px step", () => {
    const classes = renderTooltip().className.split(/\s+/);
    expect(classes).toEqual(expect.arrayContaining(["bg-foreground", "text-background", "text-xs"]));
  });

  it("lets a caller's own corner win", () => {
    const classes = renderTooltip("rounded-sm").className.split(/\s+/);
    expect(classes).toContain("rounded-sm");
    expect(classes).not.toContain("rounded-xl");
  });
});
