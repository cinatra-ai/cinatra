import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { compileOasAgentJson, type PublishRows } from "./oas-compiler";
import { scanOasForInstallFindings } from "./validate-oas-runtime-invariants";
import {
  readManifestLifecycle,
  serializeLifecycleConfig,
} from "@/lib/lifecycle/lifecycle-policy";
import { serializeArtifactBindingDeclaration } from "./artifact-binding";
import type { AgentPackageManifest } from "./verdaccio/package-contract";
import { agentPackageLgGraphIdSchema } from "./verdaccio/package-contract";
import type { ApprovalPolicy, CompiledStep, CreateAgentTemplateInput } from "./store";

// ---------------------------------------------------------------------------
// build-agent-template-seed
// ---------------------------------------------------------------------------
//
// seed the agent_templates row DIRECTLY from the package's
// `cinatra/oas.json` (the OAS Flow document) + the already-validated
// `package.json#cinatra` block. There is NO intermediary `agent.json`
// materialized `formatVersion:2` payload — the legacy `agentPackagePayloadSchema`
// object is not synthesized, not read, and not re-parsed on the install path.
//
// The modern source of truth is the OAS doc; the same derivation the ZIP-import
// path uses (importAgentTemplateCore -> compileOasAgentJson) is applied here so
// a registry install and a ZIP import seed identical row fields from the same
// OAS bytes.
//
// Contract preservation (replaces the dropped agentPackagePayloadSchema.parse):
//   1. The caller has ALREADY parsed agentPackageManifestSchema (the cinatra
//      block) — a missing/invalid cinatra block still fails the install before
//      this builder runs.
//   2. compileOasAgentJson MUST return ok:true. A missing / unreadable /
//      malformed / structurally-invalid `cinatra/oas.json` THROWS here, BEFORE
//      any DB write or disk materialize — a package with no compilable OAS still
//      fails install. Same failure taxonomy as before.
//   3. Row-field validators (lgGraphId regex, the langgraph-source rule, the
//      snapshot schema) fail HERE with a precise error rather than at a
//      half-applied consumer.
//
// Determinism: the snapshot and contentHash are derived purely
// from the compiled-OAS bytes + manifest — NO wall-clock / Date.now. Reinstalling
// the same tarball yields a byte-identical seed.

/**
 * The fully-derived agent_templates row seed. Mirrors the field set the install
 * path used to read off `payload.template.*` / `payload.version.*`, sourced
 * instead from the OAS compile result + manifest.
 *
 * NOTE: tenant ownership (orgId / ownerLevel / ownerId) is NOT part of this
 * seed. Ownership is install-target provenance and comes from the
 * installAgentFromPackage input, exactly as before — never from the package.
 */
