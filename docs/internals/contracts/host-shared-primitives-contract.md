# Host-shared design primitives — the contract

The record to read before migrating a package in slice 3
(cinatra-ai/cinatra#3471, epic #2926, decision 407 of 2026-09-13: *the host
shares its primitives with extension bundles at run time like React does — the
only way to keep the border between core and self-rendering extensions clean*).

Slice 1 (the self-rendering-extensions border gate) froze today's byte copies in
a shrink-only baseline. Slice 2 — this record — builds the road those copies move
onto. Slice 3 moves the packages, one package at a time.

## The module

| | |
| --- | --- |
| Module id | `@cinatra-ai/design-primitives` |
| Contract version | `1.2.0` (major `1`) |
| Declared in | `packages/sdk-extensions/src/artifact-client-bundle.ts`, next to the React externals allowlist |
| Typed contract export | `@cinatra-ai/sdk-extensions/design-primitives-contract` |
| SDK peer declaration | `cinatra.hostServedPeers` in `packages/sdk-extensions/package.json` (`"^1.2.0"`): the range the load-time check requires of a host for a bundle built with this SDK. `packages/sdk-extensions/src/__tests__/design-primitives-host-peer.test.ts` pins it to the contract constants and to the range `checkDesignPrimitivesContract` enforces |
| Host implementation | `src/lib/artifacts/host-shared-primitives.ts` |
| Resolved at run time by | `src/lib/artifacts/host-module-registry.ts` |

The id is host-neutral and follows the design registry's own package naming
(`registry.json` namespaces every item as `@cinatra-ai/<item>`, the same scope
the host design-token module already uses). It is never a product-internal path
such as
`@/components/ui` — that coupling is exactly what decision 407 removes.

## Two roads, and which package takes which

A self-rendering package reaches the host's primitives one of two ways, and
which one it takes is decided by HOW its code enters the host, never by what it
imports: the import line is identical on both roads
(`import { Alert } from "@cinatra-ai/design-primitives"`). What differs is who
resolves that id.

| | The BUILD-TIME road | The RUN-TIME road |
| --- | --- | --- |
| Taken by | **source-compiled** parts — a connector's setup and settings pages, an artifact package's server-rendered parts: everything the host's own build compiles through its `@cinatra-ai/<package>/<entry>` path map (e.g. `extensions/cinatra-ai/linkedin-connector/src/linkedin-setup-impl.tsx`, a `server-only` module) | **dynamically loaded** client renderers — an artifact renderer bundle the loader seam imports at run time |
| Resolved by | the host's own `compilerOptions.paths` entry `@cinatra-ai/design-primitives` → `./src/lib/artifacts/host-shared-primitives.ts`, honoured by the host compiler and by Next's resolution. The entry is GENERATED: `config/build-config.manifest.json` is the source of truth and `node scripts/config/generate-build-config.mjs --check` fails closed on a hand-edit | the externals allowlist, `src/lib/artifacts/host-module-registry.ts` and the bundle preamble checks — the road described in the section above |
| What it serves | the host module itself: the named import lands on the very bindings `HOST_DESIGN_PRIMITIVES` carries, so there is no copy to drift | the same frozen object, handed over by the `Symbol.for` singleton |
| Needs a `next.config.ts` entry | **no.** `transpilePackages` is for packages RESOLVED through `node_modules` in the build graph; a specifier served by a tsconfig path compiles as source, which is why no connector compiled that way has an entry either | not applicable |
| How it fails when it is wrong | the host build refuses to compile the package (`TS2307`), before anything ships | the loader throws the named error at load |

Neither road is a fallback for the other, and nothing chooses between them at
run time. The part of a package the host COMPILES takes the build-time road; the
part the host LOADS takes the run-time road. A package with both — a connector
that ships a setup page and a client renderer — takes both, and both land on the
same instance, because the tsconfig path and the module registry point at the
same module.

## The road (the same one React takes)

1. A package leaves `@cinatra-ai/design-primitives` **external** in its client
   bundle. The externals allowlist (`CLIENT_BUNDLE_EXTERNAL_ALLOWLIST`) admits
   the id, and `checkClientBundleExternals` accepts it with the same exact-tuple
   discipline React has — a near-miss specifier such as
   `@cinatra-ai/design-primitives/button` is still refused.
