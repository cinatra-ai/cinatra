/**
 * Control-token and portable-primitive parity (cinatra#3105, #3106, #3107).
 *
 *   pnpm exec vitest run src/app/__tests__/control-token-parity.test.ts
 *
 * Two hazards this batch has to answer, neither of which the per-defect suites
 * can see:
 *
 * 1. `--input` is BOTH a boundary and, through shadcn's `dark:bg-input/30`,
 *    `/50` and `/80`, a tinted control GROUND. Raising the boundary to the 3:1
 *    floor would have multiplied every one of those fills four-fold — a
 *    wholesale restyle of the dark form surface that nobody asked for. The
 *    fills therefore draw from their own `--input-fill`, pinned to the value
 *    `--input` carried before the boundary was raised, so the fills are
 *    unchanged in both themes.
 *
 * 2. The three defects each exist twice: once in the host at `src/`, once in
 *    the packages the app itself imports — the sdk-ui package ships the tab row
 *    and the popover and dropdown primitives that the connector setup pages and
 *    the prompt field render inside this same app shell. Fixing only the host
 *    copy leaves the reported defect on screen. The token layer itself has ONE
 *    home since cinatra#4726: packages/design/src/tokens.css, which
 *    src/app/globals.css imports and no longer mirrors.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { contrastAgainst } from "@/lib/color-contrast";

const NON_TEXT_FLOOR = 3;
const read = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");

const TOKENS = read("packages/design/src/tokens.css");

/** The declaration body of a top-level block, by its selector. */
function block(css: string, selector: string): string {
  const open = css.indexOf(`\n${selector} {\n`);
  if (open === -1) throw new Error(`no \`${selector}\` block`);
  const start = open + `\n${selector} {\n`.length;
  const end = css.indexOf("\n}\n", start);
  if (end === -1) throw new Error(`unterminated \`${selector}\` block`);
  return css.slice(start, end);
}

function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of body.replace(/\/\*[\s\S]*?\*\//g, "").split("\n")) {
    const m = /^\s*(--[\w-]+)\s*:\s*([^;]+);/.exec(line);
    if (m) out.set(m[1], m[2].trim());
  }
  return out;
}

/** Resolve a `var()` chain within a theme block, falling back to `:root`. */
function resolve(css: string, selector: string, name: string): string {
  const theme = declarations(block(css, selector));
  const root = declarations(block(css, ":root"));
  let value = theme.get(name) ?? root.get(name);
  for (let hop = 0; hop < 8; hop += 1) {
    const m = /^var\((--[\w-]+)\)$/.exec(value ?? "");
    if (!m) break;
    value = theme.get(m[1]) ?? root.get(m[1]);
  }
  if (!value) throw new Error(`${selector}: ${name} does not resolve`);
  return value;
}

describe("the control fill keeps its pre-#3107 value while the boundary rises", () => {
  for (const [label, css] of [["packages/design/src/tokens.css", TOKENS]] as const) {
    it(`${label}: --input-fill is the value --input carried before the fix, in every palette`, () => {
      // Light: the full navy, exactly as before. Dark: the 10% hairline the
      // fills were always tinted from.
      for (const selector of [".cinatra"]) {
        expect(declarations(block(css, selector)).get("--input-fill")).toBe("var(--line-strong)");
      }
      expect(declarations(block(css, ".dark")).get("--input-fill")).toBe("var(--line)");
    });

    it(`${label}: --input holds the strengthened control value, and --line-control reads it, in every palette`, () => {
      for (const selector of [".cinatra", ".dark"]) {
        expect(declarations(block(css, selector)).get("--line-control")).toBe("var(--input)");
      }
      expect(declarations(block(css, ".cinatra")).get("--input")).toBe("var(--line-strong)");
      expect(declarations(block(css, ".dark")).get("--input")).toBe("oklch(1 0 0 / 40%)");
    });

    it(`${label}: the dark control boundary clears the 3:1 non-text floor`, () => {
      const ink = resolve(css, ".dark", "--input");
      const ground = resolve(css, ".dark", "--background");
      expect(contrastAgainst(ink, ground)).toBeGreaterThanOrEqual(NON_TEXT_FLOOR);
    });
  }

  it("the theme layer exposes the fill token as its own utility, and the host imports that layer", () => {
    expect(read("packages/design/src/theme.css")).toContain("--color-input-fill: var(--input-fill);");
    expect(read("src/app/globals.css")).toContain('@import "../../packages/design/src/theme.css";');
  });
});

