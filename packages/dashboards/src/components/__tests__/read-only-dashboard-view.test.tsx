// @vitest-environment jsdom
/**
 * A read-only dashboard outside the dashboards shell (an artifact page, the
 * review island) is drawn as a view in the application's palette
 * (cinatra#3092, specs/app-artifact-review.html XI.5).
 *
 * The composition and the bar chart are the real ones, over the installed
 * drizzle-cube; only the network and the layout boxes jsdom lacks are supplied.
 * Which declaration a rendered element gets is read from the stylesheets by
 * `Element.matches`.
 *
 * The view is drawn in two places, and every assertion runs for both: ALONE, on
 * an artifact page, with the shared stylesheet only; and on a DASHBOARDS PAGE,
 * inside the shell, with the home's stylesheet loaded after it.
 */
import "./jsdom-shims";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CubeProvider, chartPluginRegistry } from "drizzle-cube/client";
import { LazyChart, type LazyChartProps } from "drizzle-cube/client/charts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadOnlyComposedDashboard } from "@cinatra-ai/sdk-dashboard/components";
import { BarChartWithLegendClearance } from "../../../../sdk-dashboard/src/components/bar-chart-legend-clearance";

const SDK_COMPONENTS = join(__dirname, "..", "..", "..", "..", "sdk-dashboard", "src", "components");

type Rule = { selector: string; declarations: Record<string, string> };

function rulesOf(file: string): Rule[] {
  const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
    selector: selector.trim(),
    declarations: Object.fromEntries(
      body
        .split(";")
        .map((line) => line.split(/:([\s\S]*)/).slice(0, 2).map((part) => part.trim()))
        .filter(([name]) => name),
    ),
  }));
}

const TOKEN_RULES = rulesOf(join(SDK_COMPONENTS, "dashboard-tokens.css"));
const HOME_RULES = rulesOf(join(__dirname, "..", "dashboard-theme.css"));

type Place = { rules: Rule[]; inShell: boolean };
const ALONE: Place = { rules: TOKEN_RULES, inShell: false };
/** Both of ours, in the order the dashboards shell loads them. */
const DASHBOARDS_PAGE: Place = { rules: [...TOKEN_RULES, ...HOME_RULES], inShell: true };

let place = ALONE;

/** Draws `ui` where the current place has it. */
function draw(ui: React.ReactElement) {
  return render(place.inShell ? <div data-cinatra-dashboard-shell="true">{ui}</div> : ui);
}

/** Every value the loaded stylesheets declare for `property` on this element. */
function allDeclared(element: Element, property: string): string[] {
  return place.rules
    .filter((rule) => property in rule.declarations && element.matches(rule.selector))
    .map((rule) => rule.declarations[property]);
}

/** The one value the loaded stylesheets agree on; more than one is a contest, and fails. */
function declared(element: Element, property: string): string | undefined {
  const values = [...new Set(allDeclared(element, property))];
  expect(values.length, `${property} is contested: ${values.join(" | ")}`).toBeLessThanOrEqual(1);
  return values[0];
}

/** The home's rules that match the view or anything in it. None may: what the view
 *  needs cannot live there then, and nothing there can change the view. */
