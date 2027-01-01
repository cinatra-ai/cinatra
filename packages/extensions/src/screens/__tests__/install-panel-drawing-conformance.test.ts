/**
 * The §I.1 in-card install panel, against the drawing (cinatra#2737).
 *
 *   pnpm --filter ./packages/extensions exec vitest run \
 *     src/screens/__tests__/install-panel-drawing-conformance.test.ts
 *
 * The drawing stacks the panel body as ONE centred column — eyebrow, then the
 * 36px scope-picker trigger, then the actions, 10px apart:
 *
 *   <div style="padding: 14px; flex: 1 1 auto; display: flex;
 *               flex-direction: column; justify-content: center; gap: 10px;">
 *     …"Install for"… …the 36px trigger… …Cancel / Install now…
 *
 * and its prose says a close × sits "in the header's corner" and "does the same
 * thing as Cancel", at `top: 10px; right: 10px`, 24×24, on the banner's own
 * ink at 0.85 opacity.
 *
 * What shipped instead put the eyebrow OUTSIDE the region that carried
 * `justify-center`, so the region grew to fill the face and floated the lone
 * 36px picker to its vertical middle — leaving the eyebrow stranded above a
 * void instead of adjacent to the control it labels.
 *
 * The other two clauses of the same section are pinned here too, because both
 * are invariants a layout edit can silently break: the fixed block size that
 * keeps the grid row from jumping, and errors reporting as a toast rather than
 * growing the panel.
 *
 * Source-text assertions are this directory's convention for these client
 * screens; the package's vitest environment is `node`, so a computed style is
 * not expressible here. The COMPOSED card — the ink `currentColor` actually
 * resolves to on the mark, and the title's box against the mark's box — is
 * measured on the rendered tree by
 * `src/components/__tests__/extension-install-panel-close-control.test.tsx`,
 * and in both palettes on the live boot.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const SCREENS = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(SCREENS, file), "utf8");

const PANEL = read("extension-install-scope-panel.tsx");
const CARD = read("marketplace-listing-card.tsx");
const SWITCHER = read("card-face-switcher.tsx");

/** The panel body's own root element — the drawn centred column. */
const PANEL_ROOT =
  PANEL.match(/<div\s+data-testid="extension-install-panel-body"[\s\S]*?>/)?.[0] ?? "";

/** The wrapper the picker (and each availability empty state) renders inside. */
const PICKER_REGION =
  PANEL.match(/\{\/\* ONLY the middle region scrolls[\s\S]*?\n\s*<div className="([^"]*)"/)?.[1] ??
  PANEL.match(/<div className="(flex min-h-0[^"]*overflow-y-auto[^"]*)">/)?.[1] ??
  "";

describe('clause: the panel body is one centred column — eyebrow, 36px trigger, actions', () => {
  it("centres the whole column, at the drawn 10px rhythm", () => {
    expect(PANEL_ROOT).toBeTruthy();
    expect(PANEL_ROOT).toMatch(/flex-col/);
    // `flex-1` is what makes the body FILL the fixed face; without it the
    // column shrinks to its own content and `justify-center` centres nothing,
    // so the three children ride at the top of the face instead of its middle.
    expect(
      PANEL_ROOT,
      "the drawing's body is `flex: 1 1 auto` — it fills the face, and only then can it centre its column",
    ).toMatch(/\bflex-1\b/);
    // gap-2.5 === 0.625rem === the drawing's 10px.
    expect(PANEL_ROOT).toMatch(/\bgap-2\.5\b/);
    expect(
      PANEL_ROOT,
      "the drawing centres the BODY (justify-content: center), not one region inside it",
    ).toMatch(/\bjustify-center\b/);
  });

  it("leaves nothing growing between the eyebrow and the control it labels", () => {
    expect(PICKER_REGION).toBeTruthy();
    expect(
      PICKER_REGION,
      "a flex-1 middle region absorbs the free space and floats the 36px picker away from its eyebrow",
    ).not.toMatch(/\bflex-1\b/);
    expect(
      PICKER_REGION,
      "a second justify-center re-centres the picker inside the grown region, stranding the eyebrow",
    ).not.toMatch(/\bjustify-center\b/);
  });

  it("keeps the region scrollable so long content never grows the fixed face", () => {
    expect(PICKER_REGION).toMatch(/\bmin-h-0\b/);
    expect(PICKER_REGION).toMatch(/\boverflow-y-auto\b/);
  });

  it("stacks eyebrow, then picker, then actions — in that order", () => {
    const eyebrow = PANEL.indexOf("Install for");
    const picker = PANEL.indexOf('data-testid="extension-install-panel-picker"');
    const actions = PANEL.indexOf("<InstallPanelCancelButton />");
    expect(eyebrow).toBeGreaterThan(-1);
    expect(picker).toBeGreaterThan(eyebrow);
    expect(actions).toBeGreaterThan(picker);
  });
});

