import "server-only";

// The runtime extension package-store materializer (the runtime installer).
//
// Turns a registry tarball into a verified, on-disk package the
// `RuntimePackageLoader` can discover + dynamically import WITHOUT an image
// rebuild. The flow:
//   1. fetch the EXACT tarball bytes (default: pacote via @cinatra-ai/registries);
//   2. verify SRI over those bytes BEFORE anything is written;
//   3. extract into a TEMP dir (no lifecycle scripts ever — the security-hardening rule);
//   4. validate it is a Cinatra extension (identity-bound name+version, resolved
//      kind) + the bundled-deps gate;
//   5. compute a content hash + write the `.cinatra-store.json` sidecar;
//   6. atomically rename TEMP -> `<dataRoot>/<kind>/<slug>/<digest>/` (cinatra#791
//      V2 layout) and persist the verified tarball alongside as `<digest>.tgz`
//      for boot re-verify.
//
// `verifyMaterializedPackageIntegrity` is the loader's `verifyIntegrity` hook:
// it re-verifies on every boot — the declared digest binds the
// store path to the verified tarball, the content hash detects on-disk
// tampering, and the persisted tarball is re-checked against its recorded SRI.

import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  classifyServerEntryArtifact,
  resolveDeclaredServerEntry,
  resolveExportsSubpath,
  type PackageStoreRecord,
} from "@cinatra-ai/sdk-extensions";
import {
  HOST_PROVIDED_PACKAGES,
  STORE_SIDECAR_FILENAME,
  STORE_STAGING_DIRNAME,
  basePackageOfSpecifier,
  contentHashOfEntries,
  isExtensionStoreKind,
  parseModuleImports,
  scanHostPeerValueImports,
  sriForBytes,
  sriMatches,
  storeDigestDirV2,
  storeTarballPathV2,
  tarballDigestSegment,
  validateBundledDependencies,
  type ContentHashEntry,
  type ExtensionStoreKind,
  type StoreSidecar,
} from "@/lib/extension-package-store-core";
import {
  assertNoUnsafeEntries,
  atomicReplaceDir,
  isContainedRealpath,
  pathExists,
} from "@/lib/fs-safety";
import {
  planRootDependencyNames,
  type MaterializationPlan,
} from "@/lib/extension-materialization-plan-core";
import {
  executeMaterializationPlan,
  extractTarballHardened,
} from "@/lib/extension-materialization-plan-executor";
import { isBuiltin } from "node:module";

export type FetchTarballResult = { bytes: Buffer; integrity: string };
export type FetchTarball = (input: {
  packageName: string;
  packageVersion?: string;
  expectedIntegrity?: string;
}) => Promise<FetchTarballResult>;

export type MaterializeInput = {
  packageName: string;
  version: string;
  /** Recorded SRI (`sha512-...`) to verify the tarball against. Required for untrusted installs. */
  expectedIntegrity: string;
  /** Registry the tarball was resolved from — persisted for boot-time trust. */
  registryUrl?: string;
  /**
   * Override the extension DATA ROOT (default: `resolveExtensionDataRoot()` —
   * env `CINATRA_EXTENSION_DATA_ROOT` > DB metadata > `/data/extensions`). The
   * package materializes under `<root>/<kind>/<slug>/<digest>/` (cinatra#791).
   */
  storeRoot?: string;
  /**
   * The kind the CALLER expects to materialize (from the install request /
   * canonical row). Authoritative when set: the extracted manifest's
   * `cinatra.kind`, when present, must MATCH it (fail-closed). When omitted,
   * the manifest's declared kind is required — there is no silent default.
   */
  expectedKind?: ExtensionStoreKind;
  /**
   * The PARSED + VALIDATED signed materialization plan (cinatra#181), when
   * the package declares a library-dependency closure. The pipeline parses
   * the packument transport, verifies the v2 signature against its own
   * recomputed closureHash, and threads BOTH here; the executor re-derives
   * the hash and refuses a mismatch. null/omitted = closure-less (today's
   * behavior byte-for-byte).
   */
  plan?: MaterializationPlan | null;
  /** The pipeline-verified closureHash (REQUIRED when `plan` is set). */
  expectedClosureHash?: string | null;
};

export type MaterializeDeps = {
  /** Injected tarball fetch (default: pacote via @cinatra-ai/registries). */
  fetchTarball?: FetchTarball;
  /** Injected clock (ISO). */
  now?: () => string;
};

export type MaterializedPackage = {
  packageName: string;
  version: string;
  storeDir: string;
  digest: string;
  /** The store kind the package materialized under (`<root>/<kind>/...`). */
  kind: ExtensionStoreKind;
  integrity: string;
  /**
   * Content hash of the materialized dir, computed at install time when the
   * tarball was trusted. The installer (the installer flow) persists this in the DB
   * install record so boot can re-verify the extracted files against a trusted
   * anchor OUTSIDE the writable store (the sidecar alone is self-attested).
   */
  contentHash: string;
  /** True when an already-materialized, integrity-valid dir was reused. */
  reused: boolean;
  /**
   * The SRI of the archive `contentHash` was computed from (cinatra#6790). Only
   * `materializePackageToStore` states it, for bytes it checked against this SRI
   * and a folder that holds exactly their extracted tree.
   */
  verifiedArchive?: string;
};

/**
 * The trusted install anchor (the installer flow supplies it from the DB install record;
 * the runtime loader ships the seam). Lives OUTSIDE the writable package store, so it —
 * not the in-store sidecar — is the root of trust for boot-time verification.
 */
