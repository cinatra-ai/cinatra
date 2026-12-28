# @cinatra-ai/design

Cinatra design tokens, fonts, and brand assets — the tech-stack-independent foundation of the Cinatra design system.

## Capabilities

- ✓ CSS custom properties for the Cinatra palette (paper-cream / ink / mustard / indigo / red / burgundy / sea-green)
- ✓ Tailwind v4 `@theme inline` mapping (`bg-foreground`, `text-primary`, `border-line`, etc.)
- ✓ Cinatra-canonical utility classes (`.soft-panel`, `.divider-etched`, `.ink-button`, `.section-kicker`)
- ✓ Inter / Archivo / JetBrains Mono font binding (via Google Fonts CDN — self-hosted fonts are a consumer concern)
- ✓ Brand asset exports (logo SVG path data: mark, wordmark, lockup; favicon `icon.svg`, app icon `apple-icon.png`)
- ✓ TypeScript exports for embed bundles and third-party widgets

## Works with

- Next.js 16 + Tailwind v4
- Any CSS-aware bundler (Vite, Astro, Remix, etc.)
- Plain HTML + raw `<link>` tag

## Quick start

```css
/* In your app's globals.css */
@import "tailwindcss";
@import "@cinatra-ai/design/index.css";
```

That single import wires the font names + tokens + Tailwind v4 theme + canonical utilities in the correct order.

The package loads no font file and makes no request to a third party. The pack picks the faces in `fonts.css`: the default pack sets Geist and Geist Mono, the retro pack sets Inter, Archivo and JetBrains Mono. Serve these families from your own origin (for example with `next/font/local` or your own `@font-face` rules); without the files, the system fallback of each family is drawn.

For finer control, import individual layers:

```css
@import "@cinatra-ai/design/fonts.css";      /* the font family names and the faces of each pack; loads no file */
@import "@cinatra-ai/design/tokens.css";     /* :root / .cinatra / .dark vars */
@import "@cinatra-ai/design/theme.css";      /* Tailwind v4 @theme inline */
@import "@cinatra-ai/design/utilities.css";  /* .soft-panel / .divider-etched / ... */
```

## TypeScript exports

`src/brand/colors.ts` is a generated file: `scripts/generate-brand-colors.mjs` writes it from the `.cinatra` palette of `tokens.css` (`pnpm --filter ./packages/design build:colors`), and `check:colors` fails when it is stale. Three entries are ratified literals the CSS has no counterpart for; the generator lists them with their reasons.

```ts
import { CINATRA_THEME, CINATRA_STATUS, CINATRA_CHART_PALETTE } from "@cinatra-ai/design/brand/colors";
import { CINATRA_LOGO, CINATRA_LOCKUP, CINATRA_WORDMARK } from "@cinatra-ai/design/brand/logo";

// Use the indigo accent in an embed bundle's inline style:
const buttonStyle = { background: CINATRA_THEME.accent, color: CINATRA_THEME.accentForeground };

// Render the mark as a raw SVG. The logo is ink only: it takes the text colour.
const markSvg = `<svg viewBox="${CINATRA_LOGO.viewBox}" fill="currentColor" fill-rule="evenodd"><path d="${CINATRA_LOGO.mark}" /></svg>`;

// Render the lockup (mark + wordmark):
const lockupSvg = `<svg viewBox="${CINATRA_LOCKUP.viewBox}" fill="currentColor" fill-rule="evenodd"><path transform="${CINATRA_LOCKUP.markTransform}" d="${CINATRA_LOGO.mark}" /><path transform="${CINATRA_LOCKUP.wordmarkTransform}" d="${CINATRA_WORDMARK.path}" /></svg>`;
```

## Brand assets

The package ships two static assets:

- `@cinatra-ai/design/brand/icon.svg`: 192×192 favicon SVG, the mark only, in the ink of the light or dark colour scheme
- `@cinatra-ai/design/brand/apple-icon.png`: 180×180 app icon, the mark in ink on a white square

The single source of truth for the logo geometry is `brand/logo.ts` (`CINATRA_LOGO`, `CINATRA_WORDMARK`, `CINATRA_LOCKUP`). When you update a path or the lockup, re-sync the static copies by hand (a static asset cannot import a TS module): `icon.svg` and `apple-icon.png` here, `src/app/icon.svg`, `src/app/apple-icon.png`, `src/app/favicon.ico`, `assets/logo.svg` and `assets/architecture.svg` in the application.

The lockup is two boxes of the same height H beside each other, the mark and `CINATRA_WORDMARK.box`, with a gap of 0.328 H between them (0.439 H from ink to ink). `CINATRA_LOCKUP` holds the result; draw it, and do not place the two parts by hand.

## The one token source

Since cinatra#4726 the application declares no design token of its own. `src/app/globals.css` imports `tokens.css` and `theme.css` from this package and keeps only application rules; every `:root`, `.cinatra` and `.dark` token and every `@theme inline` registration the product reads is declared here, once. Four gates hold that, and `pnpm design:tokens:check` runs them together:

