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
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { chartPluginRegistry, CubeProvider, DashboardGridSurface, DashboardProvider } from "drizzle-cube/client";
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

/** What one rule of the retro theme declares. */
function retro(selector: string, property: string): string {
  const rules = rulesOf(join(__dirname, "..", "..", "..", "..", "design", "src", "retro.css"));
  const values = rules.filter((rule) => rule.selector === selector).flatMap((rule) => rule.declarations[property] ?? []);
  expect(values.length, `${selector} { ${property} }`).toBe(1);
  return values[0];
}

/** Corner, shadow and ring of the Card primitive, read from its classes and from
 *  the rules by which the retro theme changes them. */
function cardFrame(pack: string, mode: string): string[] {
  const root = join(__dirname, "..", "..", "..", "..", "..");
  const ring = (percent: string) => `color-mix(in oklab, var(--foreground) ${percent}%, transparent)`;
  if (pack === "retro") {
    const card = rulesOf(join(root, "packages", "design", "src", "retro.css")).filter((rule) =>
      /^:?(where\()?\[data-theme="retro"\] \[data-slot="card"\]\)?(\.[^\s]+)?$/.test(rule.selector),
    );
    return ["border-radius", "--tw-shadow", "--tw-ring-color"].map((property) => {
      const values = card.flatMap((rule) => rule.declarations[property] ?? []);
      expect(values.length, `retro's ${property} of a card`).toBe(1);
      return values[0];
    });
  }
  const card = readFileSync(join(root, "src", "components", "ui", "card.tsx"), "utf8").match(/"group\/card [^"]*"/)![0];
  return [
    card.match(/ rounded-\[([^\]]+)\]/)![1].replace(",", ", "),
    `var(--${card.match(/ (shadow-\w+)/)![1]})`,
    ring(card.match(mode === "dark" ? / dark:ring-foreground\/(\d+)/ : / ring-foreground\/(\d+)/)![1]),
  ];
}

