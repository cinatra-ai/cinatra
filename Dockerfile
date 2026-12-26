# Cinatra — minimal Docker image
# Build:  docker build -t cinatra .
# Run:    docker run -p 3000:3000 --env-file .env.local cinatra

# ─── build ──────────────────────────────────────────────────────────────────
FROM node:24-alpine AS build
WORKDIR /app
RUN corepack enable

# .pnpmfile.cjs is required at install time: the lockfile records its checksum,
# and its readPackage hook re-hydrates the cloned extensions' first-party "*"
# specs to workspace:* so they link the workspace SDK packages.
# cinatra-required-extensions.lock.json drives the acquire step below; copying
# it in this layer makes a lock bump cache-bust the acquisition.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs cinatra-required-extensions.lock.json ./
COPY packages packages
COPY patches patches
# Root postinstall hook (scripts/vendor-anthropic-skills.mjs) runs during
# pnpm install and needs the scripts/ tree available at install time, not
# only after the later `COPY . .`. Copying it here preserves the lockfile-
# only cache-bust for the install layer when only scripts/ changes.
COPY scripts scripts

# Two-phase install around the pinned extension acquisition:
#   1. first frozen install WITHOUT extensions/ — pnpm tolerates the missing
#      workspace members (it lays down dangling extension symlinks) and this
#      install provides the root `tar` dependency + the exact-pinned published
#      CLI (@cinatra-ai/cinatra, a root devDependency) at node_modules/.bin/cinatra;
#   2. acquire the required-extension bootable set from the committed lock —
#      codeload tarballs pinned to commit SHAs, hardened extraction, tree-hash
#      + package.json verification (@cinatra-ai/cinatra's prod-extension-acquisition).
#      Any network / 404 / integrity failure FAILS the image build right here;
#   3. second frozen install links the now-present extension packages so their
#      workspace SDK deps resolve (else the later `next build` cannot).
# The build context never supplies extensions/ (.dockerignore excludes it);
# the verified in-image acquisition is the only source of extension code.
# The CLI itself is the published @cinatra-ai/cinatra@<pinned> (cinatra#402 P2),
# resolved from the lockfile (NOT npx/`latest`) for reproducible prod builds.
RUN pnpm install --frozen-lockfile
RUN pnpm exec cinatra extensions acquire-prod

# ─── extension fleet: which extension set THIS image carries ────────────────
#
#   required  (the DEFAULT) — the prod bootable set the step above just
#             acquired from cinatra-required-extensions.lock.json, and nothing
#             else. THE ONLY ROAD A REAL DEPLOYMENT EVER TAKES. On this road the
#             RUN below is a no-op: it reads no lock, makes no request and
#             touches no file, so the acquired tree, the seed built from it and
#             the maps generated against it are byte for byte the image of
#             today.
#   dev     — additionally materializes the fleet a DEVELOPMENT boot syncs
#             (cinatra-dev-extensions.lock.json, at its pinned commits) into the
#             SAME /app/extensions the required set lands in. A preview instance
#             built this way has agents to run a proof with; every step that
#             follows — the OAS seed projection, the presence-aware manifest
#             regeneration, the bundled-digest record — reads the materialized
#             set exactly as it is, with no knowledge of which fleet produced it.
#             At FIRST BOOT the unchanged required-extension reconcile writes every
#             seeded slug into the agent runtime mount and the always-on marker
#             backfill makes it loadable — the same road the required agents ride,
#             which is what gives a preview instance an agent to run. A pack that
#             declares a serverEntry additionally gets its canonical anchor row
#             from the unchanged boot seeder; a pack that declares none gets no
#             anchor row and is served by the documented rowless floor (the runtime
#             lifecycle gate reads "no row" as the image-shipped floor, never as
#             archived), so it is discoverable and runnable without one.
#
# THE dev ROAD IS NEVER A REAL DEPLOYMENT'S ROAD — it exists for preview / proof
# instances and nothing else. It does not weaken the required road: the required
# set is acquired FIRST, from its own lock, with its own tree-hash verification,
# and the dev step refuses any package that lock owns.
#
# The dev fleet rides the SAME hardened codeload-tarball road the required
# acquisition uses (immutable commit SHA in the URL, whole archive inspected in
# memory, bounded sizes, atomic swap) rather than scripts/ci/sync-dev-extensions
# .mjs, the git road CI and a dev checkout take: that script syncs the WHOLE
# cinatra.devExtensions universe — the required set included — and its clone
# helper hard-fails on a non-empty non-git directory, which is exactly what
# `acquire-prod` leaves in each of those slots. The tarball road also keeps
# `git` out of the build stage entirely, on BOTH roads.
#
# The lock is copied in its own layer HERE, after the acquisition, so a dev-lock
# bump never invalidates the required road's COPY or acquire layers above.
ARG CINATRA_EXTENSION_FLEET=required
COPY cinatra-dev-extensions.lock.json ./
RUN node scripts/extensions/acquire-dev-fleet.mjs --fleet "$CINATRA_EXTENSION_FLEET"

