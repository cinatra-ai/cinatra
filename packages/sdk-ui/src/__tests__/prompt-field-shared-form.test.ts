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

  it("emits a conformance id only when the host asks for one", () => {
    expect(SOURCE).toMatch(/\n\s*conformanceId\?: string;/);
    expect(SOURCE).toContain(
      '{...(conformanceId ? { "data-conformance-id": conformanceId } : {})}',
    );
  });
});
