// cinatra#7120 — the action column of the agent card and of the assistant row,
// as a browser draws it.
//
// The classes a card carries say nothing about what fits: a site name without a
// space kept its full width inside a wrapping row and ran out of the 208px
// column, where the card cuts it. So the real cards are rendered, styled with the
// product stylesheet and measured.
//
// Two legs. The measurement needs a browser and runs with E2E_STEPS_UNIT_BROWSER=1
// (the step tests job sets it and passes only when every case passed). Layout has
// no page double, so the leg that runs everywhere reads what the compiled
// stylesheet declares for the classes the drawn elements carry.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/marketplace-detail-actions", () => ({
  getAgentMarketplaceDetailAction: async () => ({ status: "error", message: "stub" }),
}));

const inBrowser = process.env.E2E_STEPS_UNIT_BROWSER === "1";
const SITE_NAME = "MarketingSiteNorthAmericaProductionAndStagingMirrorInstance1";
// The width the app gives the list: the viewport less the sidebar (from md) and the page gutters.
const VIEWPORTS = [
  { width: 1440, sidebar: 256 },
  { width: 1024, sidebar: 256 },
  { width: 768, sidebar: 256 },
  { width: 360, sidebar: 0 },
];

const require = createRequire(resolve("package.json"));
const postcss = createRequire(require.resolve("@tailwindcss/postcss"))("postcss");

/** The product stylesheet, compiled as the application build compiles it. */
let compiled = null;
function productCss() {
  const from = resolve("src/app/globals.css");
  compiled ??= postcss([require("@tailwindcss/postcss")()])
    .process(readFileSync(from, "utf8"), { from })
    .then((result) => result.css);
  return compiled;
}

/** Every declaration the stylesheet makes for one of an element's classes, as "property: value". */
function declared(css, element) {
  const selectors = new Set([...element.classList].map((name) => `.${name.replace(/[^\w-]/g, "\\$&")}`));
  const found = [];
  postcss.parse(css).walkRules((rule) => {
    if (selectors.has(rule.selector)) rule.walkDecls((decl) => found.push(`${decl.prop}: ${decl.value}`));
  });
  return found;
}

async function cards() {
  const { ScopeAssistantsTab } = await import("@/components/scope-surfaces/scope-assistants-tab");
  const { AgentAllCard } = await import("@/components/extensions/agent-all-card");
  const assistant = createElement(ScopeAssistantsTab, {
    rows: [
      {
        key: "s",
        packageName: "@acme/site-assistant",
        vendor: "acme",
        slug: "site-assistant",
        displayName: "Site Assistant",
        description: "Answers on the connected sites.",
        remoteCapable: true,
        chatHref: "/chat",
        settingsHref: "/teams/t/assistants/acme/site-assistant/settings",
        version: null,
        status: "active",
        remoteInstances: [
          { instanceId: "site-1", name: SITE_NAME, localChatHref: "/chat?site=1", remoteHref: "https://site.example/wp-admin" },
        ],
      },
    ],
  });
  const agent = createElement(AgentAllCard, {
    row: {
      key: "a",
      name: "Draft Writer",
      description: "Writes drafts.",
      host: "local",
      runHref: "/agents/acme/draft-writer/new",
      packageName: "@acme/draft-writer",
      detailHref: "/configuration/marketplace/acme/draft-writer",
      settingsHref: "/workspace/agents/acme/draft-writer/settings",
    },
  });
  return renderToStaticMarkup(createElement(Fragment, null, assistant, agent));
}

describe("the card action column, as the product stylesheet declares it [stylesheet]", () => {
  it("lets a site name break anywhere, gives the links their own padding and the column 208px", async () => {
    const { JSDOM } = require("jsdom");
    const { document } = new JSDOM(await cards()).window;
    const css = await productCss();
    const name = [...document.querySelectorAll("span")].find((span) => span.textContent === SITE_NAME);
    const linkRow = document.querySelector('[data-slot="scope-assistant-settings"]').parentElement;

    expect(declared(css, name)).toContain("overflow-wrap: anywhere");
    expect(declared(css, linkRow).some((line) => line.startsWith("padding-inline:"))).toBe(true);
    expect(declared(css, linkRow.parentElement)).toContain("width: 208px");
  }, 180_000);
});

describe.skipIf(!inBrowser)(`the card action column, drawn [${inBrowser ? "browser" : "skipped: set E2E_STEPS_UNIT_BROWSER=1"}]`, () => {
  let browser;
  let html;
  beforeAll(async () => {
    const { chromium } = await import("@playwright/test");
    const [css, body] = [await productCss(), await cards()];
    html = (sidebar) =>
      `<!doctype html><html data-theme="neutral"><head><meta name="viewport" content="width=device-width"><style>${css}</style></head>` +
      `<body><main style="margin-left:${sidebar}px;padding:16px;display:grid;gap:16px">${body}</main></body></html>`;
    browser = await chromium.launch();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
  });

  it.each(VIEWPORTS)("keeps a 60-character site name, both buttons and both links inside the column and its padding at $width", async ({ width, sidebar }) => {
    expect(SITE_NAME).toHaveLength(60);
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.setContent(html(sidebar));
    const drawn = await page.evaluate((siteName) => {
      const box = (el) => el.getBoundingClientRect();
      return [...document.querySelectorAll('[data-slot="installed-extension-card"]')].map((card) => {
        const settings = card.querySelector('[data-slot$="-settings"]');
        const column = settings.parentElement.parentElement;
        const style = getComputedStyle(column);
        const pad = [parseFloat(style.paddingLeft), parseFloat(style.paddingRight)];
        const inner = { left: box(column).left + pad[0], right: box(column).right - pad[1] };
        // An element box can be narrower than what it draws (a shrunk span
        // whose text runs on), so each part is as wide as its box AND its
        // drawn text and icons.
        const extent = (el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const boxes = [box(el), ...range.getClientRects()];
          return { left: Math.min(...boxes.map((r) => r.left)), right: Math.max(...boxes.map((r) => r.right)) };
        };
        const name = [...column.querySelectorAll("span")].find((s) => s.textContent === siteName);
        const controls = [...column.querySelectorAll("a, button")];
        return {
          cut: box(column).right - box(card).right,
          pad,
          parts: [...(name ? [name] : []), ...controls].map((el) => ({
            text: el.textContent.trim(),
            width: box(el).width,
            left: extent(el).left - inner.left,
            right: inner.right - extent(el).right,
          })),
        };
      });
    }, SITE_NAME);
    await page.close();

    expect(drawn.map((card) => card.parts.map((part) => part.text))).toEqual([
      [SITE_NAME, "Chat locally", "Remote chat", "Settings", "More details"],
      ["Run", "Settings", "More details"],
    ]);
    for (const card of drawn) {
      expect(card.cut, "the column runs past the card").toBeLessThanOrEqual(0.5);
      expect(Math.min(...card.pad), "the column lost its side padding").toBeGreaterThanOrEqual(16);
      for (const part of card.parts) {
        expect(part.width, `${part.text} is not drawn`).toBeGreaterThan(0);
        expect(part.left, `${part.text} runs out of the column on the left`).toBeGreaterThanOrEqual(-0.5);
        expect(part.right, `${part.text} runs out of the column on the right`).toBeGreaterThanOrEqual(-0.5);
      }
    }
  });
});
