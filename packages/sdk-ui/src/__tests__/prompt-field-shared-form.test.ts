import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(
  path.join(__dirname, "..", "prompt-field.tsx"),
  "utf8",
);
const ROOT = path.join(__dirname, "..", "..", "..", "..");
const INPUT = readFileSync(path.join(ROOT, "src/components/ui/input.tsx"), "utf8");

describe("Shared prompt field", () => {
  const container = /data-slot="prompt-field"\s+className="([^"]+)"/.exec(SOURCE);
  const classes = (container?.[1] ?? "").split(" ");

  it("draws the prompt as the field primitive: filled, no visible edge, the 2xl radius, no shadow", () => {
    expect(container, "the container decides its look in one place").not.toBeNull();
    for (const stock of ["rounded-2xl", "border", "border-transparent", "bg-input/50"]) {
      expect(classes, stock).toContain(stock);
      expect(INPUT.split(/[\s"]+/), `the field primitive holds ${stock}`).toContain(stock);
    }
    expect(classes.filter((name) => /(^|:)shadow-/.test(name))).toEqual([]);
    expect(SOURCE).not.toContain("border-line-strong");
  });

  it("draws the focus of the text box as the field primitive does: the ring colour and a 3px ring at 30%", () => {
    for (const value of ["border-ring", "ring-3", "ring-ring/30"]) {
      expect(classes, value).toContain(`has-[[role=textbox]:focus-visible]:${value}`);
      expect(INPUT.split(/[\s"]+/), `the field primitive holds ${value}`).toContain(`focus-visible:${value}`);
    }
    // The focus of the plus or the send button is not the focus of the field.
    expect(classes.filter((name) => name.startsWith("focus-within:"))).toEqual([]);
  });

  it("keeps a 32px press area on the plus, which takes the 15px of its sign in the row", () => {
    const menu = /data-slot="prompt-field-menu"[\s\S]*?className=\{cn\(\s*"([^"]+)"/.exec(SOURCE)?.[1]?.split(" ");
    // 32px wide, 28px high as the line, with 8.5px of it outside the row on each side: 15px stay.
    for (const name of ["w-8", "h-7", "-mx-[8.5px]"]) expect(menu, name).toContain(name);
    expect(SOURCE).toContain('<Plus className="size-[15px]" />');
  });

  it("shows a text with its lines and spaces as they are, a pasted one too", () => {
    const text = /data-slot="prompt-field-text"[\s\S]*?className=\{cn\(\s*"([^"]+)"/.exec(SOURCE)?.[1]?.split(" ");
    expect(text).toContain("whitespace-pre-wrap");
  });

  it("emits a conformance id only when the host asks for one", () => {
    expect(SOURCE).toMatch(/\n\s*conformanceId\?: string;/);
    expect(SOURCE).toContain(
      '{...(conformanceId ? { "data-conformance-id": conformanceId } : {})}',
    );
  });
});
