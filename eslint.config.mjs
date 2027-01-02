import { readFileSync } from "node:fs";
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// ─────────────────────────────────────────────────────────────────────────
// Dashboards Platform import boundary + shadcn design-system boundary.
//
// Layered `no-restricted-imports` blocks. ESLint flat config does NOT
// merge rule options across matching blocks — the LAST matching block wins
// for a given file. We therefore re-state full pattern sets per scope.
//
// Layer 1 (everywhere): bans drizzle-cube/mcp + the drizzle-cube root,
// plus the design-system bans (Radix, non-shadcn UI libraries,
// react-grid-layout).
//   - drizzle-cube/client is NO LONGER repo-wide-banned: it's
//     allowed inside packages/dashboards/src/components/ ONLY (Layer 4).
//   - The drizzle-cube root + any non-client subpath remain banned outside
//     the adapter directory (Layer 3).
//
// Layer 2 (inside sdk-dashboard, EXCLUDING the adapter): adds the
// sdk-dashboard-specific bans (@/*, @cinatra-ai/*, better-auth, bullmq).
//
// Layer 3 (inside the adapter only): re-allows drizzle-cube/* (the
// server-side adapter directory) AND drizzle-cube/mcp. The adapter wraps
// `getCubeTools` into the Cinatra-typed MCP surface; drizzle-cube/mcp remains
// forbidden elsewhere.
//
// Layer 4 (inside packages/dashboards/src/components/): re-allows
// drizzle-cube/client/* AND react-grid-layout — the dashboards platform
// mounts drizzle-cube/client components themed to shadcn tokens. Radix and
// the non-shadcn UI-library bans still apply here (the dir also contains
// real shadcn code); dc-modal-a11y-scope.tsx alone re-allows Radix (Layer
// 4b) — its FocusScope wrapper repairs drizzle-cube's hand-rolled modals.
//
// Layer 5 (inside the vendored shadcn primitives, **/components/ui/** and
// **/src/ui/**): re-allows Radix — shadcn primitives are built on Radix.
//
// Layers 1, 4, 4b and 5 spread the org ui-design-system preset
// (cinatra-ai/ci config/ui-design-system.flat.mjs) into this boundary: the
// preset's import blocks are integrated INTO the layers' restated pattern
// sets (the drizzle-cube/client carve-out was already encoded here) rather
// than appended as competing blocks. Exemptions stay files-glob carve-outs;
// never inline eslint-disable. recharts is the allowed shadcn chart
// primitive (used across metric-usage-api, metric-cost-api, chat): NOT
// banned, NOT drizzle-scoped.
// ─────────────────────────────────────────────────────────────────────────
const CLIENT_BAN = [
  {
    regex: "^drizzle-cube/client(/|$)",
    message:
      "drizzle-cube/client is allowed ONLY inside packages/dashboards/src/components/. Elsewhere, route through the shared dashboards client shell.",
  },
];

const MCP_BAN = [
  {
    regex: "^drizzle-cube/mcp$",
    message:
      "Cinatra MCP is the canonical MCP surface — drizzle-cube/mcp would bypass actor context.",
  },
];

const DRIZZLE_CUBE_BAN = [
  {
    regex: "^drizzle-cube(/|$)",
    message:
      "drizzle-cube server imports must live in packages/sdk-dashboard/src/adapters/drizzle-cube/; drizzle-cube/client may also be used inside packages/dashboards/src/components/.",
  },
];

// Non-client drizzle-cube surface (the root and every subpath EXCEPT
// /client*). Restated inside the Layer 4 carve-outs: re-allowing /client
// there must not silently re-open the server/mcp surface (rule options
// replace, not merge — DRIZZLE_CUBE_BAN cannot be restated as-is because it
// would re-ban /client).
const DRIZZLE_CUBE_NON_CLIENT_BAN = [
  {
    regex: "^drizzle-cube(?!/client(/|$))(/|$)",
    message:
      "drizzle-cube server imports must live in packages/sdk-dashboard/src/adapters/drizzle-cube/; only drizzle-cube/client is allowed inside packages/dashboards/src/components/.",
  },
];

const RADIX_BAN = [
  {
    group: ["@radix-ui/*", "radix-ui", "radix-ui/*"],
    message:
      "Radix belongs inside the vendored shadcn primitives (components/ui or src/ui) — import the shadcn wrapper instead.",
  },
  // Base UI is the other primitive library under the shadcn wrappers: its
  // dialog is not the shared one (cinatra#9242).
  {
    group: ["@base-ui/react", "@base-ui/react/*"],
    message:
      "Base UI belongs inside the vendored shadcn primitives (components/ui or src/ui) — import the shadcn wrapper instead.",
  },
];

const UI_LIB_BAN = [
  {
    group: [
      "@mui/*",
      "@material-ui/*",
      "@chakra-ui/*",
      "antd",
      "antd/*",
      "@ant-design/*",
      "@mantine/*",
      "@emotion/*",
      "styled-components",
      "styled-components/*",
      "@headlessui/*",
    ],
    message:
      "shadcn/ui is the design system — non-shadcn UI libraries are banned everywhere.",
  },
];

const GRID_LAYOUT_BAN = [
  {
    group: ["react-grid-layout", "react-grid-layout/*"],
    message:
      "react-grid-layout is allowed ONLY inside packages/dashboards/src/components/ (the drizzle-cube grid).",
  },
];

// Canonical toast boundary (cinatra#1108). Every toast must route through the
// shared wrapper `@cinatra-ai/sdk-ui/toast` (host re-export: `@/lib/cinatra-toast`)
// so host + extensions share the single host sonner instance and every toast
// carries the Copy/Close chrome. Direct `sonner` imports are allowed in EXACTLY
// two sanctioned wrappers, carved out at the end of this config: the sdk-ui
// toast wrapper (packages/sdk-ui/src/toast.ts) and the host Toaster
// (src/components/ui/sonner.tsx). Restated into every no-restricted-imports
// layer below (flat-config options replace, not merge — last match wins), so a
// stray direct import is caught in whichever zone the file lives.
const SONNER_BAN = [
  {
    regex: "^sonner(/|$)",
    message:
      "Route toast through @cinatra-ai/sdk-ui/toast (host: @/lib/cinatra-toast). Direct `sonner` is allowed ONLY in the sdk-ui toast wrapper and the host Toaster (src/components/ui/sonner.tsx).",
  },
];

// G4 — artifact-UI renderer-entry import boundary (epic #1620 / #1624 S6). An
// artifact extension ships its type's view; those renderer ENTRY modules
// (`@<scope>/<x>-artifact` + any subpath) execute in the host ONLY through the
// generated literal-import map src/lib/generated/artifact-renderers.ts
// (GENERATED_ARTIFACT_RENDERERS). NO shell/floor/dispatch-seam exception — the
// slot + the generic floor load THROUGH the generated map, never by importing an
// entry. The sole carve-out is the generated map file itself (declared after the
// layers below). This is the static-import ESLint sibling of the authoritative
// all-imports `core-extension-import-ban` .mjs gate (which also covers the
// dynamic `import()` the generated map uses, with the same generated-file
// exemption). Restated into every no-restricted-imports layer (flat-config
// options replace, not merge — last match wins), exactly like SONNER_BAN.
const ARTIFACT_RENDERER_ENTRY_BAN = [
  {
    group: ["@*/*-artifact", "@*/*-artifact/*"],
    message:
      "Do not import an artifact-extension renderer ENTRY (@<scope>/<x>-artifact) — core must treat the type's view as opaque. Extension renderer modules execute ONLY through the generated map src/lib/generated/artifact-renderers.ts (GENERATED_ARTIFACT_RENDERERS); the slot/floor load through it, never by importing an entry. See scripts/audit/artifact-ui-boundary-gate.md (authoring pack: docs.cinatra.ai/extensions/artifact-ui/boundary — S10 #1627).",
  },
];