2. The publish-time bundle road
   (`scripts/extensions/build-client-renderer-bundle.mjs`) externalizes it. That
   script inlines a mirror of the SDK constants for standalone-repo execution;
   the mirror and the SDK source are pinned in lockstep by
   `scripts/extensions/__tests__/build-client-renderer-bundle.test.mjs`.
3. At run time the host module-registry shim resolves the id to the host's ONE
   instance (`initHostModuleRegistry({ ..., designPrimitives })`), the same
   `Symbol.for` singleton React and the design tokens already use. The shim is
   extended, not forked.
5. `assertDesignPrimitivesBundleConformance(loadedModule)` is what the client
   loader seam (`src/app/artifacts/[id]/dynamic-renderer-loader.tsx`) runs on a
   freshly imported renderer, beside the single-React-identity assert. It reads
   the bundle PREAMBLE — the same road `__cinatraReact` already takes, so no
   publish record and no signature change:

   | Preamble field | Checked by |
   | --- | --- |
   | `__cinatraDesignPrimitivesContract` | `assertDesignPrimitivesContractServed` — the bundle requires `^<declared version>` of the host. A bundle built against another **major**, or against a newer **minor or patch** than this host serves (whose exports the host may lack), fails closed with a named error (`Error.name === "DesignPrimitivesContractMajorMismatch"`) that names the module, the required range and the served version; a malformed version on either side is refused too, never treated as compatible |
   | `__cinatraDesignPrimitives` | `assertSingleDesignPrimitivesIdentity` — a SECOND copy throws loudly instead of surfacing as mismatched theming and duplicated portals. A façade NAMESPACE re-export of the host module is accepted: identity is judged per export, not on the wrapper |

   A bundle that declares neither field does not use the shared module and passes
   untouched. The host cannot tell such a bundle from one that imports the module
   without declaring the version, so a package that uses the module must declare
   it; an undeclared user gets no version check and fails at render on a missing
   export, as before this check existed. Source-compiled parts (the build-time
   road) need no declaration: the host compiles them against its own module.

## The frozen export list (contract major 1)

Exactly the exports of the seventeen product components under src/components/ui/
that connector and artifact packages copied before the migration of #3471.
Adding a name is a MINOR bump; removing or renaming one is a MAJOR.

| Component | Exports |
| --- | --- |
| `alert` | `Alert`, `AlertAction` (added in `1.2.0`), `AlertDescription`, `AlertTitle` |
| `alert-dialog` (added in `1.1.0`) | `AlertDialog`, `AlertDialogAction`, `AlertDialogCancel`, `AlertDialogContent`, `AlertDialogDescription`, `AlertDialogFooter`, `AlertDialogHeader`, `AlertDialogMedia` (added in `1.2.0`), `AlertDialogOverlay`, `AlertDialogPortal`, `AlertDialogTitle`, `AlertDialogTrigger` |
| `badge` | `Badge`, `badgeVariants` |
| `button` | `Button`, `buttonVariants` |
| `card` | `Card`, `CardAction`, `CardContent`, `CardDescription`, `CardFooter`, `CardHeader`, `CardTitle` |
| `checkbox` | `Checkbox` |
| `dialog` | `Dialog`, `DialogClose`, `DialogContent`, `DialogDescription`, `DialogFooter`, `DialogHeader`, `DialogOverlay`, `DialogPortal`, `DialogTitle`, `DialogTrigger` |
| `field` | `Field`, `FieldContent`, `FieldDescription`, `FieldError`, `FieldGroup`, `FieldLabel`, `FieldLegend`, `FieldSeparator`, `FieldSet`, `FieldTitle` |
| `input` | `Input` |
| `input-group` | `InputGroup`, `InputGroupAddon`, `InputGroupButton`, `InputGroupInput`, `InputGroupText`, `InputGroupTextarea` |
| `label` | `Label` |
| `paginated-table` | `PaginatedTable` |
| `pagination` | `Pagination`, `PaginationCaption`, `PaginationContent`, `PaginationEllipsis`, `PaginationItem`, `PaginationLink`, `PaginationNext`, `PaginationPrevious` |
| `select` | `Select`, `SelectContent`, `SelectGroup`, `SelectItem`, `SelectLabel`, `SelectScrollDownButton`, `SelectScrollUpButton`, `SelectSeparator`, `SelectTrigger`, `SelectValue` |
| `separator` | `Separator` |
| `table` | `Table`, `TableBody`, `TableCaption`, `TableCell`, `TableFooter`, `TableHead`, `TableHeader`, `TableRow` |
| `textarea` | `Textarea` |

