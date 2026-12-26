// @vitest-environment jsdom
/**
 * A read-only dashboard outside the dashboards shell (an artifact page, the
 * review island) is drawn as a view in the application's palette
 * (cinatra#3092, specs/app-artifact-review.html XI.5).
 *
 * The composition is the real one, over the installed drizzle-cube, and every
 * portlet and chart is drawn through it; only the network and the layout boxes
 * jsdom lacks are supplied.
 * Which declaration a rendered element gets is read from the stylesheets by
 * `Element.matches`.
 *
 * The view is drawn in two places, and every assertion runs for both: ALONE, on
 * an artifact page, with the shared stylesheet only; and on a DASHBOARDS PAGE,
 * inside the shell, with the home's stylesheet loaded after it and the home's bar
 * chart registered.
 */
import "./jsdom-shims";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { chartPluginRegistry } from "drizzle-cube/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ReadOnlyComposedDashboard, ReadOnlySinglePortlet } from "@cinatra-ai/sdk-dashboard/components";
import { registerBarChartLegendClearance } from "../bar-chart-legend-clearance-plugin";

const SDK_COMPONENTS = join(__dirname, "..", "..", "..", "..", "sdk-dashboard", "src", "components");

type Rule = { selector: string; declarations: Record<string, string> };

/** The rules of a stylesheet; one that is not there has none. */
function rulesOf(file: string): Rule[] {
  if (!existsSync(file)) return [];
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
  // Load without a visibility reading, which jsdom does not give.
  eagerLoad: true,
  layoutMode: "grid",
  grid: { cols: 12, rowHeight: 50, minW: 3, minH: 4 },
} as never;

const viewOf = (keys: object) => (
  <ReadOnlyComposedDashboard
    config={{ ...(CONFIG as object), ...keys } as never}
    dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }}
  />
);
const dashboard = viewOf({});

/** Every way the library lays a dashboard out: name, window width, layout mode. */
const LAYOUTS = [
  ["the grid layout", 1440, "grid"],
  ["the rows layout", 1440, "rows"],
  ["the stacked layout", 360, "grid"],
] as const;

/** The card of the one portlet: the inner of the elements that carry its id. */
function cardOf(container: HTMLElement): Element {
  return [...container.querySelectorAll("[data-portlet-id]")].at(-1)!;
}

/** Corner, shadow and ring of the Card primitive, read from its classes. */
function cardFrame(mode: string): string[] {
  const root = join(__dirname, "..", "..", "..", "..", "..");
  const card = readFileSync(join(root, "src", "components", "ui", "card.tsx"), "utf8").match(/"group\/card [^"]*"/)![0];
  const percent = card.match(mode === "dark" ? / dark:ring-foreground\/(\d+)/ : / ring-foreground\/(\d+)/)![1];
  return [
    card.match(/ rounded-\[([^\]]+)\]/)![1].replace("--radius-4xl)", "--radius-4xl, 24px)").replace("),", "), "),
    `var(--${card.match(/ (shadow-\w+)/)![1]})`,
    `color-mix(in oklab, var(--foreground) ${percent}%, transparent)`,
  ];
}

