# @cinatra-ai/marketplace-sync

Stores the newest version of each package of the registry, with the SDK range that this version needs. The update notice on the extension pages and the automatic updates read what is stored.

It sends nothing to the marketplace and needs no login for it. All access to the registry and to the store comes from the caller, so the package is simple to test.

## Public API

- `refreshNewestVersions` — read and store all packages, and return a summary
- `NewestVersionsDeps` — what the caller brings (package names, manifest reader, store)
- `PublishedManifest` — the fields of a manifest that are read
- `NewestVersionEntry` — what is stored for a package
- `NewestVersionsSummary` — how many were stored, and which failed

## Usage

```ts
import { refreshNewestVersions } from "@cinatra-ai/marketplace-sync";

const summary = await refreshNewestVersions({
  packageNames: () => listPackageNames(),
  readNewestManifest: (name) => fetchManifest(name),
  store: (entry) => saveEntry(entry),
});

console.log(`stored ${summary.stored}/${summary.total}`);
```

## Docs

See https://docs.cinatra.ai
