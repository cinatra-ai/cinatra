# CMS widget — source of truth & sync model (cinatra#411)

Normative contract for **where the WordPress / Drupal assistant widget JS lives,
where it is edited, and how a change reaches an installed site.** Read this
before authoring any widget change — in particular the #410 login UI.

## TL;DR

- **Canonical source = the two VENDORED copies** (one per CMS), NOT the host
  `bundle.js` routes:
  - `cinatra-ai/wordpress-plugin/assets/cinatra-widget.js`
  - `cinatra-ai/drupal-module/js/cinatra-widget.js`
- **Author in the WordPress copy first, then hand-mirror to the Drupal copy.**
- The two host routes
  `cinatra-ai/cinatra/src/app/api/{wordpress,drupal}/bundle.js/route.ts` were
  the **DEPRECATED / dead** pre-Option-A artifact; they were **REMOVED**
  (cinatra#977, executing the cinatra#411 disposition) together with the
  `/api/wordpress/bundle.js` public-path exemption. They must never come back —
  **never author widget behavior into a host route.**
- A change reaches an **already-installed site only via a CMS PACKAGE RELEASE**
  (WordPress.org plugin release + Drupal.org module release + the site admin
  taking the update). There is **no live push** of widget JS from a Cinatra
  instance — by design.

## Why the vendored copies are canonical (not the routes)

Loading executable JS from a per-customer Cinatra origin into `wp-admin` is the
rejected WordPress.org Guideline #8 pattern that motivated the whole security
epic. **Option A** (ratified in `cinatra-ai/wordpress-plugin#4`, shipped in
releases 0.1.0/0.1.1) is: ship the widget JS **locally inside the plugin/module**; the
Cinatra instance is a **versioned data API only**. `cinatra#220` shipped the
instance-side half (same-origin token-exchange broker + capability/contract
negotiation).

The vendored copies **are** Option A realized. Their headers note they were
originally "Built from" the host route, then manually adapted so that:

- the long-lived `apiKey` is **removed from the browser**;
- a **same-origin token broker** (`CinatraConfig.tokenEndpoint` on WordPress;
  `drupalSettings.cinatra.tokenEndpoint` on Drupal) mints a **short-lived,
  origin/audience/scope-bound** token;
- the stream is Bearer-authenticated with **that short-lived token**, never the
  raw apiKey;
- **capability + contract-version negotiation** against
  `/api/agents/<slug>/capabilities` is a **hard prerequisite** for mount (the
  routes have no equivalent).

Every install runs the LOCAL vendored copy, never the route:

- WordPress: `cinatra.php` enqueues `plugins_url('assets/cinatra-widget.js')`
  with `tokenEndpoint => rest_url('cinatra/v1/token')` and documents in-code that
  the widget JS is shipped inside the plugin and "never remote-loaded from the
  Cinatra instance."
- Drupal: `cinatra.module` attaches the local `cinatra/bundle` library
  (`js/cinatra-widget.js`); `WidgetGateTest` **asserts** the rendered page
  `responseNotContains('/api/drupal/bundle.js')` — contractually never remote.

The Cinatra app did **not** self-embed the route either. **Nothing executed the
routes.** They were the pre-Option-A artifact the epic deliberately moved away
from — deleted by cinatra#977 (see "Route disposition" below).

There is **no single shared module** the two vendored copies derive from. They
are vanilla-JS IIFEs with per-CMS broker idioms (`CinatraConfig.tokenEndpoint`
vs `drupalSettings.cinatra.tokenEndpoint`) and per-CMS library/asset plumbing.
They are **parallel canonical sources kept in lockstep by review**, not by a
generator.

## Sync model: manual lockstep WP → Drupal + a per-repo drift gate

There is **no route → vendored generator** and there is **no WP → Drupal
generator** — vendoring is, and stays, **manual**. A widget change is:

1. **Authored in the WordPress copy** (`wordpress-plugin/assets/cinatra-widget.js`).
2. **Hand-mirrored to the Drupal copy** (`drupal-module/js/cinatra-widget.js`).
   The two differ only in (a) the CMS-config accessor (`CinatraConfig` vs
   `drupalSettings.cinatra`) and (b) the capability/library/asset plumbing — the
   security-critical logic is identical.

### The drift / parity gate

Each plugin/module repo ships a **`tools/widget-parity-check.mjs`** CI check
(modeled on cinatra's `vendor:skills --check`) that asserts, on its OWN vendored
copy, the **security-critical invariants** that must never drift:

1. **No long-lived `apiKey` in the browser** — the widget must not read an
   apiKey from its CMS config.
2. **Same-origin token broker is used** — `tokenEndpoint` is read and a
   `getStreamToken()`-style mint exists.
3. **The stream is Bearer-authenticated with the short-lived token**, sourced
   from the broker mint — NOT from any config-derived credential.
4. **The contract-version set is declared** and matches the other CMS's set
   (the shared `{v1, v2}` marker — order may differ because the two negotiation
   loops differ by design; the SET must match).
5. **No reintroduction of `/api/wordpress/bundle.js` or `/api/drupal/bundle.js`**
   anywhere in the widget or in admin/embed/schema strings (this keeps the dead
   route from creeping back into what an install actually reads).
6. **The login-required panel gate is present** once #410 lands (a `panelMode` /
   login-gate marker) — see "For #410" below.

Cross-repo **byte parity is intentionally NOT enforced** (impossible in a
single-repo CI, and the two files legitimately differ in the CMS accessor +
plumbing). Per-repo invariant assertion + the shared contract-version marker is
the cheap, correct scope. The cross-repo lockstep itself is a **review
discipline**, documented here and reinforced by the identical gate running in
both repos.

## Propagation to installed sites = CMS package releases (NOT a live push)

The parity gate only keeps the two **source trees** in lockstep. Reaching an
**already-installed site** requires:

1. a **WordPress.org plugin release** of `cinatra-ai/wordpress-plugin`, and
2. a **Drupal.org module release** of `cinatra-ai/drupal-module`, and
3. the **site admin taking the update** (plugin/module update uptake).

The Cinatra instance never pushes widget JS to a site. Do not design or document
any flow that assumes a live instance-side widget update — there is none, by
design (that is the whole point of Option A).

## For #410 (login UI) — exact edit targets

The vendored copies currently have **no** `panelMode` / login / widget-auth /
`userToken` concept. The #410 login UI is **net-new** and MUST be authored:

1. **first** into `cinatra-ai/wordpress-plugin/assets/cinatra-widget.js` (next to
   the existing `getStreamToken()` broker call and the dual-token stream wiring),
2. **then mirrored** into `cinatra-ai/drupal-module/js/cinatra-widget.js`.

Do **not** author the login UI into either `bundle.js/route.ts` — that is a dead
path; the login UI would never ship to any install. After #410 lands, the parity
gate's "login-required panel gate present" invariant becomes active in both
repos.

## Route disposition (cinatra#411 → executed by cinatra#977)

- **Phase 1 (done):** both `src/app/api/{wordpress,drupal}/bundle.js/route.ts`
  were **deprecated in place** — a banner comment + a single static
  (non-secret) GET server-log line, no behavior or auth change (touching a
  dead route's auth would have been needless risk and would mis-signal that it
  was still a live login surface).
- **Phase 2 (done — cinatra#977, boundary epic cinatra#978 wave W-E):** both
  route files **and** the `/api/wordpress/bundle.js` entry in
  `src/lib/auth-route-guard.ts` (plus the matching public-path test assertion,
  now inverted to pin the exemption REMOVED) were **removed in a dedicated
  reviewed cleanup PR** (wp#4 acceptance: never a silent delete). The
  plugin/module parity gates (invariant 5 above) keep any install from ever
  referencing the retired paths.

## The widget theme: colours for the chrome (`/embed/widget-theme.css`)

The widget script stays vendored in the CMS packages. Its colours do not: the
chrome around the frame (the launcher, the panel, its header and edge, the
fallback button and notice) takes them from the theme of the instance.

- **Source:** `GET /embed/widget-theme.css`, written by
  `src/lib/embed/widget-theme.ts`. The route is public. It reads one query
  parameter, `format`, and nothing else from the request, so each caller of
  one URL gets the same body.
- **Format (version 1):** one comment line
  `/* cinatra-widget-theme format=1 pack=<pack> mode=light */`, then one rule
  `:root{...}`. The rule holds only the custom properties of
  `WIDGET_THEME_ROLES` (`--cinatra-widget-*`), each one time, each an opaque
  `#rrggbb` colour. A translucent token is composited on the server.
- **Format (version 2):** one comment line
  `/* cinatra-widget-theme format=2 pack=<pack> mode=light,dark */`, the
  light rule, then one rule `@media (prefers-color-scheme: dark){:root{...}}`
  with the dark values of the same roles. The light rule holds the roles of
  format 1, then the roles that format 2 adds. The dark values are the dark
  block of the pack with the shared and dark overrides of the operator on
  top. `widgetThemeRolesOf(format)` gives the roles of each version. One role
  of format 1 changes its ground in format 2: `--cinatra-widget-launcher-
  border` is the border composited over the page, as the outline Button draws
  it over the background (in dark: white at 10% over the background,
  `#232323`); format 1 composites it over the card, as before.
- **The roles that format 2 adds (each optional for a consumer):**

  | Role | Value | Stock neutral (light / dark) |
  | --- | --- | --- |
  | `--cinatra-widget-ring` | the `--ring` token at its own alpha: the border of a focused control | `#44657f` / `#8fb0cc` |
  | `--cinatra-widget-ring-halo` | the ring at 30%, composited over the page: the 3px focus halo of the launcher and the fallback button | `#c7d1d9` / `#323c44` |
  | `--cinatra-widget-edge` | the foreground at 5%, composited over the surface: the panel edge only | `#f3f3f3` / `#222222` |
  | `--cinatra-widget-ring-halo-header` | the ring at 30%, composited over the header ground: the halo of the header close | `#c0cad2` / `#464f58` |
  | `--cinatra-widget-hover-header` | the header ground mixed with 5% foreground in oklch (the stock secondary hover): the hover of the header close, whose ghost hover would equal the header (in retro light it is 1.03:1 from it) | `#e7e7e7` / `#2f2f2f` |

  The ring and the halos give the chrome the focus style of Input and Button
  (`focus-visible:border-ring focus-visible:ring-3
  focus-visible:ring-ring/30`). The edge is the Popover edge (a 1px ring of
  the foreground at 5%, no border). A consumer that reads format 2 from an
  instance without these roles keeps its own fallback for each (the stock
  value of its mode) and keeps the other values.
- **Version negotiation:** a consumer asks for the version it reads with
  `?format=2`. Every whole number of 2 or more (decimal digits, 1000 and above
  included) gets the newest version, format 2. A request without the
  parameter, with `format=1`, or with a value that is not a whole number gets
  format 1, byte for byte as before format 2. The plugins released before
  format 2 send no parameter, so they read the same body as before. An
  instance released before format 2 ignores the parameter and sends format 1,
  so a new consumer accepts both versions.
- **A new role:** the application can add a `--cinatra-widget-*` name without
  a new format version. A consumer leaves out a name it does not know. A
  change of the grammar, or of the meaning of a name, raises the version, and
  a consumer refuses a version it does not know.
- **Who reads it:** the server of the CMS, never the browser. The page of the
  host makes no request to the instance before the panel opens; that promise of
  the widget stays. The CMS reads the file with a parser for this exact
  grammar, keeps the parsed values in its cache, and prints them into its own
  page. It never prints the text of the response.
- **Whole or not at all:** the light values apply whole or not at all. A light
  rule with a value that is not `#rrggbb`, a name twice, or a required role
  absent refuses the whole body. The dark values follow the same rule on their
  own: a dark rule with a value that is not `#rrggbb`, a name twice, or a
  required role absent drops only the dark values; the light values stay, and
  the dark chrome uses the stock dark values. The roles that format 2 adds are
  not required: when one is absent, the chrome uses the stock value of its
  mode for it.
- **When the read fails:** in light, the chrome shows CSS system colours,
  except for the ring, the two halos, the panel edge and the hover of the
  header close, which show their stock neutral values (a system colour gives
  no ring, edge or hover that reads on its ground). An instance that sends
  format 2 without one of these roles shows the stock value for that role
  only: for an instance released before the header hover role, the header
  close hovers to the stock grey (`#e7e7e7` / `#2f2f2f`) instead of the
  accent of its theme.
- **Mode:** the chrome follows the colour scheme that the browser reports to
  the host page (`prefers-color-scheme`). In dark it uses the dark values of
  format 2. When the instance sends format 1, or the read fails, the dark
  chrome uses the stock dark values of the default neutral pack.
- **The frame follows the same scheme:** the conversation inside the frame
  (`/embed/assistant`) resolves its mode from the colour scheme of the
  browser (`modeThemeProviderPropsFor` in `src/lib/mode.ts`). It reads a
  storage key of its own, so a mode that a person stored in the application
  does not reach the frame. The rest of the application keeps light as its
  default.
- **Colour literals:** the widget script and the fallback style sheet hold
  three kinds of colour literal: the stock dark values above, the stock light
  values of the roles that format 2 adds (as the fallback of each), and the
  black of their box shadows (`rgba(0, 0, 0, 0.1)`: the panel shadow and the
  notice shadow). The shadow literals are the only colour literals that are
  not a theme value.

This is not a return of the retired bundle routes: the route serves colours,
never code, and the script is still never loaded from the instance.