/** Holds the button against the classes of the application's default Button. */
function expectDefaultButton(button: Element) {
  const source = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "src", "components", "ui", "button.tsx"), "utf8");
  for (const classes of [
    "inline-flex shrink-0 items-center justify-center rounded-2xl border border-transparent bg-clip-padding text-sm font-medium",
    "focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30",
    "bg-primary text-primary-foreground hover:bg-primary/80",
    "h-8 gap-1.5 px-3 ",
  ]) {
    expect(source, "the Button changed: change the rule of the read-only view with it").toContain(classes);
  }
  const state = (pseudo: string) =>
    place.rules
      .filter((rule) => rule.selector.endsWith(pseudo) && button.matches(rule.selector.slice(0, -pseudo.length)))
      .map((rule) => rule.declarations);
  expect(declared(button, "background-color")).toBe("var(--primary) !important");
  expect(declared(button, "color")).toBe("var(--primary-foreground)");
  expect(declared(button, "border-radius")).toBe("var(--radius-2xl)");
  expect(declared(button, "height")).toBe("2rem");
  expect(declared(button, "padding")).toBe("0 0.75rem");
  expect(declared(button, "font-size")).toBe("0.875rem");
  expect(state(":hover")).toEqual([
    { "background-color": "color-mix(in oklab, var(--primary) 80%, transparent) !important", opacity: "1" },
  ]);
  expect(state(":focus-visible")).toEqual([
    {
      "border-color": "var(--ring)",
      outline: "none",
      "box-shadow": "0 0 0 3px color-mix(in oklab, var(--ring) 30%, transparent)",
    },
  ]);
}

/** The elements of the view that are given a frame. */
function framed(container: HTMLElement): Element[] {
  const parts = ["box-shadow", "outline", "border-width", "border-radius"];
  return [...container.querySelectorAll("[data-cinatra-read-only-composition] *")].filter((element) =>
    parts.some((part) => allDeclared(element, part).length > 0),
  );
}

/** The dashboard with one portlet, changed by `portlet`, and answered by `answer`. */
async function drawPortlet(portlet: object, answer: () => Promise<Response>, dashboardProps: object = {}, keys: object = {}) {
  vi.stubGlobal("fetch", vi.fn(answer));
  const [first] = (CONFIG as { portlets: object[] }).portlets;
  const config = { ...(CONFIG as object), ...keys, portlets: [{ ...first, ...portlet }] } as never;
  return draw(
    <ReadOnlyComposedDashboard
      {...dashboardProps}
      config={config}
      dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }}
    />,
  ).container;
}