# WHICH FLEET THIS IMAGE CARRIES, written down (engineering#666). Nothing the
# image already records can answer that question: the OAS seed manifest is a
# slug list and the bundled-digest record is a content-hash map, and a dev-fleet
# tree and a required-only tree are the same KIND of object to both. This block
# is the one place that knows, so it writes a marker naming the fleet — the
# required-only image writes `required`, so a MISSING marker always means an
# image built before the marker existed and never a road that skipped it. The
# boot reads it through src/lib/bundled-fleet.ts and uses it for exactly one
# decision: a dev-fleet image registers every package of its own manifest in the
# catalogue (and the chat-resolvable record for its agents), a required-only
# image keeps today's seed set exactly. The value is normalized through the
# acquisition step's OWN parser, so the marker can never name a fleet that step
# did not take.
RUN node scripts/extensions/record-extension-fleet.mjs \
      --fleet "$CINATRA_EXTENSION_FLEET" --out /app/.cinatra-extension-fleet.json

RUN pnpm install --frozen-lockfile

# Materialize a self-contained, symlink-free copy of the published CLI for the
# runtime stage. `.next/standalone` only carries SERVER-traced node_modules, so
# the CLI (a devDependency, never imported by server.js) would otherwise be
# absent from the runtime image. `cp -RL` DEREFERENCES pnpm's virtual-store
# symlink so the copied tree is real files (a plain `COPY node_modules/...`
# would copy a dangling .pnpm symlink). The CLI's own deps (pacote/pg/semver/
# tar/@modelcontextprotocol/sdk, node-pg-migrate via @cinatra-ai/migrations) are
# already in the standalone-traced node_modules — the materialized CLI resolves
# them by walking up to /app/node_modules at runtime, exactly as the old in-repo
# packages/cli did. See the runtime-stage COPY below.
RUN cp -RL node_modules/@cinatra-ai/cinatra /app/.cinatra-cli

# Required-extension OAS seed for deploy-refreshable materialization
# (cinatra-ai/ops#436). `acquire-prod` (above) materialized the SHA-pinned
# required set into /app/extensions, but the runtime stage never copies
# /app/extensions (it is .dockerignore-excluded and not server-traced into
# .next/standalone), so the required-set `<vendor>/<slug>/cinatra/oas.json`
# trees that WayFlow + the host scan would be absent in the runtime image — and
# when a deploy mounts a persistent volume over the install dir (ops#431), the
# trees freeze, never refreshed by a new tag. This projects a SYMLINK-FREE,
# image-owned seed (just cinatra/**, skills/**, package.json + an ownership
# marker per slug) that a PROD boot phase reconciles into the live install dir,
# making the required set materializable on every deploy. Built here (scripts/
# is present from the earlier COPY; /app/extensions still holds the acquired
# set — `.dockerignore` keeps the later `COPY . .` from clobbering it).
RUN node scripts/extensions/build-required-oas-seed.mjs \
      --source /app/extensions --out /app/.cinatra-required-oas-seed

COPY . .

