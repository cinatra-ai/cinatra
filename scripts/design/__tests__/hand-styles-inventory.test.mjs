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

const kinds = (source) => scan.findHandStyles(source).map((f) => `${f.kind}: ${f.literal}`);

describe("the counting method", () => {
  it("loads without running its command line", () => {
    expect(loadError?.message).toBeUndefined();
    expect(typeof scan.findHandStyles).toBe("function");
  });

  it.each([
    ["a class list", '<p className="text-[11px] md:uppercase tracking-[0.12em]" />', ["size: text-[11px]", "letters: md:uppercase", "letters: tracking-[0.12em]"]],
    ["a cn() list and a constant", 'const a = cn("rounded-[10px]", open && "hover:shadow-[0_1px_2px_#000]"); const b = "rounded-t-[4px]";', ["corner: rounded-[10px]", "shadow: hover:shadow-[0_1px_2px_#000]", "corner: rounded-t-[4px]"]],
    ["a template text", "const a = `text-[0.7rem] ${size}`;", ["size: text-[0.7rem]"]],
    ["style properties", '<p style={{ fontSize: 11, textTransform: "uppercase", boxShadow: "0 1px 2px #000", borderRadius: "10px" }} />', ["size: fontSize: 11", 'letters: textTransform: "uppercase"', 'shadow: boxShadow: "0 1px 2px #000"', 'corner: borderRadius: "10px"']],
    ["a card frame", '<div className="rounded-lg border border-line bg-surface-strong p-4" />', ["frame: rounded-lg border border-line bg-surface-strong p-4"]],
    ["a circle", '<span className="flex size-9 items-center rounded-full bg-muted" />', ["round: flex size-9 items-center rounded-full bg-muted"]],
    [
      "a stock component with another look, once for each component",
      'import { Button } from "@/components/ui/button";\n<Button className={cn("w-full bg-surface", open ? "hover:rounded-lg" : "p-2")} />',
      ["restyle: <Button> bg-surface hover:rounded-lg"],
    ],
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

  it("does not read the stock components, the fixtures and other files than .tsx", () => {
    expect(["src/components/ui/card.tsx", "packages/sdk-ui/src/ui/card.tsx", "src/app/design-fixtures/a.tsx", "src/lib/a.ts"].filter(scan.isScanned)).toEqual([]);
    expect(scan.isScanned("src/components/page-header.tsx")).toBe(true);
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
