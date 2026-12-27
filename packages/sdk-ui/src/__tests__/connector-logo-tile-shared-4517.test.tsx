// @vitest-environment jsdom
/**
 * cinatra#4517 — the connector logo tile (spec app-connectors §I, cinatra#5714)
 * is ONE component, drawn by both places that show a declared logo: the
 * /connectors card and the AI provider step of setup.
 *
 *   pnpm exec vitest run --config vitest.config.ts --no-coverage packages/sdk-ui/src/__tests__/connector-logo-tile-shared-4517.test.tsx
 *
 * The two callers are read as source (the setup page is a server component
 * with heavy seams; the rendered classes of each place are pinned by their own
 * suites). The component itself is rendered, so the sizes and rules each place
 * draws today are pinned here too.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

afterEach(cleanup);

const ROOT = process.cwd();
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

const CARD = "packages/connectors/src/connectors-client.tsx";
const STEP = "src/app/setup/model/page.tsx";
const TILE = "packages/sdk-ui/src/connector-logo-tile.tsx";
const IMPORT = /import\s*\{[^}]*\bConnectorLogoTile\b[^}]*\}\s*from\s+["']@cinatra-ai\/sdk-ui\/icons["']/;

describe("cinatra#4517 — both places draw the shared logo tile", () => {
  it("the /connectors card and the setup provider step both draw <ConnectorLogoTile>", () => {
    for (const file of [CARD, STEP]) {
      const text = read(file);
      expect(text, `${file} imports the shared tile`).toMatch(IMPORT);
      expect(text, `${file} draws the shared tile with a logo`).toMatch(/<ConnectorLogoTile\b[^>]*\blogo=\{/);
    }
  });

  it("neither place draws an image of its own: a declared logo's <img> stands in the tile only", () => {
    for (const file of [CARD, STEP]) {
      expect(read(file), `${file} draws an image beside the tile's`).not.toMatch(/<(?:img|Image)\b/);
    }
  });

  // Read from the modules as they load, not from their text: a re-export under
  // any spelling (by name, renamed, or `export * from "./icons"`) is seen.
  it("the tile lives in sdk-ui, is what the icons subpath exports and is not a root barrel export", async () => {
    expect(existsSync(path.join(ROOT, TILE)), "the shared tile exists").toBe(true);
    const specifiers = ["../connector-logo-tile", "@cinatra-ai/sdk-ui/icons", "@cinatra-ai/sdk-ui"];
    const [own, icons, root] = (await Promise.all(specifiers.map((s) => import(/* @vite-ignore */ s)))) as Array<
      Record<string, unknown>
    >;
    expect(typeof own.ConnectorLogoTile).toBe("function");
    expect(icons.ConnectorLogoTile).toBe(own.ConnectorLogoTile);
    expect(Object.keys(root), "the root barrel loaded its exports").toContain("PageHeader");
    expect(Object.keys(root)).not.toContain("ConnectorLogoTile");
    expect(Object.values(root)).not.toContain(own.ConnectorLogoTile);
  }, 120_000);
});

describe("cinatra#4517 — the shared tile keeps what each place drew", () => {
  async function load() {
    expect(existsSync(path.join(ROOT, TILE)), "the shared tile exists").toBe(true);
    // Through the package's own export, by a specifier the bundler cannot read
    // ahead of time, so a tree without the tile fails the assertion above and
    // not the module graph.
    const specifier = "@cinatra-ai/sdk-ui/icons";
    return (await import(/* @vite-ignore */ specifier)).ConnectorLogoTile as typeof import("../connector-logo-tile").ConnectorLogoTile;
  }
  const LOGO = "data:image/svg+xml;utf8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";

  it("the card size is the 40px tile of the spec on a div; the setup size is 32px on a span", async () => {
    const Tile = await load();
    const { container } = render(
      <>
        <Tile as="div" logo={LOGO} />
        <Tile size="step" logo={LOGO} aria-hidden />
      </>,
    );
    const [card, step] = Array.from(container.children) as HTMLElement[];
    expect(card.tagName).toBe("DIV");
    expect(card.className).toBe(
      "flex h-10 w-10 items-center justify-center rounded-[var(--connector-logo-radius,var(--radius-xl))] border border-line bg-logo-tile text-brand-navy",
    );
    expect(card.getAttribute("aria-hidden")).toBeNull();
    expect(step.tagName).toBe("SPAN");
    expect(step.className).toBe(
      "flex size-8 shrink-0 items-center justify-center rounded-md border border-line bg-logo-tile text-brand-navy",
    );
    expect(step.getAttribute("aria-hidden")).toBe("true");
    for (const tile of [card, step]) {
      expect(tile.getAttribute("data-slot")).toBe("connector-logo-tile");
      const img = tile.querySelector("img") as HTMLImageElement;
      expect(img.getAttribute("src")).toBe(LOGO);
      expect(img.getAttribute("alt")).toBe("");
      expect(img.getAttribute("aria-hidden")).toBe("true");
      expect(img.className).toBe("size-5 object-contain");
    }
  });

  it("draws the caller's fallback when no logo is declared", async () => {
    const Tile = await load();
    const { container } = render(
      <Tile as="div" logo={null}>
        <svg data-testid="fallback-mark" />
      </Tile>,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[data-testid="fallback-mark"]')).not.toBeNull();
  });

  it("a declared logo suppresses the caller's fallback when both are given", async () => {
    const Tile = await load();
    const { container } = render(
      <Tile as="div" logo={LOGO}>
        <svg data-testid="fallback-mark" />
      </Tile>,
    );
    const tile = container.firstElementChild as HTMLElement;
    expect(tile.children).toHaveLength(1);
    expect(tile.firstElementChild?.tagName).toBe("IMG");
    expect(tile.firstElementChild?.getAttribute("src")).toBe(LOGO);
    expect(container.querySelector('[data-testid="fallback-mark"]')).toBeNull();
  });

  it("shows the first letter of the name as a capital when there is no logo and no fallback", async () => {
    const Tile = await load();
    const { container } = render(
      <>
        <Tile as="div" name="plane" />
        <Tile size="step" logo={null} name="plane" />
      </>,
    );
    const [card, step] = Array.from(container.children) as HTMLElement[];
    for (const [tile, size] of [
      [card, "text-[17px]"],
      [step, "text-sm"],
    ] as const) {
      expect(tile.textContent).toBe("P");
      expect(tile.firstElementChild?.className).toBe(`font-sans ${size} text-logo-tile-foreground leading-none font-semibold`);
      // app-extensions §I.2: the avatar type on every tile; the retro theme restyles this slot.
      expect(tile.firstElementChild?.getAttribute("data-slot")).toBe("extension-card-letter");
    }
  });

  it("a declared logo or the caller's fallback suppresses the letter", async () => {
    const Tile = await load();
    const { container } = render(
      <>
        <Tile logo={LOGO} name="plane" />
        <Tile name="plane">
          <svg data-testid="fallback-mark" />
        </Tile>
      </>,
    );
    const [withLogo, withFallback] = Array.from(container.children) as HTMLElement[];
    expect(withLogo.textContent).toBe("");
    expect(withLogo.querySelector("img")).not.toBeNull();
    expect(withFallback.textContent).toBe("");
    expect(withFallback.querySelector('[data-testid="fallback-mark"]')).not.toBeNull();
  });
});
