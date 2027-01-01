// @vitest-environment jsdom
//
// The status box of a connector's setup page (cinatra#8163): the stock Card in
// both variants, its action at the bottom right in its own width, 2px more
// between a count and its word, and the box of the retro theme from retro.css.
//
// The values come from the classes, compiled with Tailwind, and from the rules
// of retro.css, applied by jsdom. This test does not measure what a browser
// draws.
//
//   pnpm exec vitest run src/components/__tests__/connection-status-card-8163.test.tsx

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { compile } from "tailwindcss";
import { afterEach, describe, expect, it } from "vitest";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { ConnectionStatusCard, ConnectionsStatusCard } from "@cinatra-ai/sdk-ui/connection-status-card";

const THEME = readFileSync(join(process.cwd(), "node_modules/tailwindcss/theme.css"), "utf8");
const RETRO_CSS = readFileSync(join(process.cwd(), "packages/design/src/retro.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
/** Each rule of retro.css, as `selector { declarations }` on one line. */
const RETRO_RULES = [...RETRO_CSS.matchAll(/[^{};]+\{[^{}]*\}/g)].map((rule) => rule[0].replace(/\s+/g, " ").trim());
/** The base rules of retro.css (they hold the band of a card footer), then its rules outside the layers. */
const RETRO = (() => {
  const layers = /^@layer (\w+) \{\n([\s\S]*?)^\}/gm;
  return [...RETRO_CSS.matchAll(layers)].filter((layer) => layer[1] === "base").map((layer) => layer[2]).join("\n") + RETRO_CSS.replace(layers, "");
})();

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
});

/** The first element that a component draws. */
function draw(element: ReactElement): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(element);
  document.body.append(host);
  return host.firstElementChild as HTMLElement;
}

const slot = (box: HTMLElement, name: string) => box.querySelector<HTMLElement>(`[data-slot="${name}"]`);

/** The values that a list of classes gives to one property, for the element and for what is in it. */
async function valuesOf(classes: string, property: string): Promise<string[]> {
  const { build } = await compile(`${THEME}\n@tailwind utilities;`);
  const css = build(classes.split(/\s+/).filter(Boolean)).replace(/@layer theme[\s\S]*?^\}/m, "");
  return [...css.matchAll(new RegExp(`(?<![\\w-])${property}: ([^;]+);`, "g"))].map((found) => found[1]!);
}

const CHECK = <Button variant="outline">Check</Button>;
const ALL = <Button variant="link">All connections</Button>;
const NONE = <p>No connections yet.</p>;

const SINGLE = <ConnectionStatusCard status="connected" action={CHECK} />;
const MULTI = <ConnectionsStatusCard counts={{ connected: 2, disconnected: 1 }} action={ALL} />;
const VARIANTS: Array<[string, ReactElement, ReactElement]> = [["single", SINGLE, CHECK], ["multi", MULTI, ALL]];

describe.each(VARIANTS)("the box of the variant %s", (variant, element, action) => {
  it("has the classes of the stock parts and none of its own", () => {
    const box = draw(element);
    const stock = draw(
      <Card size="sm">
        <CardHeader><CardTitle>Title</CardTitle></CardHeader>
        <CardContent>Content</CardContent>
        <CardFooter className="justify-end">Footer</CardFooter>
      </Card>,
    );
    expect([box.dataset.slot, box.dataset.variant, box.dataset.size]).toEqual(["connection-status-card", variant, "sm"]);
    expect(box.className).toBe(stock.className);
    expect([...box.children].map((part) => [(part as HTMLElement).dataset.slot, part.className])).toEqual(
      [...stock.children].map((part) => [(part as HTMLElement).dataset.slot, part.className]),
    );
    expect(slot(box, "card-header")!.innerHTML).toBe(
      slot(stock, "card-header")!.innerHTML.replace("Title", variant === "single" ? "Connection status" : "Connections status"),
    );
  });

  it("puts the status in one row that wraps, under a line, at the line height of text", () => {
    const rows = [...(slot(draw(element), "card-content")?.children ?? [])].map((row) => row.className);
    expect(rows).toEqual(["flex flex-wrap gap-2 border-t pt-(--card-spacing) leading-normal"]);
  });

  it("draws the action itself at the bottom right, and gives no width to it", async () => {
    const box = draw(element);
    const footer = box.lastElementChild as HTMLElement;
    expect(footer.innerHTML).toBe(draw(action).outerHTML);
    expect(await valuesOf(footer.className, "display")).toEqual(["flex"]);
    expect(await valuesOf(footer.className, "justify-content")).toEqual(["flex-end"]);
    expect(await valuesOf(footer.className, "width")).toEqual([]);
  });
});

