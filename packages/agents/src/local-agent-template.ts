import "server-only";

// Not in ./import-export-actions: a browser can call every export of a
// "use server" file, and this function writes what its caller names, the place
// an agent is installed for included (cinatra#7661).
import { createHash, randomUUID } from "node:crypto";
import type { AgentInstallPlace } from "./auth-policy-types";
import { isCompiledPublishRows } from "./oas-compiler";
import type { PublishRowsMap } from "./publish-decision-card";
import { createAgentTemplate, createAgentVersion } from "./store";
import type { CreateAgentTemplateInput } from "./store";

// ---------------------------------------------------------------------------
// createLocalAgentTemplateVersion — shared creation path for ZIP imports and
// registry installs
// ---------------------------------------------------------------------------

export type LocalAgentTemplateSeed = {
  name?: string;
  description?: string | null;
  sourceNl?: string;
  compiledPlan?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown | null;
  approvalPolicy?: unknown;
  taskSpec?: unknown;
  snapshot?: Record<string, unknown> | null;
  creatorId?: string;
  orgId?: string;
  status?: string;
  packageName?: string;
  packageVersion?: string;
  /**
   * @deprecated DECLARE/WRITE surface for the legacy `cinatra.agentDependencies`
   * vocabulary. The canonical replacement is `cinatra.dependencies` (read via
   * `parseManifestDependencyEdges`). Kept during the deprecation window for
   * back-compat with the ZIP-import / registry-install seed shape. (Removal
   * tracked as a follow-up milestone.)
   */
  // cinatra#1058: widened to the requirement-carrying union — an OPTIONAL
  // projected agent edge is `{ range, requirement: "optional" }`; REQUIRED /
  // legacy entries stay bare range strings.
  agentDependencies?: Record<string, string | { range: string; requirement: "required" | "optional" }>; // @cinatra/* dep ranges (+requirement)
  /**
   * Connector-dependency map projected from the canonical `cinatra.dependencies`
   * `kind: "connector"` edges (cinatra#1056). Each value carries the edge's
   * `requirement` so the run-enqueue connector preflight gates on the real
   * requirement. UNION value for back-compat: a bare string range (legacy
   * publish path) normalizes to `{ range, requirement: "required" }` downstream.
   */
  connectorDependencies?: Record<string, string | { range: string; requirement: "required" | "optional" }>;
  type?: "leaf" | "proxy" | "orchestrator" | "parallel" | "supervisor" | "iterative" | "flow" | "node"; // defaults to "leaf" if omitted
  // Namespaced x-renderer IDs the agent declares as HITL states. Threaded into
  // createAgentTemplate so a fresh registry install seeds hitlScreens with the
  // same value the upsert branch writes (parity across fresh / upsert / race).
  hitlScreens?: string[];
  lgGraphCode?: string | null;
  lgGraphId?: string | null;
  executionProvider?: CreateAgentTemplateInput["executionProvider"];
  /** The compiled agent-manifest LIFECYCLE declaration as JSON-as-text
   * (cinatra#2047 D-1) — threaded so a FRESH registry install seeds
   * `agent_templates.lifecycle_config` with the same value the upsert / race
   * branches write (three-branch parity, exactly like hitlScreens). */
  lifecycleConfig?: string | null;
  /** Whether the compiled OAS document declares at least one
   * `outputs[].cinatra.artifact` binding (cinatra#2498) — threaded so a FRESH
   * registry install / ZIP import seeds `agent_templates.has_artifact_bindings`
   * with the same value the upsert / race branches write (three-branch
   * parity, exactly like hitlScreens / lifecycleConfig). Undefined/omitted
   * normalizes to NULL ("unknown") at the store layer. */
  hasArtifactBindings?: boolean | null;
  /** The EXECUTED artifact-binding declaration as JSON-as-text (cinatra#3208) —
   * threaded so a FRESH registry install / ZIP import seeds
   * `agent_templates.artifact_bindings` with the same value the upsert / race
   * branches write (three-branch parity, exactly like hasArtifactBindings).
   *
   * This field is load-bearing precisely BECAUSE the writer below does not
   * spread its seed: it threads an explicit field list, so a seed field absent
   * from that list is dropped silently, with no type error (the seed arrives as
   * a variable, not a fresh object literal, so excess-property checking never
   * runs). Dropping it landed `has_artifact_bindings = true` beside
   * `artifact_bindings = NULL` on every first install — a row claiming bindings
   * exist while offering no way to read the ones this version compiled — and
   * the run-completion materializer then fell back to the pre-#3208 registry
   * re-read that #3208 exists to remove. Undefined/omitted normalizes to NULL
   * ("unknown") at the store layer. */
  artifactBindings?: string | null;
  /** The nodes the compiled OAS declares `publishes: true` (cinatra#4150),
   * threaded like artifactBindings because the writer below does not spread its
   * seed. Undefined/omitted normalizes to NULL ("unknown") at the store layer. */
  publishingSteps?: string[] | null;
  /** The publish card's rows per declared node (cinatra#4150), threaded the
   * same way; omitted normalizes to NULL ("unknown"). */
  publishRows?: PublishRowsMap | null;
  // Install-time owner tier. NULL means a row whose owner tier has not been
  // normalized yet. Threaded from installRegistryPackageAtScope's target
  // through installAgentPackageWithDependencies -> installAgentFromPackage.
  ownerLevel?: "user" | "team" | "organization" | "workspace" | "project";
  ownerId?: string;
  installedFor?: AgentInstallPlace;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


function normalizeCompiledPlan(value: unknown): CreateAgentTemplateInput["compiledPlan"] {
  return Array.isArray(value) ? (value as CreateAgentTemplateInput["compiledPlan"]) : [];
}

function normalizeRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function normalizeNullableRecord(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  return isRecord(value) ? value : null;
}

function normalizeApprovalPolicy(value: unknown): CreateAgentTemplateInput["approvalPolicy"] {
  return isRecord(value)
    ? (value as CreateAgentTemplateInput["approvalPolicy"])
    : { steps: [] };
}

/**
 * Shared local creation path for ZIP imports and registry installs.
 * Creates an agent template + initial version from a seed payload.
 */
export async function createLocalAgentTemplateVersion(input: {
  seed: LocalAgentTemplateSeed;
  nameOverride?: string;
}): Promise<{ templateId: string; versionId: string }> {
  // cinatra#4150 — the publish card's rows are accepted only as the compiler produced them (the same object); any other map is refused before anything is written.
  // The seed is read once: the write carries a copy of the very value checked, never a second read of the seed.
  const seedPublishRows = input.seed.publishRows ?? null;
  if (seedPublishRows !== null && !isCompiledPublishRows(seedPublishRows)) {
    throw new Error("publishRows must be the compiler's own output");
  }
  const checkedPublishRows: typeof seedPublishRows =
    seedPublishRows === null ? null : JSON.parse(JSON.stringify(seedPublishRows));
  const snapshotInput = isRecord(input.seed.snapshot) ? input.seed.snapshot : {};
  const sourceNlValue = snapshotInput.sourceNl ?? input.seed.sourceNl;
  const compiledPlanValue = snapshotInput.compiledPlan ?? input.seed.compiledPlan;
  const inputSchemaValue = snapshotInput.inputSchema ?? input.seed.inputSchema;
  const outputSchemaValue = snapshotInput.outputSchema ?? input.seed.outputSchema;
  const approvalPolicyValue = snapshotInput.approvalPolicy ?? input.seed.approvalPolicy;
  const taskSpecValue = snapshotInput.taskSpec ?? input.seed.taskSpec;
  const sourceNl = typeof sourceNlValue === "string" ? sourceNlValue : "";
  const compiledPlan = normalizeCompiledPlan(compiledPlanValue);
  const inputSchema = normalizeRecord(inputSchemaValue);
  const outputSchema = normalizeNullableRecord(outputSchemaValue);
  const approvalPolicy = normalizeApprovalPolicy(approvalPolicyValue);
  const taskSpec = typeof taskSpecValue === "string" ? taskSpecValue : null;
  const templateId = randomUUID();
  const versionId = randomUUID();
  const name = input.nameOverride?.trim() || input.seed.name?.trim() || "Imported Agent";
  const snapshot = {
    ...snapshotInput,
    sourceNl,
    compiledPlan,
    inputSchema,
    outputSchema,
    approvalPolicy,
    taskSpec,

  };

  const template = await createAgentTemplate({
    id: templateId,
    orgId: input.seed.orgId,
    // Owner tier threaded from installRegistryPackageAtScope.
    ownerLevel: input.seed.ownerLevel,
    ownerId: input.seed.ownerId,
    installedFor: input.seed.installedFor,
    creatorId: input.seed.creatorId,
    name,
    description: input.seed.description ?? undefined,
    sourceNl,
    compiledPlan,
    inputSchema,
    outputSchema: outputSchema ?? undefined,
    approvalPolicy,

    taskSpec: taskSpec ?? undefined,
    packageName: input.seed.packageName,
    packageVersion: input.seed.packageVersion,
    agentDependencies: input.seed.agentDependencies,
    connectorDependencies: input.seed.connectorDependencies,
    hitlScreens: input.seed.hitlScreens,
    type: input.seed.type, // serializer defaults to "leaf" when undefined
    lgGraphCode: input.seed.lgGraphCode ?? null,
    lgGraphId: input.seed.lgGraphId ?? null,
    executionProvider: input.seed.executionProvider ?? undefined,
    lifecycleConfig: input.seed.lifecycleConfig ?? null,
    hasArtifactBindings: input.seed.hasArtifactBindings ?? null,
    // cinatra#3208 — the executed declaration rides the SAME create as
    // packageVersion and the presence flag above. It must move with them or the
    // materializer's version-pin guard is reading a pair that never agreed.
    artifactBindings: input.seed.artifactBindings ?? null,
    // cinatra#4150 — the publishing-step declaration rides the same create.
    publishingSteps: input.seed.publishingSteps ?? null,
    publishRows: checkedPublishRows,
    // cinatra#4903 — this create serves only the bundled seed and the package
    // install: the row remembers the digest of the flow it stores, in this same
    // INSERT (computed by the store from the row's own values, never from input).
    recordSeededFlowDigest: true,
    status: (input.seed.status as "draft" | "published") ?? "draft",
  });

  await createAgentVersion({
    id: versionId,
    templateId: template.id,
    contentHash: createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    snapshot,
  });

  return { templateId: template.id, versionId };
}
