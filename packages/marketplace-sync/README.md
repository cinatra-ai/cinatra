# @cinatra-ai/marketplace-sync

Stores the newest version of each package of the registry, with the SDK range that this version needs. The update notice on the extension pages and the automatic updates read what is stored.

It sends nothing to the marketplace and needs no login for it. All access to the registry and to the store comes from the caller, so the package is simple to test.

## Public API

- `runMarketplaceSync` — store all packages and return a summary
- `SyncWorkerDeps` — what the caller brings (the newest versions, the store)
- `NewestVersion` — the newest version of a package and its SDK range
- `NewestVersionEntry` — what is stored for a package
- `SyncRunSummary` — how many were stored, and which failed

## Usage

```ts
import { runMarketplaceSync } from "@cinatra-ai/marketplace-sync";

const summary = await runMarketplaceSync({
  newestVersions: () => listNewestVersions(),
  store: (entry) => saveEntry(entry),
});

console.log(`stored ${summary.stored}/${summary.total}`);
```

## Docs

See https://docs.cinatra.ai
