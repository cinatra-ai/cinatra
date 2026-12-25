// @vitest-environment jsdom
/**
 * A read-only dashboard outside the dashboards shell (an artifact page, the
 * review island) is drawn as a view in the application's palette
 * (cinatra#3092, specs/app-artifact-review.html XI.5).
 *
 * The composition and the bar chart are the real ones, over the installed
 * drizzle-cube; only the network and the layout boxes jsdom lacks are supplied.
 * Which declaration a rendered element gets is read from the stylesheet the
 * composition imports, by `Element.matches`.
 */
import "./jsdom-shims";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CubeProvider, chartPluginRegistry } from "drizzle-cube/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadOnlyComposedDashboard } from "@cinatra-ai/sdk-dashboard/components";
import { BarChartWithLegendClearance } from "../../../../sdk-dashboard/src/components/bar-chart-legend-clearance";

const SDK_COMPONENTS = join(__dirname, "..", "..", "..", "..", "sdk-dashboard", "src", "components");
const TOKENS_CSS = readFileSync(join(SDK_COMPONENTS, "dashboard-tokens.css"), "utf8");

const RULES = [...TOKENS_CSS.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, selector, body]) => ({
    selector: selector.trim(),
    declarations: Object.fromEntries(
      body
        .split(";")
        .map((line) => line.split(/:([\s\S]*)/).slice(0, 2).map((part) => part.trim()))
        .filter(([name]) => name),
    ) as Record<string, string>,
  }),
);

/** The last value the stylesheet declares for `property` on this element. */
function declared(element: Element, property: string): string | undefined {
  return RULES.filter((rule) => property in rule.declarations && element.matches(rule.selector)).at(-1)
    ?.declarations[property];
}

const CONFIG = {
  portlets: [
    {
      id: "runs-by-agent",
      title: "Runs by agent",
      x: 0,
      y: 0,
      w: 6,
      h: 8,
      chartType: "bar",
      query: JSON.stringify({ measures: ["agent_runs.count"], dimensions: ["agent_runs.agent_name"] }),
      chartConfig: { xAxis: ["agent_runs.agent_name"], yAxis: ["agent_runs.count"] },
    },
  ],
  layoutMode: "grid",
  grid: { cols: 12, rowHeight: 50, minW: 3, minH: 4 },
} as never;

const dashboard = (
  <ReadOnlyComposedDashboard config={CONFIG} dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }} />
);

function setWindowWidth(width: number) {
  (window as unknown as { innerWidth: number }).innerWidth = width;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
});

