# ADR — In-process extensions, no sandbox, and where the trust boundary sits

- Status: CORRECTED on 2026-11-29 on the owner's instruction (cinatra#5063).
  The earlier text recorded a recommendation as an owner ruling. The owner
  never ruled that isolation must land before a non-`cinatra-ai` publisher is
  admitted. That trigger and its two mechanisms are removed.
- Scope: how extension code is executed and who is trusted. Not a runtime change.

## Decision

Extensions of every kind and of every vendor run **inside the application
process**. There is no sandbox. A plugin runs the same way in WordPress. An
extension system exists so that others can ship code that runs in the
instance.

The vendor scope is never a trust factor. A package from `cinatra-ai` and a
package from any other vendor take the same road.

## Trust boundary

Two things admit a package for import into the application process:

1. **The marketplace.** Its review and its signature.
2. **The platform admin.** The admin's own upload (an archive, or a
   repository the instance resolved and pinned to one commit).

The loader (`src/lib/runtime-package-loader.ts`, with the classifier in
`src/lib/extension-trust.ts`) imports a package only when all of these hold:

- **Integrity.** The tarball digest matches the recorded digest.
- **A stored install decision.** The install row in the database says the
  package is trusted. A revoked decision refuses, and nothing overrides it.
  A missing decision also refuses.
- **The origin.** The package came from the marketplace host the deployment
  lists as its `publicRegistryUrl`, or from the platform admin's own supply.
  Any other registry host is refused.
- **The signature.** A signature that fails to verify refuses. A signature
  that verifies gives the package the `trusted-signed` tier.

A package with no signature is imported only in two cases. The admin supplied
it, or the operator turned on the bootstrap setting for marketplace
packages. It then gets the `trusted-bootstrap` tier. This tier imports the
code but gets no privileged host port by itself and runs no host migration. A
privileged port needs `trusted-signed` or an explicit admin grant. A
migration always needs `trusted-signed`: an unsigned package that declares
migrations is refused.

Code that meets none of these is not imported. The only exception is a
non-production subprocess prototype, which is not a security boundary.

## Threat model (what "no sandbox" actually grants)

Extension code runs with the **host process's full ambient authority**.
Concretely, an installed and activated extension can:

- **Act with full process authority the instant it is imported** — read/write
  the filesystem, open the network, read environment variables (secrets),
  spawn `child_process` — and it does so **at module-import (top-of-file)
  time**, which is **after** the signature/trust gate authorizes the import but
  **before** `register(ctx)` runs and before any host-port / capability grant
  is checked. Grant checks therefore govern which **host ports** an extension is
  handed, *not* its ambient OS authority; a top-level side effect never reaches
  a grant check at all.
- **Run arbitrary unsandboxed SQL on the shared multi-tenant schema** through a
  declared migration (`packages/sdk-extensions/README.md`, "Responsibility on the shared schema"). Migrations
  run only for `trusted-signed` packages, but once trusted they are not
  schema-scoped by any runtime mechanism — the `ext_<scope>_<pkg>_…` table
  prefix and per-row `org_id` filter are **authoring conventions enforced by
  review, not by an isolation boundary**.

Least privilege today governs **ports** (which host capabilities an extension
is granted), **not** ambient authority. This is the plain statement of what
in-process code can reach.

## Consequences

- No isolation work gates any listing or any publisher.
- An operator who installs an extension accepts that its code has the host
  process's ambient authority. The marketplace review and signature, and the
  admin's own choice to upload, are what make that acceptable.
- Reserved host capabilities that carry raw tenant credentials stay limited to
  first-party packages. A package is first-party when its name is on the
  committed list and its bytes are proven to come from Cinatra
  (`src/lib/extension-first-party.ts`). There are two proofs. The code is
  compiled into the image. Or the install came from the marketplace registry
  itself (its whole address, not only its host), which reserves the names, its
  record carries the store's mark that the content hash is the archive's own,
  and that hash is taken again right before the import. Without a proof a
  package is not first-party, whatever its name. That is a port rule, not isolation.