export type AgentTemplateInstallSeed = {
  /** OAS top-level `name` (trimmed) → fallback packageName. Never empty. */
  name: string;
  /** manifest.description (trimmed) → OAS description → null. */
  description: string | null;
  /** compiled.prompt is the Agent.system_prompt; sourceNl mirrors OAS sourceNl. */
  sourceNl: string;
  /** Canonicalized agent type (matches install-from-package's row enum). */
  type:
    | "leaf"
    | "proxy"
    | "orchestrator"
    | "parallel"
    | "supervisor"
    | "iterative"
    | "flow"
    | "node";
  /** Always [] for OAS flows (compiled.compiledPlan). */
  compiledPlan: [];
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  approvalPolicy: unknown;
  taskSpec: string | null;
  hitlScreens: string[];
  /** Not present in OAS → null for WayFlow/OAS packages. */
  lgGraphCode: string | null;
  /** Not present in OAS → null for WayFlow/OAS packages. */
  lgGraphId: string | null;
  /** manifest.cinatra.executionProvider → null. */
  executionProvider:
    | "openai"
    | "anthropic"
    | "gemini"
    | "langgraph"
    | "wayflow"
    | "default"
    | null;
  /**
   * The compiled `cinatra.lifecycle` declaration as JSON-as-text (cinatra#2047
   * defect D-1), persisted on `agent_templates.lifecycle_config` exactly as
   * `trigger_mode`/`gated_steps` are. null when the manifest declares none.
   *
   * Deliberately NOT part of the version `snapshot`: the snapshot feeds the
   * content hash the install path re-derives byte-for-byte across its three
   * branches, and lifecycle_config is a compiled ROW column (like triggerMode),
   * not part of the agent's source identity.
   */
  lifecycleConfig: string | null;
  /**
   * Whether the compiled OAS document declares at least one
   * `outputs[].cinatra.artifact` binding (cinatra#2498), persisted on
   * `agent_templates.has_artifact_bindings` — the locally-persisted authority
   * the run-completion materializer consults BEFORE any registry read, so a
   * registry outage only fails runs whose packages actually declare bindings.
   */
  hasArtifactBindings: boolean;
  /**
   * The EXECUTED artifact-binding declaration as JSON-as-text (cinatra#3208),
   * persisted on `agent_templates.artifact_bindings` beside
   * `has_artifact_bindings` and ALWAYS in the same write as `package_version`.
   * The run-completion materializer reads it back instead of re-reading the
   * package registry, so a run can never be materialized against a declaration
   * it did not execute. `null` when the compile could not see the sibling
   * manifest (binding/produces parity unestablished) — read as "unknown", which
   * keeps the pre-#3208 registry fallback exactly as it was.
   *
   * Deliberately NOT part of the version `snapshot`: the snapshot feeds the
   * content hash the install path re-derives byte-for-byte across its three
   * branches, and this is a compiled ROW column (like triggerMode /
   * lifecycleConfig), not part of the agent's source identity.
   */
  artifactBindings: string | null;
  /**
   * The ids of the flow nodes the compiled OAS declares
   * `metadata.cinatra.publishes: true` (cinatra#4150), persisted on
   * `agent_templates.publishing_steps`. A compiled ROW column like triggerMode,
   * deliberately NOT part of the version `snapshot`.
   */
  publishingSteps: string[];
  /** The publish card's rows per declared node (cinatra#4150), persisted on
   * `agent_templates.publish_rows` beside publishingSteps; not in `snapshot`. */
  publishRows: PublishRows;
  /** Deterministic snapshot persisted to the agent_versions row. */
  snapshot: Record<string, unknown>;
  /** sha256(JSON.stringify(snapshot)) — full hex, matches the prior install flow. */
  contentHash: string;
};

type OasDoc = {
  name?: unknown;
  description?: unknown;
  sourceNl?: unknown;
};

function canonicalizeType(raw: unknown): AgentTemplateInstallSeed["type"] {
  // Mirror the canonicalization install-from-package.ts already applies to
  // manifest.cinatra.type so the DB row enum stays stable. OAS-aligned aliases
  // ("node", "flow") and canonical values pass through; anything else is "leaf".
  return raw === "proxy"
    ? "proxy"
    : raw === "orchestrator"
      ? "orchestrator"
      : raw === "flow"
        ? "flow"
        : raw === "parallel"
          ? "parallel"
          : raw === "supervisor"
            ? "supervisor"
            : raw === "iterative"
              ? "iterative"
              : raw === "node"
                ? "node"
                : "leaf";
}

/**
 * Seed an agent_templates row straight from the extracted tarball's
 * `cinatra/oas.json` + the validated `package.json#cinatra` block. No
 * `agent.json` payload is read or synthesized.
 *
 * Throws (failing the install before any mutation) when:
 *   - `cinatra/oas.json` is absent / unreadable / malformed / structurally
 *     invalid (surfaced by compileOasAgentJson returning ok:false);
 *   - the manifest declares `executionProvider: "langgraph"` — the OAS Flow
 *     document cannot supply the LangGraph graph code/id, so a LangGraph agent
 *     would be silently nulled. We fail loudly instead of seeding a broken row
 *     (per codex review);
 *   - a derived `lgGraphId` does not satisfy the safe-id regex.
 */