// Raw control JSX is flagged in favor of the shadcn wrappers. ERROR — the
// tree is now clean of raw restricted elements (the last carve-outs went
// through the wrappers / the NativeSelect seam), so this is ramped from warn
// to error to keep main green only while the design-system boundary holds.
// The vendored primitives themselves render the raw elements, so the ui dirs
// are exempt below.
const RAW_JSX_RESTRICTIONS = [
  ["button", "<Button> (components/ui/button)"],
  ["input", "<Input> (components/ui/input)"],
  ["select", "<Select> (components/ui/select)"],
  ["textarea", "<Textarea> (components/ui/textarea)"],
  ["a", "the shadcn link pattern (e.g. <Button asChild><Link/></Button>)"],
].map(([element, replacement]) => ({
  selector: `JSXOpeningElement[name.name='${element}']`,
  message: `Raw <${element}> — use the shadcn wrapper ${replacement} instead.`,
}));

const SDK_DASHBOARD_BAN = [
  {
    group: ["@/*"],
    message:
      "sdk-dashboard must not import Cinatra app source (use provider injection).",
  },
  {
    group: ["@cinatra-ai/*"],
    message:
      "sdk-dashboard must not import Cinatra packages (use provider injection).",
  },
  {
    group: ["better-auth", "better-auth/*"],
    message:
      "sdk-dashboard must not import better-auth (auth is host-provided).",
  },
  {
    group: ["bullmq"],
    message:
      "sdk-dashboard must not import bullmq (job orchestration is host-provided).",
  },
];

// ─────────────────────────────────────────────────────────────────────────
// Block C — dynamic-loader coverage (mirrors the org ui-design-system preset).
//
// `no-restricted-imports` matches ONLY static `import ... from "x"`. It does
// not see `await import("x")` (an `ImportExpression`) or `require("x")`. A
// dynamic loader would otherwise slip every banned module — the same UI-lib
// groups (Radix, MUI, …), the drizzle-cube surface, drizzle-cube/mcp and the
// sdk-dashboard package boundary — straight past the Layer-1…5b import bans.
//
// Block C re-bans the SAME pattern groups each import layer bans, on the two
// dynamic forms, using `no-restricted-syntax` AST selectors. The selectors are
// GENERATED from the very same pattern-group consts the import layers spread
// (RADIX_BAN, UI_LIB_BAN, CLIENT_BAN, GRID_LAYOUT_BAN, MCP_BAN,
// DRIZZLE_CUBE_BAN, DRIZZLE_CUBE_NON_CLIENT_BAN, SDK_DASHBOARD_BAN), so the
// dynamic ban cannot drift from the static one — there is no second source of
// truth. Each Block-C zone below mirrors its same-named import layer's pattern
// set (and therefore its carve-outs).
//
// The selectors target only the RUNTIME forms — `ImportExpression` (the
// `import()` call) and a `require(...)` `CallExpression`. A TypeScript type
// query `typeof import("drizzle-cube/client")` is a `TSImportType` node, NOT
// an `ImportExpression`, so it is never matched (the two `typeof import(...)`
// type-queries + the JSDoc mention in packages/dashboards/src/components are
// unaffected — and that dir is the drizzle-cube carve-out anyway).
//
// Severity / file-set discipline: `no-restricted-syntax` carries ONE severity
// per rule, and ESLint flat config does NOT merge a rule's options across
// matching configs (last match wins). The raw-JSX block (Block B) and these
// dynamic-loader blocks both use `no-restricted-syntax`, so they are kept on
// DISJOINT file sets: the non-JSX dynamic blocks own `no-restricted-syntax` on
// non-JSX sources; on JSX sources the raw-JSX block carries BOTH the raw-JSX
// selectors AND the dynamic-loader selectors. cinatra's raw-JSX severity is
// already `error`, so both halves run at `error` (mirroring the preset, whose
// JSX half tracks `strictness` — here `strictness: error`). The disjoint split
// is preserved regardless so a future severity change cannot silently drop a
// selector set.
// ─────────────────────────────────────────────────────────────────────────

// A literal "/" inside an ESLint `no-restricted-syntax` selector regex closes
// the regex literal, so it must be emitted as the `/` escape.
const SELECTOR_SEP = "\\u002F";

// Escape a literal module name for use inside a selector regex, emitting "/"
// as the `/` escape. Specifiers are plain package names, but `@scope`,
// `.` and `-` are still regex metacharacters worth escaping defensively.
function escapeModuleForSelector(name) {
  return name
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\//g, SELECTOR_SEP);
}

