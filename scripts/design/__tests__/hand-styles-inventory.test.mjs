// The hand-style inventory (cinatra#6724): the counting method on short
// sources, and the committed baseline against the working tree. The live
// comparison is the ratchet: it fails when a component gains an own size,
// corner, shadow, frame, circle, capitals or letter spacing, or restyles a
// stock component, and when the baseline is
// stale after a cleanup.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

// Loaded in beforeAll, so that the file is red for the right reason on the
// code before this change instead of failing to load.
let scan = {};
let loadError;
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

beforeAll(async () => {
  try {
    scan = await import("../scan-hand-styles.mjs");
  } catch (err) {
    loadError = err;
  }
});

const kinds = (source, files = {}) =>
  scan
    .findHandStyles(source, "sample.tsx", (specifier) => (files[specifier] ? { source: files[specifier], fileName: specifier } : null))
    .map((f) => `${f.kind}: ${f.literal}`);
const STOCK = 'import { Button } from "@/components/ui/button";\n';

describe("the counting method", () => {
  it("loads without running its command line", () => {
    expect(loadError?.message).toBeUndefined();
    expect(typeof scan.findHandStyles).toBe("function");
  });

  it.each([
    ["a class list", '<p className="text-[11px] md:uppercase tracking-[0.12em]" />', ["size: text-[11px]", "letters: md:uppercase", "letters: tracking-[0.12em]"]],
    ["a cn() list and a constant", 'const a = cn("rounded-[10px]", open && "hover:shadow-[0_1px_2px_#000]"); const b = "rounded-t-[4px]";', ["corner: rounded-[10px]", "shadow: hover:shadow-[0_1px_2px_#000]", "corner: rounded-t-[4px]"]],
    ["a class with `!` at its end, before others", '<p className="resize-none! uppercase border-0" title={cn("rounded-lg! text-[11px]")} />; const a = "in-data-[slot=dialog-content]:rounded-none! tracking-[1px] " + b;', ["letters: uppercase", "size: text-[11px]", "letters: tracking-[1px]"]],
    ["a counted class with `!` at its end", '<p className="uppercase! text-[11px]! md:rounded-[3px]!" />', ["letters: uppercase!", "size: text-[11px]!", "corner: md:rounded-[3px]!"]],
    ["a template text", "const a = `text-[0.7rem] ${size}`;", ["size: text-[0.7rem]"]],
    ["style properties", '<p style={{ fontSize: 11, textTransform: "uppercase", boxShadow: "0 1px 2px #000", borderRadius: "10px" }} />', ["size: fontSize: 11", 'letters: textTransform: "uppercase"', 'shadow: boxShadow: "0 1px 2px #000"', 'corner: borderRadius: "10px"']],
    ["a card frame", '<div className="rounded-lg border border-line bg-surface-strong p-4" />', ["frame: rounded-lg border border-line bg-surface-strong p-4"]],
    ["a circle", '<span className="flex size-9 items-center rounded-full bg-muted" />', ["round: flex size-9 items-center rounded-full bg-muted"]],
    [
      "a stock component with another look, once for each component",
      'import { Button } from "@/components/ui/button";\n<Button className={cn("w-full bg-surface", open ? "hover:rounded-lg" : "p-2")} />',
      ["restyle: <Button> bg-surface hover:rounded-lg"],
    ],
    ["a style object of another name, and both sides of a condition", '<Legend wrapperStyle={{ fontSize: 11 }} tick={{ fontSize: open ? 12 : "13px" }} />', ["size: fontSize: 11", "size: font-size: 12", 'size: font-size: "13px"']],
    ["a style object in a constant", 'const a = { borderRadius: "8px" };', ['corner: borderRadius: "8px"']],
    ["an svg text", '<text fontSize={11} letterSpacing="1px" />', ["size: font-size: 11", 'letters: letter-spacing: "1px"']],
    ["a size in another unit, and a property in brackets", '<p className="text-[90%] text-[clamp(1rem,2vw,2rem)] text-[length:11px] [font-size:11px] [text-transform:uppercase]" />', ["size: text-[90%]", "size: text-[clamp(1rem,2vw,2rem)]", "size: text-[length:11px]", "size: [font-size:11px]", "letters: [text-transform:uppercase]"]],
    ["a class list inside another attribute", '<Row titleProps={{ className: "uppercase" }} icon={<b className="rounded-[3px]" />} row={cn("text-[11px]")} draw={() => "tracking-[1px]"} />', ["letters: uppercase", "corner: rounded-[3px]", "size: text-[11px]", "letters: tracking-[1px]"]],
    ["each type size of the theme", `${STOCK}<Button className="text-micro md:text-hero-title text-sm/6 text-2xl text-[length:var(--x)]" />`, ["restyle: <Button> text-micro md:text-hero-title text-sm/6 text-2xl text-[length:var(--x)]"]],
    ["a constant on a stock component", `${STOCK}const FIELD = "mt-1 border bg-surface";\n<Button className={FIELD} />`, ["restyle: <Button> border bg-surface"]],
    ["one entry of a constant, and a constant in a constant", `${STOCK}const EDGE = "border";\nconst LOOKS = { on: cn(EDGE, "bg-card"), off: "shadow-sm" };\n<Button className={open ? LOOKS.on : "p-2"} />`, ["restyle: <Button> border bg-card"]],
    ["one entry of a constant with a type", `${STOCK}const LOOKS = { on: "bg-card", off: "shadow-sm" } as const;\nconst EDGES = ({ "on": "border", off: "font-bold" } as const) satisfies Record<string, string>;\n<Button className={cn(LOOKS.on, EDGES.on)} />`, ["restyle: <Button> bg-card border"]],
    ["all entries when the code selects one", `${STOCK}const LOOKS = { on: "bg-card", off: "shadow-sm" };\n<Button className={LOOKS[state]} />`, ["restyle: <Button> bg-card shadow-sm"]],
    ["a function of the file", `${STOCK}const look = (on) => cn("p-2", on && "font-bold");\nfunction edge() { return "rounded-md"; }\n<Button className={cn(look(true), edge())} />`, ["restyle: <Button> font-bold rounded-md"]],
    ["capitals beside a token that can only be a class", 'const a = "uppercase tracking-wide"; const b = ["md:uppercase"]; const c = open ? "uppercase [&_p]:mt-1" : "";', ["letters: uppercase", "letters: tracking-wide", "letters: md:uppercase", "letters: uppercase"]],
    ["the wide steps of Tailwind", '<p className="tracking-wide md:tracking-wider tracking-widest!" />', ["letters: tracking-wide", "letters: md:tracking-wider", "letters: tracking-widest!"]],
    ["each class list in a text of HTML, with its last class", 'const a = `<div class="p-1">Copy the text, uppercase</div><div class="my-3 rounded-lg border bg-card"><p class="uppercase"></p>${rows}</div>`; const b = \'<b class="text-[11px]">\';', ["frame: my-3 rounded-lg border bg-card", "letters: uppercase", "size: text-[11px]"]],
    ["the words of a style value", 'const a = { textTransform: "capitalize", fontSize: "x-small" };', ['letters: textTransform: "capitalize"', 'size: fontSize: "x-small"']],
    ["the same component under another name", 'import { Badge as Pill } from "../ui/badge";\n<Pill className="text-xs" />', ["restyle: <Pill> text-xs"]],
  ])("counts %s", (_name, source, found) => {
    expect(kinds(source)).toEqual(found);
  });

  it.each([
    ["the scale and the corners of the theme", '<p className="text-xs rounded-lg shadow-sm tracking-tight" />'],
    ["a value that names a token", '<p className="rounded-[calc(var(--radius)-2px)] shadow-[var(--shadow-card)]" style={{ borderRadius: "var(--radius)" }} />'],
    ["a colour in brackets", '<p className="text-[color:var(--x)] text-[#112233]" />'],
    ["inherit, none, normal and 0", '<p className="rounded-[inherit]" style={{ boxShadow: "none", letterSpacing: "normal", borderRadius: 0 }} />'],
    ["a text that is no class list", '<Field label="uppercase text-[11px]" />'],
    ["such a text in an expression", '<Field label={"uppercase text-[11px]"} hint={open ? `uppercase ${name}` : "rounded-[10px]"} names={["uppercase"]} />'],
    ["a sentence", 'const a = "Use uppercase letters"; toast("Write it in uppercase."); toast("Use uppercase letters!");'],
    ["a word in an error", 'throw new Error("packageName must not contain uppercase letters");'],
    ["the small label of the theme, and a tight step", '<p className="label-font label-case label-weight-600 label-tracking-widest tracking-kicker tracking-tight" />'],
    ["a word in the text of an element", '<p>{open ? "uppercase letters only" : ""}</p>'],
    ["a label with the name of a style property", 'const LABELS = { borderRadius: "Corner radius", fontSize: "Font size" };'],
    ["a frame from two elements of HTML", 'const a = `<div class="rounded-lg border"><pre class="bg-muted p-4">text-[11px]</pre></div>`;'],
    ["the type of a value", 'type Case = "uppercase" | "lowercase";'],
    ["a name that is no type size", `${STOCK}<Button className="text-center text-foreground text-balance text-[length:inherit]" />`],
    ["a constant with a place and room, and the question of a condition", `${STOCK}const FIELD = "mt-1 w-40";\nconst kind = "border";\n<Button className={cn(FIELD, kind === "shadow-sm" && "p-2")} />`],
    ["a comment", "// text-[11px] uppercase\nconst a = 1;"],
    ["an edge and a ground without a corner", '<div className="border bg-surface p-4" />'],
    ["a round sign", '<span className="size-6 rounded-full border bg-surface" />'],
    ["a stock component with a place and room of its own", 'import { Button } from "@/components/ui/button";\n<Button className="mt-2 w-full flex-1 gap-2 px-3 text-muted-foreground" />'],
    ["a stock component without its edge", 'import { Input } from "@/components/ui/input";\n<Input className="border-0" />'],
    ["a skeleton", 'import { Skeleton } from "@/components/ui/skeleton";\n<Skeleton className="h-4 w-20 rounded-lg" />'],
    ["a component of the application", 'import { PageHeader } from "@/components/page-header";\n<PageHeader className="text-xs" />'],
    ["a frame that a state draws", '<div className="rounded-lg hover:border hover:bg-surface" />'],
  ])("does not count %s", (_name, source) => {
    expect(kinds(source)).toEqual([]);
  });

  it("reads a constant that the file imports, also through a second file", () => {
    const files = {
      "./a": 'export { FIELD as ROW } from "./b";',
      "./b": 'const EDGE = "border";\nexport const FIELD = `${EDGE} bg-card mt-1`;',
    };
    expect(kinds(`${STOCK}import { ROW } from "./a";\n<Button className={ROW} />`, files)).toEqual(["restyle: <Button> bg-card border"]);
    expect(kinds(`${STOCK}import { ROW } from "elsewhere";\n<Button className={ROW} />`, files)).toEqual([]);
  });

  it("reads one entry of a constant that the file imports, with the names of the file it stands in", () => {
    const files = {
      "./a": 'export { LOOKS as STYLES } from "./b";',
      "./b": 'const EDGE = "border";\nexport const LOOKS = { on: `${EDGE} bg-card`, off: "shadow-sm" } as const;',
      "./round": 'export { ROW } from "./round";',
    };
    expect(kinds(`${STOCK}import { LOOKS } from "./b";\n<Button className={LOOKS.on} />`, files)).toEqual(["restyle: <Button> bg-card border"]);
    expect(kinds(`${STOCK}import { STYLES } from "./a";\n<Button className={STYLES.off} />`, files)).toEqual(["restyle: <Button> shadow-sm"]);
    expect(kinds(`${STOCK}import { ROW } from "./round";\n<Button className={cn(ROW, ROW.on, STYLES.on)} />`, files)).toEqual([]);
  });

  // A `.ts` file cannot write JSX.
  it.each([
    ["a class list", 'createElement(Button, { variant: "outline", className: "p-2 rounded-md border-warning bg-warning/10 font-bold" }, "On")', ["restyle: <Button> rounded-md border-warning bg-warning/10 font-bold"]],
    ["a constant, a condition and `cn()`", 'const EDGE = "border";\nReact.createElement<Props>(Button, { ...props, "className": cn(EDGE, on ? "bg-card" : "p-2") } as Props)', ["restyle: <Button> border bg-card"]],
    ["the constant `className`", 'const className = "shadow-sm";\ncreateElement(Button, { className })', ["restyle: <Button> shadow-sm"]],
    ["one in another", 'createElement("div", { className: "flex" }, createElement(Button, { className: "text-xs" }))', ["restyle: <Button> text-xs"]],
    ["no look", 'createElement(Button, { className: "capitalize text-warning" })', []],
    ["no class list", "createElement(Button, { variant });\ncreateElement(Button, null);\ncreateElement(Button)", []],
    ["an own element", 'createElement("div", { className: "border" })', []],
  ])("reads `createElement` of a stock component like JSX: %s", (_name, source, found) => {
    expect(scan.findHandStyles(`${STOCK}${source};`, "sample.ts").map((f) => `${f.kind}: ${f.literal}`)).toEqual(found);
  });

  it("does not read the stock components, the fixtures and stylesheets", () => {
    expect(["src/components/ui/card.tsx", "packages/sdk-ui/src/ui/card.tsx", "src/app/design-fixtures/a.tsx", "src/app/globals.css"].filter(scan.isScanned)).toEqual([]);
    expect(["src/components/page-header.tsx", "src/lib/a.ts"].filter(scan.isScanned)).toHaveLength(2);
  });
});