function homeRulesReaching(container: HTMLElement): string[] {
  const view = container.querySelector("[data-cinatra-read-only-composition]")!;
  const elements = [view, ...view.querySelectorAll("*")];
  return HOME_RULES.map((rule) => rule.selector).filter((selector) => elements.some((el) => el.matches(selector)));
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
  place = ALONE;
  setWindowWidth(1440);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("the stylesheets each place loads", () => {
  const styles = (file: string) =>
    [...readFileSync(file, "utf8").matchAll(/^import "([^"]+\.css)";/gm)].map(([, name]) => name);

  it("the composition brings the library's, then the shared one, which wins a tie", () => {
    expect(styles(join(SDK_COMPONENTS, "read-only-composition.tsx"))).toEqual([
      "drizzle-cube/client/styles.css",
      "./dashboard-tokens.css",
    ]);
  });

  it("the dashboards shell brings the same two, then its own", () => {
    expect(styles(join(__dirname, "..", "dashboards-client-shell.tsx"))).toEqual([
      "drizzle-cube/client/styles.css",
      "@cinatra-ai/sdk-dashboard/components/dashboard-tokens.css",
      "./dashboard-theme.css",
    ]);
  });
});

describe.each([
  ["alone, with the shared stylesheet only", ALONE],
  ["on a dashboards page, with the home's stylesheet too", DASHBOARDS_PAGE],
])("a read-only dashboard %s", (_place, current) => {
  beforeEach(() => {
    place = current;
  });

  describe("a portlet has the frame of a card", () => {
    it.each([
      ["the grid layout", 1440],
      ["the stacked layout", 360],
    ])("%s draws the card's corner, ring and shadow, and no border", async (_name, width) => {
      setWindowWidth(width);
      const { container } = draw(dashboard);
      await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
      const portlet = container.querySelector("[data-portlet-id]")!;
      expect(declared(portlet, "border-width")).toBe("0 !important");
      expect(declared(portlet, "border-radius")).toBe("min(var(--radius-4xl, 24px), 24px) !important");
      expect(declared(portlet, "box-shadow")).toMatch(/^var\(--shadow-sm/);
      // Inside the edge: the grid's container clips what is drawn outside it.
      expect(declared(portlet, "outline")).toBe("1px solid var(--cinatra-portlet-ring)");
      expect(declared(portlet, "outline-offset")).toBe("-1px");
      const composition = container.querySelector("[data-cinatra-read-only-composition]")!;
      expect(declared(composition, "--cinatra-portlet-ring")).toContain("var(--foreground) 5%");
      container.setAttribute("data-mode", "dark");
      // The dark rule adds an ancestor to the same selector, so it wins over the light one.
      expect(allDeclared(composition, "--cinatra-portlet-ring")).toEqual([
        expect.stringContaining("var(--foreground) 5%"),
        expect.stringContaining("var(--foreground) 10%"),
      ]);
    });

    it("gives a transparent portlet no frame", () => {
      document.body.innerHTML =
        '<div data-cinatra-read-only-composition="dashboard"><div data-portlet-id="a" style="box-shadow: none;"></div></div>';
      expect(declared(document.querySelector("[data-portlet-id]")!, "box-shadow")).toBeUndefined();
    });
  });

  describe("a portlet has no control", () => {
    it.each([
      ["the grid layout", 1440, ".portlet-drag-handle"],
      ["the stacked layout", 360, ".mobile-stacked-layout"],
    ])("%s displays none of the header's buttons", async (_name, width, layout) => {
      setWindowWidth(width);
      const { container } = draw(dashboard);
      await waitFor(() => expect(container.querySelector(layout)).not.toBeNull());
      expect(container.textContent).toContain("Runs by agent");
      const buttons = [...container.querySelectorAll("button")];
      expect(buttons.length, "the library still draws its refresh button").toBeGreaterThan(0);
      expect(buttons.map((button) => declared(button, "display"))).toEqual(buttons.map(() => "none"));
    });

    it("has no grab cursor on its header", async () => {
      const { container } = draw(dashboard);
      await waitFor(() => expect(container.querySelector(".portlet-drag-handle")).not.toBeNull());
      expect(declared(container.querySelector(".portlet-drag-handle")!, "cursor")).toBeUndefined();
    });

  });

  describe("an error of a portlet can be read to its end", () => {
    /** A short portlet: the debug details do not fit in it. */
    const SHORT = {
      ...(CONFIG as { portlets: object[] }),
      portlets: (CONFIG as { portlets: object[] }).portlets.map((portlet) => ({ ...portlet, h: 4 })),
    } as never;

    /** The first box around `element` that cuts or scrolls what outgrows it. */
    function clippingBox(element: Element): Element | null {
      let box = element.parentElement;
      while (box && !["hidden", "auto"].includes(declared(box, "overflow") ?? "")) box = box.parentElement;
      return box;
    }

    async function openDetails(answer: () => Promise<Response>, chartType: string, width: number) {
      setWindowWidth(width);
      vi.stubGlobal("fetch", vi.fn(answer));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const config = {
        ...(SHORT as { portlets: object[] }),
        portlets: (SHORT as { portlets: object[] }).portlets.map((portlet) => ({ ...portlet, chartType })),
      } as never;
      const { container } = draw(
        <ReadOnlyComposedDashboard config={config} dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }} />,
      );
      await waitFor(() => expect(container.querySelector("details")).not.toBeNull(), { timeout: 20_000 });
      const details = [...container.querySelectorAll("details")];
      for (const one of details) one.open = true;
      return { container, last: details.at(-1)!.querySelector("pre")! };
    }

    function expectReachable(container: HTMLElement, last: Element) {
      const box = clippingBox(last)!;
      const portlet = container.querySelector("[data-portlet-id]")!;
      expect(declared(portlet, "overflow"), "the portlet clips at its corners").toBe("hidden");
      expect(box, "a box inside the portlet scrolls, before the portlet clips").not.toBe(portlet);
      expect(declared(box, "overflow")).toBe("auto");
      expect(declared(box, "max-height")).toBe("100%");
      return box;
    }

    it.each([
      ["the grid layout", 1440],
      ["the stacked layout", 360],
    ])("%s: the debug details of a failed query scroll inside the portlet", async (_name, width) => {
      const refused = async () => new Response(JSON.stringify({ error: "This data is not available." }), { status: 400 });
      const { container, last } = await openDetails(refused, "bar", width);
      expect(container.textContent).toContain("This data is not available.");
      const card = expectReachable(container, last);
      expect(card.textContent).toContain("This data is not available.");
      expect(homeRulesReaching(container)).toEqual([]);
    }, 30_000);

    it.each([
      ["the grid layout", 1440],
      ["the stacked layout", 360],
    ])("%s: so do those of a chart that failed to draw, from their first line on", async (_name, width) => {
      chartPluginRegistry.register({
        type: "cannot-draw",
        label: "Cannot draw",
        config: { dropZones: [] },
        lazyComponent: async () => ({
          default: () => {
            throw new Error("This chart cannot be drawn.");
          },
        }),
      } as unknown as Parameters<typeof chartPluginRegistry.register>[0]);
      const rows = async () =>
        new Response(
          JSON.stringify({
            data: [{ "agent_runs.agent_name": "a", "agent_runs.count": 1 }],
            annotation: { measures: {}, dimensions: {}, timeDimensions: {}, segments: {} },
          }),
        );
      const { container, last } = await openDetails(rows, "cannot-draw", width);
      expect(container.textContent).toContain("This chart cannot be drawn.");
      expect(declared(expectReachable(container, last), "justify-content")).toBe("safe center");
      expect(homeRulesReaching(container)).toEqual([]);
    }, 30_000);
  });

  describe("the bar chart", () => {
    it("is the one that keeps its legend clear of the axis labels, before any portlet draws", async () => {
      chartPluginRegistry.unregister("bar");
      vi.resetModules();
      const fresh = await import("@cinatra-ai/sdk-dashboard/components");
      const client = await import("drizzle-cube/client");
      const Fresh = fresh.ReadOnlyComposedDashboard;
      // What is on the page at the moment the chart is registered.
      const portletsAtRegistration: number[] = [];
      const register = client.chartPluginRegistry.register.bind(client.chartPluginRegistry);
      const spy = vi.spyOn(client.chartPluginRegistry, "register").mockImplementation((definition) => {
        if (definition.type === "bar") {
          portletsAtRegistration.push(document.querySelectorAll("[data-portlet-id]").length);
        }
        return register(definition);
      });
      const { container } = draw(
        <Fresh config={CONFIG} dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }} />,
      );
      await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
      expect(client.chartPluginRegistry.isCustom("bar")).toBe(true);
      expect(portletsAtRegistration, "registered once, with no portlet drawn yet").toEqual([0]);
      spy.mockRestore();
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
      const { container } = draw(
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

    it("repaints the white tooltip the library draws over a bar", async () => {
      const container = await mountChart({ xAxis: ["name"], yAxis: ["runs"] }, ROWS);
      fireEvent.mouseMove(container.querySelector(".recharts-wrapper")!, { clientX: 200, clientY: 100 });
      await waitFor(() => expect(container.querySelector(".recharts-default-tooltip")).not.toBeNull());
      const tooltip = container.querySelector<HTMLElement>(".recharts-default-tooltip")!;
      expect(tooltip.style.backgroundColor, "the library still paints it white, inline").toBe("white");
      expect(declared(tooltip, "background-color")).toBe("var(--popover) !important");
      expect(declared(tooltip, "border-color")).toBe("var(--border) !important");
      expect(declared(tooltip, "color")).toBe("var(--popover-foreground) !important");
    });
  });

  describe("the value of a KPI card", () => {
    async function mountKpi(chartType: string, chartConfig: object, rows: object[]): Promise<HTMLElement> {
      const { container } = draw(
        <div data-cinatra-read-only-composition="dashboard">
          <QueryClientProvider client={new QueryClient()}>
            <CubeProvider apiOptions={{ apiUrl: "/api/dashboards/cubejs-api/v1" }} features={{ enableAI: false }}>
              <LazyChart {...({ chartType, data: rows, chartConfig, displayConfig: {}, height: 200 } as unknown as LazyChartProps)} />
            </CubeProvider>
          </QueryClientProvider>
        </div>,
      );
      await waitFor(() => expect(container.querySelector(".dc\\:font-bold")).not.toBeNull(), { timeout: 15_000 });
      return container;
    }

    it.each(["kpiNumber", "kpiText"])("%s: is drawn in the text colour", async (chartType) => {
      const container = await mountKpi(chartType, { yAxis: ["runs"] }, [{ runs: 42 }]);
      const value = [...container.querySelectorAll<HTMLElement>(".dc\\:font-bold")].find((el) => /42/.test(el.textContent ?? ""));
      expect(value, "the value is drawn").toBeDefined();
      expect(value!.style.color, "the library still paints it near-black, inline").toBe("rgb(31, 41, 55)");
      expect(declared(value!, "color")).toBe("var(--dc-text) !important");
    });

    it("the change of a delta card keeps its own colour", async () => {
      const container = await mountKpi("kpiDelta", { yAxis: ["runs"], xAxis: ["day"] }, [
        { day: "2026-01-01", runs: 40 },
        { day: "2026-01-02", runs: 50 },
      ]);
      const change = [...container.querySelectorAll<HTMLElement>(".dc\\:leading-tight")].find((el) => /^\+/.test((el.textContent ?? "").trim()));
      expect(change, "the change is drawn").toBeDefined();
      expect(change!.style.color).not.toBe("");
      expect(declared(change!, "color")).toBeUndefined();
    });
  });
});

describe("the home's stylesheet", () => {
  // The error states ask the same, where they are drawn.
  it.each([
    ["the grid layout", 1440],
    ["the scaled grid", 900],
    ["the stacked layout", 360],
  ])("has no rule that reaches a read-only dashboard: %s", async (_name, width) => {
    place = DASHBOARDS_PAGE;
    setWindowWidth(width);
    const { container } = draw(dashboard);
    await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
    expect(homeRulesReaching(container)).toEqual([]);
  });

  it("leaves the header of an editable dashboard as it is: button shown, header grabbed", () => {
    place = DASHBOARDS_PAGE;
    document.body.innerHTML =
      '<div data-cinatra-dashboard-shell="true"><div class="dashboard-grid-container"><div data-portlet-id="a">' +
      '<div class="portlet-drag-handle"><button></button></div></div></div></div>';
    expect(declared(document.querySelector("button")!, "display")).toBe("inline-flex");
    expect(declared(document.querySelector(".portlet-drag-handle")!, "cursor")).toBe("grab");
    expect(declared(document.querySelector("[data-portlet-id]")!, "border-radius")).toBe(
      "var(--radius-xl, 0.75rem) !important",
    );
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
