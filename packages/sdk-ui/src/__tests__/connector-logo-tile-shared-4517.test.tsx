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
      expect(text, `${file} draws the shared tile`).toMatch(/<ConnectorLogoTile\b/);
    }
  });

  it("neither place keeps its own copy of the tile's rules", () => {
    for (const file of [CARD, STEP]) {
      const text = read(file);
      // `bg-logo-tile` on a single-mark tile and the contained 20px mark are the
      // tile's own rules. (The paired-logo tile of the card is a different
      // element and keeps its own class list.)
      expect(text, `${file} draws its own 20px mark`).not.toMatch(/size-5 object-contain/);
      expect(text, `${file} spells the tile's slot name`).not.toMatch(/<(?:div|span)\s+data-slot="connector-logo-tile"/);
    }
  });

  it("the tile lives in sdk-ui, passes through the icons subpath and is not in the root barrel", () => {
    expect(existsSync(path.join(ROOT, TILE))).toBe(true);
    expect(read("packages/sdk-ui/src/icons.tsx")).toMatch(/export\s*\{\s*ConnectorLogoTile\s*\}\s*from\s*["']\.\/connector-logo-tile["']/);
    expect(read("packages/sdk-ui/src/index.ts")).not.toMatch(/connector-logo-tile/);
  });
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
      "flex h-10 w-10 items-center justify-center rounded-control border border-line bg-logo-tile text-brand-navy",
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
    expect(container.querySelector('[data-testid="fallback-mark"]')).toBeNull();
  });
});