describe("the baseline", () => {
  const files = { "a.tsx": { size: 2 } };
  const totals = { size: 2, letters: 0, corner: 0, shadow: 0, frame: 0, round: 0, restyle: 0 };

  it("names a count that grew, one that shrank, and a new file", () => {
    const now = { totals: { ...totals, size: 1, frame: 1 }, files: { "a.tsx": { size: 1 }, "b.tsx": { frame: 1 } } };
    expect(scan.compareWithBaseline(now, { totals, files }).map((c) => `${c.change} ${c.file} ${c.kind}`)).toEqual([
      "shrank a.tsx size",
      "grew b.tsx frame",
      "shrank (total) size",
      "grew (total) frame",
    ]);
  });

  it("finds a place that moved from one file to another", () => {
    const moved = { totals, files: { "b.tsx": { size: 2 } } };
    expect(scan.compareWithBaseline(moved, { totals, files })).toHaveLength(2);
  });

  it("equals the working tree: no component gains a style by hand", () => {
    const inv = scan.inventory(REPO_ROOT);
    expect(Object.keys(inv.files).length).toBeGreaterThan(0);
    const baseline = JSON.parse(readFileSync(join(REPO_ROOT, scan.BASELINE_REL), "utf8"));
    expect(scan.compareWithBaseline(inv, baseline)).toEqual([]);
  }, 60_000);
});