export type InstallTrustAnchor = {
  /**
   * The EXACT canonical `installed_extension` row id this anchor was resolved
   * from (cinatra#1392 S8). Threaded by the loader into the host-ctx record
   * identity so the edge-bound consume seams (ctx.mcp.callPrimitive identity,
   * sync capability substitution) bind THIS row's dependency edges — never a
   * same-shape sibling's (the canonical identity includes org/owner axes a
   * bare (package, version) key cannot express). Optional: legacy resolvers /
   * pure unit fixtures may omit it (identity-less consult semantics apply).
   */
  installId?: string | null;
  /** Authoritative tarball SRI (recorded at install). */
  integrity: string;
  /** Authoritative content hash of the materialized dir (recorded at install). */
  contentHash: string;
  /** The recorded `verifiedArchive` mark: which archive `contentHash` was computed from (cinatra#6790). */
  verifiedArchive?: string | null;
  /** Registry the package was resolved from (drives the trust classifier). */
  registryUrl: string | null;
  /** A persisted host trust decision; undefined = not yet decided. */
  trustDecision?: boolean;
  /**
   * Whether the row this anchor resolved from records an OPERATOR-SUPPLIED
   * origin — an uploaded archive or a repository this instance resolved and
   * pinned (cinatra#3204). Threaded into the trust classifier as the ORIGIN
   * factor, in place of the registry host allowlist and in place of nothing
   * else. Absent on a registry anchor (fail-closed by omission).
   */
  operatorSuppliedOrigin?: boolean;
  /**
   * The admin-APPROVED host-port subset (from the grant store). The loader grants
   * the extension ONLY these ports, NOT the raw manifest's requestedHostPorts.
   */
  approvedPorts?: readonly string[];
  /** The package version (recorded at install) — part of the signature payload. */
  version?: string | null;
  /**
   * Whether this version is the DEFAULT for its package (cinatra#1040 S4 — the
   * canonical row's `is_default`). The DEFAULT version alone owns the package's
   * unversioned GLOBAL names; a non-default sibling (`isDefault === false`)
   * activates side-by-side against a side-effect-free host context. Absent/true
   * = default (single-version installs and legacy rows count as default; the DB
   * enforces at most one default per (org, owner, package)).
   */
  isDefault?: boolean;
  /** The base64 Ed25519 signature over the tarball (recorded at install), if signed. */
  signature?: string | null;
  /**
   * The 128-hex closureHash recorded at install when the package carried a
   * signed materialization plan (cinatra#181). Threaded into the v2 signature
   * verdict at boot/activation — a closure package can never re-verify as
   * trusted on a v1/absent signature. null/undefined = closure-less.
   */
  closureHash?: string | null;
  /**
   * The tarball DIGEST the FINALIZED install-op journal recorded for this anchor
   * (cinatra#158). The on-disk store dir is `<kind>/<slug>/<digest>`, so the loader
   * binds the journal anchor to the actual bytes by asserting
   * `record.declaredDigest === anchor.digest` — fail-closed on a mismatch. This
   * closes the append-only residue where an OLD `finalized` journal op could
   * coexist with a NEW canonical source (a crash mid-restore): NEW bytes verify
   * against NEW source, but the OLD anchor's digest will not match, so NEW is
   * refused. null when the finalized op recorded no digest (legacy rows) — the
   * loader treats a null anchor digest as "unbound" and does not assert (the
   * integrity/contentHash re-verify remains the backstop).
   */
  digest?: string | null;
  /**
   * The canonical install row's extension KIND (cinatra#792). The V2 store is
   * kind-segregated (`<root>/<kind>/<slug>/<digest>`), so the loader binds this
   * to the discovered record's PATH kind — a record whose on-disk placement
   * contradicts the canonical row is refused (fail closed). null/undefined =
   * unbound (legacy resolvers / pure unit tests) → no kind assertion.
   */
  kind?: string | null;
  /**
   * The DERIVED organization scope of the canonical row this anchor resolved
   * (owner ruling 2026-07-23 — widget-auth delivery fix, path B). In
   * `platform-global` resolution this is the org of the single live row across
   * orgs; in `exact-org` it is the fixed org. Surfaced so the marketplace-
   * install-PROVENANCE owner arm (arm (c)) can veto a revoked/pending ownership
   * grant at the install's ACTUAL org scope AND global — an org-anchored install
   * writes its grant at its org, so a global-only veto would miss it. Optional
   * (legacy resolvers / pure unit fixtures omit it → null = global veto only).
   */
  orgId?: string | null;
  /**
   * The widget-auth token keys the canonical row RECORDED at install
   * (`installed_extension.widget_auth_token_keys`, owner ruling 2026-07-23). The
   * TAMPER-PROOF declaration source arm (c) reads for its P5 factor — never the
   * mutable `/data/extensions` store. `null` = a legacy row persisted before the
   * recorder ran (arm (c) fails closed — never guesses); an array (incl. `[]`) is
   * the recorded declaration. Optional (legacy resolvers / unit fixtures omit it).
   */
  widgetAuthTokenKeys?: string[] | null;
};

/** Default fetch — lazily imports the registries package (pacote lives there). */
const defaultFetchTarball: FetchTarball = async (input) => {
  const { fetchExtensionTarballBytes } = await import("@cinatra-ai/registries");
  const { loadVerdaccioConfigForServer } = await import("@/lib/verdaccio-config");
  const config = await loadVerdaccioConfigForServer();
  return fetchExtensionTarballBytes(
    {
      packageName: input.packageName,
      packageVersion: input.packageVersion,
      expectedIntegrity: input.expectedIntegrity,
    },
    config,
  );
};

/**
 * Materialize a verified package into the on-disk store. Idempotent: a second
 * call with the same bytes resolves to the same `<digest>` dir and reuses it if
 * it is already present + integrity-valid.
 */
