// @vitest-environment jsdom
//
// The status box of a connector's setup page (cinatra#8163): the stock Card in
// both variants, its action at the bottom right in its own width, 2px more
// between a count and its word, and the box of the retro theme from retro.css.
//
// The values come from the classes, compiled with Tailwind, and from all rules
// of retro.css except those for a pseudo-element, applied by jsdom in the order
// of the layers. This test does not measure what a browser draws.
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

import { cssRules, cssRulesOf, type CssRule } from "../../app/__tests__/css-rules";

const THEME = readFileSync(join(process.cwd(), "node_modules/tailwindcss/theme.css"), "utf8");
const RETRO_FILE = "packages/design/src/retro.css";
const RETRO = cssRules(RETRO_FILE);

/** The declarations of a rule as text. `names` gives another name, or two, to a declaration. */
const declarationsOf = ({ declarations, important }: CssRule, names = (name: string, value: string) => [[name, value]]) =>
  [...declarations].flatMap(([name, value]) => names(name, value).map(([to, given]) => `${to}: ${given}${important.includes(name) ? " !important" : ""};`)).join(" ");

/** All rules of retro.css, once with each condition (`@media`, `@supports`, `@container`) fulfilled and once with none. */
const SHEETS = [RETRO, RETRO.filter((rule) => rule.within.every((name) => name.startsWith("layer ")))];

/** The layers of the page, each over the one before it. The rules outside the layers stand over them all. */
const LAYERS = ["layer properties", "layer theme", "layer base", "layer utilities"];

/** The top and the bottom of a padding: jsdom reads no block axis. */
function topAndBottom(name: string, value: string): string[][] {
  const [top = value, bottom = top] = value.match(/(?:[^\s()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))+/g) ?? [];
  if (name === "padding-block") return [["padding-top", top], ["padding-bottom", bottom]];
  return [[name.replace("padding-block-start", "padding-top").replace("padding-block-end", "padding-bottom"), value]];
}

/** Rules as a sheet that jsdom can apply. jsdom reads no rule in a layer or under a condition. So each rule stands at the
 *  top level here, and one `:not(#_)` for each layer under it puts it over them, whatever the selectors say. A rule for a
 *  pseudo-element is left out. */
const sheetOf = (rules: CssRule[]) => rules.flatMap((rule) => {
  const layer = LAYERS.findIndex((name) => rule.within.includes(name));
  const over = ":not(#_)".repeat(layer < 0 ? LAYERS.length : layer);
  return rule.selectors.filter((selector) => !selector.includes("::")).map((selector) => `${selector}${over} { ${declarationsOf(rule, topAndBottom)} }`);
}).join("\n");

