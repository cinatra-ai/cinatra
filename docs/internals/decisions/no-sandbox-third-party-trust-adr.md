# ADR — In-process extensions, no sandbox, and where the trust boundary sits

- Status: CORRECTED on 2026-11-29 on the owner's instruction (cinatra#5063).
  The earlier text recorded a recommendation as an owner ruling. The owner
  never ruled that isolation must land before a non-`cinatra-ai` publisher is
  admitted. That trigger and its two mechanisms are removed.
  AMENDED on 2026-12-24 (cinatra#5565): a trusted signature also admits a
  package from another registry. See "Amendment of 2026-12-24" below.
- Scope: how extension code is executed and who is trusted. Not a runtime change.

## Decision

Extensions of every kind and of every vendor run **inside the application
process**. There is no sandbox. A plugin runs the same way in WordPress. An
extension system exists so that others can ship code that runs in the
instance.

The vendor scope is never a trust factor. A package from `cinatra-ai` and a
package from any other vendor take the same road.

## Trust boundary

Three things admit a package for import into the application process:

1. **The marketplace.** Its review and its signature.
2. **The platform admin.** The admin's own upload (an archive, or a
   repository the instance resolved and pinned to one commit).
3. **A key the operator trusts.** The package comes from another registry, and
   its signature verifies against a key in
   `CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS`.

The loader (`src/lib/runtime-package-loader.ts`, with the classifier in
`src/lib/extension-trust.ts`) imports a package only when all of these hold:

- **Integrity.** The tarball digest matches the recorded digest.
- **A stored install decision.** The install row in the database says the
  package is trusted. A revoked decision refuses, and nothing overrides it.
  A missing decision also refuses.
- **The origin.** The package came from the marketplace host the deployment
  lists as its `publicRegistryUrl`, or from the platform admin's own supply.
  A package from any other registry host is refused, unless its signature
  verifies against a trusted key. One narrow case needs no signature: a
  package that this instance itself published to its own registry
  (cinatra#6316).
- **The signature.** A signature that fails to verify refuses. A signature
  that verifies gives the package the `trusted-signed` tier.

A package with no signature is imported only in three cases. The admin
supplied it, this instance itself published it to its own registry, or the
operator turned on the bootstrap setting for marketplace packages. It then
gets the `trusted-bootstrap` tier. This tier imports the
code but gets no privileged host port by itself and runs no host migration. A
privileged port needs `trusted-signed` or an explicit admin grant. A
migration always needs `trusted-signed`: an unsigned package that declares
migrations is refused.

Code that meets none of these is not imported. The only exception is a
non-production subprocess prototype, which is not a security boundary.

## Amendment of 2026-12-24: signed packages from another registry

**What changed.** Before, the loader refused a package from any registry other
than the marketplace before it looked at the signature. Now a signature that
verifies against a trusted key answers the origin factor. The package gets the
`trusted-signed` tier. All install roads that use the classifier follow the
same rule.

**The rule.** For a package whose signature verified, the registry address
plays no role. It does not matter which host served the package, whether the
address parses, or whether the deployment names a marketplace host. The reason:
the signature covers the bytes, the package name and the version, and the key
is the operator's own configuration. With no trusted key configured, no
signature verifies, so an instance without that configuration stays closed.
The instance keeps the signature itself, not the result of the check, and
checks it again against the configured keys.

**What the operator does.** There is no new setting.

1. Point the instance at the other registry with `CINATRA_AGENT_REGISTRY_URL`.
   Set `CINATRA_AGENT_REGISTRY_TOKEN` if that registry needs a token. The
   instance reads its packages from one registry at a time, so this address
   replaces the one it used before.
2. Add the author's public key to `CINATRA_EXTENSION_SIGNING_PUBLIC_KEYS`
   (Ed25519, base64 SPKI DER, separated by commas). Keep the marketplace key in
   the list.
3. Restart the instance, then install the package.

The registry must serve the signature in the version's
`dist.cinatraSignature` field. The instance reads the signature from there.

**What stays refused** for a package from another registry:

- a package with no signature, also when the bootstrap setting is on;
- a signature that does not verify: the wrong key, other bytes, another
  package name or another version;
- a signature when no trusted key is configured;
- files that do not match the recorded digest;
- a revoked or a missing install decision.

Two roads do not change. With `CINATRA_GATEKEPT_INSTALL=true` the instance
reads packages only through the marketplace, so this step has no effect. The
direct agent installer keeps its stricter check for the packages it fetches
itself from the instance's own registry: it takes only what this instance
published.

**What an operator should know:**

- **A trusted key is not limited to one author's package names.** The holder of
  the key can sign a package with any name. Such a package gets the host ports
  it requests and can run its migrations, as on the marketplace host. Add a key
  only if you trust its holder with the whole instance.
- **A package that the marketplace signed also passes from another configured
  registry.** This includes a version that the marketplace has withdrawn.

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
  process's ambient authority. The marketplace review and signature, the
  admin's own choice to upload, and the operator's own choice to trust a key
  are what make that acceptable.
- Reserved host capabilities that carry raw tenant credentials stay limited to
  first-party packages compiled into the host
  (`src/lib/extension-host-context.ts`). That is a port rule, not isolation.