it("a class and an attribute of the caller reach the box", () => {
  const box = draw(<ConnectionStatusCard status="connected" className="mt-4" data-testid="box" />);
  expect([box.classList.contains("mt-4"), box.dataset.testid]).toEqual([true, "box"]);
});

/** What a box says: its badges with the word space after the count, its sentence, and its action. */
async function shown(element: ReactElement) {
  const box = draw(element);
  const badges = [...box.querySelectorAll<HTMLElement>('[data-slot="connection-status-badge"]')];
  return {
    badges: await Promise.all(
      badges.map(async (badge) => {
        const [gap = "normal"] = await valuesOf(badge.lastElementChild!.className, "word-spacing");
        return `${badge.dataset.status}: ${badge.textContent} (${gap})`;
      }),
    ),
    sentence: slot(box, "card-content")?.querySelector("p")?.textContent ?? null,
    action: slot(box, "card-footer")?.textContent ?? null,
  };
}

describe("each state of the box", () => {
  it.each<[string, ReactElement, Awaited<ReturnType<typeof shown>>]>([
    ["connected", SINGLE, { badges: ["connected: Connected (normal)"], sentence: null, action: "Check" }],
    ["connected, with a label", <ConnectionStatusCard key="" status="connected" label="2" action={CHECK} />, { badges: ["connected: 2 (normal)"], sentence: null, action: "Check" }],
    ["connected, no action", <ConnectionStatusCard key="" status="connected" />, { badges: ["connected: Connected (normal)"], sentence: null, action: null }],
    ["disconnected", <ConnectionStatusCard key="" status="disconnected" action={CHECK} />, { badges: ["disconnected: Disconnected (normal)"], sentence: null, action: "Check" }],
    ["disconnected, with a label of two words", <ConnectionStatusCard key="" status="disconnected" label="Repository required" action={CHECK} />, { badges: ["disconnected: Repository required (normal)"], sentence: null, action: "Check" }],
    ["checking", <ConnectionStatusCard key="" status="checking" action={CHECK} />, { badges: ["checking: Checking… (normal)"], sentence: null, action: "Check" }],
    ["not known", <ConnectionStatusCard key="" status={null} action={CHECK} />, { badges: [], sentence: "Status not known", action: "Check" }],
    ["not known, with a label", <ConnectionStatusCard key="" status={null} label="Awaiting first check" />, { badges: [], sentence: "Awaiting first check", action: null }],
    ["several, one status", <ConnectionsStatusCard key="" counts={{ connected: 1, disconnected: 0 }} action={ALL} />, { badges: ["connected: 1 Connected (2px)"], sentence: null, action: "All connections" }],
    ["several, each status", <ConnectionsStatusCard key="" counts={{ checking: 3, disconnected: 1, connected: 12 }} action={ALL} />, { badges: ["connected: 12 Connected (2px)", "disconnected: 1 Disconnected (2px)", "checking: 3 Checking… (2px)"], sentence: null, action: "All connections" }],
    ["several, no action", <ConnectionsStatusCard key="" counts={{ connected: 3 }} />, { badges: ["connected: 3 Connected (2px)"], sentence: null, action: null }],
    ["several, none yet: the sentence stands where the badges stand", <ConnectionsStatusCard key="" counts={{ connected: 0 }} action={NONE} />, { badges: [], sentence: "No connections yet.", action: null }],
    ["several, none yet, no action", <ConnectionsStatusCard key="" counts={{}} />, { badges: [], sentence: null, action: null }],
  ])("%s", async (_name, element, expected) => {
    expect(await shown(element)).toEqual(expected);
  });
});

/** The class of the wider word space, as Tailwind writes it. */
const WORD_SPACE = ".\\[word-spacing\\:2px\\] { word-spacing: 2px; }";

/** The values of the box in a theme, with the rules of retro.css on the page. */
function look(theme: string, element: ReactElement, rules = RETRO) {
  document.documentElement.dataset.theme = theme;
  const style = document.createElement("style");
  style.textContent = `${WORD_SPACE}\n${rules}`;
  document.head.replaceChildren(style);
  const box = draw(element);
  const of = (target: Element | null | undefined, ...names: string[]) =>
    target ? names.map((name) => getComputedStyle(target).getPropertyValue(name)) : null;
  return {
    box: of(box, "gap", "padding-top", "padding-bottom", "box-shadow"),
    header: of(slot(box, "card-header"), "padding-bottom"),
    title: of(slot(box, "card-title"), "font-size", "font-weight"),
    status: of(slot(box, "card-content")?.firstElementChild, "padding-top"),
    footer: of(slot(box, "card-footer"), "padding-top", "padding-bottom", "border-top-width", "background-color"),
    action: of(slot(box, "card-footer")?.firstElementChild, "width"),
    word: of(box.querySelector('[data-slot="connection-status-badge"] > span'), "word-spacing"),
  };
}