// Turn one `no-restricted-imports` pattern entry into selector-regex
// alternatives with the SAME match surface `no-restricted-imports` gives it,
// so the dynamic ban neither over- nor under-matches the static one:
//   - `@mui/*`            → `^@mui/.*$`            (a subpath is REQUIRED)
//   - `radix-ui`          → `^radix-ui$`           (exactly the bare name)
//   - `react-grid-layout` → `^react-grid-layout$`  (bare name only)
// An entry authored as a `regex` (the drizzle-cube bans) is already written
// against import specifiers; it is re-emitted with "/" escaped for selectors.
function patternEntryToRegexAlternatives(entry) {
  if (entry.regex) {
    return [entry.regex.replace(/\//g, SELECTOR_SEP)];
  }
  return entry.group.map((glob) => {
    if (glob.endsWith("/*")) {
      const base = escapeModuleForSelector(glob.slice(0, -2));
      return `^${base}${SELECTOR_SEP}.*$`; // subpath required
    }
    if (glob.endsWith("*")) {
      const base = escapeModuleForSelector(glob.slice(0, -1));
      return `^${base}.*$`; // prefix match (no bare `*` globs ship today)
    }
    return `^${escapeModuleForSelector(glob)}$`; // exact bare name
  });
}

// Build the `no-restricted-syntax` restriction objects (ImportExpression +
// require() CallExpression) for a set of import pattern groups, reusing each
// entry's own `message` so the dynamic and static diagnostics agree.
function dynamicBansFor(...patternGroups) {
  const restrictions = [];
  for (const entry of patternGroups.flat()) {
    const alternatives = [...new Set(patternEntryToRegexAlternatives(entry))];
    const regex = alternatives.join("|");
    restrictions.push(
      {
        selector: `ImportExpression[source.value=/${regex}/]`,
        message: `Dynamic import() of a banned module — ${entry.message}`,
      },
      {
        selector: `CallExpression[callee.name='require'][arguments.0.value=/${regex}/]`,
        message: `require() of a banned module — ${entry.message}`,
      },
    );
  }
  return restrictions;
}

// First-party extension boundary (cinatra#803): extensions under
// extensions/** share the app's `@/*` tsconfig alias while they live in the
// monorepo, so a stray `@/components/...` import silently couples an
// extension to APP-PRIVATE modules. Extensions must consume the portable
// sdk-ui primitives (`@cinatra-ai/sdk-ui/marketplace`, PageHeader / Button /
// SectionHeader / ConnectorSettingsDialog) or the host-shared primitives
// served at run time — never the app tree.
// STATIC-import ban only (documented): the dynamic-loader mirror would need
// per-zone no-restricted-syntax restatements across the extension surface;
// the realpath/package-boundary build gates already cover the dynamic path.
// NOTE: the ui-design-system-gate CI job lints WITHOUT extensions/ checked
// out (clone-extensions is not part of that job), so this layer enforces in
// local / full lints; it still rides the same GATED rule id.
const APP_ALIAS_BAN = [
  {
    group: ["@/*"],
    message:
      "extensions must not import app-private modules via the `@/*` alias — use @cinatra-ai/sdk-ui (marketplace subpath) or the extension's own vendored primitives.",
  },
];

// Arbitrary-value className bans (cinatra#803). The design system expresses
// color through semantic tokens (text-foreground / bg-surface /
// text-muted-foreground / …) and the type ramp through named @theme tokens
// (text-page-title-* / text-badge-* / tracking-kicker / …), so arbitrary
// bracket values for COLOR and TYPE are banned outside the carve-outs:
//   - the vendored shadcn primitives (**/components/ui/**, **/src/ui/** —
//     already outside the RAW_JSX layers),
//   - packages/sdk-ui (the shared components own the raw values BEHIND the
//     named tokens),
//   - test files (they assert class strings),
//   - the shrink-only TYPE_ARBITRARY_MIGRATION_ALLOWLIST below.
// LAYOUT arbitraries (w-[…], gap-[…], calc()) stay legitimate and ungated:
// a warn lane cannot ride no-restricted-syntax next to these error selectors
// (one severity per file-set) and a custom rule id would not be counted by
// the ui-design-system-gate's GATED set.
// Each ban matches bare string Literals (cva()/cn() module-level class lists
// included) AND TemplateElement chunks, so template-literal classNames and
// .ts HTML-string builders (e.g. the chat markdown renderer) are covered
// too. Only interpolated VALUES escape (`text-[${size}px]` still trips on
// the `text-[` chunk).
// ── Shared color-ban sub-patterns (cinatra#803) ──────────────────────────
// The utilities whose COLOR values are gated. `border` optionally carries a
// per-side/axis segment (border-l-…, border-x-…, border-t-…) so a per-side
// color value is not a bypass. This ONE set is shared by the base
// arbitrary-color ban AND the dark: override ban so the two utility lists
// cannot drift — the dark list previously omitted caret/from/via/to, which let
// `dark:from-red-500` / `dark:caret-red-500` through.
const COLOR_UTIL =
  "(?:text|bg|border(?:-[trblxyse])?|ring|outline|fill|stroke|caret|divide|decoration|accent|from|via|to)";
// An ARBITRARY (bracket) color value after the utility's trailing `-`: a raw
// color (`-[#…]`, `-[rgb(…)]`) OR the self-declaring `color:` type hint
// (`-[color:var(--brand)]` is a color regardless of value shape, not a bypass).
const ARBITRARY_COLOR_VALUE =
  "-\\[(color:|#|(rgb|rgba|hsl|hsla|oklch|oklab|hwb|lab|lch|color)\\()";
// A NAMED Tailwind palette color after the utility's trailing `-`
// (`-red-500`, `-slate-900`): a palette family followed by a numeric shade.
// The semantic design tokens (bg-surface, text-foreground, border-line, …) are
// NOT palette families and carry no numeric shade, so the approved #801 tokens
// — including under `dark:` — stay allowed; only the raw palette that a manual
// dark override reaches for is gated.
const NAMED_PALETTE_COLOR =
  "-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d";

const TYPE_BAN_SPECS = [
  {
    // Base arbitrary-COLOR ban (non-dark): an arbitrary bracket color on any
    // color utility — a `color:` type hint (whatever the value —
    // `bg-[color:var(--brand)]` self-declares as a color and must not be a
    // bypass) OR a raw color value (`#…` / a color function). Named palette
    // colors are NOT gated here (only ARBITRARY values are, per the issue);
    // the dark ban below is the one that also reaches named colors.
    pattern: `(^|[^a-zA-Z0-9_-])${COLOR_UTIL}${ARBITRARY_COLOR_VALUE}`,
    message:
      "Arbitrary color value in a class string — use the semantic color tokens (text-foreground, bg-surface, text-muted-foreground, border-line, …) from @cinatra-ai/design.",
  },
  {
    // Manual `dark:` color override. Fires ONLY when the color utility is
    // followed by an actual COLOR value — an arbitrary bracket color OR a
    // named palette color — so non-color dark utilities (dark:text-center,
    // dark:text-lg, dark:border-2, dark:border-dashed, dark:ring-0,
    // dark:outline-none, dark:divide-x, dark:decoration-2, dark:stroke-2) and
    // the approved semantic tokens (dark:bg-surface, dark:text-foreground)
    // are NOT gated. `([a-zA-Z0-9/-]*(\[[^\]]*\])?:)*` consumes any chain
    // of further variants between `dark:` and the color utility — hover:,
    // focus-visible:, data-[state=open]:, [&>svg]:, and slash group/peer
    // variants (group-hover/item:, peer-checked/opt:) — so variant stacking
    // is not a bypass. A literal "/" would close the selector regex, so it is
    // emitted as SELECTOR_SEP inside the variant-chain class.
    pattern: `(^|[^a-zA-Z0-9_-])dark:([a-zA-Z0-9${SELECTOR_SEP}-]*(\\[[^\\]]*\\])?:)*${COLOR_UTIL}(${ARBITRARY_COLOR_VALUE}|${NAMED_PALETTE_COLOR})`,
    message:
      "Manual dark: color override — the semantic tokens adapt to dark mode through the cascade; style with the token utilities instead of per-theme colors.",
  },
  {
    // `text-[length:inherit]` stays allowed (inherit is not an arbitrary
    // value — it defers to the cascade); every OTHER `text-[…]`, including
    // an explicit `text-[length:12px]`, is banned so `length:` cannot be
    // used as a bypass prefix.
    pattern: "(^|[^a-zA-Z0-9_-])text-\\[(?!length:inherit\\])",
    message:
      "Arbitrary text-[…] font size — use the named type-scale tokens (text-page-title-{sm,md,lg}, text-listing-title, text-badge-xs, text-badge-2xs) or the standard Tailwind sizes. See cinatra#886 for the migration of pre-existing sites.",
  },
  {
    // The optional leading `-` covers the negative-tracking utility
    // (`-tracking-[0.02em]`); the boundary before it still requires
    // start-of-string or a non-word char, so it never matches mid-token.
    pattern: "(^|[^a-zA-Z0-9_-])-?tracking-\\[",
    message:
      "Arbitrary tracking-[…] letter-spacing — use the named tracking tokens (tracking-title-tight, tracking-kicker, tracking-kicker-wide, tracking-page-label, tracking-picker-prefix). See cinatra#886 for the migration of pre-existing sites.",
  },
];
const TYPE_BANS = TYPE_BAN_SPECS.flatMap(({ pattern, message }) => [
  { selector: `Literal[value=/${pattern}/]`, message },
  { selector: `TemplateElement[value.raw=/${pattern}/]`, message },
]);

// Shrink-only allowlist (cinatra#886): files that still carry PRE-EXISTING
// arbitrary type values. They keep every other JSX-layer ban but skip
// TYPE_BANS until migrated; the migration is tracked in cinatra#886. The app
// `cn` (src/lib/utils.ts) registers the type tokens with tailwind-merge, so
// a token survives next to a color class; what remains is the per-site
// decision (an existing token, or a new one that waits for the ratified type
// scale). No re-vendor step: the vendored-primitive manifest emptied with
// decision 407 A (scripts/extensions/vendor-extension-primitives.mjs). NEVER
// add a file for new code; migrate to the named tokens instead.
// The list lives in scripts/audit/type-arbitrary-allowlist.baseline.json (its
// `files`, with a note per moved file) and may not grow against the base
// branch (cinatra#3832; checked by scripts/audit/toolbar-tokens.mjs).
const TYPE_ARBITRARY_MIGRATION_ALLOWLIST = JSON.parse(
  readFileSync(new URL("./scripts/audit/type-arbitrary-allowlist.baseline.json", import.meta.url), "utf8"),
).files;

// ─────────────────────────────────────────────────────────────────────────
// A dialog is the shared one, and the shared one stays in its place
// (cinatra#9242). The shared dialog, alert dialog and side panel draw their
// dim ground below the header and beside the sidebar, and a dialog stands in
// the middle of that area (src/app/globals.css). A dialog from
// @base-ui/react is refused as an import (RADIX_BAN); the three forms below
// are refused in the product's JSX files.
//
// Read: element names, the `role` attribute, class lists written as strings
// and `style` objects. Not read: a class or a style that arrives through a
// variable, a position set in a stylesheet, and test files (a stand-in in a
// test draws nothing for a person).
// ─────────────────────────────────────────────────────────────────────────
const HAND_MADE_DIALOG_MESSAGE =
  'Hand-made dialog (<dialog>, role="dialog" or role="alertdialog") — use the shared Dialog, AlertDialog or Sheet (components/ui), or AppDialog (@cinatra-ai/sdk-ui).';
const DIALOG_ROLE = "(^|\\s)(alert)?dialog(\\s|$)";
// A string the code only compares with. A string joined with `+` is written.
const COMPARED_STRING = "BinaryExpression[operator=/^[!=]==?$/] > Literal";
const HAND_MADE_DIALOG_RESTRICTIONS = [
  "JSXOpeningElement[name.name='dialog']",
  // A role written as a string, also inside braces (a condition too). A
  // string the code only compares with is not a role.
  `JSXAttribute[name.name='role'] Literal[value=/${DIALOG_ROLE}/]:not(${COMPARED_STRING})`,
  `JSXAttribute[name.name='role'] TemplateElement[value.raw=/${DIALOG_ROLE}/]`,
].map((selector) => ({ selector, message: HAND_MADE_DIALOG_MESSAGE }));

// One class of a class list, written for a selector regex. The variants in
// front of it (`md:`, `data-[side=left]:`) are those that keep it on the
// element itself: `*:`, `[&>svg]:`, `before:` and the like style another box.
const OWN_VARIANTS =
  "(?:(?!(?:before|after|placeholder|file|marker|selection|first-line|first-letter|backdrop|details-content):)" +
  "(?:\\[@[^\\] ]*\\]|[a-zA-Z0-9@_-](?:[a-zA-Z0-9@_-]|\\[[^\\] ]*\\])*)" +
  `(?:${SELECTOR_SEP}[a-zA-Z0-9_-]+)?:)*`;
const classToken = (utility) => `(?:^|\\s)${OWN_VARIANTS}!?(?:${utility})!?(?=\\s|$)`;
// A lookahead: the class list has the class somewhere.
const somewhere = (utility) => `(?=[\\s\\S]*${classToken(utility)})`;
const styleKey = (names) =>
  `Property:matches([key.name=/^(?:${names})$/], [key.value=/^(?:${names})$/])`;

// An own ground: fixed, over the full height and the full width.
const ZERO = "(?:0|\\[0(?:px)?\\])";
const FULL_HEIGHT = `inset-${ZERO}|inset-y-${ZERO}|size-full|h-(?:full|screen|dvh|svh|lvh|\\[100d?vh\\])|min-h-(?:screen|dvh|svh|lvh)`;
const FULL_WIDTH = `inset-${ZERO}|inset-x-${ZERO}|size-full|w-(?:full|screen|dvw|svw|lvw|\\[100d?vw\\])`;
const OWN_GROUND_CLASSES =
  `^${somewhere("fixed")}` +
  `(?:${somewhere(FULL_HEIGHT)}|${somewhere(`top-${ZERO}`)}${somewhere(`bottom-${ZERO}`)})` +
  `(?:${somewhere(FULL_WIDTH)}|${somewhere(`(?:left|start)-${ZERO}`)}${somewhere(`(?:right|end)-${ZERO}`)})`;
const stringWith = (regex) =>
  `:matches(Literal[value=/${regex}/], TemplateElement[value.raw=/${regex}/])`;
const atZero = (name) =>
  `:has(> ${styleKey(name)}:matches([value.value=0], [value.value=/^0(?:px)?$/]))`;
const FIXED_STYLE = `JSXAttribute[name.name='style'] ObjectExpression:has(> ${styleKey("position")}[value.value='fixed'])`;
const OWN_GROUND_RESTRICTIONS = [
  `Literal[value=/${OWN_GROUND_CLASSES}/]`,
  `TemplateElement[value.raw=/${OWN_GROUND_CLASSES}/]`,
  // The pair written in two strings of one className (`cn("fixed", "inset-0")`).
  `JSXAttribute[name.name='className']:has(${stringWith(classToken("fixed"))}):has(${stringWith(classToken(`inset-${ZERO}`))}):not(:has(${stringWith(OWN_GROUND_CLASSES)}))`,
  `${FIXED_STYLE}${atZero("inset")}`,
  `${FIXED_STYLE}${["top", "right", "bottom", "left"].map(atZero).join("")}`,
  `${FIXED_STYLE}:has(> ${styleKey("width")}[value.value=/^100(?:%|d?vw)$/]):has(> ${styleKey("height")}[value.value=/^100(?:%|d?vh)$/])`,
].map((selector) => ({
  selector,
  message:
    "Own fixed ground over the full height — the shared dialog, alert dialog and side panel draw their dim ground below the header and beside the sidebar. Use them.",
}));

// A shared part moved by hand. A dialog stands in the middle, so the stock
// classes that keep it there move nothing on it. A ground and a side panel
// stand at an edge: the same classes move them.
const CENTRED_PARTS =
  "Dialog|DialogContent|AlertDialog|AlertDialogContent|AppDialog|CommandDialog|ConnectorSettingsDialog";
const EDGE_PARTS = "DialogOverlay|AlertDialogOverlay|Sheet|SheetContent|SheetOverlay";
const PLACE_VALUE = `(?:\\d+(?:\\.\\d+)?(?:${SELECTOR_SEP}\\d+)?|px|auto|full|\\[[^\\s]*\\]|\\([^\\s]*\\))`;
const PLACE_CLASS = [
  "static|fixed|absolute|relative|sticky",
  `-?(?:top|right|bottom|left|start|end)-${PLACE_VALUE}`,
  `-?inset-(?:(?:x|y|s|e|t|b|bs|be)-)?${PLACE_VALUE}`,
  `-?translate-(?:(?:x|y|z)-)?${PLACE_VALUE}|translate-none`,
  `-?m(?:[trblxyse]|bs|be)?-(?!(?:0|auto)!?(?:\\s|$))${PLACE_VALUE}`,
  "\\[(?:position|top|right|bottom|left|translate|inset[a-z-]*|margin[a-z-]*):[^\\s]*\\]",
  "\\[transform:translate[^\\s]*\\]",
].join("|");
const CENTRE_CLASS = `(?:top|left)-(?:1${SELECTOR_SEP}2|\\[50%\\])|-translate-[xy]-1${SELECTOR_SEP}2|translate-[xy]-\\[-50%\\]`;
const partsNamed = (parts) => `JSXOpeningElement[name.name=/^(?:${parts})$/]`;
const movedByClass = (parts, regex) => {
  const attribute = `${partsNamed(parts)} > JSXAttribute[name.name=/^(?:className|maxWidth)$/]`;
  return [
    `${attribute} Literal[value=/${regex}/]:not(${COMPARED_STRING})`,
    `${attribute} TemplateElement[value.raw=/${regex}/]`,
  ];
};
const PART_STYLE = `${partsNamed(`${CENTRED_PARTS}|${EDGE_PARTS}`)} > JSXAttribute[name.name='style']`;
const MOVED_PART_RESTRICTIONS = [
  ...movedByClass(CENTRED_PARTS, classToken(`(?!(?:${CENTRE_CLASS})!?(?:\\s|$))(?:${PLACE_CLASS})`)),
  ...movedByClass(EDGE_PARTS, classToken(PLACE_CLASS)),
  `${PART_STYLE} ${styleKey("position|top|right|bottom|left|inset(?:Block|Inline)?(?:Start|End)?|transform|translate")}`,
  `${PART_STYLE} ${styleKey("margin(?:Block|Inline)?(?:Top|Right|Bottom|Left|Start|End)?")}:not([value.value=0]):not([value.value=/^(?:0(?:px)?|auto)$/])`,
].map((selector) => ({
  selector,
  message:
    "Shared dialog, alert dialog or side panel moved by hand (position class or style) — its place comes from the shared part (src/app/globals.css). Set its size, not its place.",
}));

const DIALOG_RESTRICTIONS = [
  ...HAND_MADE_DIALOG_RESTRICTIONS,
  ...OWN_GROUND_RESTRICTIONS,
  ...MOVED_PART_RESTRICTIONS,
];
const without = (restrictions, dropped) => restrictions.filter((r) => !dropped.includes(r));

// AND a path-zone glob with an extension glob. ESLint flat config treats a
// nested array inside `files` as a logical AND (every pattern must match), so
// `[zoneGlob, extGlob]` matches files in the zone with that extension only —
// keeping the non-JSX dynamic blocks and the JSX raw-JSX blocks on disjoint
// file sets (one `no-restricted-syntax` severity per file).
//
// Each carve-out zone is split into its non-JSX and JSX halves whose UNION is
// EXACTLY the extension surface of that zone's same-named static import layer
// — so a dynamic carve-out never re-allows a banned module on an extension the
// static layer still bans (and vice-versa). The everywhere (Layer 1) blocks
// keep the full non-JSX/JSX split (its static twin spans the whole JS family).
const andExt = (globs, ext) => globs.map((glob) => [glob, ext]);
// Layer 1 (everywhere) — full JS family, matching static Layer 1
// (`**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}`).
const L1_NON_JSX_EXT = "**/*.{js,cjs,mjs,ts,cts,mts}";
const JSX_EXT = "**/*.{jsx,tsx}";
const andNonJsx = (globs) => andExt(globs, L1_NON_JSX_EXT);
const andJsx = (globs) => andExt(globs, JSX_EXT);
// Carve-out static twins use narrower extension lists — mirror them exactly:
//   Layer 2 / Layer 3 static: `{ts,tsx}`            → non-JSX `{ts}`
//   Layer 4 / Layer 5 / 5b static: `{js,jsx,ts,tsx}` → non-JSX `{js,ts}`
const TS_NON_JSX_EXT = "**/*.ts";
const JS_TS_NON_JSX_EXT = "**/*.{js,ts}";

// Per-zone dynamic-ban sets — each mirrors the same-named import layer's
// pattern set (so the carve-outs line up exactly).
// Layer 1 (everywhere) / Layer 5b shares Layer-2's set.
const DYNAMIC_BANS_L1 = dynamicBansFor(
  MCP_BAN,
  CLIENT_BAN,
  DRIZZLE_CUBE_BAN,
  RADIX_BAN,
  UI_LIB_BAN,
  GRID_LAYOUT_BAN,
);
// Layer 2 (sdk-dashboard, excluding adapter): + sdk-dashboard boundary.
const DYNAMIC_BANS_L2 = dynamicBansFor(
  MCP_BAN,
  CLIENT_BAN,
  DRIZZLE_CUBE_BAN,
  RADIX_BAN,
  UI_LIB_BAN,
  GRID_LAYOUT_BAN,
  SDK_DASHBOARD_BAN,
);
// Layer 3 (sdk-dashboard adapter): re-allow drizzle server + /mcp dynamically.
const DYNAMIC_BANS_L3 = dynamicBansFor(
  CLIENT_BAN,
  RADIX_BAN,
  UI_LIB_BAN,
  GRID_LAYOUT_BAN,
  SDK_DASHBOARD_BAN,
);
// Layer 4 (packages/dashboards/src/components): re-allow drizzle-cube/client +
// react-grid-layout dynamically; Radix + UI-lib bans stay.
const DYNAMIC_BANS_L4 = dynamicBansFor(
  MCP_BAN,
  DRIZZLE_CUBE_NON_CLIENT_BAN,
  RADIX_BAN,
  UI_LIB_BAN,
);
// Layer 4b (dc-modal-a11y-scope.tsx): also re-allow Radix dynamically.
const DYNAMIC_BANS_L4B = dynamicBansFor(
  MCP_BAN,
  DRIZZLE_CUBE_NON_CLIENT_BAN,
  UI_LIB_BAN,
);
// Layer 5 (vendored shadcn primitives): re-allow Radix dynamically.
const DYNAMIC_BANS_L5 = dynamicBansFor(
  MCP_BAN,
  CLIENT_BAN,
  DRIZZLE_CUBE_BAN,
  UI_LIB_BAN,
  GRID_LAYOUT_BAN,
);
// Layer 5b (shadcn primitives inside sdk-dashboard): + sdk-dashboard boundary.
const DYNAMIC_BANS_L5B = dynamicBansFor(
  MCP_BAN,
  CLIENT_BAN,
  DRIZZLE_CUBE_BAN,
  UI_LIB_BAN,
  GRID_LAYOUT_BAN,
  SDK_DASHBOARD_BAN,
);

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Pin react version explicitly: eslint-plugin-react@7.37.5 (bundled by
  // eslint-config-next) calls the removed ESLint 9 `context.getFilename()`
  // API inside `detectReactVersion` when version is left as "detect",
  // crashing under ESLint 10. Providing an explicit version skips detection.
  // Remove once eslint-plugin-react publishes an ESLint-10-compatible release.
  {
    settings: {
      react: {
        version: "19.2.5",
      },
    },
  },

  // ───── Dashboards Platform + design-system boundary ─────
  // Layer 1: repo-wide bans for drizzle-cube root + /client + /mcp, plus
  // Radix, non-shadcn UI libraries and react-grid-layout.
  // The /client + grid portions are lifted by Layer 4 inside the components
  // carve-out; the Radix portion by Layer 5 inside the shadcn primitives.
  // Full JS-family coverage (not just ts/tsx/mts/mjs) so a stray .js/.jsx
  // UI file cannot slip a banned import past the gate.
  {
    files: ["**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
          ],
        },
      ],
    },
  },
  // Layer 2: inside sdk-dashboard (excluding adapter), additionally ban
  // Cinatra-app / Cinatra-package imports + auth/job-system deps.
  {
    files: ["packages/sdk-dashboard/src/**/*.{ts,tsx}"],
    ignores: [
      "packages/sdk-dashboard/src/adapters/drizzle-cube/**/*.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
            ...SDK_DASHBOARD_BAN,
          ],
        },
      ],
    },
  },
  // Layer 3: inside the sdk-dashboard adapter directory — re-allow
  // drizzle-cube server-side imports AND drizzle-cube/mcp.
  // drizzle-cube/client is still banned (rendering belongs to packages/dashboards).
  {
    files: ["packages/sdk-dashboard/src/adapters/drizzle-cube/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...CLIENT_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
            ...SDK_DASHBOARD_BAN,
          ],
        },
      ],
    },
  },
  // Layer 4: inside packages/dashboards/src/components/ —
  // carve-out: drizzle-cube/client AND react-grid-layout are ALLOWED here.
  // /mcp + the non-client drizzle-cube surface, Radix and the non-shadcn UI
  // libraries stay banned (this dir also contains real shadcn code).
  {
    files: ["packages/dashboards/src/components/**/*.{js,jsx,ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...DRIZZLE_CUBE_NON_CLIENT_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
          ],
        },
      ],
    },
  },
  // Layer 4b: dc-modal-a11y-scope.tsx alone also gets Radix — its
  // `<FocusScope>` wrapper is the documented a11y repair for drizzle-cube's
  // hand-rolled modals (see the file's docblock). Single-file carve-out so
  // the rest of the dir keeps the Radix ban; Layer 4's drizzle-cube/client
  // + react-grid-layout allowances are preserved (only RADIX_BAN is lifted).
  {
    files: ["packages/dashboards/src/components/dc-modal-a11y-scope.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...DRIZZLE_CUBE_NON_CLIENT_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
          ],
        },
      ],
    },
  },
  // Layer 4c: the PROMOTED READ-ONLY COMPOSITION alone (enabler 0.11 of
  // `PLAN: Agents Lifecycle (C)`, cinatra#3027). Layer 3 says drizzle-cube/client
  // stays banned inside sdk-dashboard because "rendering belongs to
  // packages/dashboards" — which was true while every consumer of a dashboard
  // composition lived in this repository. The enabler is precisely that one of
  // them no longer does: "a host composition an extension display needs is
  // promoted into an SDK surface an extension may depend on … and both the host
  // page and the extension consume the same composition". An extension cannot
  // import `@cinatra-ai/dashboards`, so the promoted composition has to live in a
  // package an extension may depend on, and it has to mount the grid it is a
  // composition OF.
  //
  // SINGLE FILE, by name, on the Layer-4b precedent: the rest of sdk-dashboard
  // keeps the ban untouched, so this widening cannot spread by accident — a
  // second promoted composition is a second named line here and a second review.
  // The file mounts the provider and the grid surface and NOTHING that can
  // write; the enabler's own acceptance test asserts that.
  {
    files: ["packages/sdk-dashboard/src/components/read-only-composition.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...DRIZZLE_CUBE_NON_CLIENT_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
          ],
        },
      ],
      "no-restricted-syntax": ["error", ...TYPE_BANS, ...DYNAMIC_BANS_L4],
    },
  },
  // Layer 5: inside the vendored shadcn primitives — Radix is ALLOWED
  // (shadcn primitives are built on Radix). Everything else stays banned.
  {
    files: [
      "**/components/ui/**/*.{js,jsx,ts,tsx}",
      "**/src/ui/**/*.{js,jsx,ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
          ],
        },
      ],
    },
  },
  // Layer 5b: shadcn primitive dirs INSIDE sdk-dashboard (none exist today,
  // but Layer 5 alone would clobber Layer 2 there — last matching block
  // wins). Same Radix allowance as Layer 5, with the sdk-dashboard-specific
  // bans restated so the package boundary survives a future ui/ dir.
  {
    files: [
      "packages/sdk-dashboard/src/**/components/ui/**/*.{js,jsx,ts,tsx}",
      "packages/sdk-dashboard/src/ui/**/*.{js,jsx,ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
            ...SDK_DASHBOARD_BAN,
          ],
        },
      ],
    },
  },

  // ───── Canonical toast wrapper carve-outs (cinatra#1108) ─────
  // The two sanctioned direct-`sonner` importers. Declared AFTER every
  // no-restricted-imports layer above so they win for their file (last match
  // wins), and each RESTATES its zone's full pattern set MINUS SONNER_BAN — it
  // re-allows `sonner` ONLY, never disables the rule.
  //
  // Carve-out A: the sdk-ui toast wrapper lives in the Layer-1 (everywhere)
  // zone — restate Layer 1's set without SONNER_BAN.
  {
    files: ["packages/sdk-ui/src/toast.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...GRID_LAYOUT_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
          ],
        },
      ],
    },
  },
  // Carve-out B: the host Toaster lives in the Layer-5 (**/components/ui/**)
  // zone — restate Layer 5's set (Radix allowed there) without SONNER_BAN.
  {
    files: ["src/components/ui/sonner.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...UI_LIB_BAN,
            ...GRID_LAYOUT_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
          ],
        },
      ],
    },
  },

  // ───── Block C: dynamic-loader bans on NON-JSX sources (error) ─────
  // Mirrors the import layers above (everywhere → sdk-dashboard → adapter →
  // dashboards-components → dc-modal → shadcn-primitives → sdk-dashboard
  // primitives, last match wins) for `import()` / `require()` of the same
  // banned groups. Scoped to NON-JSX extensions so these never collide with
  // the JSX raw-JSX+dynamic blocks below on a single `no-restricted-syntax`
  // severity. Extension scope of each block matches its import-layer twin.
  //
  // Non-JSX Layer 1 (everywhere). TYPE_BANS ride here too (cinatra#803):
  // class strings are also built in .ts (template-literal HTML builders,
  // shared cva()/cn() modules), and those must not become the bypass lane
  // around the JSX-layer bans. Carve-outs (sdk-ui, tests, extensions, the
  // migration allowlist, this config file) are restated after the JSX
  // layers below.
  {
    files: ["**/*.{js,cjs,mjs,ts,cts,mts}"],
    rules: {
      "no-restricted-syntax": ["error", ...TYPE_BANS, ...DYNAMIC_BANS_L1],
    },
  },
  // Non-JSX Layer 2 (sdk-dashboard, excluding the adapter). Static twin is
  // `{ts,tsx}`, so the non-JSX half is `.ts` only (not .cts/.mts) — the
  // carve-out must not re-scope an extension the static layer never reached.
  {
    files: andExt(["packages/sdk-dashboard/src/**"], TS_NON_JSX_EXT),
    ignores: ["packages/sdk-dashboard/src/adapters/drizzle-cube/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error", ...TYPE_BANS, ...DYNAMIC_BANS_L2],
    },
  },
  // Non-JSX Layer 3 (sdk-dashboard adapter): drizzle server + /mcp re-allowed.
  // Static twin `{ts,tsx}` → non-JSX `.ts`.
  {
    files: andExt(
      ["packages/sdk-dashboard/src/adapters/drizzle-cube/**"],
      TS_NON_JSX_EXT,
    ),
    rules: {
      "no-restricted-syntax": ["error", ...TYPE_BANS, ...DYNAMIC_BANS_L3],
    },
  },
  // Non-JSX Layer 4 (packages/dashboards/src/components):
  // drizzle-cube/client + react-grid-layout re-allowed. Static twin
  // `{js,jsx,ts,tsx}` → non-JSX `{js,ts}`.
  {
    files: andExt(["packages/dashboards/src/components/**"], JS_TS_NON_JSX_EXT),
    rules: {
      "no-restricted-syntax": ["error", ...TYPE_BANS, ...DYNAMIC_BANS_L4],
    },
  },
  // Non-JSX Layer 5 (vendored shadcn primitives): Radix re-allowed. Static
  // twin `{js,jsx,ts,tsx}` → non-JSX `{js,ts}`.
  // (Layer 4b and the single-file dc-modal carve-out are .tsx-only, so they
  // have no non-JSX twin; their dynamic coverage lives in the JSX blocks.)
  {
    files: andExt(
      ["**/components/ui/**", "**/src/ui/**"],
      JS_TS_NON_JSX_EXT,
    ),
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L5],
    },
  },
  // Non-JSX Layer 5b (shadcn primitives inside sdk-dashboard): +sdk-dashboard.
  // Static twin `{js,jsx,ts,tsx}` → non-JSX `{js,ts}`.
  {
    files: andExt(
      [
        "packages/sdk-dashboard/src/**/components/ui/**",
        "packages/sdk-dashboard/src/ui/**",
      ],
      JS_TS_NON_JSX_EXT,
    ),
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L5B],
    },
  },

  // ───── Block B + Block C on JSX sources (error) ─────
  // Raw control elements must go through the shadcn wrappers AND dynamic
  // `import()` / `require()` of a banned module is forbidden. Both share the
  // single `no-restricted-syntax` rule, so on JSX files the raw-JSX selectors
  // and the dynamic-loader selectors are combined per zone. Layered to mirror
  // the import layers (last match wins). The ui carve-outs (Layer 5 / 5b) omit
  // the raw-JSX selectors — the vendored primitives render the raw elements.
  //
  // JSX Layer 1 (everywhere, outside the shadcn primitives). ERROR now that
  // the tree is clean — any net-new raw restricted element OR dynamic banned
  // import fails the ui-design-system-gate.
  {
    files: ["**/*.{jsx,tsx}"],
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...TYPE_BANS, ...DYNAMIC_BANS_L1],
    },
  },
  // JSX Layer 2 (sdk-dashboard, excluding the adapter): +sdk-dashboard bans.
  {
    files: ["packages/sdk-dashboard/src/**/*.tsx"],
    ignores: [
      "packages/sdk-dashboard/src/adapters/drizzle-cube/**/*.tsx",
      "**/components/ui/**",
      "**/src/ui/**",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...TYPE_BANS, ...DYNAMIC_BANS_L2],
    },
  },
  // JSX Layer 3 (sdk-dashboard adapter): drizzle server + /mcp re-allowed.
  {
    files: ["packages/sdk-dashboard/src/adapters/drizzle-cube/**/*.tsx"],
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...TYPE_BANS, ...DYNAMIC_BANS_L3],
    },
  },
  // JSX Layer 4 (packages/dashboards/src/components):
  // drizzle-cube/client + react-grid-layout re-allowed.
  {
    files: andJsx(["packages/dashboards/src/components/**"]),
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...TYPE_BANS, ...DYNAMIC_BANS_L4],
    },
  },
  // JSX Layer 4b (dc-modal-a11y-scope.tsx): also re-allow Radix dynamically.
  {
    files: ["packages/dashboards/src/components/dc-modal-a11y-scope.tsx"],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...TYPE_BANS, ...DYNAMIC_BANS_L4B],
    },
  },
  // JSX Layer 5 (vendored shadcn primitives): dynamic-loader bans only — no
  // raw-JSX selectors (the wrappers render the raw elements); Radix re-allowed.
  // Declared after the everywhere/dashboards JSX layers so a ui/ dir wins.
  {
    files: andJsx(["**/components/ui/**", "**/src/ui/**"]),
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L5],
    },
  },
  // JSX Layer 5b (shadcn primitives inside sdk-dashboard): +sdk-dashboard.
  {
    files: andJsx([
      "packages/sdk-dashboard/src/**/components/ui/**",
      "packages/sdk-dashboard/src/ui/**",
    ]),
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L5B],
    },
  },

  // ───── TYPE_BANS carve-outs (cinatra#803) — declared AFTER the JSX layers
  // so they win for their file sets; each restates its zone's full selector
  // set MINUS TYPE_BANS (one `no-restricted-syntax` severity per file-set).
  //
  // packages/sdk-ui: the issue-mandated allowlist — the shared components
  // own the raw values BEHIND the named tokens. The vendored-primitive dirs
  // (src/ui) stay on JSX Layer 5 (raw elements allowed there), so they are
  // excluded here exactly like in the base JSX layers.
  {
    files: ["packages/sdk-ui/src/**/*.{jsx,tsx}"],
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...DYNAMIC_BANS_L1],
    },
  },
  // Test files assert class strings (including regex literals that stringify
  // into the banned shapes). L1-zone tests:
  {
    files: [["**/__tests__/**", JSX_EXT], "**/*.test.{jsx,tsx}"],
    ignores: [
      "**/components/ui/**",
      "**/src/ui/**",
      "packages/dashboards/src/components/**",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DYNAMIC_BANS_L1],
    },
  },
  // …the dashboards-components test files that the JSX Layer 4 above would
  // still reach: that layer's set without the dialog rules, which leave test
  // files out…
  {
    files: [
      ["packages/dashboards/src/components/**", "**/__tests__/**", JSX_EXT],
      ["packages/dashboards/src/components/**", "**/*.test.jsx"],
    ],
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...TYPE_BANS, ...DYNAMIC_BANS_L4],
    },
  },
  // …and the dashboards-components zone keeps its L4 dynamic set:
  {
    files: [["packages/dashboards/src/components/**", "**/*.test.tsx"]],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DYNAMIC_BANS_L4],
    },
  },
  // extensions/**: first-party extension INTERNALS are not gated on the
  // arbitrary-type ramp (the issue gates repo-owned code; extension
  // normalization lands with their sdk-ui adoption). The ui-glob ignores
  // keep the vendored-primitive dirs on JSX Layer 5.
  {
    // Test files are ignored here, so the test layer above applies to them: the
    // same set without the dialog rules.
    files: [["extensions/**", JSX_EXT]],
    ignores: [
      "**/components/ui/**",
      "**/src/ui/**",
      "**/__tests__/**",
      "**/*.test.{jsx,tsx}",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...DYNAMIC_BANS_L1],
    },
  },
  // Shrink-only migration allowlist — see TYPE_ARBITRARY_MIGRATION_ALLOWLIST
  // above (all entries are L1-zone files — .tsx and the one .ts HTML
  // builder, where the raw-JSX selectors simply never match; tracked in
  // cinatra#886).
  ...(TYPE_ARBITRARY_MIGRATION_ALLOWLIST.length === 0
    ? [] // the list is empty (cinatra#886 closed): a flat-config block needs at least one file pattern
    : [
        {
          files: TYPE_ARBITRARY_MIGRATION_ALLOWLIST,
          rules: {
            "no-restricted-syntax": ["error", ...RAW_JSX_RESTRICTIONS, ...DIALOG_RESTRICTIONS, ...DYNAMIC_BANS_L1],
          },
        },
      ]),

  // Non-JSX twins of the carve-outs above (the TYPE_BANS also ride the
  // non-JSX layers): sdk-ui, tests, extensions, and this config file itself
  // (its ban messages and selector sources spell out the banned shapes).
  // Each keeps its zone's dynamic-loader set, exactly like the JSX twins.
  {
    files: andExt(["packages/sdk-ui/src/**"], L1_NON_JSX_EXT),
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L1],
    },
  },
  {
    files: [
      ["**/__tests__/**", L1_NON_JSX_EXT],
      "**/*.test.{js,cjs,mjs,ts,cts,mts}",
    ],
    ignores: [
      "**/components/ui/**",
      "**/src/ui/**",
      "packages/dashboards/src/components/**",
    ],
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L1],
    },
  },
  // …and the dashboards-components zone tests keep their L4 dynamic set:
  {
    files: [["packages/dashboards/src/components/**", "**/*.test.{js,ts}"]],
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L4],
    },
  },
  {
    files: [["extensions/**", L1_NON_JSX_EXT]],
    ignores: ["**/components/ui/**", "**/src/ui/**"],
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L1],
    },
  },
  {
    files: ["eslint.config.mjs"],
    rules: {
      "no-restricted-syntax": ["error", ...DYNAMIC_BANS_L1],
    },
  },

  // ───── First-party extension import boundary (cinatra#803) ─────
  // Restates the zone's import-ban set (flat config: last match WINS the
  // whole rule entry) and adds the `@/*` app-alias ban. Static imports only
  // (see APP_ALIAS_BAN docblock).
  {
    files: ["extensions/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}"],
    ignores: [
      "**/components/ui/**",
      "**/src/ui/**",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
            ...APP_ALIAS_BAN,
          ],
        },
      ],
    },
  },
  // Vendored-primitive dirs inside extensions keep the Layer-5 Radix
  // allowance, plus the `@/*` ban (their imports must stay relative).
  // Full JS-family coverage — the general extension block above exempts
  // these dirs entirely, so every extension it covers must be restated
  // here or it would escape the `@/*` ban.
  {
    files: [
      "extensions/**/components/ui/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}",
      "extensions/**/src/ui/**/*.{js,jsx,cjs,mjs,ts,tsx,cts,mts}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...ARTIFACT_RENDERER_ENTRY_BAN,
            ...GRID_LAYOUT_BAN,
            ...APP_ALIAS_BAN,
          ],
        },
      ],
    },
  },

  // Every transport connector package MUST use `import type` for the
  // EmailConnector contract types from @cinatra-ai/email-connector.
  // Runtime `import { EmailConnector }` would pull the (future) facade
  // registry into the provider's bundle, defeating the pluggability
  // arrow. Defense-in-depth on top of the import-boundary regression test
  // inside extensions/cinatra-ai/email-connector/src/__tests__/.
  {
    files: [
      // The LLM-provider packages live in packages/connector-*.
      "packages/connector-*/src/**/*.{ts,tsx}",
      // The transport connectors live in extensions/cinatra-ai/*-connector.
      "extensions/cinatra-ai/*-connector/src/**/*.{ts,tsx}",
    ],
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
    },
  },

  // ───── G4 carve-out: the generated artifact-renderer map (epic #1620 / #1624
  // S6) ─────
  // The SOLE sanctioned importer of artifact-extension renderer ENTRY modules.
  // Declared AFTER every no-restricted-imports layer so it wins for its file
  // (last match wins); it restates the Layer-1 (everywhere) set MINUS
  // ARTIFACT_RENDERER_ENTRY_BAN — re-allowing artifact entries here ONLY, never
  // disabling the rule. This is the "only generated maps import extension
  // entries" boundary: no shell/floor/dispatch-seam file is carved out, only
  // this generated file. (Its runtime loads are dynamic `import()`, which
  // `no-restricted-imports` does not see; a future static re-export of an entry
  // is what this carve-out keeps legal — the dynamic path + the all-imports
  // authority live in the core-extension-import-ban .mjs gate.)
  {
    files: ["src/lib/generated/artifact-renderers.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            ...MCP_BAN,
            ...CLIENT_BAN,
            ...DRIZZLE_CUBE_BAN,
            ...RADIX_BAN,
            ...UI_LIB_BAN,
            ...SONNER_BAN,
            ...GRID_LAYOUT_BAN,
          ],
        },
      ],
    },
  },

  // ONE HARNESS FILE KEEPS A PLAIN <input>, AND THIS IS WHERE THAT IS SAID
  // (cinatra#2934, lifecycle-b W5c).
  //
  // `run-window-fill-through-drawn-panel.test.tsx` mounts the real window over a
  // real field and asserts THE VALUE THE TURN PLACED. Nothing about a wrapper's
  // own controlled-input behaviour may stand between the fill and what is read
  // back, or the test would be proving the wrapper rather than the road. The
  // design-system rule is about product surfaces; this is a harness.
  //
  // IT IS STATED HERE RATHER THAN ON THE LINE because the gate runs ESLint with
  // `--no-inline-config`: an `eslint-disable-next-line` is invisible to it, so a
  // carve-out that is not in this file is not a carve-out at all. Everything
  // else the zone bans still applies to this file — only the raw-`<input>`
  // selector is dropped, and only for this one path.
  {
    files: [
      "packages/agents/src/__tests__/run-window-fill-through-drawn-panel.test.tsx",
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...RAW_JSX_RESTRICTIONS.filter(
          (r) => r.selector !== "JSXOpeningElement[name.name='input']",
        ),
        ...DYNAMIC_BANS_L1,
      ],
    },
  },

  // ───── The named exceptions of the dialog rules (cinatra#9242) ─────
  // Each file drops one of the three forms and keeps everything else its zone
  // refuses.
  {
    // A shared part itself: its dialog is not modal, so the library draws no ground and the file draws it.
    files: ["packages/sdk-ui/src/app-dialog.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...RAW_JSX_RESTRICTIONS,
        ...without(DIALOG_RESTRICTIONS, OWN_GROUND_RESTRICTIONS),
        ...DYNAMIC_BANS_L1,
      ],
    },
  },
  {
    // The drawing gives the marketplace detail its own distance from the top.
    files: ["packages/extensions/src/screens/marketplace-detail-modal.tsx"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...RAW_JSX_RESTRICTIONS,
        ...without(DIALOG_RESTRICTIONS, MOVED_PART_RESTRICTIONS),
        ...TYPE_BANS,
        ...DYNAMIC_BANS_L1,
      ],
    },
  },

  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Fixture files intentionally violate the boundary rules above so the
    // regression test (eslint-boundary.test.ts) can assert each rule fires.
    // The fixtures are linted by the test via direct `--no-ignore` invocation;
    // default `pnpm lint` skips them.
    "packages/sdk-dashboard/src/__tests__/fixtures/**",
  ]),
]);

export default eslintConfig;