describe("no control ground is still tinted from the boundary token", () => {
  // The package `@cinatra-ai/sdk-ui` holds its own files of these components.
  // Each is the stock file of the host with relative import paths
  // (`check-stock-components` holds that), so the retro rules below give it
  // the same ground.
  const withoutImports = (source: string) => source.replace(/^import[\s\S]*?from\s+["'][^"']+["'];?[ \t]*$/gm, "");
  for (const name of ["input", "checkbox", "button"]) {
    it(`packages/sdk-ui/src/ui/${name}.tsx is the stock file of the host`, () => {
      expect(withoutImports(read(`packages/sdk-ui/src/ui/${name}.tsx`))).toBe(withoutImports(read(`src/components/ui/${name}.tsx`)));
    });
  }

  // The input and the textarea are the stock shadcn files (cinatra#5902). Their
  // stock ground is `bg-input/50`, which the default pack draws. The retro
  // stylesheet gives the retro ground for that class, from the fill token.
  it("src/components/ui/select.tsx is stock, and the retro stylesheet tints the dark trigger from --input-fill", () => {
    expect(read("src/components/ui/select.tsx")).toContain("bg-input/50");
    const retro = read("packages/design/src/retro.css");
    const dark = String.raw`:where\(\[data-theme="retro"\]\) \[data-slot="select-trigger"\]:where\(:is\(\.dark \*, \[data-mode="dark"\] \*\)\) \{([^}]*)\}`;
    expect(new RegExp(dark).exec(retro)?.[1]).toContain("var(--input-fill) 30%");
  });

  it("src/components/ui/input-otp.tsx is stock, and the retro stylesheet tints the dark slot from --input-fill", () => {
    expect(read("src/components/ui/input-otp.tsx")).toContain("bg-input/50");
    const retro = read("packages/design/src/retro.css");
    const dark = String.raw`:where\(\[data-theme="retro"\]\) \[data-slot="input-otp-slot"\]:where\(:is\(\.dark \*, \[data-mode="dark"\] \*\)\) \{([^}]*)\}`;
    expect(new RegExp(dark).exec(retro)?.[1]).toContain("var(--input-fill) 30%");
  });

  it("src/components/ui/command.tsx is stock, and the retro stylesheet tints its search field from --input-fill", () => {
    expect(read("src/components/ui/command.tsx")).toContain("bg-input/50");
    const retro = read("packages/design/src/retro.css");
    const field = String.raw`:where\(\[data-theme="retro"\] \[data-slot="command-input-wrapper"\] \[data-slot="input-group"\]\)\.bg-input\\\/50 \{([^}]*)\}`;
    expect(new RegExp(field).exec(retro)?.[1]).toContain("var(--input-fill) 30%");
  });

  it("src/components/ui/input-group.tsx is stock, and the retro stylesheet tints the dark group from --input-fill", () => {
    expect(read("src/components/ui/input-group.tsx")).toContain("bg-input/50");
    const retro = read("packages/design/src/retro.css");
    const dark = String.raw`:where\(\[data-theme="retro"\]\) \[data-slot="input-group"\]:where\(:is\(\.dark \*, \[data-mode="dark"\] \*\)\) \{([^}]*)\}`;
    expect(new RegExp(dark).exec(retro)?.[1]).toContain("var(--input-fill) 30%");
  });

  it("src/components/ui/radio-group.tsx is stock, and the retro stylesheet tints the dark button from --input-fill", () => {
    expect(read("src/components/ui/radio-group.tsx")).toContain("bg-input/90");
    const retro = read("packages/design/src/retro.css");
    const dark = String.raw`\[data-slot="radio-group-item"\]\)\.bg-input\\\/90:is\(\.dark \*, \[data-mode="dark"\] \*\) \{([^}]*)\}`;
    expect(new RegExp(dark).exec(retro)?.[1]).toContain("var(--input-fill) 30%");
  });

  it("src/components/ui/switch.tsx is stock, and the retro stylesheet tints the dark track from --input-fill", () => {
    expect(read("src/components/ui/switch.tsx")).toContain("data-unchecked:bg-input/90");
    const retro = read("packages/design/src/retro.css");
    const dark = String.raw`\[data-slot="switch"\]\)\.data-unchecked\\:bg-input\\\/90:where\(\[data-state="unchecked"\]\):is\(\.dark \*, \[data-mode="dark"\] \*\) \{([^}]*)\}`;
    expect(new RegExp(dark).exec(retro)?.[1]).toContain("var(--input-fill) 80%");
  });

  it("src/components/ui/checkbox.tsx is stock, and the retro stylesheet tints the dark box from --input-fill", () => {
    // The stock ground `bg-input/90` is what the default pack draws. Under the
    // retro pack the box rests on `--surface-muted`, and on the fill token in
    // dark, as it did (cinatra#5902).
    expect(read("src/components/ui/checkbox.tsx")).toContain("bg-input/90");
    const retro = read("packages/design/src/retro.css");
    const rule = (dark: string) =>
      new RegExp(
        String.raw`\[data-slot="checkbox"\]\)\.bg-input\\\/90:where\(:not\(\[data-state="checked"\]\)\)${dark} \{([^}]*)\}`,
      ).exec(retro)?.[1];
    expect(rule("")).toContain("var(--surface-muted)");
    expect(rule(String.raw`:is\(\.dark \*, \[data-mode="dark"\] \*\)`)).toContain("var(--input-fill) 30%");
  });

  it("src/components/ui/button.tsx is stock, and the retro stylesheet tints the dark outline button from --input-fill", () => {
    const source = read("src/components/ui/button.tsx");
    expect(source).toContain("dark:bg-transparent dark:hover:bg-input/30");
    const retro = read("packages/design/src/retro.css");
    const ground = /\.group\\\/button\)\.dark\\:bg-transparent:is\(\.dark \*, \[data-mode="dark"\] \*\) \{([^}]*)\}/.exec(retro);
    const hover = /\.group\\\/button\)\.dark\\:hover\\:bg-input\\\/30:is\(\.dark \*, \[data-mode="dark"\] \*\):hover \{([^}]*)\}/.exec(retro);
    expect(ground?.[1]).toContain("var(--input-fill) 30%");
    expect(hover?.[1]).toContain("var(--input-fill) 50%");
    expect(`${ground?.[1]}${hover?.[1]}`).not.toMatch(/var\(--input\)/);
  });

  for (const file of ["src/components/ui/input.tsx", "src/components/ui/textarea.tsx"]) {
    it(`${file} is stock, and the retro stylesheet tints its ground from --input-fill`, () => {
      expect(read(file)).toMatch(/\bbg-input\/50\b/);
      const slot = file.endsWith("input.tsx") ? "input" : "textarea";
      const retro = read("packages/design/src/retro.css");
      // The resting ground is the rule for the stock class. The grounds of
      // dark mode and of a disabled field are the three STATE rules.
      const resting = [...retro.matchAll(/:where\(([^)]*)\)\.bg-input\\\/50([^{]*)\{([^}]*)\}/g)];
      const states = [...retro.matchAll(/:where\(\[data-theme="retro"\]\) :is\(([^)]*)\)([^{]*)\{([^}]*)\}/g)];
      const mine = [...resting, ...states].filter((rule) => rule[1].includes(`[data-slot="${slot}"]`));
      expect(mine.length).toBeGreaterThanOrEqual(4);
      for (const rule of mine) {
        expect(rule[3]).not.toMatch(/var\(--input\)/);
        expect(rule[3]).toMatch(/var\(--(surface-strong|input-fill)\)/);
      }
    });
  }
});

