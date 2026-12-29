// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { Command, CommandInput } from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

afterEach(cleanup);

it("hides focused placeholders except in the search of an open list", () => {
  const css = readFileSync(path.join(__dirname, "../globals.css"), "utf8");
  const rule = css.match(/([^{}]*::placeholder)\s*\{\s*color:\s*transparent\s*;?\s*\}/);
  if (!rule) throw new Error("Missing transparent placeholder rule");
  const selector = rule[1].replaceAll("::placeholder", "").trim();

  const { getByPlaceholderText } = render(
    <>
      <Command>
        <CommandInput placeholder="Search" />
        <Input placeholder="Search people" />
      </Command>
      <Input placeholder="Component" />
      <Textarea placeholder="Notes" />
    </>,
  );

  for (const hint of ["Search", "Search people", "Component", "Notes"]) {
    const field = getByPlaceholderText(hint);
    field.focus();
    expect(document.activeElement).toBe(field);
    expect(field.matches(selector), hint).toBe(!hint.startsWith("Search"));
  }
});
