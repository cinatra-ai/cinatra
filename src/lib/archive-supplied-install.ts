// ---------------------------------------------------------------------------
// archive-supplied-install.ts — THE FILE ROAD'S DRIVER (cinatra#3204 leg 3,
// criteria 1-5, 18-20).
//
// The repository road already has one (src/lib/repository-supplied-install.ts,
// leg 2). This is its twin for a package the operator hands over as a FILE, and
// it is deliberately the same three-part composition. Its one added check is the
// license of the delivered files, before packing. The three parts:
//
//   the READER (packages/agents/upload-archive, leg 1) — which reads the ZIP,
//   refuses a traversing/absolute/symlink entry and an over-cap archive before
//   inflating anything, resolves the DECLARED kind for all four live kinds, and
//   computes the content digest over the delivered tree;
//
//   the PACKER (supplied-package-tarball) — which turns that delivered tree into
//   the npm-layout tarball the store already materializes;
//
//   leg 1's ENTRY (installExtensionFromSuppliedSnapshot) — which runs the SAME
//   gate set a registry install runs, re-verifies the digest over what actually
//   landed, and records honest `local` provenance instead of a registry row.
//
// The server also enforces:
//
//   THE RE-READ. The server never trusts the browser's parse. The action hands
//   over the archive BYTES; the tree, the kind, the identity and the digest are
//   all resolved again HERE. A client that lies about the kind is simply
//   ignored, because its claim is never read.
//
//   THE KIND'S OWN VALIDATOR, BEFORE ANY MUTATION (criterion 4). The resolved
//   kind's registered handler is asked to validate the parsed manifest, and an
//   invalid package is refused before the packer runs, before the store is
//   touched, and therefore before anything durable exists to undo. A kind whose
//   handler declares no validator is reported as such rather than silently
//   treated as validated.
//
// NOTHING HERE EXECUTES PACKAGE CODE: the reader parses JSON, the validator
// compares strings and schemas, and the packer copies bytes.
// ---------------------------------------------------------------------------

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectSpdxLicense, LicenseDetectionRejectedError } from "@cinatra-ai/extensions/license-detection";
import { licenseFilePredicate, readPackageManifest } from "@cinatra-ai/extensions/license-files";
import {
  isSuppliedPackageProvenance,
  suppliedEntryNameRefusal,
  type ResolvedSuppliedPackageTree,
  type SuppliedPackageKind,
  type SuppliedPackageProvenance,
} from "@cinatra-ai/extension-types";
import { readZipEntries, resolveSuppliedArchive } from "@cinatra-ai/agents/upload-archive";
import {
  installExtensionFromSuppliedSnapshot,
  type InstallPipelineResult,
  type SuppliedInstallPipelineDeps,
} from "@/lib/extension-install-pipeline";
import type { ExtensionStoreKind } from "@/lib/extension-package-store-core";
import { writeSuppliedSnapshot } from "@/lib/extension-package-store";
import { buildNpmLayoutTarball } from "@/lib/supplied-package-tarball";

/** What a kind's own handler answers when asked to validate a manifest. */
export type SuppliedKindValidation = { valid: boolean; errors?: string[] };

/**
 * Resolve the validator a KIND declares, or null when it declares none. Injected
 * so the refusal is unit-testable without booting the handler registry.
 */
export type SuppliedKindValidatorResolver = (
  kind: SuppliedPackageKind,
) => Promise<((spec: unknown) => Promise<SuppliedKindValidation>) | null>;

export type SuppliedArchivePreview = ResolvedSuppliedPackageTree & {
  /** Ready to record: honest `local` provenance, never a registry claim. */
  provenance: Extract<SuppliedPackageProvenance, { type: "local" }>;
  /**
   * The single generated wrapper folder this read STRIPPED, when it stripped
   * one ("thing-main"). A repository host names that folder after the
   * repository and the ref the archive was generated for, so it is the one
   * thing a downloaded archive says about WHERE its bytes come from, and the
   * repository road reads it rather than inventing a name. Absent whenever
   * nothing was stripped.
   */
  generatedRootFolder?: string;
};

/**
 * The `path` a `local` row carries BEFORE the snapshot is staged. It is a label,
 * not a filesystem location: the real staged name is derived from the content
 * digest by the store's own writer and replaces this before the row is written.
 */
