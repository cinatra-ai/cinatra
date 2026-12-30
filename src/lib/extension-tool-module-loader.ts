import "server-only";

// LOADING THE CALLING PACK'S OWN DECLARED MODULE (cinatra#3249, epic #3023).
//
// The generic dispatch tool runs a module the CALLING package declares in its
// own manifest. This module is the road to that file, and it is the SAME road a
// bundled `serverEntry` is reached by today, generalised from one well-known
// entry to a caller-declared one:
//
//   - the package root is the MATERIALIZED package at the PINNED version, and
//     it is the one the TRUSTED install anchor names: the canonical row (read
//     outside the writable store) binds the kind and the digest, exactly as the
//     boot loader binds them, and the package.json actually lying there must
//     still carry that exact name and version. A floating "whatever is on disk
//     for this package" read would let a reinstall — or a retained digest
//     activation refuses — move a running flow's code;
//   - the declared path is package-relative and carries no traversal (the
//     declaration gate in `@cinatra-ai/sdk-extensions/manifest` states the rule;
//     it is applied AGAIN here, so the two gates cannot disagree);
//   - the resolved file is REALPATH-BOUND to the package dir, the same defence
//     `runtime-package-loader`'s serverEntry import is held to: a link inside
//     the tree that resolves outside it is refused before anything is imported.
//
// A SECOND ROAD, and only where the first cannot exist (cinatra#3602): where
// the writable store holds NO record for the package at all, a development
// installation reads the package's own SOURCE DIRECTORY off the generated
// static manifest, bound on both sides to the pinned version. Wherever a store
// record exists the store stays the only road, and both path gates above apply
// to the source directory exactly as they do to a store directory.
//
// A THIRD ROAD, again only where the store holds no record: the image's seed
// copy of a bundled pack in the agent runtime mount (`seedCopyPackageRoot`).
//
// AN EXACT INSTALL (cinatra#4154): a load bound to an install id takes THAT
// row's anchor only, never another install of the same name and version, holds
// the same bindings, never takes the source-directory road or the seed-copy
// road (neither is bound to an install id), and reads the anchor again just
// before the import. A load without a binding is unchanged.
//
// A PROVEN DEVELOPMENT SOURCE: a development installation has no install to
// bind, so a caller that proved a source tree hands over what it proved — the
// root at its real path and its own re-check. The load reads only that root,
// refuses when the name-and-version road now answers another real root, and
// runs the re-check just before the import. It never takes a fresh root of its
// own in place of the proven one.
//
// Nothing here names a package, a table, a type or a state.

import path from "node:path";
import { readFile, realpath } from "node:fs/promises";

import { declaredToolModulePathIssue } from "@cinatra-ai/sdk-extensions/manifest";

import { isContainedRealpath } from "@/lib/fs-safety";

/** A stated refusal on the load road: the calling node fails visibly on it. */
export class ExtensionToolModuleRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExtensionToolModuleRefusal";
  }
}

/**
 * A package root whose REAL path the resolver has already checked: the loader
 * binds the module to exactly this path and never resolves the root again.
 */
export type CheckedRealPackageRoot = { realRoot: string };

/** Resolve the package root a (name, version) is materialized at, or null. */
export type PinnedPackageRootResolver = (input: {
  packageName: string;
  packageVersion: string;
  /** The run's own organisation — the scope the trusted install row is read in. */
  orgId: string | null;
  /**
   * The exact install row (cinatra#4154): only its anchor counts, and neither
   * the source-directory road nor the seed-copy road.
   */
  installId?: string;
  /** With `installId`: the anchor digest the caller bound; another digest answers null. */
  installDigest?: string | null;
}) => Promise<string | CheckedRealPackageRoot | null>;

/** The anchor of one install row as the run's organisation reads it, or null. */
export type InstallAnchorReader = (input: {
  packageName: string;
  orgId: string | null;
  installId: string;
}) => Promise<{ version: string | null; digest: string | null } | null>;

