// @vitest-environment jsdom
// red-first-expect: Cannot find
/**
 * The conformance cards of the two vendor registration forms with the trader
 * question (surfaces: setup-name-trader-question and
 * marketplace-register-trader-question) draw the shipped forms in fixed states.
 */
import * as React from "react";
import { act } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestMarketplacePublishAction } from "../../../configuration/environment/marketplace-publish-actions";
import { saveInstanceIdentityAction } from "../../../setup/name/actions";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../../configuration/environment/marketplace-publish-actions", () => ({
  requestMarketplacePublishAction: vi.fn(),
}));
vi.mock("../../../setup/name/actions", () => ({ saveInstanceIdentityAction: vi.fn() }));

if (typeof globalThis.ResizeObserver === "undefined") {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIXTURE_MODULE = "../vendor-registration-trader-fixtures";
const QUESTION = "Do you act as a trader?";
const REFUSAL = "Answer whether you act as a trader.";

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
});

async function renderFixtures(): Promise<HTMLElement> {
  // A runtime import: before the cards exist the file still loads, and each
  // test fails on the missing module rather than the whole file.
  const fixtures = (await import(/* @vite-ignore */ FIXTURE_MODULE)) as {
    SetupNameTraderFixture: () => React.ReactElement;
    MarketplaceRegisterTraderFixture: () => React.ReactElement;
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <>
        <fixtures.SetupNameTraderFixture />
        <fixtures.MarketplaceRegisterTraderFixture />
      </>,
    ),
  );
  return container;
}

function state(container: HTMLElement, surface: string, name: string): HTMLElement {
  const section = container.querySelector<HTMLElement>(
    `[data-surface-id="${surface}"] [data-state="${name}"]:is(section)`,
  );
  expect(section).not.toBeNull();
  return section!;
}

describe.each([
  ["setup-name-trader-question", "Continue"],
  ["marketplace-register-trader-question", "Register as a vendor"],
])("conformance card %s", (surface, submitLabel) => {
  it("draws the asking state with no answer selected and no refusal", async () => {
    const s = state(await renderFixtures(), surface, "asking");
    expect(s.textContent).toContain(QUESTION);
    expect(s.textContent).toContain(submitLabel);
    expect(
      Array.from(s.querySelectorAll('[role="radio"]')).map((r) => r.getAttribute("aria-checked")),
    ).toEqual(["false", "false"]);
    expect(s.querySelector('[data-slot="field-error"]')).toBeNull();
  });

  it("draws the unanswered state with its inline refusal", async () => {
    const s = state(await renderFixtures(), surface, "unanswered");
    expect(s.querySelector('[data-slot="field-error"]')?.textContent).toBe(REFUSAL);
  });
});

describe("vendor registration conformance cards", () => {
  it("draws the registration form without the question once an answer is recorded", async () => {
    const s = state(await renderFixtures(), "marketplace-register-trader-question", "recorded");
    expect(s.textContent).not.toContain(QUESTION);
    expect(s.textContent).toContain("no further input is required.");
  });

  it("names every state in a visible label, all states drawn at once", async () => {
    const c = await renderFixtures();
    const labels = Array.from(c.querySelectorAll("section[data-state]")).map(
      (s) => s.querySelector(":scope > p:first-child")?.textContent,
    );
    expect(labels).toEqual([
      "Name form asking the trader question (state: asking)",
      "Name form with the trader question unanswered (state: unanswered)",
      "Registration form asking the trader question (state: asking)",
      "Registration form with the trader question unanswered (state: unanswered)",
      "Registration form with a recorded answer (state: recorded)",
    ]);
  });

  it("gives every field id once", async () => {
    const ids = Array.from((await renderFixtures()).querySelectorAll("[id]")).map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("calls no server action when a card is submitted", async () => {
    const c = await renderFixtures();
    const forms = Array.from(c.querySelectorAll("form"));
    expect(forms).toHaveLength(5);
    await act(async () => {
      for (const form of forms) {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      }
    });
    expect(saveInstanceIdentityAction).not.toHaveBeenCalled();
    expect(requestMarketplacePublishAction).not.toHaveBeenCalled();
  });

  it("is mounted on the conformance page", () => {
    const page = readFileSync(join(process.cwd(), "src/app/design-fixtures/conformance/page.tsx"), "utf8");
    expect(page).toContain("<SetupNameTraderFixture />");
    expect(page).toContain("<MarketplaceRegisterTraderFixture />");
  });
});