/** The ✕'s own overlay wrapper inside the install face. */
const CLOSE_OVERLAY =
  CARD.match(
    // Bounded by the overlay's OWN tag: an attribute carries no angle bracket,
    // so the match cannot run past this element and pick up a `{closeControl}`
    // elsewhere in the file — the direct-child pin the exact-string match gave.
    /<div\s+className="absolute top-2\.5 right-2\.5"[^<>]*>\s*\{closeControl\}\s*<\/div>/,
  )?.[0] ?? "";

describe('clause: "A close × in the header\'s corner does the same thing as Cancel"', () => {
  it("sits at the drawn 10px corner offset, over the header band", () => {
    // top-2.5 / right-2.5 === 0.625rem === the drawing's 10px.
    expect(CLOSE_OVERLAY).toBeTruthy();
  });

  it("is the drawn 24px mark on the banner's own ink at 0.85", () => {
    const close =
      SWITCHER.match(/export function InstallPanelCloseButton\(\)[\s\S]*?\n\}/)?.[0] ?? "";
    expect(close).toBeTruthy();
    expect(close).toMatch(/\bsize-6\b/); // 24×24
    expect(close).toMatch(/\brounded-control\b/); // the shared control radius
    expect(close).toMatch(/\btext-current\b/); // paints in `currentColor`
    expect(close).toMatch(/\bopacity-85\b/); // the drawing's 0.85
    // `text-current` is the identity — it names no ink of its own. The drawing
    // gives the mark the band's own light ink (`color: var(--surface-strong)`,
    // the same value the name and byline take), and the control is a SIBLING of
    // the banner, so the ink has to reach it through the overlay it sits in.
    // Without this, `currentColor` falls through to the page's foreground,
    // which the palette moves while the category band does not (cinatra#2737).
    expect(CLOSE_OVERLAY).toMatch(
      /style=\{\{ color: ACCENT_PALETTE\[accentColor\]\.fg \}\}/,
    );
  });

  it("keeps the title's box out of the mark's own box (cinatra#2737)", () => {
    // The drawn control — 24×24 at a 10px corner inset — stands 34px in from
    // the band's right edge; the banner's `p-[14px]` already accounts for 14 of
    // those, so the name column gives up the rest, plus the italic title's own
    // 0.08em overhang. The reserve is arithmetic on those numbers, not a bare
    // constant, so moving any one geometry moves it too.
    expect(CARD).toMatch(/const CLOSE_CONTROL_BOX_PX = 24;/);
    expect(CARD).toMatch(/const CLOSE_CONTROL_CORNER_INSET_PX = 10;/);
    expect(CARD).toMatch(/const BANNER_PADDING_PX = 14;/);
    expect(CARD).toMatch(/const NAME_ITALIC_OVERHANG_PX = 2;/);
    expect(CARD).toMatch(
      /const CLOSE_CONTROL_NAME_RESERVE_PX =\s*CLOSE_CONTROL_BOX_PX \+\s*CLOSE_CONTROL_CORNER_INSET_PX -\s*BANNER_PADDING_PX \+\s*NAME_ITALIC_OVERHANG_PX;/,
    );
    expect(CARD).toMatch(/nameTrailingReserve=\{CLOSE_CONTROL_NAME_RESERVE_PX\}/);
  });

  it("returns the card to idle exactly as Cancel does", () => {
    for (const control of ["InstallPanelCloseButton", "InstallPanelCancelButton"]) {
      const body = SWITCHER.match(
        new RegExp(`export function ${control}\\(\\)[\\s\\S]*?\\n\\}`),
      )?.[0];
      expect(body).toBeTruthy();
      expect(body).toMatch(/const \{ closePanel \} = useCardFace\(\);/);
      expect(body).toMatch(/onClick=\{closePanel\}/);
    }
  });
});

describe('clause: "A fixed block-size, so the grid never jumps"', () => {
  it("records the drawn 299px once, as a spec constant", () => {
    expect(CARD).toMatch(/const CARD_BLOCK_SIZE = "min-h-\[299px\]";/);
  });

  it("applies that one constant to BOTH faces, so the row cannot move", () => {
    const faces = CARD.match(/CARD_BLOCK_SIZE,/g) ?? [];
    expect(
      faces.length,
      "the idle face and the install face must both carry the constant",
    ).toBeGreaterThanOrEqual(2);
    const at = CARD.indexOf("export function MarketplaceListingCardInstallFace(");
    const rest = at < 0 ? "" : CARD.slice(at + 1);
    const installFace = at < 0 ? "" : rest.slice(0, rest.indexOf("\nexport "));
    expect(installFace).toContain("CARD_BLOCK_SIZE");
  });
});