/** The exact installation a load is bound to (cinatra#4154). */
export type ExactInstallBinding = {
  installId: string;
  /** The anchor digest the binding validated; null for a digest-unbound legacy anchor. */
  digest: string | null;
  /** The binding's own re-check just before the import; anything but `true` refuses. */
  stillBound?: () => Promise<boolean>;
};

/**
 * A source tree a caller proved on a development installation, which has no
 * install row to bind: the load reads exactly this root and nothing else.
 */
export type DevelopmentSourceBinding = {
  /** The origin road that proved it. */
  origin: "development-child";
  packageName: string;
  packageVersion: string;
  /** The proven package root, at its real path (no link on the way to it). */
  realRoot: string;
  /** What the lifecycle check read: the one live install row, or null when the store held none. */
  installRecord: { rowId: string; status: string; version: string | null } | null;
  /** The caller's own re-check just before the import; anything but `true` refuses. */
  stillBound: () => Promise<boolean>;
};

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** A binding of the declared shape, for exactly this name and version. */
function isDevelopmentSourceFor(
  source: unknown,
  input: { packageName: string; packageVersion: string },
): source is DevelopmentSourceBinding {
  if (typeof source !== "object" || source === null) return false;
  const s = source as Record<string, unknown>;
  const record = s.installRecord;
  const recordOk =
    record === null ||
    (typeof record === "object" &&
      isNonEmptyString((record as Record<string, unknown>).rowId) &&
      isNonEmptyString((record as Record<string, unknown>).status));
  return (
    s.origin === "development-child" &&
    s.packageName === input.packageName &&
    s.packageVersion === input.packageVersion &&
    isNonEmptyString(s.realRoot) &&
    path.isAbsolute(s.realRoot) &&
    path.resolve(s.realRoot) === s.realRoot &&
    recordOk &&
    typeof s.stillBound === "function"
  );
}

export type ExtensionToolModuleLoaderDeps = {
  resolvePackageRoot?: PinnedPackageRootResolver;
  /** Dynamically import a resolved absolute path → module namespace. */
  importModule?: (absPath: string) => Promise<unknown>;
  /** Read an install's anchor again just before an install-bound import. */
  readInstallAnchor?: InstallAnchorReader;
};

/** The one anchor carrying this install id, or undefined (a blank id, none, or more than one). */
function onlyAnchorOf<T extends { installId?: string | null }>(anchors: T[], id: string): T | undefined {
  if (id.trim() === "") return undefined;
  const matching = anchors.filter((a) => (a.installId ?? null) === id);
  return matching.length === 1 ? matching[0] : undefined;
}

/**
 * The declared path resolved against the package's own root, or `null` when it
 * is refused. String-level only — the realpath gate below is the second half.
 */