# Presence-aware map regeneration (cinatra#7). `COPY . .` restored the
# COMMITTED src/lib/generated/* maps — the dev/CI-canonical artifact generated
# against the full clone-back extension universe. THIS image's presence
# universe is the lock-acquired required set (the acquire step above), so the
# maps are regenerated here against the extension tree actually in the image:
# `next build` can then never compile a literal import the acquired set does
# not ship (the #109/#110 fresh-clone failure class, structurally removed for
# the image surface). The follow-up `--check --self` is the NON-CANONICAL
# self-check mode: it verifies the regenerated output + catalog parity for
# THIS tree and deliberately never binds the committed maps. Both steps fail
# the image build loudly on any error (fail-closed).
RUN node scripts/extensions/generate-extension-manifest.mjs \
 && node scripts/extensions/generate-extension-manifest.mjs --check --self

# Bundled-payload content digests (cinatra#795). Records the `<digest>` half of
# the sealed bundled packages' `<kind>/<slug>/<digest>` identity: one
# deterministic content hash per acquired extension payload (the same
# contentHashOfEntries fold the runtime store's sidecar uses; the acquisition
# marker, node_modules and symlinks are excluded). The static-bundle lifecycle
# seeder reads this file at boot and stamps `source.digest` onto the platform
# anchor rows — provenance parity with store-installed packages, with the
# import path staying the sealed static manifest (no store read, no network).
# Fail-closed: an empty/unreadable tree fails the image build loudly.
RUN node scripts/extensions/record-bundled-digests.mjs \
      --source /app/extensions --out /app/.cinatra-bundled-digests.json

# Bundle the Better Auth migration runner into a SELF-CONTAINED .mjs (better-auth
# + pg + the shared plugin factory inlined). The Next standalone runtime image
# only ships server-traced node_modules, which excludes better-auth (used by the
# migrate runner, not the server) — so the loose scripts/better-auth-migrate.mts
# cannot resolve it there and `setup prod` fails on a FRESH DB. Bundling here
# (full node_modules present, AFTER `COPY . .` so src/lib is available) makes the
# runner independent of the pruned tree. The published @cinatra-ai/cinatra CLI's
# `setup prod` prefers this bundle over the loose .mts when present.
RUN pnpm build:auth-migrate-bundle

# Bundle the schema-bootstrap DDL pass (buildCreateStoreSchemaQueries — the
# exact `ensurePostgresSchema` boot baseline) into a SELF-CONTAINED .mjs for
# the same reason: the standalone runtime image ships neither the TypeScript
# source nor tsx, so the published CLI's checkout-bootstrap DDL pass
# (cinatra-cli#115) cannot run there — yet the prod deploy runs `setup prod`
# (the versioned core migration chain) BEFORE the new image ever boots. The
# deploy-compat CLI entry (packages/cli/bin/cinatra.mjs) runs this bundle
# before handing schema-mutating subcommands to the published CLI, so an
# EXISTING database at the previous release's ledger gets the net-new tables
# the chain references (cinatra#1136, prod-deploy surface).
RUN pnpm build:schema-bootstrap-bundle

# Bundle the execution-plane SERVICE entrypoints (exec-plane S1 service slice,
# epic #1705) — same standalone-image reasoning as the two bundles above: the
# runtime stage ships neither the TypeScript source nor the workspace
# node_modules the loose `packages/execution-plane/src/service/*-entry.ts` would
# need. Builds BOTH entries so the worker artifact is proven to build here; only
# the BROKER bundle is copied into the runtime stage below (see that COPY).
RUN pnpm build:exec-service-bundle

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Cinatra is a large Next app (many workspace packages). Default Node heap
# (~1.5 GB on a 2-core builder) OOMs during Turbopack compile.
#
# cinatra-cli#210 makes this ceiling a BUILD-ARG with the same 4096 default, so a
# builder on a memory-constrained host can move it without editing this file.
# `cinatra instance preview create` (and `install --mode preview`) pass it from
# CINATRA_PREVIEW_BUILD_MEMORY_MB; a bare `docker build` that passes nothing
# still gets exactly the value baked here, so this is not a behaviour change.
#
# Direction is not obvious and is the reason the knob exists: the V8 heap and
# Turbopack's NATIVE allocator share the builder's memory, so a native
# "cannot allocate memory" often wants this LOWER, while "JavaScript heap out of
# memory" wants it higher.
#
# Placed exactly where the ENV was — AFTER the installs and the esbuild bundles —
# so the ceiling still scopes only to `pnpm build` below and the earlier stages'
# memory behaviour is untouched.
ARG NODE_OPTIONS="--max-old-space-size=4096"
ENV NODE_OPTIONS=${NODE_OPTIONS}