export async function buildAgentTemplateInstallSeed(input: {
  extractedTempDir: string;
  packageName: string;
  packageVersion: string;
  /** Already parsed via agentPackageManifestSchema at the call site. */
  manifest: AgentPackageManifest;
  /** Optional registry override forwarded to the OAS compiler. */
  registryPath?: string;
}): Promise<AgentTemplateInstallSeed> {
  const oasPath = join(input.extractedTempDir, "cinatra", "oas.json");

  // executionProvider hint from the manifest. Passed INTO the compile only as a
  // runtime classification fallback (deriveTriggerMode), and persisted onto the
  // row. Defaulted to DB/WayFlow behavior (null here → store defaults to wayflow).
  const manifestProvider: AgentTemplateInstallSeed["executionProvider"] =
    input.manifest.cinatra.executionProvider ?? null;

  // (1) langgraph guard — the OAS Flow document is a WayFlow artifact and cannot
  // carry the LangGraph StateGraph code/id. Seeding a langgraph-provider row
  // with null graph fields would produce a non-runnable agent. Fail loud.
  if (manifestProvider === "langgraph") {
    throw new Error(
      `[buildAgentTemplateInstallSeed] ${input.packageName} declares executionProvider:"langgraph" but ships only cinatra/oas.json; the OAS Flow document cannot supply the LangGraph graph code/id. A LangGraph agent must publish its graph through an explicit source — refusing to seed a broken row.`,
    );
  }

  // (2) Compile the OAS Flow doc. ok:false (missing / unreadable / malformed /
  // structurally-invalid) THROWS before any DB write or disk materialize.
  // cinatra#4897: the one source of the install. The file is read once; the
  // compile is handed those bytes (`oasSource`), and the scan below reads the
  // document parsed from the same bytes, so what is scanned is what is compiled
  // and seeded. A file that cannot be read is left to the compile to report.
  const oasBytes = await readFile(oasPath).catch(() => undefined);
  const compileResult = await compileOasAgentJson({
    packageName: input.packageName,
    oasSourcePath: oasPath,
    ...(oasBytes === undefined ? {} : { oasSource: oasBytes }),
    executionProvider: manifestProvider ?? undefined,
    registryPath: input.registryPath,
  });
  if (!compileResult.ok) {
    throw new Error(
      `[buildAgentTemplateInstallSeed] failed to compile cinatra/oas.json for ${input.packageName}@${input.packageVersion}: ${compileResult.error}`,
    );
  }
  const compiled = compileResult.value;

  // (3) Read the OAS doc top-level name/description/sourceNl from the bytes the
  // compile was handed. compileOasAgentJson already validated them as well-formed
  // JSON + structurally valid, so this parse is safe. The OAS name is the human
  // title; the compiler does not surface it on CompiledAgentOas.
  if (oasBytes === undefined) {
    throw new Error(`Cannot verify start inputs for ${input.packageName}: ${oasPath} could not be read`);
  }
  const oasDoc = JSON.parse(oasBytes.toString("utf8")) as OasDoc & Record<string, unknown>;
  // Refuse before registry installation or bundled seeding can write a row.
  const inputFindings = scanOasForInstallFindings(oasDoc, input.packageName);
  if (inputFindings.length > 0) {
    throw new Error(`Cannot install ${input.packageName}: ${inputFindings.map(finding => finding.message).join("\n")}`);
  }

  const oasName = typeof oasDoc.name === "string" ? oasDoc.name.trim() : "";
  const name = oasName || input.packageName;
  const oasDescription =
    typeof oasDoc.description === "string" ? oasDoc.description : null;
  const manifestDescription =
    typeof input.manifest.description === "string"
      ? input.manifest.description.trim()
      : "";
  const description = manifestDescription || oasDescription || null;
  const sourceNl = typeof oasDoc.sourceNl === "string" ? oasDoc.sourceNl : "";

  // type: compiled.type (from OAS metadata.cinatra.type) wins; fall back to the
  // manifest declaration; canonicalize aliases the same way the install path does.
  const type = canonicalizeType(compiled.type ?? input.manifest.cinatra.type);

  const compiledPlan: [] = compiled.compiledPlan;
  const inputSchema = compiled.inputSchema;
  const outputSchema = compiled.outputSchema ?? null;
  const approvalPolicy = compiled.approvalPolicy;
  // taskSpec sources from compiled.prompt (Agent.system_prompt). null when absent.
  const taskSpec = compiled.prompt;
  const hitlScreens = compiled.hitlScreens;

  // lgGraph* are NOT in the OAS Flow document. WayFlow/OAS packages get null.
  // (The langgraph provider was already rejected above.)
  const lgGraphCode: string | null = null;
  const lgGraphId: string | null = null;
  if (lgGraphId !== null) {
    // Defensive: should never trip given the constant above, but preserve the
    // schema-level regex guard the dropped payload schema enforced.
    agentPackageLgGraphIdSchema.parse(lgGraphId);
  }

  // Deterministic snapshot. Includes outputSchema + lgGraph* (codex review,
  // codex B) so rollback/version-diff does not drift. No wall-clock fields.
  //
  // KEY ORDER MATTERS for branch parity (codex finding 1): the fresh-install
  // branch routes this snapshot through createLocalAgentTemplateVersion, which
  // rebuilds it as `{ ...snapshot, sourceNl, compiledPlan, inputSchema,
  // outputSchema, approvalPolicy, taskSpec }` (re-applying those six keys in
  // that order) and re-hashes. By laying out the snapshot with `name, type,
  // lgGraph*` FIRST and exactly those six override keys LAST in the SAME order,
  // that rebuild is a byte-identical identity transform — so the fresh INSERT,
  // the upsert, and the 23505-race upsert all persist the SAME snapshot and the
  // SAME contentHash. Reinstalling the same tarball is byte-stable end to end.
  const snapshot: Record<string, unknown> = {
    name,
    type,
    lgGraphCode,
    lgGraphId,
    sourceNl,
    compiledPlan,
    inputSchema,
    outputSchema,
    approvalPolicy,
    taskSpec,
  };
  const contentHash = createHash("sha256")
    .update(JSON.stringify(snapshot))
    .digest("hex");

  // The manifest LIFECYCLE declaration (cinatra#2047 D-1), compiled to the
  // persisted JSON-as-text form. Absent block => null => the column stays NULL
  // (back-compat with every already-published package).
  const lifecycleConfig = serializeLifecycleConfig(readManifestLifecycle(input.manifest));

  return {
    name,
    description,
    sourceNl,
    type,
    compiledPlan,
    inputSchema,
    outputSchema,
    approvalPolicy,
    taskSpec,
    hitlScreens,
    lgGraphCode,
    lgGraphId,
    executionProvider: manifestProvider,
    lifecycleConfig,
    // cinatra#2498 — the OAS compiler's own binding-collection result (step
    // 10b), threaded straight through so a fresh registry install persists
    // the SAME locally-derived fact a recompile would.
    hasArtifactBindings: compiled.hasArtifactBindings,
    // cinatra#3208 — the executed declaration itself, serialized once here so
    // every install branch persists the identical JSON-as-text value.
    artifactBindings: compiled.artifactBindings
      ? serializeArtifactBindingDeclaration(compiled.artifactBindings)
      : null,
    // cinatra#4150 — the compiler's publishing-step declaration.
    publishingSteps: compiled.publishingSteps,
    publishRows: compiled.publishRows,
    snapshot,
    contentHash,
  };
}

