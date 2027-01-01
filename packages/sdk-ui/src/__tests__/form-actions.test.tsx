// @vitest-environment jsdom
/**
 * The row of buttons that finish a form or a decision (cinatra#7880): at the
 * right end, the main button last, also when it is the only one.
 *
 *   pnpm exec vitest run packages/sdk-ui/src/__tests__/form-actions.test.tsx
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";

import { Button } from "../ui/button";

// Held in a variable so that the file also loads where the subpath is not
// declared, and each test then fails on the assertion that names it.
const SUBPATH = "@cinatra-ai/sdk-ui/form-actions";

/** Draws the row, imported by its public subpath, and returns its element. */
async function drawRow(main: ReactNode, others?: ReactNode): Promise<HTMLElement> {
  const manifest = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8"));
  expect(manifest.exports["./form-actions"], "the package offers no form-actions subpath").toBe("./src/form-actions.tsx");
  const { FormActions } = (await import(/* @vite-ignore */ SUBPATH)) as typeof import("@cinatra-ai/sdk-ui/form-actions");
  const { container } = render(<FormActions main={main}>{others}</FormActions>);
  const row = container.querySelector<HTMLElement>('[data-slot="form-actions"]');
  expect(row).not.toBeNull();
  return row!;
}

const labels = (row: HTMLElement) => [...row.querySelectorAll("button")].map((button) => button.textContent);

afterEach(cleanup);

it("puts the main button after the others, in the order of the document", async () => {
  const row = await drawRow(
    <Button>Approve</Button>,
    <>
      <Button>Cancel</Button>
      <Button>Deny</Button>
    </>,
  );
  expect(labels(row)).toEqual(["Cancel", "Deny", "Approve"]);
});

it("stands at the right end with one button and with more than one", async () => {
  for (const others of [undefined, <Button key="cancel">Cancel</Button>]) {
    const row = await drawRow(<Button>Save</Button>, others);
    expect(labels(row).at(-1)).toBe("Save");
    expect(row.classList.contains("flex")).toBe(true);
    expect(row.classList.contains("justify-end")).toBe(true);
    // In a narrow window the row wraps instead of running out of its card.
    expect(row.classList.contains("flex-wrap")).toBe(true);
    // No class turns the order round, so the Tab key follows the screen.
    expect([...row.classList].filter((name) => /reverse|order-/.test(name))).toEqual([]);
    cleanup();
  }
});