export function resolveDeclaredToolModulePath(
  packageRoot: string,
  modulePath: string,
): string | null {
  if (declaredToolModulePathIssue(modulePath) !== null) return null;
  const root = path.resolve(packageRoot);
  const abs = path.resolve(root, modulePath.trim().slice(2));
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

/** The source road read a package.json it could not read or parse: a refusal. */
const SOURCE_READ_FAILED = Symbol("source-read-failed");

/**
 * The package's own SOURCE DIRECTORY at the pinned version, as the GENERATED
 * static manifest records it — the second road, and it exists because on a
 * development installation nothing ever materializes a package that lives in
 * the source tree, so the store road below can only ever refuse it.
 *
 * IT IS LIMITED TO A DEVELOPMENT INSTALLATION, and the limit is the narrow
 * rule the evidence supports: the record's own field documentation says that
 * directory is repo-relative in development and a package-store path in
 * production, so the field does not mean the same thing in both modes; the
 * manifest's mere presence is no evidence of a development installation, since
 * an image build regenerates that file too; and the directory is not carried
 * into a production runtime image anyway, so the limit costs nothing there and
 * keeps a directory a deployment might later mount at that path from becoming
 * an import road.
 *
 * THE PIN BINDS ON BOTH SIDES, exactly as it does on the store road: the
 * generated record's own version and the package.json actually lying in that
 * directory must both carry the version the run is bound to, and a record
 * carrying no version is a refusal rather than a pass.
 */
const sourceDirPackageRoot = async (
  packageName: string,
  packageVersion: string,
): Promise<string | null | typeof SOURCE_READ_FAILED> => {
  const { isAppDevelopmentMode } = await import("@/lib/runtime-mode");
  if (!isAppDevelopmentMode()) return null;
  const { STATIC_EXTENSION_MANIFEST } = await import("@/lib/generated/extensions.server");
  const manifest: Record<string, { version?: unknown; sourceDir?: unknown } | undefined> =
    STATIC_EXTENSION_MANIFEST;
  const record = manifest[packageName];
  if (!record) return null;
  // EXACT equality and no normalisation: the record's own string IS the
  // version it pins, so a padded one is not the pinned version either.
  const generatedVersion = typeof record.version === "string" ? record.version : "";
  if (generatedVersion.trim() === "" || generatedVersion !== packageVersion) return null;
  const sourceDir = typeof record.sourceDir === "string" ? record.sourceDir.trim() : "";
  if (sourceDir === "") return null;
  // The repo-root-relative convention the host already resolves a package's own
  // files by: the directory is taken against the process's working directory.
  const root = path.resolve(process.cwd(), sourceDir);
  let parsed: { name?: unknown; version?: unknown };
  try {
    parsed = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")) as {
      name?: unknown;
      version?: unknown;
    };
  } catch {
    // A source package.json that cannot be read or parsed is a refusal, as on
    // main: it never falls through to the seed copy below.
    return SOURCE_READ_FAILED;
  }
  if (parsed.name !== packageName || parsed.version !== packageVersion) return null;
  return root;
};

