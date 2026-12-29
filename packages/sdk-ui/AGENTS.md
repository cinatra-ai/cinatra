# sdk-ui package

Shared UI primitives consumed by all packages and the main app.

## Modal components

`BackgroundProcessModal` uses `AppDialog` from `@/components/app-dialog`. The `dismissible` prop maps directly to `!effectiveRunning` — block dismiss when a background process is running (stop icon shown), allow dismiss when it completes (close button shown).

Any new modal added to sdk-ui must also use `AppDialog`. Do not introduce new `fixed inset-0` backdrop + content pairs or `createPortal` calls for dialog modals.

## Background process flow

The `BackgroundProcessModal` + `useBackgroundProcessModalSession` pair is the standard pattern for long-running operations:

- `useBackgroundProcessModalSession` manages open/closed state and `updatedAt` for the modal's `viewKey`
- `BackgroundProcessModal` handles step normalization (pending → failed/completed) and `dismissible` gating
- `steps` prop is optional — omit it when the process has no discrete steps to show

## Component files in `src/ui`

Each file of `src/ui` with the name of a shadcn registry component is that registry component, as the host file in `src/components/ui` is. The only difference is the relative import path. Do not change such a file: `scripts/design/check-stock-components.mjs` compares it with the registry and fails on a difference. One component differs on purpose: the letters of `avatar.tsx` are 14/32 of the width of the avatar in every size (the list `EXCEPTIONS` of that check names the changed classes). A theme draws these components through the stock classes and the slot names (the retro stylesheet is `packages/design/src/retro.css`).

What the application adds lives outside `src/ui`, at the call site or in a composition:

- A popover or a menu panel takes `collisionPadding={overlayCollisionPadding()}` at its call site, so that it stays out of the app header.
- An avatar fallback takes its accent ground from `avatarAccentProps(...)` (`src/lib/user-avatar.ts`).
- An avatar fallback that holds a logo takes `AVATAR_LOGO_CLASS` (the same module). It gives the logo two thirds of the circle and the text colour of the page, so the logo states no size and no colour.
- The initials of an avatar take their size from the component, so a call site states no text size.
- `TabsListRow` lives in `src/tabs.tsx`, the module of the `./tabs` subpath.

## Exports

Existing public components and hooks are re-exported from `index.ts`. Do NOT add NEW components to the `index.ts` root barrel: the route-graph no-new-rot ratchet (`scripts/audit/route-graph-ratchet.mjs`) locks the reachable-module ceilings of routes that consume the barrel, and ceilings may only shrink — a new root-barrel export grows every consuming route by one module. Give a new component its own subpath export in `package.json` (see `"./section-header"`) and re-export it from `marketplace.ts` when it is consumer-portable.
