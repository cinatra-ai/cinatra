// @vitest-environment jsdom
/**
 * A read-only dashboard outside the dashboards shell (an artifact page, the
 * review island) is drawn as a view in the application's palette
 * (cinatra#3092, specs/app-artifact-review.html XI.5).
 *
 * The composition and the bar chart are the real ones, over the installed
 * drizzle-cube; only the network and the layout boxes jsdom lacks are supplied.
 * Which declaration a rendered element gets is read from the stylesheets by
 * `Element.matches`. BOTH of ours are read, as the dashboards shell loads them:
 * once a dashboards page has been open, the home's file is on the page too.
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

/** Ours, in the order the dashboards shell loads them. */
const TOKEN_RULES = rulesOf(join(SDK_COMPONENTS, "dashboard-tokens.css"));
const HOME_RULES = rulesOf(join(__dirname, "..", "dashboard-theme.css"));

/** Every value the two stylesheets declare for `property` on this element. */
function allDeclared(element: Element, property: string): string[] {
  return [...TOKEN_RULES, ...HOME_RULES]
    .filter((rule) => property in rule.declarations && element.matches(rule.selector))
    .map((rule) => rule.declarations[property]);
}

/** The one value both stylesheets agree on; more than one is a contest, and fails. */
function declared(element: Element, property: string): string | undefined {
  const values = [...new Set(allDeclared(element, property))];
  expect(values.length, `${property} is contested: ${values.join(" | ")}`).toBeLessThanOrEqual(1);
  return values[0];
}

/** `border-radius` and `border-top-left-radius` reach the same edge, and so on. */
function overlaps(a: string, b: string): boolean {
  if (a.startsWith("--") || b.startsWith("--")) return a === b;
  const corner = (name: string) => name.replace(/^border-(top|bottom)-(left|right)-radius$/, "border-radius");
  const [x, y] = [corner(a), corner(b)];
  if (x === "border-radius" || y === "border-radius") return x === y;
  return x === y || x.startsWith(`${y}-`) || y.startsWith(`${x}-`);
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

describe("the dashboards shell loads the same tokens", () => {
  it("after the library's stylesheet", () => {
    const shell = readFileSync(join(__dirname, "..", "dashboards-client-shell.tsx"), "utf8");
    const library = shell.indexOf('import "drizzle-cube/client/styles.css"');
    const tokens = shell.indexOf('import "@cinatra-ai/sdk-dashboard/components/dashboard-tokens.css"');
    expect(library).toBeGreaterThan(-1);
    expect(tokens).toBeGreaterThan(library);
  });
});

describe("a portlet of a read-only dashboard has the frame of a card", () => {
  it.each([
    ["the grid layout", 1440],
    ["the stacked layout", 360],
  ])("%s draws the card's corner, ring and shadow, and no border", async (_name, width) => {
    setWindowWidth(width);
    const { container } = render(dashboard);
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

  it("has no grab cursor on its header", async () => {
    const { container } = render(dashboard);
    await waitFor(() => expect(container.querySelector(".portlet-drag-handle")).not.toBeNull());
    expect(declared(container.querySelector(".portlet-drag-handle")!, "cursor")).toBeUndefined();
  });

  it("leaves the header of an editable dashboard as it is: button shown, header grabbed", () => {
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

describe("the home's stylesheet and the view's do not contest an element", () => {
  // No reading of specificity or order: where the view's own rules set a
  // property, no rule of the home may set it on the same element to another value.
  it.each([
    ["the grid layout", 1440],
    ["the stacked layout", 360],
  ])("%s", async (_name, width) => {
    setWindowWidth(width);
    const { container } = render(dashboard);
    await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
    const viewRules = TOKEN_RULES.filter((rule) => rule.selector.includes("[data-cinatra-read-only-composition]"));
    let compared = 0;
    const contests: string[] = [];
    for (const element of container.querySelectorAll("[data-cinatra-read-only-composition], [data-cinatra-read-only-composition] *")) {
      const home = HOME_RULES.filter((rule) => element.matches(rule.selector));
      for (const view of viewRules.filter((rule) => element.matches(rule.selector))) {
        for (const [name, value] of Object.entries(view.declarations)) {
          compared += 1;
          for (const rule of home) {
            for (const [other, otherValue] of Object.entries(rule.declarations)) {
              if (overlaps(name, other) && !(name === other && value === otherValue)) {
                contests.push(`${view.selector} ${name} / ${rule.selector} ${other}`);
              }
            }
          }
        }
      }
    }
    expect(compared, "the view's rules reach the drawn elements").toBeGreaterThan(5);
    expect(contests).toEqual([]);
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
    // What is on the page at the moment the chart is registered.
    const portletsAtRegistration: number[] = [];
    const register = client.chartPluginRegistry.register.bind(client.chartPluginRegistry);
    const spy = vi.spyOn(client.chartPluginRegistry, "register").mockImplementation((definition) => {
      if (definition.type === "bar") {
        portletsAtRegistration.push(document.querySelectorAll("[data-portlet-id]").length);
      }
      return register(definition);
    });
    const { container } = render(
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

describe("the value of a KPI card of a read-only dashboard", () => {
  async function mountKpi(chartType: string, chartConfig: object, rows: object[]): Promise<HTMLElement> {
    const { container } = render(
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