/** The marker the image's seed writes into each seeded package folder. */
const SEED_MARKER_FILENAME = ".cinatra-required-seed.json";
/** The package-name allow-list the agent materializer applies (materialize-agent-package.ts). */
const SEED_PACKAGE_NAME_RE = /^@([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/;

/**
 * The image's SEED COPY of the package in the agent runtime mount
 * (`<dataRoot>/.agent-mount/<scope>/<name>`) — the third road, and only where
 * the store holds no record: a pack the image bundles reaches an instance as
 * this copy and never as a store record.
 *
 * THE INSTALL ROW: of the package's live rows, the candidates are the image's
 * own bundled row (platform-owned, no organisation, `bundled` source) and a
 * row of the run's own organisation; a row of another organisation is never
 * one. Exactly one candidate must exist, at the pinned version.
 *
 * THE COPY: its real path must be exactly its place in the mount (no link on
 * the way out of it); the seed's own marker must name this scope and name;
 * and its package.json must carry the pinned name and version. The marker the
 * seed writes carries no version and no digest, so the version is read from
 * the package.json beside it.
 *
 * CHECKED ONCE: the root is resolved to its real path once, every file is read
 * under that real path, and the loader binds the module to that same path
 * without resolving the root again.
 */
const seedCopyPackageRoot = async (
  dataRoot: string,
  packageName: string,
  packageVersion: string,
  orgId: string | null,
): Promise<CheckedRealPackageRoot | null> => {
  const match = SEED_PACKAGE_NAME_RE.exec(packageName);
  if (!match) return null;
  const [, scope, name] = match;
  const { readInstalledExtensionsByPackageName } = await import("@cinatra-ai/extensions/canonical-store");
  const { isBuiltInRecord } = await import("@cinatra-ai/extensions/static-bundle-anchor");
  const candidates = (await readInstalledExtensionsByPackageName(packageName)).filter(
    (row) =>
      (row.status === "active" || row.status === "locked") &&
      ((row.organizationId == null && row.ownerLevel === "platform" && isBuiltInRecord(row)) ||
        (orgId != null && row.organizationId === orgId)),
  );
  if (candidates.length !== 1 || candidates[0].version !== packageVersion) return null;
  // AGENT_RUNTIME_MOUNT_DIRNAME (@cinatra-ai/agents/agent-runtime-mount).
  const mount = path.join(dataRoot, ".agent-mount");
  try {
    const realRoot = await realpath(path.join(mount, scope, name));
    if (realRoot !== path.join(await realpath(mount), scope, name)) return null;
    const readJson = async (file: string) =>
      JSON.parse(await readFile(path.join(realRoot, file), "utf8")) as Record<string, unknown> | null;
    // The marker's shape is the one build-required-oas-seed.mjs writes.
    const marker = await readJson(SEED_MARKER_FILENAME);
    if (marker?.kind !== "required-oas-seed" || marker.vendor !== scope || marker.slug !== name) return null;
    const parsed = await readJson("package.json");
    if (parsed?.name !== packageName || parsed.version !== packageVersion) return null;
    return { realRoot };
  } catch {
    return null;
  }
};

/**
 * The materialized package at the pinned version, read off the store itself.
 *
 * THE PIN IS CHECKED AGAINST THE PACKAGE ON DISK, not against a record field:
 * discovery builds its records from the manifests it finds, and the version an
 * admission is bound to has to be the version whose code is about to run.
 */
export const resolvePinnedPackageRoot: PinnedPackageRootResolver = async ({
  packageName,
  packageVersion,
  orgId,
  installId,
  installDigest,
}) => {
  const [
    { discoverStoreRecordsV2, realStoreFs },
    { resolveExtensionDataRoot },
    { makeDefaultInstallAnchorsResolver },
  ] = await Promise.all([
    import("@/lib/extension-store-io"),
    import("@/lib/extension-data-root"),
    import("@/lib/extension-install-anchor"),
  ]);
  // THE TRUSTED ANCHOR DECIDES WHICH DIRECTORY RUNS. The canonical install row
  // — read from OUTSIDE the writable store — owns the live digest for this
  // organisation, and the boot loader imports nothing that is not bound to it.
  // Reading only the package.json lying in the store would accept ANY retained
  // digest dir that self-reports the same name and version, including one
  // activation refuses, so this road holds a record to the SAME two bindings
  // the boot loader does before it hands a path to the import seam.
  const resolveAnchors = await makeDefaultInstallAnchorsResolver(orgId);
  const anchors = await resolveAnchors(packageName);
  const anchor =
    installId !== undefined
      ? onlyAnchorOf(anchors, installId)
      : anchors.find((a) => (a.version ?? null) === packageVersion);
  const records = (await discoverStoreRecordsV2(resolveExtensionDataRoot(), realStoreFs)).filter(
    (record) => record.packageName === packageName,
  );
  // A STORE RECORD, WHEREVER THERE IS ONE, REMAINS THE ONLY ROAD: with one or
  // more records for this package the anchor and digest bindings below decide
  // alone and every refusal of theirs stands, so no running flow can ever be
  // moved off a materialized install onto a source tree. ONLY a store holding
  // no record for it at all — what a development installation always reads —
  // reaches the second road.
  if (records.length === 0) {
    // An install-bound load takes neither road below: the source directory and
    // the seed copy each pick their own row, never the bound install id.
    if (installId !== undefined) return null;
    const source = await sourceDirPackageRoot(packageName, packageVersion);
    if (source === SOURCE_READ_FAILED) return null;
    return source ?? seedCopyPackageRoot(resolveExtensionDataRoot(), packageName, packageVersion, orgId);
  }
  if (!anchor) return null;
  if (installId !== undefined) {
    if ((anchor.version ?? null) !== packageVersion) return null;
    if (installDigest !== undefined && (anchor.digest ?? null) !== installDigest) return null;
  }
  // Anchor KIND binding: the canonical row's kind against the store path's kind.
  const kindBound = records.filter((record) =>
    anchor.kind == null ? true : anchor.kind === record.kind,
  );
  // Anchor DIGEST binding: a bound anchor selects exactly its own digest dir;
  // an unbound (legacy) anchor proceeds only while the disk is unambiguous.
  const digestBound = anchor.digest
    ? kindBound.filter((record) => record.declaredDigest === anchor.digest)
    : kindBound;
  if (digestBound.length !== 1) return null;
  const record = digestBound[0];
  let parsed: { name?: unknown; version?: unknown };
  try {
    parsed = JSON.parse(await realStoreFs.readFile(path.join(record.storeDir, "package.json"))) as {
      name?: unknown;
      version?: unknown;
    };
  } catch {
    return null;
  }
  if (parsed.name !== packageName || parsed.version !== packageVersion) return null;
  return record.storeDir;
};

/** The anchor of one install row in the run's organisation, off the same trusted resolver. */
export const readInstallAnchorForOrg: InstallAnchorReader = async ({ packageName, orgId, installId }) => {
  const { makeDefaultInstallAnchorsResolver } = await import("@/lib/extension-install-anchor");
  const anchor = onlyAnchorOf(await (await makeDefaultInstallAnchorsResolver(orgId))(packageName), installId);
  return anchor ? { version: anchor.version ?? null, digest: anchor.digest ?? null } : null;
};

/**
 * Load one declared module from the calling package's own tree at the pinned
 * lock. Every refusal is stated; nothing is imported before both path gates
 * have passed.
 */
export async function loadDeclaredToolModule(
  input: {
    packageName: string;
    packageVersion: string;
    /** The run's own organisation — the scope the trusted install row is read in. */
    orgId: string | null;
    toolName: string;
    modulePath: string;
    /** The exact installation to load from (cinatra#4154); absent = the name-and-version road. */
    install?: ExactInstallBinding;
    /**
     * A proven development source. The key being present at all binds the load to it: a missing or
     * malformed value is refused, never read as the plain name-and-version road.
     */
    developmentSource?: DevelopmentSourceBinding;
  },
  deps: ExtensionToolModuleLoaderDeps = {},
): Promise<unknown> {
  const resolveRoot = deps.resolvePackageRoot ?? resolvePinnedPackageRoot;
  const { install } = input;
  const sourceBound = Object.hasOwn(input, "developmentSource");
  const source = input.developmentSource;
  const sourceChanged = () =>
    new ExtensionToolModuleRefusal(
      `extension_tool: the source proven for \`${input.toolName}\` changed before its module was loaded`,
    );
  if (sourceBound && (install !== undefined || !isDevelopmentSourceFor(source, input))) {
    throw new ExtensionToolModuleRefusal(
      `extension_tool: the source bound for \`${input.toolName}\` is not a usable binding — refusing to load it`,
    );
  }
  const where = { packageName: input.packageName, packageVersion: input.packageVersion, orgId: input.orgId };
  let resolved: string | CheckedRealPackageRoot | null;
  try {
    resolved = await resolveRoot(
      install ? { ...where, installId: install.installId, installDigest: install.digest } : where,
    );
  } catch (e) {
    // On the exact-install and proven-source roads a throw is the stated refusal
    // below, and its text (a store path, an install id) never reaches the caller.
    if (install === undefined && !sourceBound) throw e;
    resolved = null;
  }
  if (resolved === null) {
    throw new ExtensionToolModuleRefusal(
      `extension_tool: the calling extension is not materialized at the pinned version, so the ` +
        `module it declares for \`${input.toolName}\` cannot be loaded`,
    );
  }
  if (sourceBound) {
    // The road's own answer must be the proven root, and the proven path must still be its own real
    // path; the load then reads the proven root only, never the fresh answer.
    const proven = (source as DevelopmentSourceBinding).realRoot;
    const fresh = resolved;
    let ownReal: string;
    let provenReal: string;
    try {
      [ownReal, provenReal] = await Promise.all([
        typeof fresh === "string" ? realpath(fresh) : fresh.realRoot,
        realpath(proven),
      ]);
    } catch {
      throw sourceChanged();
    }
    if (ownReal !== proven || provenReal !== proven) throw sourceChanged();
    resolved = { realRoot: proven };
  }
  // A root the resolver already checked as a REAL path is used as it is and is
  // never resolved again, so a link put in its place after the check cannot
  // move the import: the module must then lie inside that checked path.
  const checkedRealRoot = typeof resolved === "string" ? null : resolved.realRoot;
  const root = checkedRealRoot ?? (resolved as string);
  const abs = resolveDeclaredToolModulePath(root, input.modulePath);
  if (abs === null) {
    throw new ExtensionToolModuleRefusal(
      `extension_tool: the module declared for \`${input.toolName}\` leaves the calling ` +
        `extension's own tree — refusing to load it`,
    );
  }
  let realAbs: string;
  let realRoot: string;
  try {
    [realAbs, realRoot] = await Promise.all([realpath(abs), checkedRealRoot ?? realpath(root)]);
  } catch {
    throw new ExtensionToolModuleRefusal(
      `extension_tool: the module declared for \`${input.toolName}\` does not exist in the ` +
        `materialized package — a declared tool names a BUILT artifact inside the package`,
    );
  }
  if (!isContainedRealpath(realAbs, realRoot)) {
    throw new ExtensionToolModuleRefusal(
      `extension_tool: the module declared for \`${input.toolName}\` resolves outside the calling ` +
        `extension's own tree — refusing to load it`,
    );
  }
  // AN INSTALL-BOUND LOAD READS ITS INSTALL AGAIN NOW, after every gate: a row
  // archived, a digest moved or an edge re-resolved since the binding is refused.
  if (install !== undefined && !(await stillTheBoundInstall(input, install, deps))) {
    throw new ExtensionToolModuleRefusal(
      `extension_tool: the installation bound for \`${input.toolName}\` changed before its module ` +
        `was loaded`,
    );
  }
  // A PROVEN SOURCE IS CHECKED AGAIN NOW, after every gate: an install row archived or replaced, or
  // the root moved, since the proof is refused.
  if (sourceBound && !(await stillTheProvenSource(source as DevelopmentSourceBinding))) {
    throw sourceChanged();
  }
  // THE IMPORT ITSELF GOES THROUGH THE ONE SANCTIONED RUNTIME-STORE SEAM
  // (`runtime-package-loader`), the same seam a bundled serverEntry is reached
  // by: the variable-URL `import()` ratchet allows that file and no other, and
  // this road does not grow its allowlist — it reuses the seam, so the
  // realpath containment is enforced in exactly one place. The seam module is
  // reached by a LITERAL specifier and only once both path gates above have
  // passed.
  const importModule =
    deps.importModule ??
    (async (p: string) => {
      const { importFileFromPackageDirRealpathBound } = await import("@/lib/runtime-package-loader");
      return importFileFromPackageDirRealpathBound(p, realRoot);
    });
  return importModule(realAbs);
}

/** The install's anchor still carries the pin and the bound digest, and its own re-check holds. */
async function stillTheBoundInstall(
  input: { packageName: string; packageVersion: string; orgId: string | null },
  install: ExactInstallBinding,
  deps: ExtensionToolModuleLoaderDeps,
): Promise<boolean> {
  try {
    const { packageName, orgId } = input;
    const anchor = await (deps.readInstallAnchor ?? readInstallAnchorForOrg)({
      packageName,
      orgId,
      installId: install.installId,
    });
    if (!anchor || anchor.version !== input.packageVersion || anchor.digest !== install.digest) return false;
    return install.stillBound === undefined || (await install.stillBound()) === true;
  } catch {
    return false; // a read that throws is a change
  }
}

/** The proven source's own re-check holds; a throw is a change. */
async function stillTheProvenSource(source: DevelopmentSourceBinding): Promise<boolean> {
  try {
    return (await source.stillBound()) === true;
  } catch {
    return false;
  }
}
