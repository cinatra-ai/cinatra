// The Cinatra logo for the host: the mark, the wordmark and the lockup.
//
// The geometry has one source, the design package's brand/logo module
// (packages/design/src/brand/logo.ts); this module re-exports it so host code
// keeps importing from `@/lib/cinatra-brand`. The `CinatraLogo` component
// (the mark) and `BrandMark` (the lockup) draw it. The logo is ink only: it
// fills with currentColor and takes the text colour of its place.
//
// The static icons (src/app/icon.svg, src/app/apple-icon.png) cannot import a
// TS module. When the geometry changes, sync them by hand.
//
// Brand THEME tokens for tech-stack-agnostic consumers (embed bundles,
// third-party widgets) live in @cinatra-ai/design (packages/design/src/brand/
// colors.ts). The legacy in-host CINATRA_THEME copy was removed with its only
// consumers — the dead pre-Option-A /api/{wordpress,drupal}/bundle.js widget
// routes (cinatra#411 disposition, executed by cinatra#977); the shipped
// widget source is vendored in the plugin/module repos and carries its own
// styles (docs/internals/contracts/widget-source-of-truth.md).

export { CINATRA_LOCKUP, CINATRA_LOGO, CINATRA_WORDMARK } from "../../packages/design/src/brand/logo";
