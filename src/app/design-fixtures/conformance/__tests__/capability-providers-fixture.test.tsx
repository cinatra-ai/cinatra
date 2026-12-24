// @vitest-environment jsdom
// red-first-expect: Cannot find
/**
 * The conformance card of the provider choice section (surface:
 * capability-providers) draws the shipped section in three fixed states.
 */
import * as React from "react";
import { act } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHOSEN_PROVIDER_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";

const mocks = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("../../../../../packages/connectors/src/capability-provider-actions", () => ({
  setCapabilityProviderAction: mocks.save,
}));
vi.mock("@/components/search-param-toast", () => ({ SearchParamToast: () => null }));

if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIXTURE_MODULE = "../capability-providers-fixture";

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function renderFixture(): Promise<HTMLElement> {
  // A runtime import: before the card exists the file still loads, and each
  // test fails on the missing module rather than the whole file.
  const { CapabilityProvidersFixture } = (await import(/* @vite-ignore */ FIXTURE_MODULE)) as {
    CapabilityProvidersFixture: () => React.ReactElement;
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<CapabilityProvidersFixture />));
  return container;
}

describe("conformance card capability-providers", () => {
  it.each([
    ["automatic", "Blog", "Automatic", ["Automatic", "Harbor Blog", "Lantern Blog"]],
    ["chosen", "CRM", "Lantern CRM", ["Automatic", "Harbor CRM", "Lantern CRM"]],
    [
      "stored-not-usable",
      "Email",
      "Lantern Mail (not usable)",
      ["Automatic", "Harbor Mail", "Lantern Mail (not usable)"],
    ],
  ])("draws the %s state", async (name, label, shown, options) => {
    const state = (await renderFixture()).querySelector<HTMLElement>(
      `[data-surface-id="capability-providers"] section[data-state="${name}"]`,
    )!;
    expect(state.querySelector('[data-testid="capability-providers"] form p')?.textContent).toBe(label);
    expect(state.querySelector('[role="combobox"]')?.textContent).toBe(shown);
    expect(Array.from(state.querySelectorAll("option")).map((o) => o.text)).toEqual(options);
  });

  it("names every state in a visible label, all states drawn at once", async () => {
    const labels = Array.from((await renderFixture()).querySelectorAll("section[data-state]")).map(
      (s) => s.querySelector(":scope > p:first-child")?.textContent,
    );
    expect(labels).toEqual([
      "Provider choice left on automatic (state: automatic)",
      "Provider choice with a stored provider (state: chosen)",
      "Provider choice with a stored provider that is not usable (state: stored-not-usable)",
    ]);
  });

  it("draws each select without a style override, in a row that cannot overflow", async () => {
    const c = await renderFixture();
    const triggers = Array.from(c.querySelectorAll('[role="combobox"]'));
    expect(triggers).toHaveLength(3);
    for (const trigger of triggers) {
      expect([...trigger.classList]).toContain("w-full");
      expect(trigger.className).not.toMatch(/rounded-control|border-line|bg-surface-strong|px-4|py-3/);
    }
    for (const form of c.querySelectorAll("form")) {
      expect([...form.classList]).toContain("grid-cols-[minmax(0,1fr)]");
    }
  });

  it("posts no capability the host reads a choice for", async () => {
    const posted = Array.from(
      (await renderFixture()).querySelectorAll<HTMLInputElement>('input[name="capability"]'),
    ).map((input) => input.value);
    expect(posted).toHaveLength(3);
    const read: string[] = CHOSEN_PROVIDER_CAPABILITIES.map((entry) => entry.capability);
    expect(posted.filter((capability) => read.includes(capability))).toEqual([]);
  });

  it("is mounted on the conformance page", () => {
    const page = readFileSync(join(process.cwd(), "src/app/design-fixtures/conformance/page.tsx"), "utf8");
    expect(page).toContain("<CapabilityProvidersFixture />");
  });
});