const rows = (data: object[]) => async () =>
  new Response(
    JSON.stringify({ data, annotation: { measures: {}, dimensions: {}, timeDimensions: {}, segments: {} } }),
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
  document.documentElement.removeAttribute("data-mode");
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
  beforeAll(async () => {
    if (!current.inShell) return;
    registerBarChartLegendClearance();
    await waitFor(() => expect(chartPluginRegistry.isCustom("bar")).toBe(true));
  });

  beforeEach(() => {
    place = current;
  });

  describe("a portlet has the frame of a card", () => {
    it.each(LAYOUTS)("%s draws the card's corner, ring and shadow, once, and no border", async (_name, width, layoutMode) => {
      setWindowWidth(width);
      const { container } = draw(viewOf({ layoutMode }));
      await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
      const card = cardOf(container);
      expect(framed(container)).toEqual([card]);
      expect(declared(card, "border-width")).toBe("0 !important");
      expect(declared(card, "border-radius")).toBe("min(var(--radius-4xl, 24px), 24px) !important");
      expect(declared(card, "box-shadow")).toBe("var(--cinatra-portlet-shadow) !important");
      // Inside the edge: the grid's container clips what is drawn outside it.
      expect(declared(card, "outline")).toBe("1px solid var(--cinatra-portlet-ring)");
      expect(declared(card, "outline-offset")).toBe("-1px");
    });

    it.each(["light", "dark"])("has the corner, shadow and ring of the Card primitive, %s", (mode) => {
      document.documentElement.setAttribute("data-mode", mode);
      const { container } = draw(dashboard);
      const view = container.querySelector("[data-cinatra-read-only-composition]")!;
      const portlet = document.createElement("div");
      portlet.className = "bg-dc-surface";
      portlet.setAttribute("data-portlet-id", "frame");
      view.append(portlet);
      expect([
        declared(portlet, "border-radius")?.replace(" !important", ""),
        view.className.match(/\[--cinatra-portlet-shadow:([^\]]+)\]/)?.[1],
        // The dark rule adds an ancestor to the same selector, so the last that matches wins.
        allDeclared(view, "--cinatra-portlet-ring").at(-1),
      ]).toEqual(cardFrame(mode));
    });

    it("a single portlet has the same frame", async () => {
      const { container } = draw(
        <ReadOnlySinglePortlet
          portletId="runs-by-agent"
          config={CONFIG}
          dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }}
        />,
      );
      await waitFor(() => expect(container.querySelector("[data-portlet-id]")).not.toBeNull());
      expect(framed(container)).toEqual([cardOf(container)]);
      const single = container.querySelector("[data-cinatra-read-only-composition]")!.className;
      cleanup();
      const whole = draw(dashboard).container.querySelector("[data-cinatra-read-only-composition]")!.className;
      expect(single).toBe(whole);
    });

    const NOTE = { chartType: "markdown", chartConfig: {}, displayConfig: { content: "A note", transparentBackground: true } };

    it.each(LAYOUTS)("%s: a transparent text portlet, which the library draws with no frame, gets none", async (_name, width, layoutMode) => {
      setWindowWidth(width);
      const container = await drawPortlet(NOTE, rows([]), {}, { layoutMode });
      await waitFor(() => expect(container.textContent).toContain("A note"));
      expect(framed(container)).toEqual([]);
    });

    it("the server's markup, whose inline styles are spelt another way, gets the same frames", () => {
      const [first] = (CONFIG as { portlets: object[] }).portlets;
      const portlets = [first, { ...first, ...NOTE, id: "note", y: 8 }];
      const host = document.createElement("div");
      host.innerHTML = renderToString(viewOf({ portlets }));
      document.body.appendChild(host);
      expect(host.querySelectorAll("[data-portlet-id]").length).toBe(2);
      expect(framed(host).map((element) => element.getAttribute("data-portlet-id"))).toEqual(["runs-by-agent"]);
    });
  });

  describe("a portlet has no control", () => {
    it.each([
      ["the grid layout", 1440, "grid", ".react-grid-item .portlet-drag-handle"],
      ["the rows layout", 1440, "rows", ".dc-row-layout .portlet-drag-handle"],
      ["the stacked layout", 360, "grid", ".mobile-stacked-layout"],
    ])("%s displays none of the header's buttons", async (_name, width, layoutMode, layout) => {
      setWindowWidth(width);
      const { container } = draw(viewOf({ layoutMode }));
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
    /** The first box around `element` that cuts or scrolls what outgrows it. */
    function clippingBox(element: Element): Element | null {
      let box = element.parentElement;
      while (box && !["hidden", "auto"].includes(declared(box, "overflow") ?? "")) box = box.parentElement;
      return box;
    }

    async function openDetails(answer: () => Promise<Response>, chartType: string, width: number, layoutMode: string) {
      setWindowWidth(width);
      vi.spyOn(console, "error").mockImplementation(() => {});
      // A short portlet: the debug details do not fit in it.
      const container = await drawPortlet({ chartType, h: 4 }, answer, {}, { layoutMode });
      await waitFor(() => expect(container.querySelector("details")).not.toBeNull(), { timeout: 20_000 });
      const details = [...container.querySelectorAll("details")];
      for (const one of details) one.open = true;
      return { container, last: details.at(-1)!.querySelector("pre")! };
    }

    function expectReachable(container: HTMLElement, last: Element) {
      const box = clippingBox(last)!;
      const portlet = cardOf(container);
      expect(declared(portlet, "overflow"), "the portlet clips at its corners").toBe("hidden");
      expect(box, "a box inside the portlet scrolls, before the portlet clips").not.toBe(portlet);
      expect(declared(box, "overflow")).toBe("auto");
      expect(declared(box, "max-height")).toBe("100%");
      return box;
    }

    it.each(LAYOUTS)("%s: the debug details of a failed query scroll inside the portlet", async (_name, width, layoutMode) => {
      const refused = async () => new Response(JSON.stringify({ error: "This data is not available." }), { status: 400 });
      const { container, last } = await openDetails(refused, "bar", width, layoutMode);
      expect(container.textContent).toContain("This data is not available.");
      const card = expectReachable(container, last);
      expect(card.textContent).toContain("This data is not available.");
      expect(declared(card, "border-radius")).toBe("var(--radius-2xl)");
      const buttons = [...card.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(["Retry"]);
      expectDefaultButton(buttons[0]);
      expect(homeRulesReaching(container)).toEqual([]);
    }, 30_000);

    it.each(LAYOUTS)("%s: so do those of a chart that failed to draw, from their first line on", async (_name, width, layoutMode) => {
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
      const answer = rows([{ "agent_runs.agent_name": "a", "agent_runs.count": 1 }]);
      const { container, last } = await openDetails(answer, "cannot-draw", width, layoutMode);
      expect(container.textContent).toContain("This chart cannot be drawn.");
      const card = expectReachable(container, last);
      expect(declared(card, "justify-content")).toBe("safe center");
      expect(declared(card, "border-radius")).toBe("var(--radius-2xl)");
      const buttons = [...card.querySelectorAll("button")];
      expect(buttons.map((button) => button.textContent)).toEqual(["Try Again"]);
      expectDefaultButton(buttons[0]);
      const blocks = [...card.querySelectorAll("pre")].filter((block) => block.style.backgroundColor);
      expect(blocks.length).toBeGreaterThan(0);
      expect(new Set(blocks.map((block) => declared(block, "background-color")))).toEqual(new Set(["var(--muted) !important"]));
      expect(homeRulesReaching(container)).toEqual([]);
    }, 30_000);
  });

  it("a portlet that waits to be loaded shows the Skeleton", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const container = await drawPortlet({}, () => new Promise(() => {}), {}, { eagerLoad: false });
    const placeholder = container.querySelector(".dc\\:animate-pulse");
    expect(placeholder).not.toBeNull();
    expect(declared(placeholder!, "background-color")).toBe("var(--muted)");
    expect(declared(placeholder!, "border-radius")).toBe("var(--radius-2xl)");
  });

  describe("a bar chart", () => {
    const BOX = { width: 640, height: 360 };
    const MEASURES = ["r.one", "r.two", "r.three", "r.four", "r.five"];
    const ROWS = [
      { "r.name": "a", "r.one": 5, "r.two": 4, "r.three": 3, "r.four": 2, "r.five": 1 },
      { "r.name": "b", "r.one": 1, "r.two": 2, "r.three": 3, "r.four": 4, "r.five": 5 },
    ];

    async function drawBars(measures: string[], dashboardProps: object = {}): Promise<HTMLElement> {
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
      const container = await drawPortlet(
        {
          query: JSON.stringify({ measures, dimensions: ["r.name"] }),
          chartConfig: { xAxis: ["r.name"], yAxis: measures },
        },
        rows(ROWS),
        dashboardProps,
      );
      // The bars grow from the axis: recharts draws no path at height 0.
      await waitFor(
        () =>
          expect(container.querySelectorAll(".recharts-bar-rectangle path").length).toBe(ROWS.length * measures.length),
        { timeout: 15_000 },
      );
      return container;
    }

    /** What each series is painted with; no loaded stylesheet may repaint a bar. */
    function seriesColours(container: HTMLElement): string[] {
      const bars = [...container.querySelectorAll(".recharts-bar-rectangle path")];
      expect(bars.flatMap((bar) => allDeclared(bar, "fill"))).toEqual([]);
      return [...new Set(bars.map((bar) => bar.getAttribute("fill")!))];
    }

    it.each(["light", "dark"])("in %s mode: five series keep the library's own five colours", async (mode) => {
      document.documentElement.setAttribute("data-mode", mode);
      expect(seriesColours(await drawBars(MEASURES))).toEqual(["#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6"]);
    });

    it.each(["light", "dark"])("in %s mode: a dashboard's own palette reaches the series", async (mode) => {
      document.documentElement.setAttribute("data-mode", mode);
      const own = { name: "own", label: "Own", colors: ["#010101", "#020202"], gradient: ["#030303", "#040404"] };
      expect(seriesColours(await drawBars(MEASURES.slice(0, 2), { colorPalette: own }))).toEqual(own.colors);
    });

    it("paints axis text, axis lines and grid lines from tokens", async () => {
      const container = await drawBars(["r.one"]);
      const each = (selector: string, property: string, value: string) => {
        const found = [...container.querySelectorAll(selector)];
        expect(found.length, selector).toBeGreaterThan(0);
        expect(new Set(found.map((el) => declared(el, property))), `${selector} ${property}`).toEqual(new Set([value]));
      };
      each(".recharts-xAxis-tick-labels text", "fill", "var(--dc-text-muted)");
      each(".recharts-yAxis-tick-labels text", "fill", "var(--dc-text-muted)");
      each(".recharts-label", "fill", "var(--dc-text-muted)");
      each(".recharts-cartesian-axis-line", "stroke", "var(--dc-border)");
      each(".recharts-cartesian-axis-tick-line", "stroke", "var(--dc-border)");
      each(".recharts-cartesian-grid line", "stroke", "var(--dc-border)");
      expect(homeRulesReaching(container)).toEqual([]);
    });

    it("repaints the white tooltip the library draws over a bar", async () => {
      const container = await drawBars(["r.one"]);
      fireEvent.mouseMove(container.querySelector(".recharts-wrapper")!, { clientX: 200, clientY: 100 });
      await waitFor(() => expect(container.querySelector(".recharts-default-tooltip")).not.toBeNull());
      const tooltip = container.querySelector<HTMLElement>(".recharts-default-tooltip")!;
      expect(tooltip.style.backgroundColor, "the library still paints it white, inline").toBe("white");
      expect(declared(tooltip, "background-color")).toBe("var(--popover) !important");
      expect(declared(tooltip, "border-color")).toBe("var(--border) !important");
      expect(declared(tooltip, "color")).toBe("var(--popover-foreground) !important");
      expect(tooltip.style.boxShadow, "the library still gives it a shadow, inline").not.toBe("");
      expect(declared(tooltip, "box-shadow")).toBe("none !important");
    });
  });

  describe("the value of a KPI card", () => {
    async function drawKpi(chartType: string, chartConfig: object, data: object[]): Promise<HTMLElement> {
      const container = await drawPortlet({ chartType, chartConfig }, rows(data));
      await waitFor(() => expect(container.querySelector(".dc\\:font-bold")).not.toBeNull(), { timeout: 15_000 });
      return container;
    }

    it.each(["kpiNumber", "kpiText"])("%s: is drawn in the text colour", async (chartType) => {
      const container = await drawKpi(chartType, { yAxis: ["r.one"] }, [{ "r.one": 42 }]);
      const value = [...container.querySelectorAll<HTMLElement>(".dc\\:font-bold")].find((el) => /42/.test(el.textContent ?? ""));
      expect(value, "the value is drawn").toBeDefined();
      expect(value!.style.color, "the library paints it itself, inline").not.toBe("");
      expect(declared(value!, "color")).toBe("var(--dc-text) !important");
    });

    it("the change of a delta card keeps its own colour", async () => {
      const container = await drawKpi("kpiDelta", { yAxis: ["r.one"], xAxis: ["r.day"] }, [
        { "r.day": "2026-01-01", "r.one": 40 },
        { "r.day": "2026-01-02", "r.one": 50 },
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
  it.each([...LAYOUTS, ["the scaled grid", 900, "grid"] as const])("has no rule that reaches a read-only dashboard: %s", async (_name, width, layoutMode) => {
    place = DASHBOARDS_PAGE;
    setWindowWidth(width);
    const { container } = draw(viewOf({ layoutMode }));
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