# Next collects page data by importing route modules at build time. A few
# cinatra modules throw at import if their env var is missing. Set inert
# placeholders inline on this RUN so they don't persist in image layers.
# Next only inlines NEXT_PUBLIC_* vars; all other process.env reads happen
# at runtime against the real environment.
# No model provider key is set here: no build step reads one, and at runtime the
# app takes it from its stored configuration.
# CI=true (forwarded as a build-arg ONLY from the CI docker build, see
# build-image.yml) makes next.config skip the redundant in-build tsc — types are
# gated by the separate REQUIRED typecheck job (which runs `next typegen` first).
# Empty by default so a local `docker build` keeps the in-build check as a safety net.
ARG CI=
# cinatra#2607 — the NATIVE (non-V8) build-memory knobs, as build-args for the
# same reason NODE_OPTIONS above is one: a builder on a constrained host must be
# able to move them without editing this file, and docker drops an unconsumed
# --build-arg with only a warning, so a knob the Dockerfile never declares is
# silently inert while looking set.
#
# Both are EMPTY by default, and empty means unset everywhere downstream —
# scripts/next-build.mjs passes no bundler flag and next.config.ts spreads in no
# experimental value — so a bare `docker build` gets exactly today's build.
# build-image.yml passes CINATRA_BUILD_CPUS=1 (one page-data worker on the
# hosted runner). Forwarded inline on the RUN (like CI) rather than as ENV so
# they scope to `pnpm build` alone.
#
#   CINATRA_BUILD_BUNDLER=turbopack|webpack     bundler for this build
#   CINATRA_BUILD_CPUS=<n>                      build worker count
#
# NEITHER IS A CURE for the native wall on a ~6 GB builder: this app's build
# needs more memory than that on BOTH bundler paths, and the measured matrix in
# the doc below says so in numbers. What the bundler knob does buy is a build
# whose ceiling NODE_OPTIONS above can actually move — webpack fails on the V8
# heap, which is a lever; Turbopack fails on native memory, which is not.
#
# Accepted values, what each one binds, and the full measured matrix:
# docs/internals/workflows/constrained-host-builds.md
ARG CINATRA_BUILD_BUNDLER=
ARG CINATRA_BUILD_CPUS=