- `scripts/design/generate-pack-tokens.mjs --check` fails when the two neutral blocks of `tokens.css` are stale or when a value of any pack block differs from the design system's built pack values. The script writes the neutral blocks between their generated-region markers from a copy of those values (`scripts/design/design-tokens/<pack>.json`) and the form map `scripts/design/pack-map.json`; the retro blocks stay hand written and are compared only (cinatra#5876).
- `scripts/design/check-token-source.mjs` fails on a second declaration of the same property in the same scope in another file, and on a token in the host stylesheet.
- `scripts/design/snapshot-tokens.mjs --check` fails on a value that moved against `scripts/design/baselines/tokens-snapshot.json`.
- `scripts/generate-brand-colors.mjs --check` (this package) fails when `src/brand/colors.ts` is stale.

The token names are pinned in `scripts/design/baselines/token-names.json` (read by `src/app/__tests__/design-names-pinned.test.ts`). A name is never removed or renamed: this package is lent to extension bundles at run time, and a consumer this repository cannot see reads the tokens by name.

### Mapping to the design source's `tokens/ui.json`

The design source keeps the applied interface tokens in `tokens/ui.json`; its names are the CSS custom properties without the leading `--`, grouped. This table maps each of its tokens to the package token that carries it. `check-token-source.mjs` reads the table: a `same` row's value must equal the ui.json value, an `approved` row is a ratified difference and is not compared, a `none` row names a ui.json value the package carries as no token. With `--ui-json <path>` the script reads the file itself; the design source is private, so a run without the path checks the table only.

| ui.json | package token | status | note |
|---|---|---|---|
| `surface.paper` | `--background` | same | The drawing's paper is the app's page ground. |
| `surface.surface` | `--surface` | same | |
| `surface.surface-strong` | `--surface-strong` | same | |
| `surface.surface-muted` | `--surface-muted` | same | |
| `surface.sidebar` | `--sidebar` | same | |
| `ink.ink` | `--foreground` | same | Also `--line-strong`, `--warning-foreground`. |
| `ink.blue` | `--primary` | same | Also `--info`, `--indigo-ink` and `--chart-1`. |
| `ink.muted` | `--muted-foreground` | same | |
| `ink.line` | `--line` | same | |
| `ink.line-strong` | `--line-strong` | same | |
| `chrome.toolbar` | `--toolbar` | same | |
| `chrome.toolbar-2` | `--toolbar-l2` | same | |
| `chrome.toolbar-3` | `--toolbar-l3` | same | |
| `accent.logo` | `--brand-mustard` | same | The wordmark mustard. `--warning` carries the same value for status. |
| `accent.mustard-ink` | `--mustard-ink` | same | |
| `accent.burgundy` | `--logo-color` | same | Declared in `.cinatra` and `.dark`, the same value. Also `--chart-4`. |
| `accent.red` | `--cinatra-red` | same | |
| `accent.green` | `--success` | same | Also `--chart-2`. |
| `accent.rust` | `--extension-accent-rust` | same | An extension accent. Each of the seven accents has three tokens in each pack: the ground (this name), `-foreground` and `-mark`. The retro pack holds the value of the design source; the default pack holds the grey set (cinatra#5613). |
| `accent.olive` | `--extension-accent-olive` | same | As above. |
| `accent.plum` | `--extension-accent-plum` | same | As above. |
| `accent.clay` | `--extension-accent-clay` | same | As above. |
| `decoration.stripe-mid` | `--stripe-mid` | same | |
| `decoration.stripe-light` | `--stripe-light` | same | |
| `font.font-sans` | `--font-sans` | approved | ui.json names Archivo as the sans face. The retro pack binds Inter as the body sans and Archivo as `--font-display`; this deviation is kept against the spec. The default pack binds Geist (`fonts.css`). |
| `font.font-body` | `--font-sans` | approved | The same role (Inter body in the retro pack). The package binds the family through `--font-pack-sans`, which `fonts.css` sets per pack, so the strings differ. |
| `font.font-mono` | `--font-mono` | approved | The same family (JetBrains Mono in the retro pack) through `--font-pack-mono`; the fallback list differs. The default pack binds Geist Mono. |
| `type.page-title-sm` | `--page-title-sm` | same | |
| `type.page-title-md` | `--page-title-md` | same | |
| `type.page-title-lg` | `--page-title-lg` | same | |
| `type.page-title-line-height` | `--page-title-line-height` | same | |
| `type.title-tracking-tight` | `--title-tracking-tight` | same | |
| `type.listing-title-size` | `--listing-title-size` | same | |
| `type.listing-title-line-height` | `--listing-title-line-height` | same | |
| `type.listing-title-tracking` | `--listing-title-tracking` | same | |
| `type.modal-title-size` | `--modal-title-size` | same | |
| `type.rating-average-size` | `--rating-average-size` | same | |
| `type.kicker-tracking` | `--kicker-tracking` | same | |
| `type.kicker-tracking-wide` | `--kicker-tracking-wide` | same | |
| `type.page-label-tracking` | `--page-label-tracking` | same | |
| `type.badge-text-xs` | `--badge-text-xs` | same | |
| `type.badge-text-2xs` | `--badge-text-2xs` | same | |
| `type.badge-tracking` | `--badge-tracking` | same | |

## Design-system rules

The full operational rulebook for Cinatra design lives in the public design-system reference at https://docs.cinatra.ai/references/design/ (resolutions, token map, conformance matrix, exception policy, uncovered-UI register). This package ships the tokens, fonts, and utilities those rules reference — it does not ship the rules themselves.

## Versioning

Tracks the `cinatra` repo's design-system release cadence. Breaking token name changes or palette shifts bump the minor version. Patch versions ship value-only adjustments and bug fixes.