/** `value` with the view's own values per theme put in, the last that matches wins. */
function resolved(element: Element, value: string | undefined): string | undefined {
  const view = element.closest("[data-cinatra-read-only-composition]")!;
  return value?.replace(/var\((--cinatra-[\w-]+)(?:, ([^)]*))?\)/g, (_all, name, fallback) => allDeclared(view, name).at(-1) ?? fallback);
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
      .map((rule) => Object.fromEntries(Object.entries(rule.declarations).map(([name, value]) => [name, resolved(button, value)])));
  expect(declared(button, "background-color")).toBe("var(--primary) !important");
  expect(declared(button, "color")).toBe("var(--primary-foreground)");
  expect(resolved(button, declared(button, "border-radius"))).toBe("var(--radius-2xl)");
  expect(resolved(button, declared(button, "border"))).toBe("1px solid transparent");
  expect(resolved(button, declared(button, "font-family"))).toBe("inherit");
  expect(declared(button, "height")).toBe("2rem");
  expect(resolved(button, declared(button, "padding"))).toBe("0 0.75rem");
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
  document.documentElement.removeAttribute("data-theme");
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
      expect(declared(card, "border-radius")).toBe("var(--cinatra-portlet-radius) !important");
      expect(declared(card, "box-shadow")).toBe("var(--cinatra-portlet-shadow) !important");
      // Inside the edge: the grid's container clips what is drawn outside it.
      expect(declared(card, "outline")).toBe("1px solid var(--cinatra-portlet-ring)");
      expect(declared(card, "outline-offset")).toBe("-1px");
    });

    it.each([
      ["default", "light"],
      ["default", "dark"],
      ["retro", "light"],
      ["retro", "dark"],
    ])("has the corner, ring and shadow the card has in the %s theme, %s", (pack, mode) => {
      if (pack === "retro") document.documentElement.setAttribute("data-theme", pack);
      document.documentElement.setAttribute("data-mode", mode);
      const { container } = draw(dashboard);
      const view = container.querySelector("[data-cinatra-read-only-composition]")!;
      // Each later rule adds one ancestor to the same selector, so the last that matches wins.
      // A class of the element is in Tailwind's layer, which every rule of ours beats.
      const frame = ["radius", "shadow", "ring"].map((part) => {
        const name = `--cinatra-portlet-${part}`;
        return allDeclared(view, name).at(-1) ?? view.className.match(new RegExp(`\\[${name}:([^\\]]+)\\]`))?.[1];
      });
      expect(frame).toEqual(cardFrame(pack, mode));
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
  });

  it.each([
    ["the dashboard", dashboard],
    [
      "a single portlet",
      <ReadOnlySinglePortlet
        key="single"
        config={CONFIG}
        portletId="runs-by-agent"
        dataRoad={{ road: "session", apiUrl: "/api/dashboards/cubejs-api/v1" }}
      />,
    ],
  ])("%s: the server's markup is what the browser draws first, and then the grid comes", async (_name, view) => {
    const host = document.createElement("div");
    const browser = globalThis.window;
    vi.stubGlobal("window", undefined);
    try {
      host.innerHTML = renderToString(view);
    } finally {
      vi.stubGlobal("window", browser);
    }
    expect(host.querySelector("[data-cinatra-read-only-composition]")).not.toBeNull();
    document.body.appendChild(host);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recovered: unknown[] = [];
    const root = await act(async () => hydrateRoot(host, view, { onRecoverableError: (error) => recovered.push(error) }));
    expect(recovered).toEqual([]);
    expect(errors.mock.calls.map(([message]) => String(message)).filter((message) => /hydrat/i.test(message))).toEqual([]);
    await waitFor(() => expect(host.querySelectorAll("[data-portlet-id]").length).toBe(1));
    await act(async () => root.unmount());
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
      expect(resolved(card, declared(card, "border-radius"))).toBe("var(--radius-2xl)");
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
      expect(resolved(card, declared(card, "border-radius"))).toBe("var(--radius-2xl)");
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
    expect(resolved(placeholder!, declared(placeholder!, "border-radius"))).toBe("var(--radius-2xl)");
    document.documentElement.setAttribute("data-theme", "retro");
    expect(resolved(placeholder!, declared(placeholder!, "border-radius"))).toBe(
      retro(':where([data-theme="retro"] [data-slot="skeleton"]).rounded-2xl', "border-radius"),
    );
  });

  it("in the retro theme the Retry button and its notice take what that theme changes", async () => {
    document.documentElement.setAttribute("data-theme", "retro");
    const container = await drawPortlet({}, async () => new Response(JSON.stringify({ error: "No." }), { status: 400 }));
    await waitFor(() => expect(container.textContent).toContain("Retry"), { timeout: 15_000 });
    const button = [...container.querySelectorAll("button")].find((el) => el.textContent === "Retry")!;
    const notice = button.closest(".dc\\:border.dc\\:rounded-sm")!;
    const value = (element: Element, property: string) => resolved(element, declared(element, property));
    const OF = ':where([data-theme="retro"] .group\\/button';
    expect(value(button, "border-radius")).toBe(retro(`${OF}).rounded-2xl`, "border-radius"));
    expect(value(button, "border")).toBe(
      `1px solid ${retro(`${OF}:is([data-variant="default"], .bg-primary:not([data-variant]))).border-transparent`, "border-color")}`,
    );
    expect(value(button, "padding")).toBe(
      `0 ${retro(`${OF}:is([data-size="default"], [data-size="sm"], .h-8:not([data-size]), .h-7:not([data-size]))).px-3`, "padding-inline")}`,
    );
    expect(value(button, "font-family")).toBe(retro('[data-theme="retro"] .group\\/button', "font-family"));
    expect(resolved(button, "var(--cinatra-button-hover)")).toBe(
      retro(`${OF}:not(a)).hover\\:bg-primary\\/80:hover`, "background-color"),
    );
    expect(resolved(button, "var(--cinatra-button-focus)")).toBe(
      retro(`${OF}).focus-visible\\:ring-ring\\/30:focus-visible:not([aria-invalid="true"])`, "--tw-ring-color"),
    );
    expect(value(notice, "border-radius")).toBe(
      retro(':where([data-theme="retro"] [data-slot="alert"]:not([class*="rounded-panel"])).rounded-2xl', "border-radius"),
    );
  }, 30_000);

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

  describe("what a chart draws itself follows the theme", () => {
    const POPOVER = { "background-color": "var(--popover) !important", color: "var(--popover-foreground) !important" };
    const colours = (element: Element) => ({
      "background-color": declared(element, "background-color"),
      color: declared(element, "color"),
    });

    beforeEach(() => {
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(private readonly callback: ResizeObserverCallback) {}
          observe() {
            this.callback(
              [{ contentRect: { width: 640, height: 360 } } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          }
          unobserve() {}
          disconnect() {}
        },
      );
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 360));
    });

    const LINE = "var(--dc-border)";
    const BUBBLE = { xAxis: ["r.one"], yAxis: ["r.two"], sizeField: ["r.three"], series: ["r.name"] };

    /** Draws the chart, and returns the colour rules give to each kind of part it has. */
    async function partsOf(chartType: string, chartConfig: object, parts: Record<string, string>) {
      const container = await drawPortlet(
        {
          chartType,
          query: JSON.stringify({ measures: ["r.one", "r.two", "r.three"], dimensions: ["r.name", "r.kind"] }),
          chartConfig,
        },
        rows(["a", "b", "c"].map((name, i) => ({ "r.name": name, "r.kind": "k", "r.one": i + 1, "r.two": i + 5, "r.three": i + 3 }))),
      );
      const [first] = Object.values(parts);
      await waitFor(() => expect(container.querySelector(first)).not.toBeNull(), { timeout: 15_000 });
      return Object.fromEntries(
        Object.entries(parts).map(([name, selector]) => {
          const found = [...container.querySelectorAll(selector)];
          expect(found.length, name).toBeGreaterThan(0);
          return [name, [...new Set(found.map((part) => declared(part, name.endsWith("text") ? "fill" : "stroke")))]];
        }),
      );
    }

    it("the radar chart's grid, axis and labels", async () => {
      const drawn = await partsOf("radar", { xAxis: ["r.name"], yAxis: ["r.one"] }, {
        rings: ".recharts-polar-grid path",
        spokes: ".recharts-polar-grid line",
        axis: '.recharts-polar-radius-axis > line[stroke="#ccc"]',
        "angle text": '.recharts-polar-angle-axis text[fill="#808080"]',
        "radius text": ".recharts-polar-radius-axis text",
        series: ".recharts-radar-polygon path",
      });
      expect(drawn).toEqual({
        rings: [LINE],
        spokes: [LINE],
        axis: [LINE],
        "angle text": ["var(--dc-text-muted)"],
        "radius text": ["var(--dc-text-muted)"],
        series: [undefined],
      });
    }, 30_000);

    it("the bubble chart's axes and grid, but not the axis line it switches off", async () => {
      const drawn = await partsOf("bubble", BUBBLE, {
        ticks: '.tick > line[style*="rgb(156, 163, 175)"]',
        axis: '.domain[style*="rgb(156, 163, 175)"]',
        off: '.domain[style*="none"]',
        bubbles: ".bubble",
      });
      expect(drawn).toEqual({ ticks: [`${LINE} !important`], axis: [`${LINE} !important`], off: [undefined], bubbles: [undefined] });
    }, 30_000);

    it("the heat map's tick lines, but not the axis line it switches off", async () => {
      const drawn = await partsOf("heatmap", { xAxis: ["r.name"], yAxis: ["r.kind"], valueField: ["r.one"] }, {
        ticks: 'line[style*="rgb(119, 119, 119)"]',
        off: 'line[style*="transparent"]',
        cells: '[data-testid^="cell."] rect',
      });
      expect(drawn).toEqual({ ticks: [`${LINE} !important`], off: [undefined], cells: [undefined] });
    }, 30_000);

    it("the scatter chart's tooltip, with its time line", async () => {
      const container = await drawPortlet(
        {
          chartType: "scatter",
          query: JSON.stringify({
            measures: ["r.one", "r.two"],
            timeDimensions: [{ dimension: "r.day", granularity: "day" }],
          }),
          chartConfig: { xAxis: ["r.one"], yAxis: ["r.two"] },
        },
        rows([
          { "r.day": "2026-01-01T00:00:00.000Z", "r.one": 1, "r.two": 5 },
          { "r.day": "2026-01-02T00:00:00.000Z", "r.one": 9, "r.two": 2 },
        ]),
      );
      await waitFor(() => expect(container.querySelector(".recharts-scatter-symbol")).not.toBeNull(), { timeout: 15_000 });
      fireEvent.mouseOver(container.querySelector(".recharts-scatter-symbol")!);
      await waitFor(() => expect(container.querySelector(".recharts-tooltip-wrapper > div")).not.toBeNull());
      const tooltip = container.querySelector<HTMLElement>(".recharts-tooltip-wrapper > div")!;
      expect(tooltip.className, "it is not the default one").toBe("");
      expect(tooltip.style.backgroundColor, "the library still paints it white, inline").toBe("white");
      expect(colours(tooltip)).toEqual(POPOVER);
      expect(declared(tooltip, "box-shadow")).toBe("none !important");
      expect(declared(tooltip, "border-color")).toBe("var(--border) !important");
      const time = [...tooltip.children].filter((line) => (line as HTMLElement).style.color !== "");
      expect(time.map((line) => declared(line, "color"))).toEqual(["var(--muted-foreground) !important"]);
    }, 30_000);

    it.each([
      ["bubble", "bubble-chart-tooltip", ".bubble", BUBBLE],
      ["activityGrid", "activity-grid-tooltip", "svg rect", { dateField: ["r.day"], valueField: ["r.one"] }],
    ])("%s: the tooltip it puts into the body of the page, but not that of an editable dashboard beside the view", async (chartType, name, mark, chartConfig) => {
      const portlet = {
        chartType,
        query: JSON.stringify({
          measures: ["r.one", "r.two", "r.three"],
          dimensions: ["r.name"],
          timeDimensions: [{ dimension: "r.day", granularity: "day" }],
        }),
        chartConfig,
      };
      const answer = rows([{ "r.name": "a", "r.day": "2026-01-01T00:00:00.000Z", "r.one": 1, "r.two": 5, "r.three": 3 }]);
      const view = await drawPortlet(portlet, answer);
      const [first] = (CONFIG as { portlets: object[] }).portlets;
      const editable = render(
        <QueryClientProvider client={new QueryClient()}>
          <CubeProvider apiOptions={{ apiUrl: "/api/dashboards/cubejs-api/v1" }} enableBatching={false}>
            <DashboardProvider editable config={{ ...(CONFIG as object), portlets: [{ ...first, ...portlet }] } as never}>
              <DashboardGridSurface />
            </DashboardProvider>
          </CubeProvider>
        </QueryClientProvider>,
      ).container;
      /** Puts the pointer on a mark, and returns the tooltip that opens. */
      const pointAt = async (container: HTMLElement) => {
        await waitFor(() => expect(container.querySelector(mark)).not.toBeNull(), { timeout: 15_000 });
        document.querySelectorAll(`body > .${name}`).forEach((tooltip) => tooltip.replaceChildren());
        for (const element of container.querySelectorAll(mark)) fireEvent.mouseOver(element);
        const open = [...document.querySelectorAll<HTMLElement>(`body > .${name}`)].filter((tooltip) => tooltip.textContent);
        expect(open.length, "one tooltip opens").toBe(1);
        expect(open[0].style.background, "the library still paints it black, inline").toContain("rgba(0, 0, 0");
        return open[0];
      };
      const own = await pointAt(view);
      expect(colours(own)).toEqual(POPOVER);
      const other = await pointAt(editable);
      expect(other).not.toBe(own);
      expect(allDeclared(other, "color"), "the editable dashboard keeps the library's").toEqual([]);
      expect(allDeclared(other, "background-color")).toEqual([]);
    }, 30_000);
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