# ─── MINIMUM BUILDER MEMORY: 16 GiB (cinatra#2633) ──────────────────────────
#
# The `RUN` below is the heaviest step in this repository and the one that
# decides whether a builder is big enough. Give the DOCKER ENGINE at least
# 16 GiB of memory before running `docker build` on this file. On Docker Desktop
# / colima that is the VM's memory setting, NOT the laptop's RAM — a 16 GiB
# laptop whose VM is set to 8 GiB is an 8 GiB builder.
#
# Measured on the truncated-Dockerfile harness (image built to exactly this line,
# then a fresh container per run, cold, `/usr/bin/time -v`, CI=true, swap
# disabled via `--memory-swap` equal to `--memory`):
#
#   --memory=9g   / 14 cores / 13 workers   SIGKILL in compile   (peak 8.78 GiB)
#   --memory=12g  / 14 cores / 13 workers   SIGKILL in compile   (peak 11.74 GiB)
#   --memory=16g  / 14 cores / 13 workers   compiled OK, then SIGKILL collecting
#                                           page data           (peak 14.73 GiB)
#   --memory=16g  /  4 cores / 13 workers   same, one phase later (peak 14.19 GiB)
#   --memory=16g  /  4 cores /  3 workers   COMPLETED — the validated floor
#
# So 16 GiB is the SMALLEST BOUND TESTED THAT COMPLETED — not a proven minimum
# (nothing between 12 and 16 GiB was tried) and not sufficient on its own, since
# demand scales with the builder's CORE COUNT too: Next fans page-data collection
# out to (cores - 1) worker processes and sizes that from `os.cpus().length`,
# which a `--cpuset-cpus` or `--cpus` cap does NOT change. On a many-core builder
# either give the build more memory or bound the fan-out with CINATRA_BUILD_CPUS
# (declared above). In every run measured below the floor — all with swap
# disabled — the build died during "Creating an optimized production build" and
# reported exit 137: a SIGKILL, with its cause unnamed.
#
# `scripts/next-build.mjs` re-states this at build time: it reads the cgroup cap
# (NOT os.totalmem(), which reports the HOST's memory from inside a container)
# and prints a loud non-fatal warning when the build has less than the floor. It
# warns rather than fails on purpose — a bounded build completes through SWAP,
# which is exactly how build-image.yml gets this done on a ~15.8 GB runner.
#
# Keep this figure in step with MINIMUM_BUILDER_MEMORY_GIB in
# scripts/next-build.mjs and the "Minimum builder memory" section of
# docs/internals/workflows/constrained-host-builds.md — a unit test fails if the
# three disagree.
RUN SUPABASE_DB_URL='postgresql://build:build@127.0.0.1:5432/build' \
    BETTER_AUTH_SECRET='build-only-placeholder-not-used-at-runtime' \
    NANGO_ENCRYPTION_KEY='build-only-placeholder-not-used-at-runtime' \
    CI="$CI" \
    CINATRA_BUILD_BUNDLER="$CINATRA_BUILD_BUNDLER" \
    CINATRA_BUILD_CPUS="$CINATRA_BUILD_CPUS" \
    pnpm build

# ─── runtime ────────────────────────────────────────────────────────────────
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000

# Next.js standalone output: server.js + traced node_modules (much smaller
# than copying the full node_modules tree).
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public

# Setup CLI — the published @cinatra-ai/cinatra (cinatra#402 P2), materialized
# symlink-free in the build stage. Placed at its canonical node_modules path so
# `node node_modules/@cinatra-ai/cinatra/bin/cinatra.mjs` resolves both the bin
# and its deps (the latter ride the standalone-traced node_modules copied above).
# For one-shot tasks via `docker exec`:
#   docker exec <cid> node node_modules/@cinatra-ai/cinatra/bin/cinatra.mjs setup prod
# (CINATRA_REPO_ROOT=/app is implicit — getRepoRoot() walks up from cwd=/app to
# the pnpm-workspace.yaml + packages/migrations sentinel; see below.)
COPY --from=build /app/.cinatra-cli ./node_modules/@cinatra-ai/cinatra

# Deploy-compat transition forwarder (cinatra#402 P2). External deploy tooling
# (cinatra-ai/ops: deploy-instance.sh, the staging/coolify docker-compose
# `setup prod` one-shots, setup-{prod,demo}-server.sh) still hardcodes the
# LEGACY path `node /app/packages/cli/bin/cinatra.mjs setup prod`. This ~5-line
# file (NOT the old CLI — it re-execs the published CLI copied above) keeps that
# path working so the image switch does not force a lockstep cross-repo deploy.
# Dropped in a later release once ops has migrated to the published-CLI path.
COPY --from=build /app/packages/cli/bin ./packages/cli/bin

# The migration runner package (@cinatra-ai/migrations, cinatra#403), which the
# CLI resolves from the checkout for `db migrate` / `setup`. Copied explicitly
# for TWO reasons:
#   1. `getRepoRoot()`'s checkout sentinel (in the published @cinatra-ai/cinatra
#      CLI) anchors on `packages/migrations/package.json` (the never-removed
#      internal marker that survives packages/cli going external at P1/P2).
#      Without this dir the sentinel fails and every repo-bound CLI command in
#      the image errors. (The other half of the sentinel, pnpm-workspace.yaml,
#      rides the standalone trace copied above.)
#   2. It carries the runner source the published CLI's checkout-resolved
#      `@cinatra-ai/migrations` import resolves to (its node-pg-migrate + pg deps
#      still ride the traced standalone node_modules below).
COPY --from=build /app/packages/migrations ./packages/migrations