export async function materializePackageToStore(
  input: MaterializeInput,
  deps: MaterializeDeps = {},
): Promise<MaterializedPackage> {
  const fetchTarball = deps.fetchTarball ?? defaultFetchTarball;
  const now = deps.now ?? (() => new Date().toISOString());
  const dataRoot =
    input.storeRoot ?? (await import("@/lib/extension-data-root")).resolveExtensionDataRoot();

  // cinatra#181 — library-dependency-closure threading preconditions. The plan
  // (when present) must arrive WITH the pipeline-verified closureHash, and its
  // self-declared identity must equal the package being materialized — a plan
  // signed for another (name, version) must never execute here.
  const plan = input.plan ?? null;
  const expectedClosureHash = input.expectedClosureHash ?? null;
  if (plan && !expectedClosureHash) {
    throw new Error(
      `[package-store] ${input.packageName}: a materialization plan was threaded without its verified ` +
        `closureHash — refusing (the executor requires the pipeline-verified hash)`,
    );
  }
  if (!plan && expectedClosureHash) {
    throw new Error(
      `[package-store] ${input.packageName}: a closureHash was threaded without its plan — refusing ` +
        `(inconsistent caller threading)`,
    );
  }
  if (plan && (plan.package.name !== input.packageName || plan.package.version !== input.version)) {
    throw new Error(
      `[package-store] ${input.packageName}@${input.version}: the materialization plan identifies as ` +
        `${plan.package.name}@${plan.package.version} — a plan must bind the exact package it executes for`,
    );
  }

  // 1. fetch bytes + 2. verify SRI BEFORE writing anything.
  const { bytes, integrity } = await fetchTarball({
    packageName: input.packageName,
    packageVersion: input.version,
    expectedIntegrity: input.expectedIntegrity,
  });
  if (!sriMatches(bytes, input.expectedIntegrity)) {
    throw new Error(
      `[package-store] integrity mismatch for ${input.packageName}@${input.version} ` +
        `— refusing to materialize (expected ${input.expectedIntegrity})`,
    );
  }

  const digest = tarballDigestSegment(bytes);
  // cinatra#6790: the mark names the SRI the install records, checked over these bytes.
  const verified = sriMatches(bytes, integrity) ? { verifiedArchive: integrity } : {};

  // 3. extract into a temp dir (strip the npm `package/` prefix). No scripts.
  // cinatra#158 EXDEV FIX: stage on the SAME FILESYSTEM as the target, NOT under
  // `os.tmpdir()`. On the typical container topology the data root (e.g. the `/data`
  // volume) and `os.tmpdir()` are on DIFFERENT filesystems, so the publish-time
  // `rename(extractDir, targetDir)` would throw EXDEV (a hazard CI never exercises
  // because CI runs both on one fs). We stage in the dedicated `<root>/.staging`
  // dot-dir (same fs as every target, but INVISIBLE to the V2 discovery walk,
  // which enumerates only the known kind dirs — so a half-extracted staging dir
  // is never mistaken for a materialized package). The publish rename is then
  // intra-filesystem (atomic); `atomicReplaceDir` additionally carries an EXDEV
  // copy-fallback as defense-in-depth.
  //
  // NOTE (cinatra#791): the digest-reuse check moved AFTER extraction + gates —
  // the target dir is kind-segregated (`<root>/<kind>/<slug>/<digest>`) and the
  // kind comes from the caller/manifest, which is only bindable post-extract.
  const stagingRoot = path.join(dataRoot, STORE_STAGING_DIRNAME);
  await mkdir(stagingRoot, { recursive: true });
  const tmpRoot = await mkdtemp(path.join(stagingRoot, "materialize-"));
  const extractDir = path.join(tmpRoot, "pkg");
  await mkdir(extractDir, { recursive: true });
  try {
    // HARDENED extraction (cinatra#181, codex round-0 finding 4): the tar
    // entry-type filter accepts ONLY File + Directory headers — a HARDLINK
    // (Link) entry materializes as a regular file and passes every
    // `lstat`-based walk, so the header is the only reliable refusal point.
    // Bundled node_modules stays LEGAL for the extension tarball itself
    // (inline-mode packages bundle their deps).
    await extractTarballHardened({
      bytes,
      destDir: extractDir,
      label: `${input.packageName}@${input.version}`,
      forbidNodeModules: false,
    });

    // 3b. Walk-time re-check (defense in depth behind the tar-header filter):
    // reject symlinks / special files anywhere under the extracted tree — a
    // bundled symlink would let `file://` import + the content hash escape the
    // integrity-verified package dir.
    await assertNoUnsafeEntries(extractDir);

    // 4. validate it is a Cinatra extension + the bundled-deps gate.
    const pkgJsonRaw = await readFile(path.join(extractDir, "package.json"), "utf8").catch(() => null);
    if (!pkgJsonRaw) {
      throw new Error(`[package-store] tarball for ${input.packageName} has no package.json`);
    }
    let pkgJson: Record<string, unknown>;
    try {
      pkgJson = JSON.parse(pkgJsonRaw) as Record<string, unknown>;
    } catch {
      throw new Error(`[package-store] ${input.packageName}: package.json is not valid JSON`);
    }
    if (!pkgJson.cinatra || typeof pkgJson.cinatra !== "object") {
      throw new Error(`[package-store] ${input.packageName}: not a Cinatra extension (no cinatra manifest block)`);
    }

    // 4.1 IDENTITY BINDING (cinatra#791): the version left the store path (the
    // digest content-addresses), so the extracted manifest's name+version MUST
    // equal the requested install — fail-closed BEFORE any slug/kind/path/
    // sidecar derivation. A tarball claiming a different identity than the one
    // resolved+verified for must never land under the requested slug.
    const manifestName = typeof pkgJson.name === "string" ? pkgJson.name : null;
    const manifestVersion = typeof pkgJson.version === "string" ? pkgJson.version : null;
    if (manifestName !== input.packageName || manifestVersion !== input.version) {
      throw new Error(
        `[package-store] ${input.packageName}@${input.version}: the extracted package.json identifies as ` +
          `${manifestName ?? "(no name)"}@${manifestVersion ?? "(no version)"} — the materialized manifest ` +
          `must bind the exact requested install; refusing.`,
      );
    }

    // 4.2 KIND RESOLUTION (cinatra#791): the caller-threaded `expectedKind` is
    // authoritative; the manifest's `cinatra.kind`, when present, must MATCH it.
    // Without a caller kind the manifest kind is REQUIRED — no silent default.
    const declaredKindRaw = (pkgJson.cinatra as Record<string, unknown>).kind;
    const declaredKind = typeof declaredKindRaw === "string" ? declaredKindRaw : undefined;
    if (declaredKind !== undefined && !isExtensionStoreKind(declaredKind)) {
      throw new Error(
        `[package-store] ${input.packageName}: manifest cinatra.kind ${JSON.stringify(declaredKind)} is not ` +
          `a known extension kind; refusing.`,
      );
    }
    if (input.expectedKind && declaredKind && declaredKind !== input.expectedKind) {
      throw new Error(
        `[package-store] ${input.packageName}: manifest cinatra.kind "${declaredKind}" contradicts the ` +
          `caller's expected kind "${input.expectedKind}"; refusing.`,
      );
    }
    const kind: ExtensionStoreKind | undefined = input.expectedKind ?? declaredKind;
    if (!kind) {
      throw new Error(
        `[package-store] ${input.packageName}: no extension kind — the manifest declares no cinatra.kind ` +
          `and the caller supplied no expectedKind; the kind-segregated store cannot place it; refusing.`,
      );
    }

    const present = await readPresentNodeModules(path.join(extractDir, "node_modules"));
    const planRootDeps = plan ? planRootDependencyNames(plan) : null;
    const depVerdict = validateBundledDependencies(pkgJson, present, planRootDeps);
    if (!depVerdict.ok) {
      if (depVerdict.hostProvidedInDeps.length > 0) {
        throw new Error(
          `[package-store] ${input.packageName}: host-provided SDK package(s) in "dependencies" ` +
            `(${depVerdict.hostProvidedInDeps.join(", ")}). These are host-internal peers — declare them in ` +
            `"peerDependencies" and never bundle a copy (a duplicate SDK instance breaks ABI identity).`,
        );
      }
      if (depVerdict.bundledAndPlanned && depVerdict.bundledAndPlanned.length > 0) {
        throw new Error(
          `[package-store] ${input.packageName}: dependency(ies) ${depVerdict.bundledAndPlanned.join(", ")} ` +
            `are BOTH bundled in the tarball AND covered by the signed materialization plan — one source ` +
            `of truth per dependency (bundled XOR planned); refusing.`,
        );
      }
      if (depVerdict.planOnlyUndeclared && depVerdict.planOnlyUndeclared.length > 0) {
        throw new Error(
          `[package-store] ${input.packageName}: the signed materialization plan covers ` +
            `${depVerdict.planOnlyUndeclared.join(", ")} which the manifest does not declare in ` +
            `"dependencies" — plan and manifest must reconcile in both directions; refusing.`,
        );
      }
      throw new Error(
        `[package-store] ${input.packageName}: runtime dependencies are neither bundled in the tarball ` +
          `nor covered by a signed materialization plan (${depVerdict.missing.join(", ")}). Extensions ` +
          `MUST ship every runtime dep (bundled, or via a signed plan) — the installer never runs ` +
          `npm/pnpm install (the security-hardening rule).`,
      );
    }

    // 4.5. Host-peer value-import gate (model-B runtime-resolution rule). The
    // extension's serverEntry import graph must keep host-internal SDK peers
    // (@cinatra-ai/sdk-extensions / sdk-ui / mcp-client) type-only (erased at
    // compile) or take the value via the injected `ctx`. A runtime VALUE import
    // of a host peer is the hazard the prod `file://` loader CANNOT resolve — the
    // bare specifier has no entry in the store dir's node_modules and the
    // bundled-deps gate (above) forbids bundling one, so it would either
    // ERR_MODULE_NOT_FOUND or load a SECOND SDK instance and break ABI identity.
    // Fail-closed at materialize time so a hazardous package is never published.
    await assertNoHostPeerValueImports(extractDir, pkgJson, input.packageName);

    // 4.6. Built-artifacts-only serverEntry gate (cinatra#161 — the PRIMARY
    // refusal). A declared `cinatra.serverEntry` must resolve — through the
    // shared exports-aware resolver, same semantics as the loader — to an
    // EXISTING regular file with a Node-importable extension. A source-mirror
    // shape is REFUSED loudly HERE, at install time, never deferred to an
    // opaque activation failure. `serverEntry` absent stays a valid
    // no-server-entry package (agents/skills/artifacts unaffected).
    await assertServerEntryIsBuiltArtifact(extractDir, pkgJson, input.packageName);

    // 4.7 (cinatra#181) — execute the SIGNED materialization plan VERBATIM,
    // BEFORE the step-5 content hash so the hash + the install trust anchor
    // cover the POST-closure tree (boot re-verify then covers the libraries
    // with zero loader changes). Per-node fetches ride the SAME injected
    // fetchTarball seam as the root tarball (broker identity preserved); the
    // executor re-derives the closureHash and refuses caller-threading drift.
    if (plan && expectedClosureHash) {
      await executeMaterializationPlan(
        { plan, expectedClosureHash, packageDir: extractDir, packageName: input.packageName },
        { fetchTarball },
      );

      // 4.8 — residual-coverage check (the install-time mirror of the
      // closure-mode builder's relaxed residual-import check): every bare
      // VALUE-import specifier reachable from the built serverEntry must map
      // to a node builtin, a bundled top-level node_modules package, or a
      // plan ROOT dependency. Anything else would defer to an opaque
      // activation-time ERR_MODULE_NOT_FOUND — refuse at materialize instead.
      // Closure packages only: the closure-less path stays byte-for-byte
      // today's behavior. `present` is the PRE-plan bundled set: a hoisted
      // TRANSITIVE plan node legally lands at
      // top-level node_modules, but direct extension imports of it are
      // covered ONLY by plan ROOTS — Node would resolve such an import today
      // and silently break when the transitive dep dedupes elsewhere.
      await assertServerEntryBareSpecifierCoverage(extractDir, pkgJson, input.packageName, {
        present,
        planRoots: planRootDeps ?? new Set<string>(),
      });
    }

    // 4.85 content hash of the tree staged from the SRI-verified tarball
    // (excludes the sidecar written in step 5). It is computed here because the
    // reuse check below is judged by it (cinatra#6790).
    const entries = await collectFileEntries(extractDir, [STORE_SIDECAR_FILENAME]);
    const contentHash = contentHashOfEntries(entries);

    // 4.9 target paths (V2 layout, cinatra#791) + POST-GATES digest reuse.
    // Idempotency: if already materialized + integrity-valid, reuse it. The
    // expected anchors here are the freshly-fetched, SRI-verified tarball we just
    // downloaded and the content hash of the tree staged from it, never the
    // in-store sidecar: the dir and its sidecar can be rewritten together, and
    // the hash returned here becomes the install's trust anchor. The reuse check runs
    // AFTER every install gate executed over the staged extract of the SAME
    // bytes (same digest ⇒ same content), so a same-digest dir written by a
    // PRE-CONTRACT installer can never bypass a gate via reuse — and a VALID
    // existing content-addressed dir is REUSED, never replaced (no missing-dir
    // window for a possibly-live install).
    const targetDir = storeDigestDirV2(dataRoot, kind, input.packageName, digest);
    const targetTarball = storeTarballPathV2(dataRoot, kind, input.packageName, digest);
    if (await pathExists(path.join(targetDir, "package.json"))) {
      const existing: PackageStoreRecord = {
        packageName: input.packageName,
        serverEntry: null,
        requestedHostPorts: [],
        storeDir: targetDir,
        declaredDigest: digest,
      };
      const existingSidecar = await readStoreSidecar(targetDir);
      const sameContent = await verifyMaterializedPackageIntegrity(existing, {
        trustedIntegrity: input.expectedIntegrity,
        trustedContentHash: contentHash,
      });
      // A dir that only agrees with its own sidecar is never reused. It is told
      // apart because another plan's closure gives such a dir, and that one is
      // refused below, not removed.
      const selfConsistent =
        sameContent ||
        (await verifyMaterializedPackageIntegrity(existing, { trustedIntegrity: input.expectedIntegrity }));
      if (selfConsistent && existingSidecar) {
        // cinatra#181 REUSE closure check — FAIL-LOUD, NON-DESTRUCTIVE (codex
        // round-0 finding 3): a signed plan is IMMUTABLE per (name, version,
        // integrity), so a same-digest dir whose recorded closureHash differs
        // from the expected plan's (or is absent when a plan is expected, or
        // present when none is) is refused with operator remediation — NEVER
        // silently reused and NEVER automatically removed (the dir may be a
        // live finalized install; store identity is <kind>/<slug>/<digest>).
        const recordedClosureHash = existingSidecar.closureHash ?? null;
        if (recordedClosureHash !== expectedClosureHash) {
          throw new Error(
            `[package-store] ${input.packageName}@${input.version}: an integrity-valid store dir for this ` +
              `exact tarball digest exists, but its recorded closureHash ` +
              `(${recordedClosureHash ?? "absent"}) does not match the expected plan's ` +
              `(${expectedClosureHash ?? "absent"}). A signed plan is immutable per (name, version, ` +
              `integrity) — this dir was materialized under a different/absent plan (possibly by a ` +
              `pre-closure installer, possibly tampering). Refusing to reuse AND refusing to delete a ` +
              `possibly-live install: an operator must uninstall the package (or remove ${targetDir} ` +
              `after confirming it is not live) before re-installing.`,
          );
        }
        if (sameContent) {
          return {
            packageName: input.packageName,
            version: input.version,
            storeDir: targetDir,
            digest,
            kind,
            integrity,
            contentHash,
            reused: true,
            ...verified,
          };
        }
      }
      // Present but invalid → remove + re-publish from the verified staging.
      await rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(targetTarball, { force: true }).catch(() => undefined);
    }

    // 5. sidecar, with the content hash of step 4.85.
    const sidecar: StoreSidecar = {
      integrity: input.expectedIntegrity,
      tarballDigest: digest,
      contentHash,
      packageName: input.packageName,
      version: input.version,
      registryUrl: input.registryUrl,
      ...(expectedClosureHash ? { closureHash: expectedClosureHash } : {}),
      materializedAt: now(),
    };
    await writeFile(path.join(extractDir, STORE_SIDECAR_FILENAME), JSON.stringify(sidecar, null, 2));

    // 6. publish. Write the verified tarball FIRST, then publish the dir LAST,
    // so boot never discovers a package dir without its trusted tarball
    // (verifyMaterializedPackageIntegrity fails closed on a missing tarball).
    await mkdir(path.dirname(targetDir), { recursive: true });
    await writeFile(targetTarball, bytes);
    try {
      await atomicReplaceDir(extractDir, targetDir);
    } catch (error) {
      await rm(targetTarball, { force: true }).catch(() => undefined);
      throw error;
    }

    return {
      packageName: input.packageName,
      version: input.version,
      storeDir: targetDir,
      digest,
      kind,
      integrity,
      contentHash,
      reused: false,
      ...verified,
    };
  } finally {
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type VerifyIntegrityOptions = {
  /**
   * Authoritative tarball SRI from a TRUSTED source OUTSIDE the writable store
   * (the installer flow's DB install record). When provided it is the root of trust;
   * the in-store sidecar is treated as informational only.
   */
  trustedIntegrity?: string;
  /** Authoritative content hash from the trusted install record (the installer flow). */
  trustedContentHash?: string;
};

/**
 * The loader's `verifyIntegrity` hook — re-verified on EVERY boot/activation,
 * FAIL-CLOSED:
 *   (a) the persisted `<digest>.tgz` MUST exist (a partial install — a dir
 *       without its tarball, e.g. a crash mid-publish — fails closed);
 *   (b) the tarball's sha512 digest must equal the store-path digest segment
 *       (a tamperer cannot rename the dir without moving it) AND the sidecar;
 *   (c) the tarball must match the TRUSTED SRI when one is supplied (else the
 *       sidecar's — install-time only, documented weaker);
 *   (d) the materialized dir's content hash must match the TRUSTED content hash
 *       when supplied (else the sidecar's); symlinks/special files are rejected.
 * Any missing/failed factor → false (the loader refuses to import). The
 * sidecar alone is self-attested and NOT a root of trust — callers should pass
 * `trustedIntegrity`/`trustedContentHash` from the DB install record.
 */
export async function verifyMaterializedPackageIntegrity(
  record: PackageStoreRecord,
  opts: VerifyIntegrityOptions = {},
): Promise<boolean> {
  try {
    const sidecar = await readStoreSidecar(record.storeDir);
    if (!sidecar) return false;

    const tarballPath = `${record.storeDir}.tgz`;
    if (!(await pathExists(tarballPath))) return false; // (a) fail closed
    const tarballBytes = await readFile(tarballPath);

    // (b) bind the tarball to the store-path digest + the sidecar.
    const tarballDigest = tarballDigestSegment(tarballBytes);
    if (record.declaredDigest && record.declaredDigest !== tarballDigest) return false;
    if (sidecar.tarballDigest !== tarballDigest) return false;

    // (c) tarball SRI against the trusted anchor when provided.
    const expectedIntegrity = opts.trustedIntegrity ?? sidecar.integrity;
    if (!sriMatches(tarballBytes, expectedIntegrity)) return false;

    // (d) extracted-files content hash against the trusted anchor when provided.
    const entries = await collectFileEntries(record.storeDir, [STORE_SIDECAR_FILENAME]);
    const expectedContentHash = opts.trustedContentHash ?? sidecar.contentHash;
    if (contentHashOfEntries(entries) !== expectedContentHash) return false;

    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// WHAT THIS PROCESS HAS LOADED (cinatra#6790)
//
// Node keeps a module for its file path for as long as the process lives. A
// folder that is repaired after it was imported therefore still yields the old
// code, and a check of the repaired files says nothing about it. So the hash of a
// store folder is taken right before every import from it, and an activation is
// first-party only when that hash is the one its install record proves. On
// `globalThis`, because the server bundles hold separate copies of this module
// while Node's module cache is one per process.
// ---------------------------------------------------------------------------
const LOADED_TREES = Symbol.for("cinatra.extensionStore.loadedTrees");

/** Real folder → the one content hash it had at every import, or null (none, or more than one). */
function loadedTrees(): Map<string, string | null> {
  const holder = globalThis as { [LOADED_TREES]?: Map<string, string | null> };
  return (holder[LOADED_TREES] ??= new Map());
}

/** Take the content hash of a package folder. Called right before code in it is imported. */
export async function noteTreeBeforeImport(packageDir: string): Promise<void> {
  const dir = await realpath(packageDir);
  let hash: string | null = null;
  try {
    // A folder without the store's sidecar (a source tree) is no store folder: no hash, no proof.
    if (await pathExists(path.join(dir, STORE_SIDECAR_FILENAME))) {
      hash = contentHashOfEntries(await collectFileEntries(dir, [STORE_SIDECAR_FILENAME]));
    }
  } catch {
    hash = null;
  }
  const trees = loadedTrees();
  trees.set(dir, !trees.has(dir) || trees.get(dir) === hash ? hash : null);
}

/** Whether everything this process imported from the folder came from exactly this tree. */
export async function loadedTreeIs(packageDir: string, contentHash: string): Promise<boolean> {
  try {
    const hash = loadedTrees().get(await realpath(packageDir));
    return typeof hash === "string" && hash === contentHash;
  } catch {
    return false;
  }
}

/** Read + parse a materialized package's sidecar, or null if absent/invalid. */
export async function readStoreSidecar(storeDir: string): Promise<StoreSidecar | null> {
  try {
    const raw = await readFile(path.join(storeDir, STORE_SIDECAR_FILENAME), "utf8");
    return JSON.parse(raw) as StoreSidecar;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// fs helpers
// ---------------------------------------------------------------------------

/** Top-level bundled module names under a `node_modules/` dir (scope-aware). */
async function readPresentNodeModules(nmDir: string): Promise<Set<string>> {
  const out = new Set<string>();
  let entries: string[];
  try {
    entries = await readdir(nmDir);
  } catch {
    return out; // no node_modules → no bundled deps
  }
  for (const entry of entries) {
    if (entry.startsWith("@")) {
      let scoped: string[];
      try {
        scoped = await readdir(path.join(nmDir, entry));
      } catch {
        continue;
      }
      for (const name of scoped) out.add(`${entry}/${name}`);
    } else if (!entry.startsWith(".")) {
      out.add(entry);
    }
  }
  return out;
}

/**
 * Recursively collect `{relPath, bytes}` for every file under `dir`, excluding
 * top-level names in `excludeTopLevel`. THROWS on a symlink/special entry (so a
 * post-install symlink swap can't evade the hash) — callers treat a throw as a
 * failed verification.
 */
export async function collectFileEntries(dir: string, excludeTopLevel: readonly string[]): Promise<ContentHashEntry[]> {
  const exclude = new Set(excludeTopLevel);
  const out: ContentHashEntry[] = [];
  async function walk(current: string, relBase: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    for (const e of entries) {
      const rel = relBase ? `${relBase}/${e.name}` : e.name;
      if (!relBase && exclude.has(e.name)) continue;
      const abs = path.join(current, e.name);
      if (e.isSymbolicLink()) {
        throw new Error(`[package-store] refusing symlink "${rel}" (escape vector)`);
      }
      if (e.isDirectory()) {
        await walk(abs, rel);
      } else if (e.isFile()) {
        out.push({ relPath: rel, bytes: await readFile(abs) });
      } else {
        throw new Error(`[package-store] refusing non-regular file "${rel}"`);
      }
    }
  }
  await walk(dir, "");
  return out;
}

// ---------------------------------------------------------------------------
// Host-peer value-import gate (model-B runtime-resolution rule) — step 4.5
// ---------------------------------------------------------------------------

/** Source extensions the static import graph follows (the extension's OWN files). */
const TRACEABLE_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".cjs", ".js", ".jsx"];

/**
 * Resolve `cinatra.serverEntry` to an absolute source file INSIDE `extractDir`.
 * Supports the two real declaration forms:
 *   - a direct relative file path: `serverEntry: "./register.mjs"`;
 *   - an `exports` map KEY: `serverEntry: "./register"` →
 *     `exports["./register"]` → e.g. `./register.mjs`.
 * The exports-key resolution is the SDK's `resolveExportsSubpath` — the SAME
 * shared resolver the runtime loader applies (cinatra#161: one resolver
 * everywhere, drift impossible). Mirrors the safe-path discipline of the
 * loader's `resolveServerEntryPath`: an absolute path or any `..` segment is
 * rejected (returns null) so the trace can never escape the integrity-verified
 * package dir. Returns null when there is no serverEntry (nothing to scan).
 */
function resolveServerEntryFile(
  extractDir: string,
  pkgJson: Record<string, unknown>,
): string | null {
  const cinatra = (pkgJson.cinatra ?? null) as Record<string, unknown> | null;
  const serverEntry = cinatra && typeof cinatra.serverEntry === "string" ? cinatra.serverEntry : null;
  if (!serverEntry) return null;
  // Shared three-way resolution: a DECLARED exports key with an out-of-contract
  // target is NOT silently treated as a literal path (it yields null here —
  // nothing to scan — and the built-artifact gate refuses it loudly).
  const resolution = resolveDeclaredServerEntry(pkgJson.exports, serverEntry);
  if (resolution.kind !== "resolved") return null;
  return safeJoinInside(extractDir, resolution.rel);
}

/**
 * Step 4.6 — the built-artifacts-only serverEntry gate (cinatra#161, the
 * PRIMARY refusal; the loader's classification is defense in depth for legacy
 * store dirs). A declared `cinatra.serverEntry` must resolve — exports-map key
 * first (shared SDK resolver), else the literal `./`-relative path — to a path
 * that (a) stays inside the package dir, (b) names an existing regular file,
 * and (c) carries a Node-importable extension (`.mjs`/`.cjs`/`.js`).
 * `.ts`/`.tsx`/`.mts`/`.cts`, extensionless resolutions, and missing files are
 * refused with an actionable error BEFORE anything is published to the store.
 * `serverEntry` absent stays a valid no-server-entry package (silent return).
 */
async function assertServerEntryIsBuiltArtifact(
  extractDir: string,
  pkgJson: Record<string, unknown>,
  packageName: string,
): Promise<void> {
  const cinatra = (pkgJson.cinatra ?? null) as Record<string, unknown> | null;
  const serverEntry = cinatra && typeof cinatra.serverEntry === "string" ? cinatra.serverEntry : null;
  if (!serverEntry) return; // no serverEntry → valid (agents/skills/artifacts)

  const builtShapeHint =
    `The runtime store accepts BUILT artifacts only: ship a built ESM entry ` +
    `(top-level "register.mjs" with cinatra.serverEntry "./register.mjs" is the convention; an exports ` +
    `key targeting a built file under dist/ also works). Refusing to materialize.`;

  // Shared three-way resolution (codex AB-r0 finding 1): a DECLARED exports
  // key whose target is outside the pinned resolver language is refused — it
  // must never silently fall back to the literal path.
  const resolution = resolveDeclaredServerEntry(pkgJson.exports, serverEntry);
  if (resolution.kind !== "resolved") {
    throw new Error(
      `[package-store] ${packageName}: cinatra.serverEntry "${serverEntry}" is a declared exports key ` +
        `whose target is outside the supported exports forms (an exact key mapping to a "./"-relative ` +
        `string, or a one-level conditional whose import/default/require value is such a string). ` +
        `${builtShapeHint}`,
    );
  }
  const rel = resolution.rel;
  // SAME segment-level rule the loader's resolveServerEntryPath applies (codex
  // AB-r0 finding 2): any `..` segment or absolute path is refused EVEN IF it
  // would normalize back inside the package — otherwise an entry like
  // "./dist/../register.mjs" materializes here and then fails activation as
  // unsafe (install-time and activation-time must agree).
  const cleanedRel = rel.replace(/^\.\//, "");
  const escapesPackageDir =
    cleanedRel.startsWith("/") || cleanedRel.split("/").some((seg) => seg === "..");
  const abs = escapesPackageDir ? null : safeJoinInside(extractDir, rel);
  if (!abs) {
    throw new Error(
      `[package-store] ${packageName}: cinatra.serverEntry "${serverEntry}" resolves to "${rel}" — ` +
        `escapes the package dir. ${builtShapeHint}`,
    );
  }
  const cls = classifyServerEntryArtifact(rel);
  if (cls === "source") {
    throw new Error(
      `[package-store] ${packageName}: cinatra.serverEntry "${serverEntry}" resolves to "${rel}" — a ` +
        `TypeScript source entry. ${builtShapeHint}`,
    );
  }
  if (cls !== "importable") {
    throw new Error(
      `[package-store] ${packageName}: cinatra.serverEntry "${serverEntry}" resolves to "${rel}" — ` +
        `has no importable extension (.mjs/.cjs/.js). ${builtShapeHint}`,
    );
  }
  let entryStat: Awaited<ReturnType<typeof stat>> | null = null;
  try {
    entryStat = await stat(abs);
  } catch {
    entryStat = null;
  }
  if (!entryStat || !entryStat.isFile()) {
    throw new Error(
      `[package-store] ${packageName}: cinatra.serverEntry "${serverEntry}" resolves to "${rel}" — ` +
        `does not exist in the tarball${entryStat ? " as a regular file" : ""}. ${builtShapeHint}`,
    );
  }
}

/**
 * Resolve a relative specifier `rel` against `fromAbs` (a file), restricted to
 * `rootDir`. Returns the absolute path of the FIRST candidate that exists,
 * trying the literal path then each traceable extension then an `index.*`
 * inside a directory — the standard TS/ESM resolution order for a SOURCE tree.
 * Returns null for an unsafe (escaping) path or when nothing resolves.
 */
async function resolveRelativeImport(rootDir: string, fromAbs: string, rel: string): Promise<string | null> {
  const baseRel = path.relative(rootDir, path.dirname(fromAbs));
  const joined = safeJoinInside(rootDir, path.join(baseRel || ".", rel));
  if (!joined) return null;
  const candidates: string[] = [joined];
  for (const ext of TRACEABLE_SOURCE_EXTENSIONS) candidates.push(joined + ext);
  for (const ext of TRACEABLE_SOURCE_EXTENSIONS) candidates.push(path.join(joined, `index${ext}`));
  for (const c of candidates) {
    try {
      if ((await stat(c)).isFile()) return c;
    } catch {
      // keep trying
    }
  }
  return null;
}

/**
 * Join `rel` onto `rootDir`, refusing any result that escapes `rootDir`
 * (absolute input, `..` traversal). Returns the absolute path, or null when
 * unsafe. Mirrors the loader's `resolveServerEntryPath` safety check.
 */
function safeJoinInside(rootDir: string, rel: string): string | null {
  const cleaned = rel.replace(/^\.\//, "");
  if (cleaned.startsWith("/") || path.isAbsolute(cleaned)) return null;
  const abs = path.resolve(rootDir, cleaned);
  const rootResolved = path.resolve(rootDir);
  if (abs !== rootResolved && !abs.startsWith(rootResolved + path.sep)) return null;
  return abs;
}

/**
 * Trace the static import graph from the package's `serverEntry` over the
 * extension's OWN source files inside `extractDir`, and fail-closed if ANY
 * reachable file carries a host-peer VALUE import.
 *
 * The trace follows only RUNTIME VALUE edges — `import type`/`export type` and
 * all-inline-`type` brace clauses are erased at compile and have NO runtime
 * graph presence, so following them would falsely pull in files reachable only
 * type-only. It resolves two kinds of value edge inside the
 * package: a RELATIVE specifier (`./x`, `../y`), and a SELF-package subpath
 * (`@scope/ext/internal` where the base equals `pkgJson.name`) resolved through
 * the `exports` map — a Node self-reference, not a third-party dep. It never
 * enters `node_modules/` and never follows a TRUE third-party
 * bare specifier — bundled runtime deps are legitimate and out of scope; the
 * rule is solely about HOST-internal peers, which are never bundled.
 *
 * Exported for direct testing of the fail-loud read-error path.
 */
export async function assertNoHostPeerValueImports(
  extractDir: string,
  pkgJson: Record<string, unknown>,
  packageName: string,
): Promise<void> {
  const entryAbs = resolveServerEntryFile(extractDir, pkgJson);
  if (!entryAbs) return; // no serverEntry (or unsafe) → nothing to scan here
  try {
    if (!(await stat(entryAbs)).isFile()) return;
  } catch {
    return; // serverEntry points at a missing file — the loader handles that
  }

  const selfName = typeof pkgJson.name === "string" ? pkgJson.name : null;
  const exportsMap = pkgJson.exports;

  const visited = new Set<string>();
  const queue: string[] = [entryAbs];
  while (queue.length > 0) {
    const fileAbs = queue.shift() as string;
    if (visited.has(fileAbs)) continue;
    visited.add(fileAbs);

    // A file that resolved INTO the graph but cannot be read is a HARD failure:
    // silently skipping it would defer a possibly-hazardous
    // import to a later, opaquer loader failure. (The serverEntry-missing and
    // no-serverEntry cases are handled above and stay silent skips.)
    let source: string;
    try {
      source = await readFile(fileAbs, "utf8");
    } catch (error) {
      const relFile = path.relative(extractDir, fileAbs);
      throw new Error(
        `[package-store] ${packageName}: a file that resolved INTO the serverEntry import graph ` +
          `cannot be read (${relFile}): ${error instanceof Error ? error.message : String(error)}. ` +
          `Failing closed — the host-peer value-import gate cannot certify an unreadable graph file.`,
      );
    }

    // Pass the real on-disk path so the parser derives the correct ScriptKind
    // (a `.tsx`/`.jsx` graph file's JSX-embedded value import is otherwise
    // missed — a fail-open gap).
    const hits = scanHostPeerValueImports(source, HOST_PROVIDED_PACKAGES, fileAbs);
    if (hits.length > 0) {
      const relFile = path.relative(extractDir, fileAbs);
      const hit = hits[0];
      const bindings = hit.bindings.length > 0 ? ` (${hit.bindings.join(", ")})` : "";
      throw new Error(
        `[package-store] ${packageName}: serverEntry graph imports host-internal SDK peer ` +
          `${hit.peer} at VALUE position${bindings} in ${relFile} (line ${hit.line}). ` +
          `Host-internal SDK peers are NEVER bundled — the prod file:// loader cannot resolve a bare ` +
          `host-peer specifier. Use \`import type\` (erased at compile) or take the value via the ` +
          `injected \`ctx\`.`,
      );
    }

    // Enqueue every VALUE edge into the extension's own files: relative
    // specifiers + self-package subpaths (`@scope/ext/internal`). Type-only
    // edges are NOT followed (no runtime graph presence). Third-party bare
    // specifiers + node_modules are out of scope (never followed). Thread the
    // real path so the parser uses the correct ScriptKind for `.tsx`/`.jsx`.
    for (const imp of parseModuleImports(source, fileAbs)) {
      if (!imp.isValueEdge) continue;
      const spec = imp.specifier;
      let next: string | null = null;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        next = await resolveRelativeImport(extractDir, fileAbs, spec);
      } else if (selfName) {
        next = await resolveSelfPackageImport(extractDir, exportsMap, selfName, spec);
      }
      if (next && !visited.has(next)) queue.push(next);
    }
  }
}

/**
 * Step 4.8 (cinatra#181) — residual-coverage check for CLOSURE packages: walk
 * the SAME value-edge graph as the host-peer gate (relative + self-package
 * specifiers; type-only edges erased; node_modules never entered) and collect
 * every BARE specifier. Each bare specifier's base package must be a node
 * BUILTIN, a BUNDLED top-level node_modules package, or a plan ROOT
 * dependency — else the import would only fail at activation
 * (ERR_MODULE_NOT_FOUND under the prod file:// loader), so refuse loudly at
 * materialize time. Host peers are NOT exempted here: a host-peer VALUE
 * import was already refused by step 4.5, and a host-peer TYPE import never
 * reaches this walk (type edges are erased).
 *
 * Mirrors the closure-mode builder's relaxed residual-import check (builtins
 * ∪ declared deps) — the install-time set is builtins ∪ bundled ∪ plan roots,
 * the exact set Node can actually resolve in the materialized store dir.
 */
async function assertServerEntryBareSpecifierCoverage(
  extractDir: string,
  pkgJson: Record<string, unknown>,
  packageName: string,
  allowed: { present: ReadonlySet<string>; planRoots: ReadonlySet<string> },
): Promise<void> {
  const entryAbs = resolveServerEntryFile(extractDir, pkgJson);
  if (!entryAbs) return; // no serverEntry → nothing to cover (plan-only package)
  try {
    if (!(await stat(entryAbs)).isFile()) return;
  } catch {
    return; // missing serverEntry file is the built-artifact gate's refusal (4.6, already ran)
  }

  const selfName = typeof pkgJson.name === "string" ? pkgJson.name : null;
  const exportsMap = pkgJson.exports;

  const visited = new Set<string>();
  const queue: string[] = [entryAbs];
  while (queue.length > 0) {
    const fileAbs = queue.shift() as string;
    if (visited.has(fileAbs)) continue;
    visited.add(fileAbs);

    let source: string;
    try {
      source = await readFile(fileAbs, "utf8");
    } catch (error) {
      const relFile = path.relative(extractDir, fileAbs);
      throw new Error(
        `[package-store] ${packageName}: a file in the serverEntry import graph cannot be read ` +
          `(${relFile}): ${error instanceof Error ? error.message : String(error)}. Failing closed — ` +
          `the residual-coverage check cannot certify an unreadable graph file.`,
      );
    }

    for (const imp of parseModuleImports(source, fileAbs)) {
      if (!imp.isValueEdge) continue;
      const spec = imp.specifier;
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const next = await resolveRelativeImport(extractDir, fileAbs, spec);
        if (next && !visited.has(next)) queue.push(next);
        continue;
      }
      if (selfName) {
        const next = await resolveSelfPackageImport(extractDir, exportsMap, selfName, spec);
        if (next) {
          if (!visited.has(next)) queue.push(next);
          continue;
        }
      }
      const base = basePackageOfSpecifier(spec);
      if (base === null) continue; // absolute/odd specifier — not a bare package import
      if (base === selfName) {
        // FAIL CLOSED: a SELF-package bare import
        // that `resolveSelfPackageImport` could not map to a real in-package
        // file would only surface at activation (ERR_PACKAGE_PATH_NOT_EXPORTED
        // / ERR_MODULE_NOT_FOUND under the prod file:// loader) — refuse at
        // materialize like every other uncovered bare specifier.
        const relFile = path.relative(extractDir, fileAbs);
        throw new Error(
          `[package-store] ${packageName}: serverEntry graph imports the SELF subpath "${spec}" ` +
            `(${relFile}, line ${imp.line}) which does not resolve through the package's exports map ` +
            `to an existing in-package file — it would fail at activation; refusing at materialize.`,
        );
      }
      if (isBuiltin(spec) || isBuiltin(base)) continue;
      if (allowed.present.has(base) || allowed.planRoots.has(base)) continue;
      const relFile = path.relative(extractDir, fileAbs);
      throw new Error(
        `[package-store] ${packageName}: serverEntry graph imports "${spec}" (${relFile}, line ${imp.line}) ` +
          `— not a node builtin, not bundled in node_modules, and not a root of the signed ` +
          `materialization plan. The prod file:// loader could never resolve it (it would fail at ` +
          `activation as ERR_MODULE_NOT_FOUND); refusing at materialize. Bundle the dependency or add ` +
          `it to the package's declared dependencies so the publish-time plan covers it.`,
      );
    }
  }
}

/**
 * Resolve a bare specifier that is a SELF-reference to the extension's own
 * package name (`@scope/ext` or `@scope/ext/subpath`) to an absolute file inside
 * `extractDir`, via the `exports` map (Node self-resolves the package's own name
 * without a node_modules entry). Returns null when the base package is NOT the
 * self name, the subpath is not declared in `exports`, the target is unsafe
 * (`..`/absolute), or it does not resolve to a regular file. A TRUE third-party
 * specifier (`other-pkg/x`) returns null here and is correctly skipped.
 */
async function resolveSelfPackageImport(
  extractDir: string,
  exportsMap: unknown,
  selfName: string,
  spec: string,
): Promise<string | null> {
  // base package of `spec` (subpath-collapsed) must equal the self name.
  const base = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
  if (base !== selfName) return null;
  const subpath = spec === selfName ? "." : `.${spec.slice(selfName.length)}`;
  const rel = resolveExportsSubpath(exportsMap, subpath);
  if (!rel) return null;
  const abs = safeJoinInside(extractDir, rel);
  if (!abs) return null;
  // resolve to a concrete source file (literal, then by extension / index).
  const candidates = [abs, ...TRACEABLE_SOURCE_EXTENSIONS.map((e) => abs + e)];
  for (const c of candidates) {
    try {
      if ((await stat(c)).isFile()) return c;
    } catch {
      // keep trying
    }
  }
  return null;
}

// The recursive tree-verify + EXDEV-safe atomic replace-dir swap now live in the
// consolidated `@/lib/fs-safety` module (cinatra#798); `atomicReplaceDir` is
// imported at the top of this file.

// ---------------------------------------------------------------------------
// SUPPLIED PACKAGES (cinatra#3204 D1/D2)
// ---------------------------------------------------------------------------

/**
 * Materialize a SUPPLIED snapshot — bytes the operator handed us rather than
 * bytes a registry served — into the same content-addressed store.
 *
 * It is `materializePackageToStore` with the fetch replaced, and nothing else.
 * That is the point: the extraction, the `package/` prefix strip, the
 * no-scripts rule, the symlink refusal, the kind-segregated placement, the
 * sidecar and the content hash are one implementation, so a supplied package
 * cannot end up in the store on weaker terms than a published one.
 *
 * The SRI is computed over the supplied bytes here and re-verified inside the
 * materializer before anything is written — the same "verify before write"
 * ordering the registry road relies on. It attests the transfer, not the author.
 */
export async function materializeSuppliedPackageToStore(input: {
  packageName: string;
  version: string;
  tarball: Uint8Array;
  storeRoot?: string;
  expectedKind?: ExtensionStoreKind;
}): Promise<MaterializedPackage> {
  const bytes = input.tarball;
  const expectedIntegrity = sriForBytes(bytes, "sha512");
  return materializePackageToStore(
    {
      packageName: input.packageName,
      version: input.version,
      expectedIntegrity,
      // No registry served this. The store sidecar records the honest origin
      // marker instead of a URL nobody fetched from.
      registryUrl: SUPPLIED_PACKAGE_STORE_ORIGIN,
      ...(input.storeRoot ? { storeRoot: input.storeRoot } : {}),
      ...(input.expectedKind ? { expectedKind: input.expectedKind } : {}),
      plan: null,
      expectedClosureHash: null,
    },
    // The fetch is the ONLY substitution: it hands back the bytes we were given
    // instead of downloading any. The Buffer wrapper is a VIEW over the same
    // bytes (no copy) — the fetch contract is typed in Buffer terms because
    // every other producer is pacote.
    { fetchTarball: async () => ({ bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), integrity: expectedIntegrity }) },
  );
}

/** The sidecar `registryUrl` a supplied package records. Never a real URL. */
export const SUPPLIED_PACKAGE_STORE_ORIGIN = "supplied:operator";

/**
 * Recompute the SUPPLIED content digest over a MATERIALIZED store dir — the
 * verification half of the supplied road.
 *
 * It walks the dir with the same entry collector the content hash uses (so a
 * symlink is a refusal here too), excludes the store's own sidecar, and folds
 * the result through the shared canonical-tree encoding. Recomputing over what
 * LANDED, rather than over the tarball framing, is what lets the pipeline say
 * "the bytes previewed are the bytes installed" instead of "the archive I was
 * handed described itself consistently".
 */
export async function computeSuppliedContentDigestForStoreDir(storeDir: string): Promise<string> {
  const { computeContentDigest } = await import("@cinatra-ai/extension-types");
  const entries = await collectFileEntries(storeDir, [STORE_SIDECAR_FILENAME]);
  return computeContentDigest(entries.map((e) => ({ path: e.relPath, bytes: e.bytes })));
}

// ---------------------------------------------------------------------------
// THE SUPPLIED SNAPSHOT (cinatra#3204 D1)
//
// A supplied canonical row NAMES the immutable snapshot its bytes came from —
// `local.path`, or the staged snapshot a `git` row was fetched into. This
// module is the ONE reader of that name, so there is exactly one answer to
// "where are a supplied install's bytes?".
//
// It is deliberately narrow:
//
//   - the snapshot is a FILE, read whole. Nothing here walks a directory,
//     follows a link or reconstructs an archive — the supplied road's integrity
//     argument rests on the bytes being the same object that was previewed, and
//     re-deriving them would break exactly that;
//   - the path is CONTAINED under the host's supplied-snapshot root, checked by
//     realpath. A canonical row's `path` is data, and data that names a file
//     path must never be able to name one outside the area the host owns;
//   - a missing or unreadable snapshot THROWS with a reason. The caller turns
//     that into a named, non-finalizing outcome; it never becomes a quiet
//     success.
// ---------------------------------------------------------------------------
/** The container default, used when the deployment configures no root at all. */
export const DEFAULT_SUPPLIED_SNAPSHOT_ROOT = "/data/extension-uploads";

/**
 * The root every supplied snapshot must live under. Configurable because the
 * upload road stages into the host's data volume, which differs per deployment;
 * the default sits beside the extension data root the store already uses.
 *
 * That last sentence is the whole precedence, and it is now true of the code as
 * well as of the comment (cinatra#3204 leg 3): a deployment that moved its
 * extension data root off the container default moved its whole extension
 * volume, and staging supplied bytes at a fixed "/data/extension-uploads" would
 * put them on a different filesystem than every other extension byte the host
 * owns - the split that makes a supplied install fail with a raw EACCES on any
 * host whose data root is elsewhere. So:
 *
 *   CINATRA_SUPPLIED_SNAPSHOT_ROOT  - an explicit root, always wins;
 *   CINATRA_EXTENSION_DATA_ROOT     - the deploy-owned extension volume: the
 *                                     snapshots sit BESIDE it, as the sibling
 *                                     "extension-uploads" directory;
 *   otherwise                       - the container default, unchanged.
 *
 * Env-only and synchronous on purpose: this resolves on the write path of every
 * supplied install, and the data root's DB-metadata tier is an admin
 * convenience the deploy env var already overrides (@/lib/extension-data-root)
 * - reading the database here would make a path resolution depend on schema
 * readiness.
 */
export function resolveSuppliedSnapshotRoot(): string {
  const configured = process.env.CINATRA_SUPPLIED_SNAPSHOT_ROOT;
  if (configured && configured.trim().length > 0) return path.resolve(configured.trim());
  const dataRoot = process.env.CINATRA_EXTENSION_DATA_ROOT;
  if (dataRoot && dataRoot.trim().length > 0) {
    const resolved = path.resolve(dataRoot.trim());
    return path.join(path.dirname(resolved), "extension-uploads");
  }
  return path.resolve(DEFAULT_SUPPLIED_SNAPSHOT_ROOT);
}

/** The snapshot location a supplied source names. */
type SuppliedSnapshotSource =
  | { type: "local"; path: string }
  | { type: "git"; path?: string; repo: string; resolvedSha: string };

/**
 * Read a supplied row's immutable snapshot.
 *
 * A `git` row's `path` is optional in the canonical shape, so a git row
 * that names no staged snapshot is refused BY NAME rather than guessed at: this
 * leg delivers the pipeline entry and the provenance, and the repository intake
 * that stages such a snapshot is the next leg. Refusing loudly is the honest
 * behaviour until it exists.
 */
export async function readSuppliedSnapshot(source: SuppliedSnapshotSource): Promise<Uint8Array> {
  const named = source.type === "local" ? source.path : source.path;
  if (!named || named.length === 0) {
    throw new Error(
      source.type === "git"
        ? `the git source for ${source.repo}@${source.resolvedSha} names no staged snapshot — repository intake stages one; nothing to install from`
        : "the local source names no snapshot path — nothing to install from",
    );
  }

  const root = resolveSuppliedSnapshotRoot();
  const candidate = path.resolve(root, named);
  // Containment is checked on the REALPATH of both ends, so a symlinked snapshot
  // (or a symlinked root) cannot point the read outside the area the host owns.
  // A path that does not resolve at all is a missing snapshot, and it is named
  // as one rather than reported as a containment failure.
  let realCandidate: string;
  let realRoot: string;
  try {
    realRoot = await realpath(root);
    realCandidate = await realpath(candidate);
  } catch {
    throw new Error(`the supplied snapshot "${named}" is missing or unreadable`);
  }
  if (!isContainedRealpath(realCandidate, realRoot)) {
    throw new Error(
      `the supplied snapshot path "${named}" resolves outside the supplied-snapshot root — refusing to read it`,
    );
  }
  return new Uint8Array(await readFile(realCandidate));
}

/** A snapshot file name is a 64-character lowercase hex digest plus `.tgz`. */
const SUPPLIED_SNAPSHOT_NAME = /^[0-9a-f]{64}\.tgz$/;

/**
 * Stage a supplied package's immutable snapshot so a later install can re-read it.
 *
 * `readSuppliedSnapshot` refuses a row that names no staged snapshot, so a road
 * that installs from supplied bytes must leave those bytes behind or the row it
 * writes is unusable the next time the runtime activates it. The file NAME is
 * derived from the content digest alone — never from a repository-supplied path
 * — so nothing an untrusted source controls reaches the filesystem, and the same
 * bytes always stage to the same file (the write is idempotent by construction).
 *
 * Returns the ROOT-RELATIVE name to record as the provenance `path`.
 */
export async function writeSuppliedSnapshot(contentDigest: string, tarball: Uint8Array): Promise<string> {
  const name = `${contentDigest}.tgz`;
  if (!SUPPLIED_SNAPSHOT_NAME.test(name)) {
    throw new Error(
      `the content digest "${contentDigest}" is not a 64-character hex digest — refusing to stage a snapshot under a name derived from it`,
    );
  }
  const root = resolveSuppliedSnapshotRoot();
  await mkdir(root, { recursive: true });
  const target = path.join(root, name);
  // Written through a temporary file in the SAME directory and promoted through
  // the app layer's sanctioned EXDEV-safe move, so a concurrent reader never sees
  // a half-written snapshot under the final name and no unsanctioned move lands
  // on the extension store surface (cinatra#874). Staging and target are always
  // siblings under the one snapshot root, so the promote is intra-filesystem and
  // the primitive's cross-filesystem copy fallback is unreachable from here.
  const staging = path.join(root, `.${name}.${randomUUID()}.partial`);
  await writeFile(staging, tarball);
  try {
    await atomicReplaceDir(staging, target);
  } catch (err) {
    await rm(staging, { force: true });
    throw err;
  }
  return name;
}