describe("the portable primitives carry the same fixes as the host's", () => {
  it("the sdk-ui tab row's trailing rule sits on the baseline (#3106)", () => {
    const source = read("packages/sdk-ui/src/tabs.tsx");
    const rule = /className="divider-etched([^"]*)"/.exec(source);
    expect(rule, "no etched rule in the portable tab row").not.toBeNull();
    expect(rule![1]).not.toMatch(/\bm[bty]-\[/);
    expect(rule![1]).toContain("self-end");
  });

  // The popover and the menu of the package are the stock files, which do not
  // know the app header. So each call site of the package gives the panel the
  // shared header bound (#3105).
  it("each popover and menu panel of the sdk-ui package takes the shared header bound (#3105)", () => {
    const dir = "packages/sdk-ui/src";
    const panels: string[] = [];
    for (const name of readdirSync(path.join(process.cwd(), dir)).filter((entry) => entry.endsWith(".tsx"))) {
      const source = read(`${dir}/${name}`);
      for (const tag of source.matchAll(/<(PopoverContent|DropdownMenuContent)\b[^>]*>/g)) {
        panels.push(`${name}: ${tag[1]}`);
        expect(tag[0], `${name}: ${tag[1]}`).toContain("collisionPadding={overlayCollisionPadding()}");
        expect(source).toMatch(/import \{ overlayCollisionPadding \} from "\.\/lib\/overlay-collision"/);
      }
    }
    expect(panels.length).toBeGreaterThanOrEqual(5);
  });
});