describe("the box of the retro theme", () => {
  const COMMON = { box: ["0px", "15px", "17px", "none"], header: ["11px"], title: ["13px", "700"] };
  const CLEAR = "rgba(0, 0, 0, 0)";

  it.each<[string, ReactElement, ReturnType<typeof look>]>([
    ["one connection: Check across the box", SINGLE, { ...COMMON, status: ["14px"], footer: ["15px", "0px", "0px", CLEAR], action: ["100%"], word: ["normal"] }],
    ["several connections: the link in its own width, the normal word space", MULTI, { ...COMMON, status: ["14px"], footer: ["14px", "0px", "0px", CLEAR], action: ["auto"], word: ["normal"] }],
    ["several, none yet: the sentence", <ConnectionsStatusCard key="" counts={{}} action={NONE} />, { ...COMMON, status: ["28px"], footer: null, action: null, word: null }],
    ["several, none yet, no action", <ConnectionsStatusCard key="" counts={{}} />, { ...COMMON, status: ["14px"], footer: null, action: null, word: null }],
  ])("%s", (_name, element, expected) => {
    expect(look("retro", element)).toEqual(expected);
  });

  it("has exactly these rules in retro.css", () => {
    const box = '[data-theme="retro"] [data-slot="connection-status-card"]';
    const row = '> [data-slot="card-content"] > div';
    const footer = '> [data-slot="card-footer"]';
    expect(RETRO_RULES.filter((rule) => rule.includes("connection-status"))).toEqual([
      // A Card keeps its bottom space around a status box: only another footer closes it.
      ':where([data-theme="retro"]) [data-slot="card"]:where(:has([data-slot="card-footer"]:not([data-slot="connection-status-card"] *))) { padding-bottom: 0; }',
      `${box} { gap: 0; overflow: visible; border: 1px solid var(--line); border-radius: var(--radius-lg); background-color: var(--surface); padding-top: 15px; padding-bottom: 17px; box-shadow: none; font-size: inherit; line-height: inherit; }`,
      `${box} > [data-slot="card-header"] { padding-bottom: 11px; }`,
      `${box} [data-slot="card-title"] { font-size: 13px; font-weight: 700; line-height: inherit; }`,
      `${box} ${row} { border-color: var(--line); padding-top: 14px; }`,
      `${box} ${footer} { display: block; border: 0; background-color: transparent; padding-top: 14px; padding-bottom: 0; }`,
      `${box}[data-variant="single"] ${row} { display: block; }`,
      `${box}[data-variant="single"] ${footer} { padding-top: 15px; }`,
      `${box}[data-variant="single"] ${footer} > * { width: 100%; }`,
      `${box}[data-variant="multi"] ${row}:not(:empty, :has([data-slot="connection-status-badge"])) { padding-top: 28px; }`,
      '[data-theme="retro"] [data-slot="connection-status-badge"] > span { word-spacing: normal; }',
    ]);
  });

  it("gives nothing to the default theme, where the word space stays wider", () => {
    const here = look("neutral", MULTI);
    expect(here).toEqual(look("neutral", MULTI, ""));
    expect(here.word).toEqual(["2px"]);
  });
});

describe("the bottom space of a retro Card, which a footer band closes", () => {
  const STATE_RULES = RETRO_RULES.filter((rule) => rule.startsWith(':where([data-theme="retro"]) '));
  const FOOTER = <CardFooter>Footer</CardFooter>;

  it.each<[string, ReactElement, string]>([
    ["no footer", <CardContent key="">Text</CardContent>, "16px"],
    ["its own footer", FOOTER, "0px"],
    ["a form that holds the footer", <form key="">{FOOTER}</form>, "0px"],
    ["another Card with a footer in it", <Card key="">{FOOTER}</Card>, "0px"],
    ["a status box with an action in it", <CardContent key="">{SINGLE}</CardContent>, "16px"],
    ["a status box of several connections in it", <CardContent key="">{MULTI}</CardContent>, "16px"],
    ["a status box in it, and its own footer", <div key="">{SINGLE}{FOOTER}</div>, "0px"],
  ])("%s", (_name, inside, expected) => {
    document.documentElement.dataset.theme = "retro";
    const style = document.createElement("style");
    style.textContent = ['[data-slot="card"] { padding-bottom: 16px; }', ...STATE_RULES].join("\n");
    document.head.replaceChildren(style);
    expect(getComputedStyle(draw(<Card>{inside}</Card>)).paddingBottom).toBe(expected);
  });
});
