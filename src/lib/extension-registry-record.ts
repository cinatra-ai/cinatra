import "server-only";
import type { InstallPipelineDeps, InstallPipelineInput } from "@/lib/extension-install-pipeline-types";
import { computeClosureHash, parseMaterializationPlan, type MaterializationPlan } from "@/lib/extension-materialization-plan-core";
import { resolveSignatureVerdict } from "@/lib/extension-signature";

/** The checks before any fetch; an update runs them before its early download too. */
export function verifyRegistryRecord(
  input: Pick<InstallPipelineInput, "packageName" | "version">,
  record: Awaited<ReturnType<InstallPipelineDeps["resolveIntegrity"]>>,
) {
  const { integrity, signature, resolvedVersion: resolvedFromRegistry, materializationPlan } = record;
  // The signature payload + provenance MUST bind the RESOLVED concrete version, not
  // the caller's input (which may be a dist-tag). Fall back to the input only when
  // the resolver doesn't surface one (legacy/test deps).
  const resolvedVersion = resolvedFromRegistry ?? input.version;

  // cinatra#181 — SIGNED MATERIALIZATION PLAN (library dependency closure).
  // Parse the raw packument transport FAIL-CLOSED (any malformed plan throws —
  // normalizing to "no plan" would silently downgrade the package to v1
  // semantics), bind the plan's self-declared identity to the RESOLVED
  // (name, version), and recompute the closureHash the v2 signature must bind.
  let plan: MaterializationPlan | null = null;
  let closureHash: string | null = null;
  if (materializationPlan !== null && materializationPlan !== undefined) {
    plan = parseMaterializationPlan(materializationPlan);
    if (plan.package.name !== input.packageName || plan.package.version !== resolvedVersion) {
      throw new Error(
        `[install-pipeline] ${input.packageName}@${resolvedVersion}: the served materialization plan ` +
          `identifies as ${plan.package.name}@${plan.package.version} — a plan must bind the exact ` +
          `resolved package; refusing`,
      );
    }
    closureHash = computeClosureHash(plan);
  }

  // SIGNATURE VERDICT — computed BEFORE materialize (PR-4 review HIGH 1): a
  // plan-bearing package whose v2 signature does not verify against the
  // host-recomputed closureHash is REFUSED before ANY fetch/write — the plan
  // must never EXECUTE (per-node fetches + store writes) on unverified trust.
  // The downgrade matrix makes the verdict hard boolean whenever a plan is
  // present (v1/absent/no-key/invalid all === false), and a closure package
  // could never activate anyway — installing it would only burn bytes and
  // leave an inert store dir. Closure-LESS packages keep today's semantics
  // byte-for-byte (the same verdict value feeds classifyExtensionTrust below;
  // untrusted closure-less installs still finalize with a pending grant).
  const signatureVerified = resolveSignatureVerdict({
    packageName: input.packageName,
    version: resolvedVersion,
    integrity,
    signature,
    closureHash,
  });
  if (plan && signatureVerified !== true) {
    throw new Error(
      `[install-pipeline] ${input.packageName}@${resolvedVersion}: carries a materialization plan but no ` +
        `VERIFIED v2 signature binding its closureHash (v1/absent/unknown-prefix signatures and missing ` +
        `trusted keys are hard refusals — cinatra#181 downgrade refusal). Refusing BEFORE any fetch or ` +
        `write: the signed plan must verify before it may execute.`,
    );
  }

  return { resolvedVersion, plan, closureHash, signatureVerified };
}