`Alert` and `Badge` are the stock components, and each also takes the status
tones of the application as its `variant`: `success`, `warning` and `info`.
The stock files have no status tone, so the host serves its status wrappers
under the two names. `badgeVariants` is the stock function and has no tone.

85 exports. `HOST_DESIGN_PRIMITIVES_EXPORTS` in the SDK leaf is the single source
of truth; the host barrel `satisfies` it, so a removed or renamed export is a
host build failure rather than a run-time `undefined` inside somebody's package.

Contract `1.1.0` adds the existing product AlertDialog family without changing
its rendering, props or behavior. Both import roads return the bindings from
`src/components/ui/alert-dialog.tsx`, including its portal, modal content and
destructive action. The registry's per-export identity guard uses the expanded
frozen list, so a vendored AlertDialog copy is rejected just like a vendored
Button. Existing `1.0.0` bundles remain within the served range; a package that
declares `1.1.0` needs a host serving `1.1.0` or later, and an older host
refuses it at load instead of failing at render.

Contract `1.2.0` adds `AlertAction` and `AlertDialogMedia`. The component files
under src/components/ui/ are the stock shadcn files, and the stock files of
`alert` and `alert-dialog` hold these two exports. The list stays exactly the
exports of the seventeen files. Bundles that declare `1.0.0` or `1.1.0` remain
within the served range.

### Not in the list

Before the migration the border floor also recorded external-link.tsx, link.tsx
and text-link.tsx. Those are not product primitives: they are the extensions'
own components, and no such file exists under src/components/ui/, so the host
cannot serve them. A connector or artifact package keeps such a component in its
own source outside src/components/ui/ (the border gate refuses any file there);
they never enter this contract.

## How a package migrates (the three lines a package changes)

1. **package.json** — do **not** declare `@cinatra-ai/design-primitives` as a
   dependency or a peer. The id is VIRTUAL: the host serves it at run time and no
   package is published under it, so *any* specifier — optional peer included —
   makes the install fail (`pnpm install` resolves peer specifiers and 404s on
   the id; measured on this branch). For the same reason the SDK declares the
   module as its host peer outside the npm fields, in
   `cinatra.hostServedPeers` of `packages/sdk-extensions/package.json`: the id
   and a caret range on the served contract version. The package instead declares the contract version it builds against
   in its bundle preamble (`__cinatraDesignPrimitivesContract`, set to the SDK's
   `HOST_DESIGN_PRIMITIVES_CONTRACT_VERSION`), so the loader's fail-closed check
   requires the SDK's declared range of the host, and imports the contract itself from
   `@cinatra-ai/sdk-extensions/design-primitives-contract` for the id, the
   version and the frozen list.
2. **the imports** — replace every `from "./ui/<item>"` /
   `from "../components/ui/<item>"` with
   `from "@cinatra-ai/design-primitives"`.
3. **the copies** — delete `src/components/ui/<item>.tsx` for every primitive in
   the frozen list. Remove the package's pairs from the border floor and move its
   dev-lock pin. (Only a kind:agent package also has a VENDOR_MANIFEST entry to
   drop; see #3470.)

Then re-baseline the border gate
(`node scripts/extensions/self-rendering-extensions-border-gate.mjs
--write-baseline`), which refuses a baseline that grows. Nothing else moves: the
bundle road already externalizes the id, and the host's barrel and shim already
carry it.

## What this slice did not do

Honest boundaries, so slice 3 did not assume more than existed:

- **No package was migrated** in this slice, and the border gate's baseline was
  left untouched.
- **The typed contract named the exports, not their component types.** The
  contract module was React-free by design (importing it must never pull a second
  copy of anything), so `HostDesignPrimitivesModule` was `unknown`-valued: a
  migrating package typed the values against its own React types.
- **`initHostModuleRegistry` had no production call site on that head** — it had
  had none since it was introduced for React (epic #1620 M1 Slice A). This slice
  registered `designPrimitives` on that same road; whoever wired the shim for
  real supplied it, or the id resolved to `undefined` at run time. The
  load-boundary checks were wired at the loader seam and were inert for a bundle
  that declared no preamble field.

Migrated since: #3509, #3510 and #3471; the border floor is empty.