describe('clause: "Errors are a toast, never inline"', () => {
  it("reports a failed install through the toast surface", () => {
    const report = PANEL.match(/const reportFailure = \(message: string\) => \{[\s\S]*?\n {2}\};/)?.[0];
    expect(report).toBeTruthy();
    expect(report).toMatch(/toast\.error\(message\)/);
  });

  it("renders NOTHING for the failure inside the panel — no mirror, no live region", () => {
    // cinatra#3520. The body used to carry a visually hidden `role="alert"`
    // mirror of the toast copy, for the announcement. The picture round of
    // cinatra#3494 read that copy straight out of the panel's own DOM: the
    // drawing's clause is about the PANEL, not only about what the eye can
    // see, so a failure must leave this subtree untouched. The announcement is
    // the toast surface's own live region, which sits outside every card.
    // The RENDERED body of THIS panel only — the prose above it is free to
    // say what the panel no longer does. Anchored to the panel's OWN
    // declaration and its own `return`, and both anchors are asserted to
    // exist: an anchor that stopped matching would otherwise slice to nearly
    // nothing and let every negative assertion below pass vacuously.
    const declaredAt = PANEL.indexOf("export function ExtensionInstallScopePanel(");
    expect(
      declaredAt,
      "the panel's declaration moved — re-anchor this test",
    ).toBeGreaterThanOrEqual(0);
    const rendersAt = PANEL.indexOf("\n  return (", declaredAt);
    expect(
      rendersAt,
      "the panel's render moved — re-anchor this test",
    ).toBeGreaterThanOrEqual(0);
    const rendered = PANEL.slice(rendersAt);
    expect(rendered.length).toBeGreaterThan(500);
    expect(rendered).not.toMatch(/data-testid="extension-install-panel-error"/);
    expect(rendered, "the panel holds no live region of its own").not.toMatch(
      /role="alert"/,
    );
    expect(rendered, "nothing of the failure is hidden inside the panel").not.toMatch(
      /sr-only/,
    );
    // And the report itself keeps no panel state — state is what redraws a body.
    const report = PANEL.match(/const reportFailure = \(message: string\) => \{[\s\S]*?\n {2}\};/)?.[0] ?? "";
    expect(report).toBeTruthy();
    expect(report).not.toMatch(/set[A-Z]/);
  });

  it("routes every failure branch through it — no inline error state", () => {
    const submit = PANEL.match(/async function handleSubmit\(\)[\s\S]*?\n {2}\}/)?.[0] ?? "";
    expect(submit).toBeTruthy();
    // The three ways an install can fail, each pinned separately: a
    // non-committable audience, a server result that says `ok === false`, and
    // an unexpected throw. A bare "at least one call" count passes with two of
    // the three silently dropped.
    const uninstallable = submit.slice(0, submit.indexOf("try {"));
    expect(uninstallable, "a non-committable audience must report").toMatch(/reportFailure\(/);
    const attempt = submit.slice(submit.indexOf("try {"));
    const failedResult = attempt.slice(0, attempt.indexOf("} catch"));
    expect(failedResult, "a server result of `ok === false` must report").toMatch(
      /result\.ok === false[\s\S]*?reportFailure\(/,
    );
    const thrown = attempt.slice(attempt.indexOf("} catch"));
    expect(thrown, "an unexpected throw must report").toMatch(/reportFailure\(/);
    expect(submit.match(/reportFailure\(/g) ?? []).toHaveLength(3);
    expect(submit).not.toMatch(/setError|<Alert/);
  });
});

describe("the conformance id binds the in-card panel", () => {
  it("carries the drawn `extension-install-panel` anchor on the install face, once", () => {
    // The syntax tree, not the text: comments are not attributes, and neither
    // the order of the attributes nor a `>` inside one of them matters.
    const file = ts.createSourceFile("card.tsx", CARD, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const literal = (attribute: ts.JsxAttribute) => {
      const value = attribute.initializer;
      const inner = value && ts.isJsxExpression(value) ? value.expression : value;
      return inner && ts.isStringLiteralLike(inner) ? inner.text : undefined;
    };
    // Every `name="value"` of every element, as the element that carries it.
    const carriers = (name: string, value: string) => {
      const found: ts.Node[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isJsxAttribute(node) && node.name.getText() === name && literal(node) === value) {
          found.push(node.parent.parent);
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
      return found;
    };
    // The root element of the install face: what its function returns.
    const face = file.statements
      .filter(ts.isFunctionDeclaration)
      .find((node) => node.name?.text === "MarketplaceListingCardInstallFace");
    let root: ts.Node | undefined = face?.body?.statements.find(ts.isReturnStatement)?.expression;
    while (root && ts.isParenthesizedExpression(root)) root = root.expression;
    const openingTag = root && ts.isJsxElement(root) ? root.openingElement : undefined;
    expect(openingTag).toBeDefined();
    expect(carriers("data-testid", "extension-install-panel")).toContain(openingTag);
    const marked = carriers("data-conformance-id", "extension-install-panel");
    expect(marked).toHaveLength(1);
    expect(marked[0]).toBe(openingTag);
  });
});
