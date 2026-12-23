// @vitest-environment jsdom
// red-first-expect: Cannot find
/**
 * The conformance card of the vendor application trader question
 * (surface: vendor-application-trader-question) draws the shipped form inline
 * in two fixed states: unanswered with its inline refusal, and answered.
 */
import * as React from "react";
import { act } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyVendorApplicationAction } from "../../../configuration/environment/vendor-application-actions";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../../configuration/environment/vendor-application-actions", () => ({
  applyVendorApplicationAction: vi.fn(),
}));

if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIXTURE_MODULE = "../vendor-application-trader-fixture";

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function renderFixture(): Promise<HTMLElement> {
  // A runtime import: before the card exists the file still loads, and each
  // test fails on the missing module rather than the whole file.
  const { VendorApplicationTraderFixture } = (await import(/* @vite-ignore */ FIXTURE_MODULE)) as {
    VendorApplicationTraderFixture: () => React.ReactElement;
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<VendorApplicationTraderFixture />));
  return container;
}

describe("vendor application trader question conformance card", () => {
  it("draws the unanswered state with its inline refusal and no answer selected", async () => {
    const c = await renderFixture();
    const s = c.querySelector('[data-surface-id="vendor-application-trader-question"] [data-state="unanswered"]')!;
    expect(s).not.toBeNull();
    expect(s.textContent ?? "").toContain("Do you act as a trader?");
    expect(s.querySelector('[data-slot="field-error"]')?.textContent ?? "").toContain("Answer whether you act as a trader.");
    expect(s.querySelector("#fixture-unanswered-vendor-trader-yes")?.getAttribute("aria-checked")).toBe("false");
    expect(s.querySelector("#fixture-unanswered-vendor-trader-no")?.getAttribute("aria-checked")).toBe("false");
  });

  it("draws the answered state with Yes selected and no refusal", async () => {
    const c = await renderFixture();
    const s = c.querySelector('[data-state="answered"]')!;
    expect(s.querySelector("#fixture-answered-vendor-trader-yes")?.getAttribute("aria-checked")).toBe("true");
    expect(s.querySelector('[data-slot="field-error"]')).toBeNull();
  });

  it("gives every field id of the page once", async () => {
    const c = await renderFixture();
    const ids = Array.from(c.querySelectorAll("[id]")).map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is mounted on the conformance page", () => {
    const page = readFileSync(join(process.cwd(), "src/app/design-fixtures/conformance/page.tsx"), "utf8");
    expect(page).toContain("<VendorApplicationTraderFixture />");
  });
});

describe("vendor application trader conformance card never posts", () => {
  it("calls no server action when either card is submitted", async () => {
    const c = await renderFixture();
    const submits = Array.from(c.querySelectorAll('button[type="submit"]')) as HTMLButtonElement[];
    expect(submits).toHaveLength(2);
    expect(submits.every((b) => !b.disabled)).toBe(true);
    await act(async () => {
      for (const b of submits) b.click();
      for (const form of Array.from(c.querySelectorAll("form"))) form.requestSubmit();
    });
    expect(applyVendorApplicationAction).not.toHaveBeenCalled();
  });
});