/** One dependency edge as `parseManifestDependencyEdges` returns it (the fields the projection reads). */
type ProjectedDependencyEdge = {
  kind?: string;
  packageName: string;
  requirement: "required" | "optional";
  versionConstraint: unknown;
};

type DependencyRange = string | { range: string; requirement: "required" | "optional" };

/**
 * RUNTIME-GATE PROJECTION (cinatra#1056, #1058) of the canonical
 * `cinatra.dependencies` edges onto the two template columns, shared by the
 * package install and the boot refresh of a bundled agent (cinatra#4903):
 * `kind: "connector"` edges become connector_dependencies, each with its
 * requirement; `kind: "agent"` edges merge into agent_dependencies over the
 * legacy map (a REQUIRED edge as a bare range string, an OPTIONAL edge as
 * `{ range, requirement: "optional" }`). Kind-less edges are not projected:
 * the legacy map already carries them.
 */
export function agentPackageDependencyColumns<TEdge extends ProjectedDependencyEdge>(
  edges: readonly TEdge[],
  legacyAgentDependencies: Record<string, string>,
  versionConstraintToRange: (versionConstraint: TEdge["versionConstraint"]) => string,
): {
  agentDependencies: Record<string, DependencyRange>;
  connectorDependencies: Record<string, { range: string; requirement: "required" | "optional" }>;
} {
  return {
    connectorDependencies: Object.fromEntries(
      edges
        .filter((e) => e.kind === "connector")
        .map((e) => [e.packageName, { range: versionConstraintToRange(e.versionConstraint), requirement: e.requirement }]),
    ),
    agentDependencies: {
      ...legacyAgentDependencies,
      ...Object.fromEntries(
        edges
          .filter((e) => e.kind === "agent")
          .map((e) => [
            e.packageName,
            e.requirement === "optional"
              ? { range: versionConstraintToRange(e.versionConstraint), requirement: "optional" as const }
              : versionConstraintToRange(e.versionConstraint),
          ]),
      ),
    },
  };
}