export const SUPPLIED_ARCHIVE_PENDING_PATH = "supplied-archive";

/** How the SAME reader is asked to read bytes that did not come from a person. */
export type SuppliedArchiveReadOptions = {
  /**
   * Strip the one wrapper folder a GENERATED source archive adds.
   *
   * A repository host names that folder after the repository and the ref
   * ("thing-main/"), never after the package, so the shared tree resolver -
   * which strips a single root folder only when it AGREES with the declared
   * package name - would refuse it. Stripping it here, before the reader runs,
   * is what lets a downloaded archive take the file road unchanged: every
   * refusal, cap and digest that follows is the file road's own.
   */
  unwrapGeneratedRootFolder?: boolean;
};

/**
 * Remove the single top-level folder every entry shares, or return the entries
 * untouched when there is not exactly one. Nothing is trusted about its NAME -
 * only that every entry lives under it, which is what makes the removal lossless.
 *
 * EVERY NAME IS RE-CHECKED AFTER THE STRIP. The reader refused these names with
 * the wrapper still on them, and removing a segment changes what a name means:
 * "root//file" becomes "/file" and "root/C:/file" becomes "C:/file", both of
 * which are absolute paths that the un-stripped names were not. So the same
 * refusal the reader applies is applied again to what the strip produced.
 */
function unwrapGeneratedRootFolder(
  entries: Map<string, Uint8Array>,
): { entries: Map<string, Uint8Array>; root: string | null } {
  const roots = new Set<string>();
  for (const name of entries.keys()) {
    const slash = name.indexOf("/");
    if (slash <= 0) return { entries, root: null }; // something already sits at the root
    roots.add(name.slice(0, slash));
  }
  if (roots.size !== 1) return { entries, root: null };
  const [root] = roots;
  const prefix = `${root}/`;
  const unwrapped = new Map<string, Uint8Array>();
  for (const [name, bytes] of entries) {
    const rel = name.slice(prefix.length);
    if (rel.length === 0) continue;
    const refusal = suppliedEntryNameRefusal(rel);
    if (refusal) {
      throw new Error(
        `[supplied-archive] refusing the downloaded archive: with its generated wrapper folder ` +
          `removed, ${refusal}.`,
      );
    }
    unwrapped.set(rel, bytes);
  }
  // THE NAME IS REPORTED, NEVER ACTED ON HERE. What was stripped is said out
  // loud so a caller that knows what the folder means can read it; nothing on
  // this road trusts it, and a strip that produced nothing reports nothing.
  return unwrapped.size > 0 ? { entries: unwrapped, root } : { entries, root: null };
}

/** Check new deliveries only. Restart installs reuse stored snapshots. */
export async function checkSuppliedPackageLicense(entries: Map<string, Uint8Array>): Promise<void> {
  try {
    await checkLicenseInTempDir(entries);
  } catch (error) {
    if (error instanceof LicenseDetectionRejectedError) throw error;
    // A file system message holds server paths and names from the package.
    throw new Error("The package license could not be checked. Try again.");
  }
}