# Core schema migrations (node-pg-migrate modules, cinatra#116). The boot pass
# and `cinatra db migrate` resolve migrations/core/ relative to /app; the
# @cinatra-ai/migrations runner + its node-pg-migrate dep ride the traced
# standalone node_modules.
COPY --from=build /app/migrations ./migrations

# Self-contained Better Auth migration runner (see build stage). The CLI prefers
# this bundle over the loose .mts when present; without it, `setup prod` on a
# fresh database cannot resolve better-auth in the standalone image.
COPY --from=build /app/scripts/better-auth-migrate.bundle.mjs ./scripts/better-auth-migrate.bundle.mjs

# Self-contained schema-bootstrap DDL runner (see build stage). The deploy-compat
# CLI entry (packages/cli/bin above) applies it before handing `setup` /
# `db migrate` to the published CLI, so the versioned core migration chain never
# executes against an upgraded-but-not-yet-bootstrapped database (cinatra#1136,
# prod-deploy surface). Load-bearing for release upgrades of EXISTING databases.
COPY --from=build /app/scripts/schema-bootstrap.bundle.mjs ./scripts/schema-bootstrap.bundle.mjs

# Execution-plane BROKER service entrypoint (exec-plane S1 service slice, epic
# #1705). Self-contained ESM: the broker is pure Node — it opens the sealed
# execution-session carrier, revalidates liveness, bounds load, audits, and talks
# mutual TLS to a worker — so the exec-broker service container IS this app image
# launched with `node scripts/exec-broker-service.bundle.mjs`, exactly as
# build-exec-images.yml describes ("the deploy digest-pins the app image for
# broker + worker"). Deliberately INERT in the app's own boot: nothing imports
# it, `server.js` never loads it, and it only listens when run directly — so this
# COPY changes no existing behaviour of the image.
#
# The WORKER bundle is deliberately NOT copied. The worker shells out to `docker`
# for every command, so it belongs in a worker image that carries a docker
# client; adding docker-cli to the APP image to host it would widen the app's
# attack surface for no benefit. That image is a later slice.
COPY --from=build /app/scripts/exec-broker-service.bundle.mjs ./scripts/exec-broker-service.bundle.mjs

# Required-extension OAS seed (cinatra-ai/ops#436). The image-owned, symlink-free
# projection of the required set's agent OAS trees (built in the build stage from
# the acquired /app/extensions). The `required-extension-materialize` PROD boot
# phase reconciles this seed into the live agent-install dir on every boot, so a
# new image tag REFRESHES the on-disk trees WayFlow + the host scan rather than
# leaving them frozen in a persistent volume (the ops#431 regression). The phase
# is fail-closed in prod, so this COPY is load-bearing — without the seed a prod
# boot aborts.
COPY --from=build /app/.cinatra-required-oas-seed ./.cinatra-required-oas-seed

# Image-recorded bundled-payload digests (cinatra#795, built above). The
# static-bundle lifecycle seeder reads this at boot to stamp `source.digest`
# onto the platform anchor rows (identity parity with store-installed
# packages). FAIL-SOFT consumer: a missing file only means anchors carry no
# digest — bundled activation itself never depends on it.
COPY --from=build /app/.cinatra-bundled-digests.json ./.cinatra-bundled-digests.json

# The image's extension-fleet marker (engineering#666, written above). The
# static-bundle lifecycle seeder reads it at boot to decide whether this image
# registers its whole manifest (a dev-fleet preview instance) or today's
# serverEntry/required-in-prod set (every real deployment). FAIL-SOFT consumer:
# a missing file reads as the required fleet, which is the deployment road.
COPY --from=build /app/.cinatra-extension-fleet.json ./.cinatra-extension-fleet.json

EXPOSE 3000
CMD ["node", "server.js"]