/**
 * THE PATCH the package install's UPDATE branch writes onto an existing
 * template row (install-from-package.ts), shared with the boot refresh of a
 * bundled agent (cinatra#4903) so both overwrite exactly the same columns.
 *
 * Overwritten from the package: name, sourceNl, compiledPlan, inputSchema,
 * approvalPolicy, type, lgGraphCode, lgGraphId, lifecycleConfig,
 * hasArtifactBindings, artifactBindings, publishingSteps, publishRows,
 * hitlScreens, packageVersion and the seeded flow digest. Overwritten only
 * when the package declares a value (otherwise left as stored): description,
 * outputSchema, taskSpec, executionProvider, agentDependencies,
 * connectorDependencies. status, orgId, ownerLevel and ownerId are the
 * caller's (undefined leaves the column). Never written here: triggerMode,
 * gatedSteps, agentAuthPolicy, ioSpec, hitlRequired, origin, creatorId.
 *
 * lifecycleConfig, hasArtifactBindings, artifactBindings and publishingSteps
 * are passed explicitly (never omitted), so a version that drops a declaration
 * clears the column (cinatra#2047, #2498, #3208, #4150). The binding columns
 * ride the same write as packageVersion, so a run of the old version never
 * reads a matching package_version paired with the new version's bindings.
 */
export function agentPackageUpdatePatch(input: {
  seed: AgentTemplateInstallSeed;
  packageVersion: string;
  agentDependencies: Record<string, DependencyRange>;
  connectorDependencies: Record<string, { range: string; requirement: "required" | "optional" }>;
  status: "draft" | "published" | "active";
  orgId: string | undefined;
  ownerLevel: CreateAgentTemplateInput["ownerLevel"];
  ownerId: string | undefined;
}): Partial<CreateAgentTemplateInput> {
  const { seed } = input;
  return {
    name: seed.name,
    description: seed.description ?? undefined,
    sourceNl: seed.sourceNl,
    compiledPlan: seed.compiledPlan as CompiledStep[] | undefined,
    inputSchema: seed.inputSchema,
    outputSchema: seed.outputSchema ?? undefined,
    approvalPolicy: seed.approvalPolicy as ApprovalPolicy | undefined,
    type: seed.type,
    taskSpec: seed.taskSpec ?? undefined,
    lgGraphCode: seed.lgGraphCode,
    lgGraphId: seed.lgGraphId,
    executionProvider: seed.executionProvider ?? undefined,
    lifecycleConfig: seed.lifecycleConfig,
    hasArtifactBindings: seed.hasArtifactBindings,
    artifactBindings: seed.artifactBindings,
    publishingSteps: seed.publishingSteps,
    publishRows: seed.publishRows,
    // cinatra#4903: the row remembers the digest of the flow this write leaves on it, in the same transaction.
    recordSeededFlowDigest: true,
    packageVersion: input.packageVersion,
    agentDependencies:
      Object.keys(input.agentDependencies).length > 0 ? input.agentDependencies : undefined,
    connectorDependencies:
      Object.keys(input.connectorDependencies).length > 0 ? input.connectorDependencies : undefined,
    hitlScreens: seed.hitlScreens ?? undefined,
    status: input.status,
    // Org + owner tier follow the install target on a reinstall (cinatra#847, #2616); undefined leaves them.
    orgId: input.orgId,
    ownerLevel: input.ownerLevel,
    ownerId: input.ownerId,
  };
}