afterEach(() => {
  cleanup();
  setWindowWidth(1440);
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("the composition carries the application's tokens", () => {
  it("imports them after the library's stylesheet, so they win a tie", () => {
    const source = readFileSync(join(SDK_COMPONENTS, "read-only-composition.tsx"), "utf8");
    const library = source.indexOf('\nimport "drizzle-cube/client/styles.css";');
    const tokens = source.indexOf('\nimport "./dashboard-tokens.css";');
    expect(library).toBeGreaterThan(-1);
    expect(tokens).toBeGreaterThan(library);
  });
});

describe("a portlet of a read-only dashboard has no control", () => {
  it.each([
    ["the grid layout", 1440, ".portlet-drag-handle"],
    ["the stacked layout", 360, ".mobile-stacked-layout"],
  ])("%s displays none of the header's buttons", async (_name, width, layout) => {
    setWindowWidth(width);
    const { container } = render(dashboard);
    await waitFor(() => expect(container.querySelector(layout)).not.toBeNull());
    expect(container.textContent).toContain("Runs by agent");
    const buttons = [...container.querySelectorAll("button")];
    expect(buttons.length, "the library still draws its refresh button").toBeGreaterThan(0);
    expect(buttons.map((button) => declared(button, "display"))).toEqual(buttons.map(() => "none"));
  });

  it("leaves the buttons of an editable dashboard's shell alone", () => {
    document.body.innerHTML =
      '<div data-cinatra-dashboard-shell="true"><div class="portlet-drag-handle"><button></button></div></div>';
    expect(declared(document.querySelector("button")!, "display")).toBeUndefined();
  });
});

describe("the server and the first client render agree", () => {
  it("hydrates without a mismatch on a window that is not 1200 wide", async () => {
    const realWindow = globalThis.window;
    vi.stubGlobal("window", undefined);
    let html: string;
    try {
      html = renderToString(dashboard);
    } finally {
      vi.stubGlobal("window", realWindow);
    }
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.appendChild(host);
    setWindowWidth(1440);

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recovered: unknown[] = [];
    const root = await act(async () => hydrateRoot(host, dashboard, { onRecoverableError: (e) => recovered.push(e) }));
    const mismatches = errors.mock.calls.filter((call) => /hydrat/i.test(String(call[0])));
    errors.mockRestore();
    expect(recovered).toEqual([]);
    expect(mismatches.map((call) => String(call[0]).slice(0, 120))).toEqual([]);
    await waitFor(() => expect(host.querySelector("[data-portlet-id]")).not.toBeNull());
    await act(async () => root.unmount());
  });
});

describe("the bar chart of a read-only dashboard", () => {
  it("is the one that keeps its legend clear of the axis labels, before any portlet draws", async () => {
    chartPluginRegistry.unregister("bar");
    vi.resetModules();
    const fresh = await import("@cinatra-ai/sdk-dashboard/components");
    const client = await import("drizzle-cube/client");
    const Fresh = fresh.ReadOnlyComposedDashboard;
    const { container } = render(
      <Fresh config={CONFIG} dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }} />,
    );
    await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
    expect(client.chartPluginRegistry.isCustom("bar")).toBe(true);
  });

  const BOX = { width: 640, height: 360 };

  async function mountChart(chartConfig: { xAxis: string[]; yAxis: string[] }, rows: object[]): Promise<HTMLElement> {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          this.callback([{ contentRect: BOX } as ResizeObserverEntry], this as unknown as ResizeObserver);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    const Chart = BarChartWithLegendClearance as unknown as React.ComponentType<Record<string, unknown>>;
    const { container } = render(
      <div data-cinatra-read-only-composition="dashboard">
        <QueryClientProvider client={new QueryClient()}>
          <CubeProvider apiOptions={{ apiUrl: "/api/dashboards/cubejs-api/v1" }} features={{ enableAI: false }}>
            <Chart data={rows} chartConfig={chartConfig} displayConfig={{}} height={BOX.height} />
          </CubeProvider>
        </QueryClientProvider>
      </div>,
    );
    // The bars grow from the axis: recharts draws no path at height 0.
    await waitFor(
      () => expect(container.querySelectorAll(".recharts-bar-rectangle path").length).toBe(
          rows.length * chartConfig.yAxis.length,
        ),
      { timeout: 15_000 },
    );
    return container;
  }

  const ROWS = [
    { name: "marked-review-gate", runs: 5, failed: 1 },
    { name: "run-writes-dashboard", runs: 3, failed: 2 },
  ];
  const fills = (container: HTMLElement) => [
    ...new Set([...container.querySelectorAll(".recharts-bar-rectangle path")].map((bar) => bar.getAttribute("fill"))),
  ];

  it("draws one series in one colour, the primary one", async () => {
    expect(fills(await mountChart({ xAxis: ["name"], yAxis: ["runs"] }, ROWS))).toEqual(["var(--primary)"]);
  });

  it("draws a second series in the next series token", async () => {
    expect(fills(await mountChart({ xAxis: ["name"], yAxis: ["runs", "failed"] }, ROWS))).toEqual([
      "var(--primary)",
      "var(--chart-2)",
    ]);
  });

  it("paints axis text, axis lines and grid lines from tokens, in the mono face and without dashes", async () => {
    const container = await mountChart({ xAxis: ["name"], yAxis: ["runs"] }, ROWS);
    const each = (selector: string, property: string, value: string) => {
      const found = [...container.querySelectorAll(selector)];
      expect(found.length, selector).toBeGreaterThan(0);
      expect(new Set(found.map((el) => declared(el, property))), `${selector} ${property}`).toEqual(new Set([value]));
    };
    for (const axis of [".recharts-xAxis-tick-labels text", ".recharts-yAxis-tick-labels text"]) {
      each(axis, "fill", "var(--dc-text-muted)");
      each(axis, "font-family", "var(--font-mono)");
    }
    each(".recharts-label", "fill", "var(--dc-text-muted)");
    each(".recharts-cartesian-axis-line", "stroke", "var(--dc-border)");
    each(".recharts-cartesian-axis-tick-line", "stroke", "var(--dc-border)");
    each(".recharts-cartesian-grid line", "stroke", "var(--dc-border)");
    each(".recharts-cartesian-grid line", "stroke-dasharray", "none");
  });

  it("repaints the two inline literals of the library: the white tooltip and the near-black KPI value", () => {
    document.body.innerHTML =
      '<div data-cinatra-read-only-composition="dashboard"><div class="recharts-default-tooltip"></div>' +
      '<div class="dc:font-bold dc:leading-none" id="n" style="font-size: 48px; color: rgb(31, 41, 55);"></div>' +
      '<div class="dc:font-bold dc:leading-tight" id="t" style="color: rgb(31, 41, 55);"></div>' +
      '<div class="dc:font-bold dc:leading-none" id="p" style="color: rgb(59, 130, 246);"></div></div>';
    expect(declared(document.querySelector(".recharts-default-tooltip")!, "background-color")).toBe(
      "var(--popover) !important",
    );
    expect(declared(document.querySelector("#n")!, "color")).toBe("var(--dc-text) !important");
    expect(declared(document.querySelector("#t")!, "color")).toBe("var(--dc-text) !important");
    expect(declared(document.querySelector("#p")!, "color")).toBeUndefined();
  });
});
