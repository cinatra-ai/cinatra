// agent_source_review's two pure checks: the deterministic review and the
// triviality predicate. Moved unchanged out of handlers.ts (cinatra#4264 A1b;
// file-size ratchet: keep the primitive hub under its ceiling). handlers.ts
// imports both and re-exports runDeterministicReview, so every caller keeps
// its import path.
//
// The publish record of a version an administrator's publish tool sent to the
// private destination (cinatra#6400) lives here too, beside the review its
// pre-record checks run: a module of its own would grow the reachable graph of
// every route that reaches handlers.ts (route-graph ratchet).

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  scanOasForLiteralSecrets,
  scanOasForUntrustedUrls,
  scanOasForLlmBridgeWiring,
  scanOasForLlmMetadata,
  scanOasForStartNodeInputsWithoutRequired,
  type ReviewFinding,
} from "../validate-agent-json";

/**
 * Pure deterministic review: aggregates the three scan functions from
 * validate-agent-json.ts and partitions by severity. All v1 scans emit
 * severity: "blocker", so warnings/suggestions are currently empty for
 * the deterministic surface — future scans may emit other severities.
 *
 *
 * author-controlled allow-list that downgraded `untrusted_external_url`
 * blockers to warnings. Author-supplied OAS metadata MUST NOT be able to
 * defang a security finding — that's a publish-gate bypass. A future
 * server-side allow-list (managed in code or config, not in OAS) is the
 * correct path if specific MCPToolBox URLs need to be permitted.
 *
 * IDEMPOTENCE: pure function over a single parsed OAS. Calling twice on
 * byte-identical input yields byte-identical arrays (no Date.now(), no
 * randomUUID, no side effects).
 */
export function runDeterministicReview(parsedOas: Record<string, unknown>): {
  blockers: ReviewFinding[];
  warnings: ReviewFinding[];
  suggestions: ReviewFinding[];
} {
  const findings: ReviewFinding[] = [
    ...scanOasForLiteralSecrets(parsedOas),
    ...scanOasForUntrustedUrls(parsedOas),
    ...scanOasForLlmBridgeWiring(parsedOas),
    // review-gate parity for the LLM
    // metadata scanner. Compile-gate already calls this scanner; without
    // mirroring it here, `agent_source_review` returns clean and the
    // immediately-following `agent_source_compile` rejects on the same OAS.
    ...scanOasForLlmMetadata(parsedOas),
    // Warning-only HITL scanner: NOT
    // wired into `validateOasAgentJson()` (hard gate) because some agents
    // legitimately accept programmatic-only StartNode inputs (orchestrators
    // wire values via sub-flow DataFlowEdges). Surfacing via
    // `agent_source_review` so the chat assistant catches the missing-
    // metadata.cinatra.required pattern that silently dropped the user's
    // `webpage-image-count` URL prompt.
    ...scanOasForStartNodeInputsWithoutRequired(parsedOas),
  ];
  const blockers: ReviewFinding[] = [];
  const warnings: ReviewFinding[] = [];
  const suggestions: ReviewFinding[] = [];
  for (const f of findings) {
    if (f.severity === "blocker") blockers.push(f);
    else if (f.severity === "warning") warnings.push(f);
    else suggestions.push(f);
  }
  return { blockers, warnings, suggestions };
}

/**
 * Triviality predicate. Trivial OAS skips the agent-planner
 * advisory dispatch.
 *
 * Trivial iff ALL of:
 * - zero InputMessageNode entries (no HITL)
 * - zero FlowNode entries (no subflow)
 * - zero A2AAgent entries (no peer agent invocation)
 * - zero MCPToolBox entries with a non-cinatra id/name (no external MCP)
 * - at most ONE executable step (AgentNode-backed-by-Agent OR ApiNode).
 *   OutputMessageNode does NOT count toward this quota — it is structural.
 */