async function checkLicenseInTempDir(entries: Map<string, Uint8Array>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cinatra-supplied-license-"));
  try {
    const manifest = entries.get("package.json");
    if (manifest) await writeFile(join(/* turbopackIgnore: true */ dir, "package.json"), manifest, { flag: "wx" });
    // A manifest that cannot be read is answered by the detector below.
    const wanted = licenseFilePredicate((await readPackageManifest(dir).catch(() => null))?.license);
    for (const [name, bytes] of entries) {
      // package.json is written above; it is never a license file.
      if (!name.includes("/") && name !== "package.json" && wanted(name)) {
        await writeFile(join(/* turbopackIgnore: true */ dir, name), bytes, { flag: "wx" });
      }
    }
    const result = await detectSpdxLicense(dir);
    if (result.tier === "reject") {
      throw new LicenseDetectionRejectedError(result.reason, result.message);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Read the archive and check its license. No durable writes, no network, no
 * execution. The server runs this check on the supplied bytes for both
 * server-side preview and installation, regardless of any browser preview.
 */
export async function previewSuppliedArchive(
  archive: ArrayBuffer | Uint8Array,
  options?: SuppliedArchiveReadOptions,
): Promise<SuppliedArchivePreview> {
  const buffer =
    archive instanceof Uint8Array
      ? (archive.buffer.slice(
          archive.byteOffset,
          archive.byteOffset + archive.byteLength,
        ) as ArrayBuffer)
      : archive;
  const entries = await readZipEntries(buffer);
  const stripped =
    options?.unwrapGeneratedRootFolder === true ? unwrapGeneratedRootFolder(entries) : null;
  const resolved = await resolveSuppliedArchive(stripped ? stripped.entries : entries);
  await checkSuppliedPackageLicense(resolved.deliveredEntries);
  return {
    ...resolved,
    ...(stripped?.root ? { generatedRootFolder: stripped.root } : {}),
    provenance: {
      type: "local",
      path: SUPPLIED_ARCHIVE_PENDING_PATH,
      contentDigest: resolved.contentDigest,
    },
  };
}

/**
 * The default validator resolver: the kind's OWN registered handler.
 *
 * `typeId` and the declared kind are the same token for the four live kinds
 * (handler-bootstrap registers `agent`, `skill`, `connector` and `artifact` under
 * exactly those ids), so there is no second mapping table to drift.
 */
export const resolveRegisteredKindValidator: SuppliedKindValidatorResolver = async (
  kind,
) => {
  const { extensionRegistry } = await import("@cinatra-ai/extensions");
  const handler = extensionRegistry.tryResolve(kind);
  if (!handler || typeof handler.validate !== "function") return null;
  const validate = handler.validate.bind(handler);
  return async (spec: unknown) => (await validate(spec)) as SuppliedKindValidation;
};

/**
 * Run the resolved kind's own `validate()` over the package's parsed manifest,
 * BEFORE any mutation (criterion 4).
 *
 * Returns the verdict rather than swallowing it, so a caller can report which
 * kinds actually carry a validator instead of implying all four do.
 */
export async function validateSuppliedPackageForKind(input: {
  kind: SuppliedPackageKind;
  packageJson: string;
  resolveValidator?: SuppliedKindValidatorResolver;
}): Promise<{ ran: boolean }> {
  const resolve = input.resolveValidator ?? resolveRegisteredKindValidator;
  const validate = await resolve(input.kind);
  if (!validate) return { ran: false };

  let manifest: unknown;
  try {
    manifest = JSON.parse(input.packageJson);
  } catch {
    throw new Error(
      `[supplied-install] the package.json of this "${input.kind}" package is not valid JSON — ` +
        `refusing before any write.`,
    );
  }
  const verdict = await validate(manifest);
  if (!verdict.valid) {
    const detail = (verdict.errors ?? []).join("; ") || "no reason given";
    throw new Error(
      `[supplied-install] this "${input.kind}" package did not pass the ${input.kind} validator: ` +
        `${detail}. Nothing was written.`,
    );
  }
  return { ran: true };
}

export type SuppliedArchiveInstallInput = {
  /** The archive bytes exactly as supplied. Re-read here; never trusted second-hand. */
  archive: ArrayBuffer | Uint8Array;
  orgId?: string | null;
  actorUserId?: string | null;
  storeRoot?: string;
  installOpId?: string;
  /**
   * The digest the SCREEN previewed, when the caller holds one. Passing it makes
   * a preview-to-install swap a refusal instead of a surprise: the same guard the
   * repository road's pin gives, expressed over the only thing a file road can
   * pin — its bytes.
   */
  expectedContentDigest?: string;
  resolveValidator?: SuppliedKindValidatorResolver;
  /** Injectable staging (production uses the store's own digest-named writer). */
  stageSnapshot?: (contentDigest: string, tarball: Uint8Array) => Promise<string>;
} & SuppliedArchiveReadOptions;

/** Everything a supplied install needs, with nothing installed yet. */
export type PreparedSuppliedSnapshot = {
  package: SuppliedArchivePreview;
  /** The npm-layout tarball the store materializes. */
  tarball: Uint8Array;
  /** Complete provenance, its `path` naming the snapshot that was actually staged. */
  provenance: SuppliedPackageProvenance;
  /** Whether the kind's own validator ran (criterion 4, reported honestly). */
  validatorRan: boolean;
};

/**
 * READ, VALIDATE, PACK and STAGE — everything before the first durable install
 * mutation, in one call, so both the pipeline-direct driver below and the
 * dispatcher-driven road the screen takes share ONE intake.
 *
 * Re-read the archive, check its license and run the kind's validator on the
 * parsed manifest before packing or staging. A refusal leaves no snapshot.
 */
export async function prepareSuppliedArchiveSnapshot(
  input: SuppliedArchiveInstallInput,
): Promise<PreparedSuppliedSnapshot> {
  const supplied = await previewSuppliedArchive(input.archive, {
    ...(input.unwrapGeneratedRootFolder === true ? { unwrapGeneratedRootFolder: true } : {}),
  });

  if (
    input.expectedContentDigest !== undefined &&
    input.expectedContentDigest !== supplied.contentDigest
  ) {
    throw new Error(
      `[supplied-install] ${supplied.packageName}: the previewed content digest ` +
        `${input.expectedContentDigest} is not the digest of the bytes that arrived ` +
        `(${supplied.contentDigest}) — refusing before any write.`,
    );
  }

  // CRITERION 4 — the kind's own validator, before the packer, before the store.
  const validation = await validateSuppliedPackageForKind({
    kind: supplied.kind,
    packageJson: supplied.packageJson,
    ...(input.resolveValidator ? { resolveValidator: input.resolveValidator } : {}),
  });

  const tarball = buildNpmLayoutTarball(supplied.deliveredEntries);

  // Stage the immutable snapshot, then record WHERE it went. A `local` row whose
  // provenance names no staged snapshot is refused by `readSuppliedSnapshot` the
  // next time the runtime activates it, so installing without staging would write
  // a row that works once and never again.
  const stage = input.stageSnapshot ?? writeSuppliedSnapshot;
  const snapshotPath = await stage(supplied.contentDigest, tarball);

  const provenance: SuppliedPackageProvenance = {
    ...supplied.provenance,
    path: snapshotPath,
  };
  if (!isSuppliedPackageProvenance(provenance)) {
    throw new Error(
      `[supplied-install] ${supplied.packageName}: the staged snapshot did not produce complete ` +
        `local provenance — refusing before any write.`,
    );
  }

  return {
    package: { ...supplied, provenance: { ...supplied.provenance, path: snapshotPath } },
    tarball,
    provenance,
    validatorRan: validation.ran,
  };
}

export type SuppliedArchiveInstallResult = {
  result: InstallPipelineResult;
  /** What was actually read from the supplied bytes — the row's own account. */
  package: SuppliedArchivePreview;
  /** Whether the kind's own validator ran (criterion 4, reported honestly). */
  validatorRan: boolean;
};

/**
 * Install a supplied ARCHIVE as a package of WHATEVER KIND it declares, straight
 * through leg 1's pipeline entry.
 *
 * The kind is not a parameter: it comes from the archive's own manifest through
 * the shared resolver, and it is what the store placement and the pipeline's
 * trust decision are both told. This is the twin of the repository road's
 * `installGitHubSuppliedPackage`; the SCREEN takes the dispatcher-driven road
 * (src/lib/supplied-package-install.ts), which runs this same pipeline through
 * the activate hook AND then the kind's native handler in its declared order.
 */
export async function installSuppliedArchivePackage(
  input: SuppliedArchiveInstallInput,
  deps: SuppliedInstallPipelineDeps,
): Promise<SuppliedArchiveInstallResult> {
  const prepared = await prepareSuppliedArchiveSnapshot(input);

  const result = await installExtensionFromSuppliedSnapshot(
    {
      packageName: prepared.package.packageName,
      version: prepared.package.version,
      orgId: input.orgId ?? null,
      ...(input.actorUserId === undefined ? {} : { actorUserId: input.actorUserId }),
      ...(input.storeRoot ? { storeRoot: input.storeRoot } : {}),
      ...(input.installOpId ? { installOpId: input.installOpId } : {}),
      expectedKind: prepared.package.kind as ExtensionStoreKind,
      supplied: { tarball: prepared.tarball, provenance: prepared.provenance },
    },
    deps,
  );

  return {
    result,
    package: prepared.package,
    validatorRan: prepared.validatorRan,
  };
}
