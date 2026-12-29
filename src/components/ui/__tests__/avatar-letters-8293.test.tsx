// @vitest-environment jsdom
//
// The letters of an avatar (cinatra#8293): 14/32 of its width in every size, so
// 10.5px in 24, 14px in 32 and 17.5px in 40.
//
// This test compiles the classes of the two avatar files with Tailwind and
// calculates the size from the rules. It does not measure what a browser draws.
//
//   pnpm exec vitest run src/components/ui/__tests__/avatar-letters-8293.test.tsx

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { cleanup, render } from "@testing-library/react";
import { compile } from "tailwindcss";
import { afterEach, describe, expect, it } from "vitest";

import * as app from "@/components/ui/avatar";
import * as shared from "../../../../packages/sdk-ui/src/ui/avatar";

afterEach(cleanup);

/** The values that the classes of an element give to one property. */
async function valuesOf(element: HTMLElement, property: string): Promise<string[]> {
  const theme = readFileSync(resolve(process.cwd(), "node_modules/tailwindcss/theme.css"), "utf8");
  const { build } = await compile(`${theme}\n@tailwind utilities;`);
  const css = build([...element.classList]);
  return [...css.matchAll(new RegExp(`(?<![\\w-])${property}: ([^;]+);`, "g"))].map((found) => found[1]!);
}

describe.each([
  ["src/components/ui", app],
  ["packages/sdk-ui/src/ui", shared],
])("the avatar of %s", (_directory, { Avatar, AvatarFallback }) => {
  it.each([
    ["sm", "data-[size=sm]:size-6", 24, 10.5],
    ["default", "size-8", 32, 14],
    ["lg", "data-[size=lg]:size-10", 40, 17.5],
  ] as const)("in the size %s (%s) is %ipx wide and has letters of %fpx", async (size, step, width, letters) => {
    const { container } = render(<Avatar size={size}><AvatarFallback>AL</AvatarFallback></Avatar>);
    const avatar = container.querySelector<HTMLElement>('[data-slot="avatar"]')!;
    const fallback = container.querySelector<HTMLElement>('[data-slot="avatar-fallback"]')!;
    expect([avatar.dataset.size, avatar.classList.contains(step)]).toEqual([size, true]);

    // One size for the letters, as a share of the width of the avatar.
    expect(await valuesOf(avatar, "container-type")).toEqual(["inline-size"]);
    const sizes = await valuesOf(fallback, "font-size");
    expect(sizes).toEqual(["43.75cqi"]);
    expect((parseFloat(sizes[0]!) / 100) * width).toBe(letters);

    expect(await valuesOf(fallback, "line-height")).toEqual(["1"]);
    // The part states no weight. The letters have the 400 of the page.
    expect(await valuesOf(fallback, "font-weight")).toEqual([]);
  });
});