export function isTrivialOas(parsedOas: Record<string, unknown>): boolean {
  const refs = parsedOas["$referenced_components"];
  if (!refs || typeof refs !== "object") {
    // No referenced components — degenerate / minimal. Treat as trivial.
    return true;
  }
  let executableSteps = 0;
  for (const value of Object.values(refs as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const entry = value as Record<string, unknown>;
    const type = entry["component_type"];
    if (typeof type !== "string") continue;
    if (type === "InputMessageNode") return false;
    if (type === "FlowNode") return false;
    if (type === "A2AAgent") return false;
    if (type === "MCPToolBox") {
      // External iff neither id nor name starts with "cinatra-". The internal
      // cinatra-mcp toolbox is the only one that is always-trivial.
      const id = typeof entry["id"] === "string" ? (entry["id"] as string) : "";
      const name =
        typeof entry["name"] === "string" ? (entry["name"] as string) : "";
      const isCinatraInternal =
        id.startsWith("cinatra-") || name.startsWith("cinatra-");
      if (!isCinatraInternal) return false;
    }
    if (type === "AgentNode") {
      // AgentNode is only executable when it has an embedded Agent (with
      // system_prompt etc.) — the test fixture binds it via
      // { agent: { $component_ref: "inner_agent" } }. Count any
      // AgentNode that carries an `agent` field as an executable LLM step.
      if (entry["agent"]) executableSteps += 1;
    }
    if (type === "ApiNode") {
      executableSteps += 1;
    }
  }
  return executableSteps <= 1;
}

// cinatra#6400 — the publish record of a version an administrator's publish
// tool sent to the private destination (`artifact_source_publish`,
// `skill_source_publish`, `agent_registry_publish`), as `agent_source_publish`
// records its own: the listing then shows that version and the installers take
// its bytes. The caller writes it only for a version the registry did not hold
// before (a held version's bytes may be someone else's), with the integrity the
// publisher computed over the exact tarball it sent, after its own checks.
//
// The record is written once per name and version, so a record of other bytes
// (a version deleted and published again, a replaced registry) stays and is
// reported; it is never replaced silently. A failure promises nothing about the
// listing: on the marketplace's host the rule does not filter at all.

export type OwnRegistryPublishRecordFailure = {
  error: string;
  code: "publish_record_failed" | "publish_record_conflict";
  packageName: string;
  packageVersion: string;
  published: true;
};

/** Record the publish and read it back: null when the record holds exactly these bytes, else the tool's failure. */
export async function recordOwnRegistryPublish(input: {
  packageName: string;
  packageVersion: string;
  integrity: string;
}): Promise<OwnRegistryPublishRecordFailure | null> {
  const { packageName, packageVersion, integrity } = input;
  const what = `${packageName}@${packageVersion}`;
  const failed = (code: OwnRegistryPublishRecordFailure["code"], error: string): OwnRegistryPublishRecordFailure => ({
    error,
    code,
    packageName,
    packageVersion,
    published: true,
  });
  let stored: string | null;
  try {
    const { recordInstanceLocalPublish, readInstanceLocalPublishIntegrity } = await import("@/lib/extension-trust-config");
    await recordInstanceLocalPublish({ packageName, version: packageVersion, integrity });
    stored = await readInstanceLocalPublishIntegrity(packageName, packageVersion);
  } catch (recordErr) {
    return failed(
      "publish_record_failed",
      `${what} was published, but its publish record could not be written ` +
        `(${recordErr instanceof Error ? recordErr.message : String(recordErr)}). ` +
        "Fix the cause, then publish the package again under a new version.",
    );
  }
  const { sha512SriMatchesRecord } = await import("@cinatra-ai/registries");
  if (!sha512SriMatchesRecord(stored, integrity)) {
    return failed(
      "publish_record_conflict",
      `${what} was published, but this instance already recorded other bytes for that name and version ` +
        "(the version was published before, then deleted or replaced). The record is kept, so this instance " +
        "does not take the new bytes as its own publish. Publish the package again under a new version.",
    );
  }
  return null;
}

/**
 * cinatra#6400 — the checks a version must pass before it is recorded, run over
 * the package folder that is packed: the same checks agent_source_publish and
 * the approval of a proposal run before their record. The deterministic review
 * of cinatra/oas.json, the sibling-file credential scan, and the license
 * detection, which must find a license that needs no acknowledgement, or one
 * the caller acknowledged. Null when all pass, else the refusal; a check that
 * cannot run refuses.
 */
export async function ownRegistryRecordRefusal(packageDir: string, licenseAcknowledged = false): Promise<{ code: string; error: string } | null> {
  const oas = JSON.parse(await readFile(join(packageDir, "cinatra", "oas.json"), "utf8")) as Record<string, unknown>;
  const review = runDeterministicReview(oas);
  if (review.blockers.length > 0) {
    return {
      code: "review_blocked",
      error: `cinatra/oas.json failed review: ${review.blockers.map((b) => b.message).join("; ")}`,
    };
  }
  const { scanPackageSiblingFilesForLiteralSecrets } = await import("../scan-package-siblings");
  const siblingBlockers = (await scanPackageSiblingFilesForLiteralSecrets(packageDir)).filter((f) => f.severity === "blocker");
  if (siblingBlockers.length > 0) {
    return {
      code: "review_blocked",
      error: `Package sibling-file review failed: ${siblingBlockers.map((b) => b.message).join("; ")}`,
    };
  }
  const { detectSpdxLicense } = await import("@cinatra-ai/extensions/license-detection");
  const license = await detectSpdxLicense(packageDir);
  if (license.tier === "reject" || (license.tier === "copyleft" && !licenseAcknowledged)) {
    const why = license.tier === "reject" ? license.message : undefined;
    return { code: "license_refused", error: why ?? "package.json#license must name a license that needs no copyleft acknowledgement (for example MIT)." };
  }
  return null;
}

/**
 * cinatra#6986 — the answer of agent_registry_publish when the license check
 * refused the package: nothing was sent, so the caller names or acknowledges the
 * license and publishes again. Any other error is thrown on.
 */
export async function refusedLicense(err: unknown): Promise<{ code: string; error: string }> {
  const { LicenseAcknowledgementRequiredError, LicenseDetectionRejectedError } = await import("@cinatra-ai/extensions/license-detection");
  if (err instanceof LicenseAcknowledgementRequiredError) return { code: err.code, error: err.message };
  if (!(err instanceof LicenseDetectionRejectedError)) throw err;
  const orHere = err.reason === "missing" ? ' Or send it with this call as "license".' : "";
  return { code: err.code, error: `${err.message}${orHere}` };
}