afterEach(() => {
  document.head.replaceChildren();
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.mode;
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
  it("has the classes of the stock parts, and adds only its spaces and the place of the action", () => {
    const box = draw(element);
    const stock = draw(
      <Card size="sm" className="gap-0">
        <CardHeader className="pb-[11px]"><CardTitle>Title</CardTitle></CardHeader>
        <CardContent>Content</CardContent>
        <CardFooter className={`justify-end has-data-[icon=inline-end]:-mr-[3.67px] ${variant === "single" ? "pt-[15px]" : "pt-3.5"}`}>Footer</CardFooter>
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

  it("puts the status in one row that wraps, under a line, at the line height of the Card", () => {
    const rows = [...(slot(draw(element), "card-content")?.children ?? [])].map((row) => row.className);
    expect(rows).toEqual(["flex flex-wrap gap-2 border-t pt-3.5"]);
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

it.each<[string, ReactElement, string]>([
  ["one connection", SINGLE, "15px"],
  ["several connections", MULTI, "14px"],
])("%s: the spaces are those of the drawing", async (_name, element, overTheAction) => {
  const box = draw(element);
  const first = async (part: Element, property: string) =>
    (await valuesOf(part.className, property))[0]?.replace(/^calc\(var\(--spacing\) \* ([\d.]+)\)$/, (_, steps) => `${Number(steps) * 4}px`);
  expect({
    between: await first(box, "gap"),
    underTheTitle: await first(slot(box, "card-header")!, "padding-bottom"),
    overTheStatus: await first(slot(box, "card-content")!.firstElementChild!, "padding-top"),
    overTheAction: await first(slot(box, "card-footer")!, "padding-top"),
  }).toEqual({ between: "0", underTheTitle: "11px", overTheStatus: "14px", overTheAction });
});

it("only an action with an icon at its end goes 3.67px past the edge, so that the arrow ends there", () => {
  const PAST = "has-data-[icon=inline-end]:-mr-[3.67px]";
  for (const element of [SINGLE, MULTI]) expect(slot(draw(element), "card-footer")!.className.split(" ").filter((name) => /(?:^|:)-?m[a-z]?-/.test(name))).toEqual([PAST]);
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

type Mode = "light" | "dark";
const MODES: Mode[] = ["light", "dark"];

/** Draws a Card or a box on a page, with its own classes, the class of the wider word space, and the rules of retro.css. */
async function onPage(theme: string, mode: Mode, element: ReactElement, rules: CssRule[]): Promise<HTMLElement> {
  Object.assign(document.documentElement.dataset, { theme, mode });
  const drawn = draw(element);
  const { build } = await compile(`${THEME}\n@layer utilities { @tailwind utilities; }`);
  const style = document.createElement("style");
  style.textContent = sheetOf([...cssRulesOf(build([...drawn.classList, "[word-spacing:2px]"])), ...rules]);
  document.head.replaceChildren(style);
  return drawn;
}

/** The values of the box on the page. */
async function look(...page: Parameters<typeof onPage>) {
  const box = await onPage(...page);
  const of = (target: Element | null | undefined, ...names: string[]) =>
    target ? names.map((name) => getComputedStyle(target).getPropertyValue(name)) : null;
  return {
    box: of(box, "gap", "row-gap", "padding-top", "padding-bottom", "box-shadow"),
    header: of(slot(box, "card-header"), "padding-bottom"),
    title: of(slot(box, "card-title"), "font-size", "font-weight"),
    status: of(slot(box, "card-content")?.firstElementChild, "padding-top"),
    footer: of(slot(box, "card-footer"), "padding-top", "padding-bottom", "border-top-width", "background-color"),
    action: of(slot(box, "card-footer")?.firstElementChild, "width"),
    word: of(box.querySelector('[data-slot="connection-status-badge"] > span'), "word-spacing"),
  };
}

describe.each(MODES)("the box of the retro theme, %s", (mode) => {
  const COMMON = { box: ["0px", "normal", "15px", "17px", "none"], header: ["11px"], title: ["13px", "700"] };
  const CLEAR = "rgba(0, 0, 0, 0)";
  type Row = [string, ReactElement, Awaited<ReturnType<typeof look>>];

  it.each<Row>([
    ...(["connected", "disconnected", "checking"] as const).map((status): Row => [
      `one connection, ${status}: Check across the box`, <ConnectionStatusCard key="" status={status} action={CHECK} />, { ...COMMON, status: ["14px"], footer: ["15px", "0px", "0px", CLEAR], action: ["100%"], word: ["normal"] },
    ]),
    ["one connection, not known", <ConnectionStatusCard key="" status={null} action={CHECK} />, { ...COMMON, status: ["14px"], footer: ["15px", "0px", "0px", CLEAR], action: ["100%"], word: null }],
    ["one connection, no action", <ConnectionStatusCard key="" status="connected" />, { ...COMMON, status: ["14px"], footer: null, action: null, word: ["normal"] }],
    ["several connections: the link in its own width, the normal word space", MULTI, { ...COMMON, status: ["14px"], footer: ["14px", "0px", "0px", CLEAR], action: ["auto"], word: ["normal"] }],
    ["several, none yet: the sentence", <ConnectionsStatusCard key="" counts={{}} action={NONE} />, { ...COMMON, status: ["28px"], footer: null, action: null, word: null }],
    ["several, none yet, no action", <ConnectionsStatusCard key="" counts={{}} />, { ...COMMON, status: ["14px"], footer: null, action: null, word: null }],
  ])("%s", async (_name, element, expected) => {
    for (const rules of SHEETS) expect(await look("retro", mode, element, rules)).toEqual(expected);
  });

  it("gives nothing to the default theme, where the word space stays wider", async () => {
    for (const element of [SINGLE, MULTI]) {
      const without = await look("neutral", mode, element, []);
      for (const rules of SHEETS) expect(await look("neutral", mode, element, rules)).toEqual(without);
    }
    expect((await look("neutral", mode, MULTI, RETRO)).word).toEqual(["2px"]);
  });
});

it("retro.css holds only at-rules and properties that this test reads (not @apply, @import or all, for example)", () => {
  const text = readFileSync(join(process.cwd(), RETRO_FILE), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const read = ["@layer base {", "@layer utilities {", "@media", "@supports", "@container", "@keyframes"];
  expect(text.match(/@layer [^{;]*[{;]|@[\w-]+/g)?.filter((found) => !read.includes(found))).toEqual([]);
  // jsdom gives these to no other property: `all` to none, `inline-size` not to `width`, `border-block` not to `border-top`.
  const lost = /^(all|grid-gap|inline-size|border-(block|inline)\b.*)$/;
  expect(RETRO.flatMap((rule) => [...rule.declarations.keys()]).filter((name) => lost.test(name))).toEqual([]);
});

it("retro.css has exactly these rules for the box", () => {
  const box = '[data-theme="retro"] [data-slot="connection-status-card"]';
  const row = '> [data-slot="card-content"] > div';
  const footer = '> [data-slot="card-footer"]';
  const rules = RETRO.filter((rule) => rule.selectors.some((selector) => selector.includes("connection-status")));
  expect(rules.map((rule) => `${[...rule.within, rule.selectors.join(", ")].join(" | ")} { ${declarationsOf(rule)} }`)).toEqual([
    // A Card keeps its bottom space around a status box: only another footer closes it.
    'layer utilities | :where([data-theme="retro"]) [data-slot="card"]:where(:has([data-slot="card-footer"]:not([data-slot="connection-status-card"] *))) { padding-bottom: 0; }',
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

/** The space at the bottom of a Card as a length. jsdom leaves each `var()` in a value, so the variables of the Card are put in. */
function bottomSpace(card: HTMLElement): string {
  const style = getComputedStyle(card);
  let [space, before] = [style.paddingBottom, ""];
  while (space !== before) {
    before = space;
    space = space.replace(/var\((--[\w-]+)(?:, ?([^()]*))?\)/g, (_, name, otherwise = "") => style.getPropertyValue(name) || otherwise);
  }
  const probe = document.createElement("div");
  probe.style.paddingBottom = space;
  document.body.append(probe);
  return getComputedStyle(probe).paddingBottom;
}

describe.each(MODES)("the bottom space of a retro Card, which a footer band closes, %s", (mode) => {
  const FOOTER = <CardFooter>Footer</CardFooter>;

  it.each<[string, ReactElement, string]>([
    ["no footer", <Card key=""><CardContent>Text</CardContent></Card>, "16px"],
    ["its own footer", <Card key="">{FOOTER}</Card>, "0px"],
    ["a form that holds the footer", <Card key=""><form>{FOOTER}</form></Card>, "0px"],
    ["another Card with a footer in it", <Card key=""><Card>{FOOTER}</Card></Card>, "0px"],
    ["a status box with an action in it", <Card key=""><CardContent>{SINGLE}</CardContent></Card>, "16px"],
    ["a status box without an action in it", <Card key=""><CardContent><ConnectionStatusCard status="connected" /></CardContent></Card>, "16px"],
    ["a status box of several connections in it", <Card key=""><CardContent>{MULTI}</CardContent></Card>, "16px"],
    ["a status box in it, and its own footer", <Card key="">{SINGLE}{FOOTER}</Card>, "0px"],
    ["small, a status box in it", <Card key="" size="sm"><CardContent>{SINGLE}</CardContent></Card>, "12px"],
  ])("%s", async (_name, card, expected) => {
    for (const rules of SHEETS) expect(bottomSpace(await onPage("retro", mode, card, rules))).toBe(expected);
  });
});
