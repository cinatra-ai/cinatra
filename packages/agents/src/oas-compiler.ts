import "server-only";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { z } from "zod";
import { resolveDevExtensionSourceRoot } from "./agent-runtime-mount";
import { agentOasPath, findAgentDefinition, OAS_AGENTSPEC_VERSION, OAS_CINATRA_TYPES } from "./agent-definition-order";
// Operator-aware vendor dir for compile-time probes.
// Reads the instance-identity store dynamically to avoid a hard import that
// the unit-test transitive shim cannot stub. Missing store returns null and
// the compiler falls back to the shipped "cinatra-ai" vendor.
function readOperatorInstanceNamespace(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@/lib/instance-identity-store") as {
      readInstanceIdentity?: () => { instanceNamespace?: string } | null;
    };
    const id = mod.readInstanceIdentity?.();
    const ns = id?.instanceNamespace;
    if (typeof ns === "string" && ns.length > 0) return ns;
    return null;
  } catch {
    return null;
  }
}
function compilerVendorDirCandidates(): string[] {
  const operator = readOperatorInstanceNamespace();
  if (operator === null || operator === "cinatra-ai") return ["cinatra-ai"];
  return [operator, "cinatra-ai"];
}
// Compile-time side-effects inference + triggerMode derivation.
// Output is persisted on the compiled OAS root (CompiledAgentOas.triggerMode +
// .gatedSteps) and from there into agent_templates.trigger_mode + .gated_steps
// by mcp/handlers.ts. Read at runtime by the trigger gate and at
// display time by the Trigger tab UI.
import {
  collectGatedSteps,
  deriveTriggerMode,
  type GatedStep,
  type TriggerMode,
  type InferenceCompiledOas,
} from "./trigger-infer-side-effects";
// Type-only import reuses the LLM policy shape without
// pulling the Zod schema (oas-compiler is host-only too; the type-only import
// keeps the symbol surface minimal per CONVENTIONS.md).
import type { OasCinatraLlm } from "./llm-provider-policy";
import {
  SCHEMA_FIELD_FALLBACK_RENDERER_ID,
  TRIGGER_WAIT_STATUS_RENDERER_ID,
} from "./agent-builder-ids";
// Declarative artifact-output binding grammar (cinatra#923) — the single
// grammar source; the compiler only VALIDATES here (the run-completion
// materializer + parity gates parse through the same module).
import {
  collectArtifactBindingsFromOasDocument,
  collectArtifactMaterializeNodesFromOasDocument,
  collectListBindNodesFromOasDocument,
  collectSaveManyListNodesFromOasDocument,
  describeRefusedEnvironmentPlaceholders,
  findRefusedEnvironmentPlaceholders,
  findRefusedEnvironmentPlaceholdersInDocument,
  findOtherPassthroughUrlForms,
  forEachNestedObject,
  HOST_PASSTHROUGH_URL,
  isHostPassthroughUrl,
  readArtifactReviewTargetsInput,
  NESTING_KEYS,
  componentRefId,
  forEachHeldValue,
  forEachValueDeep,
  readContextFlows,
  readContextMarker,
  readFlowControlTopology,
  resolveHeldComponent,
} from "./artifact-binding";
import type { PersistedArtifactBindingDeclaration } from "./artifact-binding";
import { readKeyList } from "./gate-keys-not-from-run-inputs";
import { choiceDeclarationSchema, CONTEXT_SELECTOR_SIGNATURE_KEYS, HOST_TRANSPORT_KEYS, stepFiresRendererGate, type CompiledChoiceDeclaration } from "./orchestrator-gate-predicate";
import {
  PUBLISH_ROW_COLUMNS_MAX,
  PUBLISH_ROW_FIELD_MAX,
  PUBLISH_DECISION_ISLAND_REF_FIELD_MAX,
  PUBLISH_ROW_INPUT_MAX,
  PUBLISH_ROW_LABEL_MAX,
  PUBLISH_ROWS_MAX,
  isPublishRowField,
  isPublishRowInput,
  isPublishRowLabel,
  publishDecisionIslandRefInputFits,
  type PublishRowColumn,
  type PublishRowDeclaration,
  type PublishRowsMap,
} from "./publish-decision-card";
import { checkRegenerateDeclaration } from "./verdaccio/package-contract";
import { checkOptionalSteps, readOptionalStepToolReadingsFor, type CompiledOptionalStep } from "./validate-oas-runtime-invariants";

// ---------------------------------------------------------------------------
// OAS Flow compiler
//
// Translates compact OAS v26.1.0 Flow files (authored under agents/*/cinatra/
// oas.json) into the legacy graphInput shapes consumed by the Python runtime
// (orchestrator_v1.py, setup_collector.py, leaf_v1.py). The Python contract is
// UNCHANGED — this module is the single source of truth for deriving
// approvalPolicy, inputSchema, outputSchema, prompt, packageName, etc., from
// the new authored format.
//
// Public surface (only these four names are exported):
//   - compileOasAgentJson
//   - validateOasFlowStructural
//   - types: CompiledAgentOas, CompiledAgentOasStep, CompileOasResult
//
// All other helpers are file-private (no `export` keyword). Tests exercise
// them indirectly via compileOasAgentJson.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Zod schemas — structural validation of the compact OAS shape
// ---------------------------------------------------------------------------

const componentRefSchema = z.object({ "$component_ref": z.string() });

// An output-port `cinatra` annotation carries a declarative artifact binding
// (`artifact`, cinatra#923 — grammar single-sourced in artifact-binding.ts).
// The artifact block's own field shape is validated by the binding collector
// (`collectArtifactBindingsFromOasDocument`), not here, so its errors carry
// precise per-field locations.
//
// The legacy `object_type` objects-wiring annotation — which minted `active`
// dynamic object types at install — is RETIRED (cinatra#1788, epic #1785).
// Typed agent output is declared ONLY via the manifest `cinatra.produces`
// contract, backed by required artifact-kind claims (enforced fail-closed at
// publish/install). This schema no longer recognizes `object_type` (nor its
// display_name/category/canonical_keys/identity_key companions); a lingering
// one on an un-migrated OAS is IGNORED (stripped, never minted — matching the
// binding collector's own "ignore object_type-only annotations" posture),
// never a compile-reject mid-epic.
const outputCinatraAnnotationSchema = z
  .object({
    artifact: z.record(z.string(), z.unknown()).optional(),
  })
  .optional();

const propertySchema = z
  .object({
    title: z.string(),
    type: z.string(),
    format: z.string().optional(),
    description: z.string().optional(),
    items: z.unknown().optional(),
    // Inline Cinatra object-type annotation (custom JSON Schema keyword).
    // Placed on the output port that carries the object's id, not in metadata.
    cinatra: outputCinatraAnnotationSchema,
  })
  .passthrough();

const startNodeSchema = z.object({
  component_type: z.literal("StartNode"),
  id: z.string(),
  name: z.string(),
  metadata: z
    .object({
      cinatra: z
        .object({
          required: z.array(z.string()).optional(),
          hidden: z.array(z.string()).optional(),
          inputRenderers: z.record(z.string(), z.string()).optional(),
          inputTitles: z.record(z.string(), z.string()).optional(),
        })
        .passthrough(),
    })
    .optional(),
  inputs: z.array(propertySchema),
  outputs: z.array(propertySchema).optional(), // inferred from inputs when absent (§9.3)
  branches: z.array(z.string()).optional(),     // defaults to ["next"] (§9.4)
});

const agentNodeSchema = z.object({
  component_type: z.literal("AgentNode"),
  id: z.string(),
  name: z.string(),
  metadata: z
    .object({
      cinatra: z
        .object({
          riskClass: z.string().optional(),
          requiresApproval: z.boolean().optional(),
          // cinatra#4150: read on EVERY node by collectPublishingSteps.
          publishes: z.boolean().optional(),
          renderer: z.string().optional(),
          a2uiSurfaceId: z.string().optional(),
          a2uiSurfaceIdOverride: z.string().optional(),
          hitlOwnedBy: z.enum(["childAgent", "self"]).optional(),
          description: z.string().optional(),
        })
        .passthrough(),
    })
    .optional(),
  inputs: z.array(propertySchema).optional(),
  outputs: z.array(propertySchema).optional(),
  agent: componentRefSchema,
  branches: z.array(z.string()).optional(),
});

const endNodeSchema = z.object({
  component_type: z.literal("EndNode"),
  id: z.string(),
  name: z.string(),
  outputs: z.array(propertySchema),
});

// InputMessageNode: HITL field-collection step. Compiles to a
// runtime-neutral `nodeType: "input_message"` projection consumed by both the
// LangGraph runtime (CinatraSetupCollectorHook) and the WayFlow runtime
// (CinatraInputMessageNodeExecutor).
const inputMessageNodeStepSchema = z.object({
  id: z.string(),
  component_type: z.literal("InputMessageNode"),
  name: z.string().optional(),
  outputs: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string().optional(),
      }).passthrough(),
    )
    .min(1),
  inputs: z
    .array(
      z.object({
        id: z.string().optional(),
        schema: z.record(z.string(), z.unknown()).optional(),
      }).passthrough(),
    )
    .optional(),
  metadata: z
    .object({
      cinatra: z
        .object({
          inputRenderers: z.record(z.string(), z.string()).optional(),
        })
        .passthrough()
        .optional(),
    })
    .optional(),
}).passthrough();

/** The checked choice declaration of one gate, or the key that is wrong. */
function readChoiceDeclaration(
  raw: unknown,
  inputTitles: readonly unknown[],
): { ok: true; value: CompiledChoiceDeclaration } | { ok: false; key: string; reason: string } {
  const choiceCheck = choiceDeclarationSchema.safeParse(raw);
  if (!choiceCheck.success) {
    const choiceIssue = choiceCheck.error.issues.at(0);
    const unknownKey = choiceIssue?.code === "unrecognized_keys" ? (choiceIssue.keys as string[]).at(0) : undefined;
    const key = unknownKey ?? (choiceIssue?.path ?? []).map(String).join(".");
    return { ok: false, key, reason: unknownKey !== undefined ? "is not a key of a choice" : (choiceIssue?.message ?? "is not valid") };
  }
  const checkedChoice = choiceCheck.data;
  if (!inputTitles.includes(checkedChoice.rowsFrom)) {
    return { ok: false, key: "rowsFrom", reason: `names no declared input of this step: "${checkedChoice.rowsFrom}"` };
  }
  return { ok: true, value: checkedChoice };
}

/**
 * cinatra#5964: the id of the first `TriggerWaitNode` among the flow document's
 * components, or undefined. No run moves into a wait for a trigger or records
 * one, and nothing releases it, so such a step would park the run as a question
 * nobody can answer.
 *
 * The components are the ones `forEachNestedObject` (artifact-binding) walks:
 * the root flow's nodes, nested flows and subflows, and `$referenced_components`
 * at every level, through the component-bearing keys only. A node's payload
 * (an ApiNode's `data`, metadata, templates) is never entered, so an object that
 * only looks like a component there is not a step and is not refused.
 */
function findTriggerWaitNode(doc: unknown): { id: unknown } | undefined {
  let found: { id: unknown } | undefined;
  forEachNestedObject(doc, (value) => {
    if (!found && value["component_type"] === "TriggerWaitNode") found = { id: value["id"] };
  });
  return found;
}

/**
 * cinatra#5666: one plain walk over every value of the flow document, request
 * payloads included: each InputMessageNode object that declares a choice, and
 * how often each string is the value of an `id` key and of a `$component_ref`
 * key. Nothing is read as a component and no reference is resolved.
 */
function readChoiceGateText(doc: unknown): {
  gates: Array<Record<string, unknown>>;
  ids: Map<string, number>;
  refs: Map<string, number>;
} {
  const gates: Array<Record<string, unknown>> = [];
  const ids = new Map<string, number>();
  const refs = new Map<string, number>();
  const count = (into: Map<string, number>, value: unknown) => {
    if (typeof value === "string") into.set(value, (into.get(value) ?? 0) + 1);
  };
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const o = value as Record<string, unknown>;
    count(ids, o["id"]);
    count(refs, o["$component_ref"]);
    const cinatra = (o["metadata"] as { cinatra?: { choice?: unknown } } | null | undefined)?.cinatra;
    if (o["component_type"] === "InputMessageNode" && cinatra?.choice !== undefined) gates.push(o);
    for (const item of Object.values(o)) visit(item);
  };
  visit(doc);
  return { gates, ids, refs };
}

/**
 * cinatra#6050: what keeps a choice's retry value from asking for the list again
 * (a text), or the ids of the nodes a retry can run on its way back to the gate.
 * The value is an answer like any other to the flow, so the flow itself must
 * send it back: the gate's one next node is a BranchingNode that
 * reads the gate's own answer, maps the value to a branch no other answer takes
 * (never the default one), and that branch leads to a node that fills the
 * choice's rows and from there to the gate again. Otherwise Try again would
 * reach the next node as if it were a pick, or ask the same question again
 * without reading the list.
 */
function readChoiceRetryRoute(
  root: Record<string, unknown>,
  components: Record<string, unknown>,
  gateId: string,
  choice: CompiledChoiceDeclaration & { retryValue: string },
): string | string[] {
  const list = (key: string) => (Array.isArray(root[key]) ? (root[key] as Array<Record<string, unknown>>) : []);
  const refOf = (v: unknown) => (v as { $component_ref?: string } | null | undefined)?.$component_ref;
  const control = list("control_flow_connections").map((e) => ({ from: refOf(e.from_node), to: refOf(e.to_node), branch: e.from_branch }));
  const data = list("data_flow_connections").map((e) => ({ from: refOf(e.source_node), output: e.source_output, to: refOf(e.destination_node), input: e.destination_input }));
  const reachedFrom = (start: string | undefined): Set<string> => {
    const seen = new Set<string>();
    const open = [start];
    while (open.length > 0) {
      const id = open.pop();
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      // The gate ends the way: what runs after it belongs to the next answer.
      if (id !== gateId) for (const e of control) if (e.from === id) open.push(e.to);
    }
    return seen;
  };

  const next = control.filter((e) => e.from === gateId).map((e) => e.to);
  const branching = next.length === 1 && next[0] !== undefined && hasOwn(components, next[0]) ? next[0] : undefined;
  const node = branching === undefined ? undefined : (components[branching] as { component_type?: unknown; mapping?: unknown } | null);
  if (branching === undefined || node?.component_type !== "BranchingNode") {
    return "is not read by a branching step: the one node after this gate must be a BranchingNode";
  }
  const answer = (components[gateId] as { outputs?: Array<{ title?: unknown }> }).outputs?.[0]?.title;
  const read = data.filter((e) => e.to === branching);
  if (read.length === 0 || read.some((e) => e.from !== gateId || e.output !== answer)) {
    return `is not read by a branching step: "${branching}" must take its value from this gate's own answer, and from nothing else`;
  }
  const mapping = node.mapping !== null && typeof node.mapping === "object" ? (node.mapping as Record<string, unknown>) : {};
  const branch = hasOwn(mapping, choice.retryValue) ? mapping[choice.retryValue] : undefined;
  if (typeof branch !== "string" || branch === "default") {
    return `is routed by no branch: the mapping of "${branching}" must give the value a branch of its own`;
  }
  const targets = control.filter((e) => e.from === branching && e.branch === branch).map((e) => e.to);
  const filling = data.filter((e) => e.to === gateId && e.input === choice.rowsFrom).map((e) => e.from);
  const again = targets.length === 1 ? reachedFrom(targets[0]) : new Set<string>();
  if (!filling.some((id) => id !== undefined && again.has(id) && reachedFrom(id).has(gateId))) {
    return `does not ask for the list again: branch "${branch}" of "${branching}" must lead to the node that fills "${choice.rowsFrom}" and from there back to this gate`;
  }
  return [...again].filter((id) => id !== gateId && reachedFrom(id).has(gateId));
}

/**
 * cinatra#5666: the `$component_ref` values at the root flow's own positions:
 * `nodes[]`, `control_flow_connections[].from_node` / `.to_node` and
 * `data_flow_connections[].source_node` / `.destination_node`.
 */
function readRootPositionRefs(root: Record<string, unknown>): string[] {
  const refOf = (v: unknown) => (v && typeof v === "object" ? (v as { $component_ref?: unknown }).$component_ref : undefined);
  const list = (key: string) => (Array.isArray(root[key]) ? (root[key] as unknown[]) : []);
  const edge = (e: unknown, a: string, b: string) => {
    const o = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
    return [refOf(o[a]), refOf(o[b])];
  };
  return [
    ...list("nodes").map(refOf),
    ...list("control_flow_connections").flatMap((e) => edge(e, "from_node", "to_node")),
    ...list("data_flow_connections").flatMap((e) => edge(e, "source_node", "destination_node")),
  ].filter((r): r is string => typeof r === "string");
}

// Exported (private) to silence "unused" if we end up not referencing them directly.
// These are currently used via the flowSchema composition inline; kept as individual
// declarations for readability and future per-node validation expansion.
void startNodeSchema;
void agentNodeSchema;
void endNodeSchema;
void inputMessageNodeStepSchema;

// ---------------------------------------------------------------------------
// Per-agent llm_config / toolboxes / A2A connection_config schemas
// ---------------------------------------------------------------------------

const llmConfigSchema = z.object({
  component_type: z.literal("OpenAiConfig"),
  id: z.string(),
  name: z.string().optional(),
  model_id: z.string(),
  api_type: z.enum(["chat_completions", "responses"]).optional(),
}).passthrough();

const streamableHttpTransportSchema = z.object({
  component_type: z.literal("StreamableHTTPTransport"),
  id: z.string(),
  name: z.string().optional(),
  url: z.string(),
}).passthrough();

const mcpToolBoxSchema = z.object({
  component_type: z.literal("MCPToolBox"),
  id: z.string(),
  name: z.string().optional(),
  client_transport: streamableHttpTransportSchema,
}).passthrough();

const a2aConnectionConfigSchema = z.object({
  component_type: z.literal("A2AConnectionConfig"),
  id: z.string(),
  name: z.string().optional(),
  timeout: z.number().int().positive(),
  verify: z.boolean(),
}).passthrough();

// Suppress unused-import lint on these new schemas; they are applied at
// extraction time (not via flowSchema composition) so Zod doesn't validate
// new-shape unknowns against the root schema — same pattern as
// `void startNodeSchema;` above.
void llmConfigSchema;
void streamableHttpTransportSchema;
void mcpToolBoxSchema;
void a2aConnectionConfigSchema;

const controlFlowEdgeSchema = z.object({
  component_type: z.literal("ControlFlowEdge"),
  name: z.string(),
  id: z.string().optional(),
  description: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  from_node: componentRefSchema,
  to_node: componentRefSchema,
  from_branch: z.string().nullable().optional(), // missing/null are both valid default
});

const dataFlowEdgeSchema = z.object({
  component_type: z.literal("DataFlowEdge"),
  name: z.string(),
  id: z.string().optional(),
  description: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  source_node: componentRefSchema,
  source_output: z.string(),
  destination_node: componentRefSchema,
  destination_input: z.string(),
});

// ParallelFlowNode.
// Container node that executes its `subflows[]` concurrently and joins
// their outputs. From the OAS 26.1.0 spec; see
// https://oracle.github.io/agent-spec/development/agentspec/language_spec_26_1_0.html
// — `subflows` is `List[Flow]` where `Flow = BaseFlow | ComponentReference`.
// The node itself is structural — it does NOT contribute an approvalPolicy
// step. Each subflow's child AgentNode / InputMessageNode / FlowNode
// contributes normally via recursive expansion (deferred to a follow-up;
// the spike's synthetic OAS contains only ApiNodes inside subflows, which
// are non-steppable). The runtime executes ParallelFlowNode natively via
// wayflowcore's ParallelFlowStep in `docker/wayflow/agent_loader.py`'s
// AgentSpecLoader path — no Cinatra-side execution translation needed.
//
// Defensive guard: ParallelFlowNode is NOT added to COMPONENT_TYPES_HANDLED
// because it never appears as a steppable approval entry. If a future
// change includes it in `steppableNodeIds`, the assertion in the map body
// will catch it with a clear error message.
//
// Spec-aligned `subflows` shape: accept either component refs (the common
// authoring pattern in Cinatra — keeps inner Flow definitions in
// `$referenced_components`) or inline `BaseFlow` objects (for completeness
// per the spec). The inline option uses `z.unknown()` because Zod can't
// trivially express the recursive Flow shape without a lazy ref to
// `flowSchema` (and Flow has required top-level fields like
// `agentspec_version` that an inline subflow may legitimately omit).
const parallelFlowNodeSchema = z.object({
  component_type: z.literal("ParallelFlowNode"),
  id: z.string().optional(),
  name: z.string(),
  description: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional(),
  inputs: z.array(propertySchema).nullable().optional(),
  outputs: z.array(propertySchema).nullable().optional(),
  subflows: z.array(z.union([componentRefSchema, z.record(z.string(), z.unknown())])).min(1),
}).passthrough();

/**
 * Post-pass validation for `$referenced_components`: walks the components
 * map and validates each entry against its discriminating `component_type`
 * where Cinatra has a strict schema. Today the only added strict component
 * is `ParallelFlowNode` — other component types remain loosely typed via
 * the parent `flowSchema.$referenced_components: z.record(string, unknown)`
 * and are validated at usage sites. This function gives Cinatra a hook
 * to tighten validation gradually without rewriting `flowSchema`.
 */
function validateReferencedComponents(
  parsed: Record<string, unknown>,
): string[] {
  const refs = parsed.$referenced_components;
  if (refs === null || refs === undefined || typeof refs !== "object") return [];
  const errors: string[] = [];
  for (const [id, comp] of Object.entries(refs as Record<string, unknown>)) {
    if (comp === null || typeof comp !== "object") continue;
    const ct = (comp as { component_type?: unknown }).component_type;
    if (ct === "ParallelFlowNode") {
      const r = parallelFlowNodeSchema.safeParse(comp);
      if (!r.success) {
        for (const issue of r.error.issues) {
          errors.push(
            `$referenced_components.${id}.${issue.path.join(".")}: ${issue.message}`,
          );
        }
      }
    }
  }
  return errors;
}

const flowSchema = z.object({
  agentspec_version: z.literal(OAS_AGENTSPEC_VERSION),
  component_type: z.literal("Flow"),
  id: z.string(),
  name: z.string(),
  metadata: z.object({
    cinatra: z
      .object({
        // Accept both legacy ("leaf"/"orchestrator") and
        // OAS-aligned ("node"/"flow") type values. The TS dispatch layer maps
        // both to the same Python graphs via TYPE_TO_GRAPH.
        type: z.enum(OAS_CINATRA_TYPES),
        hitlScreens: z.array(z.string()).optional(),
      })
      .passthrough(),
  }),
  inputs: z.array(propertySchema),
  outputs: z.array(propertySchema),
  start_node: componentRefSchema,
  nodes: z.array(componentRefSchema),
  control_flow_connections: z.array(controlFlowEdgeSchema),
  data_flow_connections: z.array(dataFlowEdgeSchema).optional(),
  $referenced_components: z.record(z.string(), z.unknown()),
});

export function validateOasFlowStructural(parsed: Record<string, unknown>): string[] {
  const result = flowSchema.safeParse(parsed);
  const topLevel = result.success
    ? []
    : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  // After top-level structural check, validate strictly-typed components
  // inside `$referenced_components` (currently only `ParallelFlowNode`).
  // Always run this pass — even when the top-level check fails — so authors
  // see all structural errors at once rather than playing whack-a-mole.
  const referenced = validateReferencedComponents(parsed);
  return [...topLevel, ...referenced];
}

// ---------------------------------------------------------------------------
// Export-side OAS repair (cinatra#2645)
// ---------------------------------------------------------------------------
//
// agent_export ships the canonical on-disk `cinatra/oas.json` byte-for-byte,
// and that file is not always written by the validated `agent_source_write`
// path. Wayflow-style writers (the Oracle agent-spec exporter and documents
// that entered disk through proposal materialization or dev mounts) serialize
// every absent optional field as an explicit `null` and omit
// `metadata.cinatra.type` entirely. This compiler rejects exactly those two
// artifacts (`flowSchema.metadata.cinatra.type` is a REQUIRED enum; the
// connection/port descriptions are `z.string().optional()` — string or
// ABSENT, never null), so export -> re-import was dead for any such agent.
//
// The repair lives HERE, beside the schemas it repairs to, so the exporter
// and the compiler can never diverge — and stays out of the locked
// route-graph module counts (this module is already reachable on every
// locked route, and mcp/handlers.ts sits one line under its own
// file-size-ratchet ceiling). The compiler itself intentionally stays
// strict: the exporter emitting `null` for an optional string is the defect
// (#2645). Repairs are deterministic and idempotent; a document that needs
// no repair is reported `changed: false` so the export keeps shipping the
// original bytes byte-for-byte (the #130 contract).

const OAS_FLOW_TYPE_ENUM = new Set<string>(OAS_CINATRA_TYPES);

export type OasExportNormalization = {
  /** The repaired document (a deep copy) — or the original reference when `changed` is false. */
  doc: Record<string, unknown>;
  /** True when at least one repair fired; false means "ship the original bytes". */
  changed: boolean;
  /** Human-readable record of each repair, for logging/diagnostics. */
  repairs: string[];
};

/** Recursively delete every `description` key whose value is exactly `null`. */
function stripNullDescriptions(value: unknown, path: string, repairs: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => stripNullDescriptions(item, `${path}[${i}]`, repairs));
    return;
  }
  if (value === null || typeof value !== "object") return;
  const rec = value as Record<string, unknown>;
  if ("description" in rec && rec.description === null) {
    delete rec.description;
    repairs.push(`removed null description at ${path || "<root>"}`);
  }
  for (const [key, child] of Object.entries(rec)) {
    stripNullDescriptions(child, path ? `${path}.${key}` : key, repairs);
  }
}

/**
 * Repair an OAS document for export so the archive compiles on import:
 * (1) a Flow document missing (or carrying a non-enum)
 * `metadata.cinatra.type` gets the type derived from its component_type
 * (Flow -> "flow"); (2) every `description: null` is removed recursively.
 * A `null` description carries no information — the compiler treats an
 * absent description as the default everywhere, and the one schema that
 * tolerates `null` (`parallelFlowNodeSchema.description`) treats it
 * identically to absent. Pure and deterministic; the input is never mutated.
 */
export function normalizeOasDocumentForExport(
  parsed: Record<string, unknown>,
): OasExportNormalization {
  const repairs: string[] = [];
  const doc = structuredClone(parsed);

  // (1) metadata.cinatra.type — required by flowSchema at the document root.
  // Derive from component_type (a Flow document is type "flow") when the key
  // is absent, null, or not a valid enum value. An existing valid enum value
  // is never overwritten.
  if (doc.component_type === "Flow") {
    const metadata =
      doc.metadata !== null && typeof doc.metadata === "object" && !Array.isArray(doc.metadata)
        ? (doc.metadata as Record<string, unknown>)
        : undefined;
    const cinatra =
      metadata &&
      metadata.cinatra !== null &&
      typeof metadata.cinatra === "object" &&
      !Array.isArray(metadata.cinatra)
        ? (metadata.cinatra as Record<string, unknown>)
        : undefined;
    const existingType = cinatra?.type;
    if (typeof existingType !== "string" || !OAS_FLOW_TYPE_ENUM.has(existingType)) {
      const target = cinatra ?? {};
      target.type = "flow";
      const metaTarget = metadata ?? {};
      metaTarget.cinatra = cinatra ?? target;
      doc.metadata = metadata ?? metaTarget;
      repairs.push(
        `derived metadata.cinatra.type: "flow" from component_type "Flow" (was ${JSON.stringify(existingType ?? null)})`,
      );
    }
  }

  // (2) description: null — recursively removed everywhere.
  stripNullDescriptions(doc, "", repairs);

  if (repairs.length === 0) {
    return { doc: parsed, changed: false, repairs };
  }
  return { doc, changed: true, repairs };
}

/**
 * String-level wrapper for the export handler: parse, repair, and
 * re-serialize (2-space, trailing newline — the on-disk writer format) ONLY
 * when a repair fired; return the original string otherwise, preserving
 * byte-for-byte fidelity for valid documents. A non-JSON input is returned
 * unchanged — the importer's own JSON parse rejects it with an explicit
 * error.
 */
export function normalizeOasJsonForExport(raw: string): string {
  try {
    const normalized = normalizeOasDocumentForExport(JSON.parse(raw) as Record<string, unknown>);
    return normalized.changed ? JSON.stringify(normalized.doc, null, 2) + "\n" : raw;
  } catch {
    return raw;
  }
}

// ---------------------------------------------------------------------------
// Global registry loader (module-level cache; strict / non-strict modes)
// ---------------------------------------------------------------------------

// Module-level cache keyed by absolute registry path.
// Tests pass their own tmp registryPath per test, so entries never collide.
//
// Production cache-invalidation caveat: entries are never invalidated for the
// lifetime of the Node.js process. The shared registry at
// agents/_shared/cinatra/components.json is expected to change rarely (new
// global component ids are a shared-infrastructure concern). If an operator
// edits the shared registry on a running server, they must restart the dev
// server (or redeploy) to pick up the new components — subsequent compiles
// will otherwise use the stale in-memory snapshot. We deliberately do not
// stat() the file on every load because the hot path compiles many agents and
// an fs.stat per compile adds measurable latency for a rare scenario. If the
// trade-off changes, switch the cache key to `${path}:${stat.mtimeMs}`.
let _registryCache: Map<string, Record<string, unknown>> | null = null;

async function loadGlobalRegistry(
  registryPath?: string,
  { strict = false }: { strict?: boolean } = {},
): Promise<Record<string, unknown>> {
  const path =
    registryPath ?? join(resolveDevExtensionSourceRoot(), "_shared", "cinatra", "components.json");
  if (_registryCache === null) _registryCache = new Map();
  const cached = _registryCache.get(path);
  if (cached !== undefined) return cached;

  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    if (strict) throw new Error(`global registry not found at ${path}: ${(err as Error).message}`);
    console.warn(
      `[oas-compiler] global registry not found at ${path} — proceeding with empty registry`,
    );
    _registryCache.set(path, {});
    return {};
  }

  let parsed: { components?: Record<string, unknown> };
  try {
    parsed = JSON.parse(raw) as { components?: Record<string, unknown> };
  } catch (err) {
    if (strict)
      throw new Error(
        `global registry at ${path} is malformed JSON: ${(err as Error).message}`,
      );
    console.warn(
      `[oas-compiler] global registry at ${path} is malformed JSON — proceeding with empty registry`,
    );
    _registryCache.set(path, {});
    return {};
  }

  const components = parsed.components ?? {};
  _registryCache.set(path, components);
  return components;
}

// @visibleForTesting — not documented in the public API. Tests call this in
// beforeEach so each test's tmp registry is loaded fresh from disk.
export function __resetRegistryCacheForTests(): void {
  _registryCache = null;
}

// ---------------------------------------------------------------------------
// Component reference resolution (local → global → throw; cycle detection)
// ---------------------------------------------------------------------------

function resolveComponentRef(
  id: string,
  localRefs: Record<string, unknown>,
  globalRegistry: Record<string, unknown>,
  visited: Set<string>,
): Record<string, unknown> {
  if (visited.has(id)) throw new Error(`cycle detected at component id ${id}`);
  visited.add(id);
  const local = localRefs[id];
  if (local && typeof local === "object") return local as Record<string, unknown>;
  const global = globalRegistry[id];
  if (global && typeof global === "object") return global as Record<string, unknown>;
  throw new Error(
    `unresolved component ref: ${id} (looked in local $referenced_components and global registry)`,
  );
}

// ---------------------------------------------------------------------------
// inputMapping template variable derivation
// ---------------------------------------------------------------------------

function deriveInputMappingTemplateVar(args: {
  sourceNodeId: string;
  sourceOutput: string;
  sourceNodeType: "StartNode" | "AgentNode" | "EndNode";
  sourceNodeIndex: number; // index in the BFS-ordered node list; -1 for StartNode
  destinationNodeIndex: number;
}): string {
  const {
    sourceNodeId,
    sourceOutput,
    sourceNodeType,
    sourceNodeIndex,
    destinationNodeIndex,
  } = args;

  if (sourceNodeType === "StartNode") {
    return `{{input_params.${sourceOutput}}}`;
  }
  if (sourceNodeIndex === destinationNodeIndex - 1) {
    return `{{child_output.${sourceOutput}}}`;
  }
  return `{{${sourceNodeId}_output.${sourceOutput}}}`;
}

// ---------------------------------------------------------------------------
// Parent/leaf metadata.cinatra merge
// Explicit 5-key projection — do NOT spread.
// a2uiSurfaceIdOverride is CONSUMED here, never re-emitted downstream.
// ---------------------------------------------------------------------------

/**
 * The agentspec nesting of a property's sub-shape, read in one place: `items` at
 * the top level or under `json_schema.items`; for an object, `properties` (and
 * `required`) at the top level or under `json_schema`. The compiled input and
 * output schemas and the optional-step defaults check (cinatra#6415) read it here.
 */
export function readPropertyNesting(prop: {
  type?: unknown;
  items?: unknown;
  properties?: unknown;
  required?: unknown;
  json_schema?: { items?: unknown; properties?: unknown; required?: unknown };
}): { items?: unknown; properties?: Record<string, unknown>; required?: unknown[] } {
  const out: { items?: unknown; properties?: Record<string, unknown>; required?: unknown[] } = {};
  const items = prop.items ?? prop.json_schema?.items;
  if (items) out.items = items;
  const subProperties = prop.properties ?? prop.json_schema?.properties;
  const subRequired = prop.required ?? prop.json_schema?.required;
  // `!Array.isArray` matters: `typeof [] === "object"`, and lifting an array
  // as `properties` would produce a schema whose sub-fields are index keys.
  if (prop.type === "object" && subProperties && typeof subProperties === "object" && !Array.isArray(subProperties)) {
    out.properties = subProperties as Record<string, unknown>;
    if (Array.isArray(subRequired)) out.required = subRequired;
  }
  return out;
}

export function mergeParentLeafCinatra(
  parentCinatra: Record<string, unknown> | undefined,
  leafCinatra: Record<string, unknown> | undefined,
) {
  const p = (parentCinatra ?? {}) as Record<string, unknown>;
  const l = (leafCinatra ?? {}) as Record<string, unknown>;
  return {
    a2uiSurfaceId: (p.a2uiSurfaceIdOverride as string | undefined) ?? (l.a2uiSurfaceId as string | undefined) ?? (p.a2uiSurfaceId as string | undefined),
    renderer: (p.renderer as string | undefined) ?? (l.renderer as string | undefined),
    requiresApproval: (p.requiresApproval as boolean | undefined) ?? (l.requiresApproval as boolean | undefined),
    riskClass: (p.riskClass as string | undefined) ?? (l.riskClass as string | undefined),
    hitlOwnedBy: (p.hitlOwnedBy as "childAgent" | "self" | undefined) ?? (l.hitlOwnedBy as "childAgent" | "self" | undefined),
  };
  // NOTE: a2uiSurfaceIdOverride is intentionally never present in the output.
}

// ---------------------------------------------------------------------------
// Path resolution for the OAS source file (traversal guard)
// ---------------------------------------------------------------------------

// Derive renderer and riskClass from a child agent's own OAS so parent FlowNodes
// don't need to redeclare metadata that belongs to the child.
// Scans the child's $referenced_components for the first InputMessageNode that
// has metadata.cinatra.requiresApproval === true and returns its renderer + riskClass.
function readChildOasRendererInfo(
  packageName: string,
): { renderer?: string; riskClass?: string } | null {
  const lookupArgs = definitionLookupByName(packageName);
  if (!lookupArgs) return null;
  // The directory that decides (cinatra#4920): an old-layout file there is not read.
  const found = findAgentDefinition(lookupArgs);
  if (found?.kind === "oas") {
    try {
      const raw = readFileSync(found.path, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const refs = (parsed["$referenced_components"] ?? {}) as Record<string, Record<string, unknown>>;
      for (const comp of Object.values(refs)) {
        if (comp.component_type !== "InputMessageNode") continue;
        const cinatra = ((comp.metadata as Record<string, unknown> | undefined)?.cinatra ?? {}) as Record<string, unknown>;
        if (cinatra.requiresApproval !== true) continue;
        const renderer = cinatra.renderer as string | undefined;
        const riskClass = cinatra.riskClass as string | undefined;
        if (renderer) return { renderer, riskClass };
      }
    } catch {
      // unreadable or malformed: no renderer info
    }
  }
  return null;
}

// By-name read of an agent definition (cinatra#4920): `cinatra/oas.json` only.
// Returns the arguments of findAgentDefinition (./agent-definition-order), the
// one place that holds the directory order: the first directory with ANY
// definition file decides, and an old-layout file there is the migration error.
function definitionLookupByName(packageName: string): Parameters<typeof findAgentDefinition>[0] | null {
  // Reject anything that contains traversal or NUL at any position in the name.
  if (packageName.includes("..") || packageName.includes("\0")) return null;
  const slug = packageName.split("/").pop();
  if (!slug || slug.includes("..") || slug.includes("/") || slug.includes("\0")) return null;
  // Reject any packageName with more than one "/" separator. The scope-aware
  // convention is `@scope/slug`, but unscoped `slug` is also accepted via the
  // split-pop pattern above. We do not enforce a leading "@" on the scope part —
  // both `@scope/slug` and `foo/bar` map to slug = last segment.
  const parts = packageName.split("/");
  if (parts.length > 2) return null;
  // Vendor-dir probe walks the operator's instance namespace first, then the
  // shipped "cinatra" dir.
  return {
    root: resolveDevExtensionSourceRoot(),
    vendors: compilerVendorDirCandidates(),
    slug,
  };
}

// ---------------------------------------------------------------------------
// Sibling package.json loader
// ---------------------------------------------------------------------------

// Read sibling `<agent>/cinatra.json` (next to package.json,
// NOT inside the cinatra/ subdirectory which holds OAS files). The definition
// is `<agent>/cinatra/oas.json`, so the file is one level above it; no other
// location is probed (cinatra#4920).
// Exported for unit testing — production callers should rely on the compiler
// surfacing this via CompiledAgentOas.cinatraConfig.
export async function readSiblingCinatraJson(
  oasSourcePath: string,
): Promise<CinatraAgentConfig | null> {
  const cfgPath = join(dirname(oasSourcePath), "..", "cinatra.json");
  try {
    const raw = await readFile(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as CinatraAgentConfig;
    // Defensive shape check — drop unknown roots, validate scalar types.
    const out: CinatraAgentConfig = {};
    if (parsed.limits && typeof parsed.limits === "object") {
      const maxRecipients = parsed.limits.maxRecipients;
      if (typeof maxRecipients === "number" && maxRecipients > 0) {
        out.limits = { maxRecipients };
      }
    }
    if (Array.isArray(parsed.requiredConnections)) {
      const conns = parsed.requiredConnections.filter(
        (c): c is { type: string; preferred?: string } =>
          !!c && typeof c === "object" && typeof c.type === "string",
      );
      if (conns.length > 0) out.requiredConnections = conns;
    }
    if (parsed.defaults && typeof parsed.defaults === "object") {
      const senderName = parsed.defaults.senderName;
      if (typeof senderName === "string" || senderName === null) {
        out.defaults = { senderName };
      }
    }
    return out;
  } catch {
    // absent or unreadable: no sibling config
  }
  return null;
}

async function readSiblingPackageJson(
  oasSourcePath: string,
  /** cinatra#5630: the manifest text, read in place of the file beside the source. */
  manifestText?: string,
): Promise<{
  packageName: string | null;
  packageVersion: string | null;
  agentDependencies: Record<string, string>;
  /** `cinatra.produces` extension ids. A READABLE package.json with an
   *  absent/malformed produces block yields [] — the binding parity check
   *  is FAIL-CLOSED against it (a binding then errors). Only an unreadable
   *  package.json (this function returning null) skips parity. */
  produces: string[];
  /** The FULL typed `produces` entries `{extension, objectTypeId?}` (cinatra#1454)
   *  — carries the per-entry objectTypeId so the binding/materialize collectors
   *  can cross-check a binding's declared type against a typed produces entry.
   *  Same fail-closed all-or-nothing parse as `produces`. */
  producesRefs: Array<{ extension: string; objectTypeId?: string }>;
  /** FALSE when the manifest carried a `cinatra.produces` block the tolerant
   *  parse above could not read whole (a non-array, or an entry it had to drop).
   *  `producesRefs` then collapses to [] — indistinguishable from "declares
   *  nothing" — so the mirror-parity check below must NOT compare against it
   *  and call the difference a disagreement (cinatra#3095, convergence). */
  producesReadable: boolean;
  /** The raw `cinatra.lifecycle.regenerate` value (cinatra#4264); `undefined`
   *  when the manifest declares none. Checked at step 10a2. */
  regenerate: unknown;
  /** The raw `cinatra.lifecycle` block (cinatra#4264 A1b); `undefined` when the
   *  manifest declares none. Reported to a writer on request. */
  lifecycle: unknown;
} | null> {
  // The OAS source is `<vendor>/<slug>/cinatra/oas.json`; its package.json is
  // one level above the cinatra/ directory. No other location is probed
  // (cinatra#4920: a flat `<slug>/agent.json` layout is not loaded).
  const pkgPath = join(dirname(oasSourcePath), "..", "package.json");
  try {
    const raw = manifestText ?? (await readFile(pkgPath, "utf8"));
    const parsed = JSON.parse(raw) as {
      name?: unknown;
      version?: unknown;
      cinatra?: {
        agentDependencies?: Record<string, string>;
        produces?: unknown;
        lifecycle?: { regenerate?: unknown };
      };
    };
    // `cinatra.produces` — same tolerant PARSE as
    // readAgentProducesFromPackageManifest (never throws), but the result
    // is FAIL-CLOSED for binding parity: absent or malformed ⇒ [] (a
    // declared binding then errors — production must be declared), never
    // a silent skip (codex round 0).
    let produces: string[] = [];
    let producesRefs: Array<{ extension: string; objectTypeId?: string }> = [];
    // An ABSENT block is readable (it says "nothing"); a present block is
    // readable only when the tolerant parse below keeps every entry.
    let producesReadable = true;
    const producesRaw = parsed.cinatra?.produces;
    if (producesRaw !== undefined && producesRaw !== null && !Array.isArray(producesRaw)) {
      producesReadable = false;
    }
    if (Array.isArray(producesRaw)) {
      const collectedRefs = producesRaw
        .map((r) => {
          if (!r || typeof r !== "object") return null;
          const ext = (r as { extension?: unknown }).extension;
          if (typeof ext !== "string" || ext.length === 0) return null;
          const otid = (r as { objectTypeId?: unknown }).objectTypeId;
          return typeof otid === "string" && otid.length > 0
            ? { extension: ext, objectTypeId: otid }
            : { extension: ext };
        })
        .filter((e): e is { extension: string; objectTypeId?: string } => e !== null);
      // All-or-nothing (fail-closed): a malformed entry drops the whole set so
      // a declared binding then errors rather than passing an unvalidated set.
      if (collectedRefs.length === producesRaw.length) {
        producesRefs = collectedRefs;
        produces = collectedRefs.map((r) => r.extension);
      } else {
        producesReadable = false;
      }
    }
    return {
      packageName: typeof parsed.name === "string" ? parsed.name : null,
      packageVersion: typeof parsed.version === "string" ? parsed.version : null,
      agentDependencies: parsed.cinatra?.agentDependencies ?? {},
      produces,
      producesRefs,
      producesReadable,
      regenerate: parsed.cinatra?.lifecycle?.regenerate,
      lifecycle: parsed.cinatra?.lifecycle,
    };
  } catch {
    // absent or unreadable: no readable sibling manifest
  }
  return null;
}

// ---------------------------------------------------------------------------
// THE PRODUCES MIRROR — parity with the package manifest.
// (Lifecycle D W7, cinatra#3095 — plan §3.4 wave 7 item 2, §6.2 "The produces
// mirror".)
//
// A service description MAY repeat the package manifest's `cinatra.produces`
// block at `metadata.cinatra.produces`. The MANIFEST is the one authority —
// publish, install, the binding/materialize parity above and the run-completion
// materializer all read `package.json#cinatra.produces` and never the mirror —
// so a mirror is a convenience copy for readers of the service description
// alone (the produced-artifact dependency audit reads either source). A copy
// that says something DIFFERENT is a second, silently wrong statement of what
// the agent produces, and it disagreed on two of this fleet's agents.
//
// The rule: when the mirror is present it must be entry-for-entry equal to the
// manifest's block. An ABSENT mirror asserts nothing and stays legal — the
// mirror is optional, its DISAGREEMENT is not. A mirror the compiler cannot
// parse is refused for the same reason a malformed manifest block is
// fail-closed: an unparseable copy is a copy nothing can check.
// ---------------------------------------------------------------------------

/** One `produces` entry as an UNAMBIGUOUS comparison key. A formatted label
 * (`ext (typeId)`) can collide across two different entries, so equality is
 * decided on the JSON tuple and the label is used for the message alone
 * (cinatra#3095, convergence). */
function producesRefKey(ref: { extension: string; objectTypeId?: string }): string {
  return JSON.stringify([ref.extension, ref.objectTypeId ?? null]);
}

/** One `produces` entry, formatted for a human-readable diagnostic. */
function normalizeProducesRef(ref: { extension: string; objectTypeId?: string }): string {
  return `${ref.extension}${ref.objectTypeId ? ` (${ref.objectTypeId})` : ""}`;
}

function sortedProducesKeys(refs: Array<{ extension: string; objectTypeId?: string }>): string[] {
  return refs.map(producesRefKey).sort();
}

function sortedProducesLabels(refs: Array<{ extension: string; objectTypeId?: string }>): string[] {
  return refs.map(normalizeProducesRef).sort();
}

/**
 * Compare a service description's `metadata.cinatra.produces` MIRROR with the
 * sibling manifest's `cinatra.produces` entries. Pure and exported so the
 * negative fixture can drive it directly as well as through the compiler.
 *
 * Returns `{ ok: true }` when the mirror is absent, or present and equal.
 */
export function compareAgentProducesMirror(
  mirrorRaw: unknown,
  manifestRefs: Array<{ extension: string; objectTypeId?: string }>,
  manifestReadable = true,
): { ok: true } | { ok: false; error: string } {
  if (mirrorRaw === undefined || mirrorRaw === null) return { ok: true };
  // The manifest block itself did not survive the tolerant parse, so
  // `manifestRefs` is [] for a reason that has nothing to do with the mirror.
  // Comparing against it would report a FAITHFUL mirror as a disagreement and
  // name the wrong side. Refuse — fail-closed, like every other unreadable
  // declaration here — and say which side is unreadable (cinatra#3095).
  if (!manifestReadable) {
    return {
      ok: false,
      error:
        "package.json cinatra.produces could not be read whole (it is not an array, or it " +
        "carries an entry without a non-empty `extension`), so the mirror at " +
        "metadata.cinatra.produces cannot be checked against it. Fix the MANIFEST block first — " +
        "it is the authority.",
    };
  }
  if (!Array.isArray(mirrorRaw)) {
    return {
      ok: false,
      error:
        "metadata.cinatra.produces is not an array — a mirror the compiler cannot read is a mirror " +
        "nothing can check; remove it or write it as the manifest's produces array",
    };
  }
  const mirrorRefs: Array<{ extension: string; objectTypeId?: string }> = [];
  for (const entry of mirrorRaw) {
    if (!entry || typeof entry !== "object") {
      return {
        ok: false,
        error: "metadata.cinatra.produces carries an entry that is not an object",
      };
    }
    const ext = (entry as { extension?: unknown }).extension;
    if (typeof ext !== "string" || ext.length === 0) {
      return {
        ok: false,
        error: "metadata.cinatra.produces carries an entry without a non-empty `extension`",
      };
    }
    const otid = (entry as { objectTypeId?: unknown }).objectTypeId;
    if (otid !== undefined && (typeof otid !== "string" || otid.length === 0)) {
      return {
        ok: false,
        error: `metadata.cinatra.produces entry "${ext}" carries a non-string \`objectTypeId\``,
      };
    }
    mirrorRefs.push(
      typeof otid === "string" && otid.length > 0 ? { extension: ext, objectTypeId: otid } : { extension: ext },
    );
  }
  const mirrorKeys = sortedProducesKeys(mirrorRefs);
  const manifestKeys = sortedProducesKeys(manifestRefs);
  if (mirrorKeys.length === manifestKeys.length && mirrorKeys.every((v, i) => v === manifestKeys[i])) {
    return { ok: true };
  }
  const mirror = sortedProducesLabels(mirrorRefs);
  const manifest = sortedProducesLabels(manifestRefs);
  return {
    ok: false,
    error:
      `the service description's produces mirror disagrees with the package manifest:\n` +
      `  cinatra/oas.json metadata.cinatra.produces: [${mirror.join(", ") || "(empty)"}]\n` +
      `  package.json cinatra.produces:              [${manifest.join(", ") || "(empty)"}]\n` +
      `  The manifest is the authority. Make the mirror equal to it, or delete the mirror.`,
  };
}

// ---------------------------------------------------------------------------
// `/api/llm-bridge` ApiNode injection
//
// The OAS bridge route reads `cinatra_llm` from each ApiNode's body
// to decide which provider/model/capability to honour at runtime. Authored
// OAS files never write that block by hand — they declare a single
// `metadata.cinatra.llm` at the root and rely on this compiler pass to fan
// it out to every bridge-targeting ApiNode (top-level AND any FlowNode-
// embedded subflow). When `metadata.cinatra.llm` is absent we intentionally
// inject nothing, preserving byte-for-byte back-compat for authored outputs
// without LLM metadata.
//
// The walker MUST recurse into Flow subflows reachable via
// FlowNode `subflow.$component_ref`. In the email-outreach-agent OAS, five
// Flow components live at `$referenced_components` next to the FlowNodes that
// reference them; each Flow has its OWN `$referenced_components` containing
// nested ApiNodes targeting `/api/llm-bridge`. Skipping the recursion silently
// strips the OAS's LLM preference for any branch routed through a subflow.
// ---------------------------------------------------------------------------

const LLM_BRIDGE_PATH = "/api/llm-bridge";
const INJECT_MAX_DEPTH = 16;

/**
 * Accepts:
 *   - "/api/llm-bridge"                       (exact relative form)
 *   - "{{CINATRA_BASE_URL}}/api/llm-bridge"   (template literal — current
 *                                              authored shape across all OAS
 *                                              files; verified against
 *                                              extensions/cinatra-ai/email-drafting-
 *                                              agent and email-outreach-agent)
 *   - any absolute URL ending in "/api/llm-bridge"
 *
 * The `-stream` variant is not supported because that route does not exist.
 */
function targetsLlmBridge(url: unknown): boolean {
  if (typeof url !== "string") return false;
  if (url === LLM_BRIDGE_PATH) return true;
  if (url.endsWith(`{{CINATRA_BASE_URL}}${LLM_BRIDGE_PATH}`)) return true;
  return url.endsWith(LLM_BRIDGE_PATH);
}

/**
 * Recursively walk an OAS Flow document and inject `cinatra_llm` into every
 * ApiNode whose `url` targets `/api/llm-bridge`. Mutates in place.
 *
 * Traversal contract:
 *   1. Visit every entry in `oas.$referenced_components`. For each entry
 *      where `component_type === "ApiNode"` and `targetsLlmBridge(entry.url)`,
 *      set `entry.data.cinatra_llm = { ...llmMetadata }` (fresh shallow clone
 *      per node so a runtime mutation in one ApiNode doesn't ripple).
 *   2. For every entry where `component_type === "Flow"` recurse into its own
 *      `$referenced_components` and apply the same rule. (Subflow components
 *      live at the same root level as the FlowNodes that reference them via
 *      `subflow.$component_ref`; their own `$referenced_components` carry the
 *      nested ApiNodes.)
 *   3. If a node already declares `data.cinatra_llm` (synthetic / hand-
 *      authored override) it is preserved — the injector is non-destructive.
 *
 * No-ops when `llmMetadata` is undefined to preserve existing compiled output.
 *
 * Throws an Error referencing the OAS-COMPILE family of failures when the
 * traversal exceeds INJECT_MAX_DEPTH levels. The current compile pipeline
 * uses string-based `{ ok: false, error }` returns rather than custom error
 * classes; the throw flows through `compileOasAgentJson`'s outer surface.
 */
export function injectCinatraLlmIntoApiNodes(
  compiledFlow: Record<string, unknown>,
  llmMetadata: OasCinatraLlm | undefined,
): void {
  if (llmMetadata === undefined) return;

  function visitContainer(
    container: Record<string, unknown> | undefined,
    depth: number,
  ): void {
    if (!container) return;
    if (depth > INJECT_MAX_DEPTH) {
      throw new Error(
        `injectCinatraLlmIntoApiNodes: traversal exceeded MAX_DEPTH=${INJECT_MAX_DEPTH}; possible pathological OAS input`,
      );
    }
    for (const [, entry] of Object.entries(container)) {
      if (!entry || typeof entry !== "object") continue;
      const node = entry as Record<string, unknown>;
      const compType = node.component_type;

      if (compType === "ApiNode" && targetsLlmBridge(node.url)) {
        // Ensure `data` exists as an object before assignment — authored
        // ApiNodes always carry one, but a synthetic fixture without
        // `data` must not crash the walker.
        const data =
          (node.data && typeof node.data === "object"
            ? (node.data as Record<string, unknown>)
            : ((node.data = {}), node.data as Record<string, unknown>));
        if (data.cinatra_llm === undefined) {
          // Shallow clone of the metadata object so per-node mutation
          // does not ripple. The OasCinatraLlm shape is flat — three
          // optional string fields — so spread suffices.
          data.cinatra_llm = { ...llmMetadata };
        }
        continue;
      }

      if (compType === "Flow") {
        const nestedRefs = node.$referenced_components;
        if (nestedRefs && typeof nestedRefs === "object") {
          visitContainer(nestedRefs as Record<string, unknown>, depth + 1);
        }
      }
    }
  }

  const rootRefs = compiledFlow.$referenced_components;
  if (rootRefs && typeof rootRefs === "object") {
    visitContainer(rootRefs as Record<string, unknown>, 0);
  }
}

/**
 * Recursively walk an OAS Flow document
 * and propagate `metadata.cinatra.toolboxes` onto every bridge-targeting
 * ApiNode's `data.toolbox_ids`. Mirrors the traversal contract of
 * injectCinatraLlmIntoApiNodes (top-level + nested Flow components).
 *
 * Non-destructive: an existing `data.toolbox_ids` declaration wins (operator
 * override). Built-in tool names (`"web_search"`) and MCP IDs (`"cinatra-mcp"`,
 * external MCP server ids) coexist in the same list; the bridge route handler
 * partitions them at runtime.
 */
export function propagateToolboxesIntoApiNodes(
  compiledFlow: Record<string, unknown>,
  toolboxes: readonly string[],
): void {
  if (toolboxes.length === 0) return;

  function visitContainer(
    container: Record<string, unknown> | undefined,
    depth: number,
  ): void {
    if (!container) return;
    if (depth > INJECT_MAX_DEPTH) {
      throw new Error(
        `propagateToolboxesIntoApiNodes: traversal exceeded MAX_DEPTH=${INJECT_MAX_DEPTH}`,
      );
    }
    for (const [, entry] of Object.entries(container)) {
      if (!entry || typeof entry !== "object") continue;
      const node = entry as Record<string, unknown>;
      const compType = node.component_type;

      if (compType === "ApiNode" && targetsLlmBridge(node.url)) {
        const data =
          (node.data && typeof node.data === "object"
            ? (node.data as Record<string, unknown>)
            : ((node.data = {}), node.data as Record<string, unknown>));
        if (data.toolbox_ids === undefined) {
          data.toolbox_ids = [...toolboxes];
        }
        continue;
      }

      if (compType === "Flow") {
        const nestedRefs = node.$referenced_components;
        if (nestedRefs && typeof nestedRefs === "object") {
          visitContainer(nestedRefs as Record<string, unknown>, depth + 1);
        }
      }
    }
  }

  const rootRefs = compiledFlow.$referenced_components;
  if (rootRefs && typeof rootRefs === "object") {
    visitContainer(rootRefs as Record<string, unknown>, 0);
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type CompiledAgentOasLlmConfig = {
  modelId: string;
  apiType?: "chat_completions" | "responses";
};

export type CompiledAgentOasToolbox = {
  id: string;
  url: string;
};

export type CompiledAgentOasConnectionConfig = {
  timeout: number;
  verify: boolean;
};

export type CompiledAgentOasStep = {
  // Runtime-neutral node-type discriminator. Defaults to
  // "agent" for AgentNode-derived steps and the StartNode setup step (which
  // is implicit and shares the agent execution path). InputMessageNode steps
  // compile to "input_message" with `inputMessageField`/`inputMessageSchema`
  // populated and `requiresApproval = true`.
  nodeType?: "agent" | "input_message";
  stepNumber: number;
  riskClass?: string;
  requiresApproval: boolean;
  // Author override for side-effects gating. When set, wins
  // over riskClass-based inference in collectGatedSteps. Optional; default is
  // to infer from riskClass via SIDE_EFFECT_PATTERNS.
  //   true  → step is gated regardless of riskClass match
  //   false → step is NOT gated even if riskClass matches a pattern (dry-run preview)
  //   undef → fall through to pattern matching
  sideEffects?: boolean;
  xRenderer?: string;
  description?: string;
  name?: string;
  a2uiSurfaceId?: string;
  hitlOwnedBy?: "childAgent" | "self";
  gateCount?: number;
  skipLlm?: boolean;
  childAgent?: {
    packageName: string;
    inputMapping: Record<string, string>;
  };
  connectionConfig?: CompiledAgentOasConnectionConfig;
  // #839: false ONLY on a metadata-only FlowNode gateStep — one whose wrapped
  // subflow never fires a non-context runtime HITL pause (proved structurally
  // at compile time). Such a step carries an `xRenderer` for the stepper but
  // must NOT consume a renderer-gate index slot, else it misroutes the next
  // real reviewer gate (e.g. blog-pipeline's idea_selection_gate). Unset (the
  // default) means "fires / unknown" and the step is INCLUDED — see
  // stepFiresRendererGate in orchestrator-gate-predicate.ts.
  firesRendererGate?: boolean;
  // InputMessageNode projection fields.
  inputMessageField?: string;
  inputMessageSchema?: Record<string, unknown>;
  // Artifact-review gate marker (cinatra#1796, epic #1620 S13). Set ONLY on an
  // InputMessageNode gate whose `metadata.cinatra.artifactReview.targetsInput`
  // names the flow input carrying the immutable review targets. At runtime the
  // `input-required` interrupt reads this to PIN the run's review targets (via
  // `emitArtifactReviewGate`) and route the human to the generic artifact-review
  // surface instead of the legacy reviewer envelope. Absent (the default) means
  // the gate is an ordinary HITL gate and every code path stays byte-identical.
  artifactReviewTargetsInput?: string;
  // cinatra#4457: set ONLY on an InputMessageNode gate whose
  // `metadata.cinatra.surfaceGateInputs` is strictly `true`, and on a FlowNode
  // step (a gateStep or the plain step) whose INLINED subflow holds such a gate
  // (subflowSurfaceGateInputKeys). It lists the titles of the gate's declared
  // inputs: the keys of the one JSON object the WayFlow loader writes as that
  // gate's message (for a FlowNode step, the keys of every such gate in the
  // subflow). At runtime a run input never fills one of these keys in the review
  // values (gate-keys-not-from-run-inputs.ts). Absent (the default) leaves
  // every other gate byte-identical.
  surfaceGateInputKeys?: string[];
  // cinatra#5666: ONLY on a root gate that declares `metadata.cinatra.choice`,
  // with that gate's node id (a pause reads the rows from the message the
  // runtime signed as that node's own). Absent leaves the gate byte-identical.
  choice?: CompiledChoiceDeclaration;
  choiceGateNode?: string;
  // cinatra#5291: ONLY on a root InputMessageNode gate whose node id no other
  // pause can be signed with; a pause signed with this node is placed on this
  // step (placePauseByNode). Absent: the pause is placed by position.
  pauseNode?: string;
  // cinatra#5971: ONLY on a root InputMessageNode gate whose
  // `metadata.cinatra.drawingHintFrom` names one of its declared inputs: the
  // place of the step's drawing hint (readPausedStepDrawingHintFrom). Absent:
  // the step has no hint. Absent leaves the gate byte-identical.
  drawingHintFrom?: string;
  // cinatra#6415: ONLY on a root step whose node declares `metadata.cinatra.optional`
  // (checked by checkOptionalSteps): the failures it tolerates and the defaults the
  // following steps receive. Absent leaves the step byte-identical.
  optional?: CompiledOptionalStep;
};

export type CompiledAgentOas = {
  approvalPolicy: { steps: CompiledAgentOasStep[] };
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  prompt: string | null;
  packageName: string | null;
  packageVersion: string | null;
  agentDependencies: Record<string, string>;
  // Both legacy and OAS-aligned values pass through.
  type: "leaf" | "orchestrator" | "node" | "flow";
  compiledPlan: [];
  hitlScreens: string[];
  llmConfig: CompiledAgentOasLlmConfig | null;
  toolboxes: CompiledAgentOasToolbox[];
  // Open Agent Specification (OAS) format version this definition
  // declares (e.g. "26.1.0"). Surfaced from the top-level `agentspec_version`
  // field so downstream layers can stamp run-context provenance into objects.
  agentSpecVersion: string | null;
  // Trigger gate metadata. Persisted to
  // agent_templates.trigger_mode + agent_templates.gated_steps; read by
  // the runtime gate and UI. triggerMode is derived from
  // runtime classification: wayflow + cinatra-linear → "full" (statically
  // analyzable per-step), all others → "start-only" (conservative). For
  // "start-only", gatedSteps is always [] — the runtime cannot use them.
  triggerMode: TriggerMode;
  gatedSteps: GatedStep[];
  // Declarative artifact-binding presence (cinatra#923 grammar, cinatra#2498
  // persisted authority): true when THIS compile found at least one
  // `outputs[].cinatra.artifact` binding. Persisted to
  // agent_templates.has_artifact_bindings by every install/recompile writer;
  // read by the run-completion materializer BEFORE any registry call, so a
  // registry outage only fails runs whose packages actually declare bindings.
  hasArtifactBindings: boolean;
  // The EXECUTED artifact-binding declaration (cinatra#3208): the normalized
  // bindings THIS compile collected plus the typed `cinatra.produces` refs they
  // were validated against. Persisted (serialized) to
  // agent_templates.artifact_bindings by every install/recompile writer and read
  // back by the run-completion materializer INSTEAD of re-reading the package
  // registry, so materialization can never resolve a declaration the run did not
  // execute. `null` when the sibling package.json was not readable (builder
  // path): binding <-> produces parity was then never established and the typed
  // produces refs the materializer resolves declared types through are unknown,
  // so nothing is persisted and the materializer keeps its pre-#3208 fallback.
  artifactBindings: PersistedArtifactBindingDeclaration | null;
  // cinatra#4150: the ids of the top-level flow nodes declared
  // `metadata.cinatra.publishes: true`, in node order. Persisted (serialized) to
  // agent_templates.publishing_steps by the install, import, seed and recompile
  // writers. The list is for a later consumer that is to stop the run in front
  // of each of them until a person decides; nothing reads it to stop a run yet.
  publishingSteps: string[];
  // cinatra#4150: the publish card's rows, keyed by declared node id; a node
  // that declares no rows has no key. Persisted to agent_templates.publish_rows
  // by the same writers as publishingSteps.
  publishRows: PublishRows;
  // cinatra#6415: the declarations of the root flow's API steps (ApiNodes) that declare
  // `metadata.cinatra.optional`, by node id. Such a step is no compiled step of its own, so its
  // declaration is kept here; a root FlowNode's is on its compiled step (`optional`). Absent when
  // there is none, which leaves the compile byte-identical.
  optionalApiSteps?: Record<string, CompiledOptionalStep>;
  // Sibling cinatra.json metadata: per-agent limits,
  // required connection types, and authoring-time defaults. Operator-tunable
  // overrides will land on agent_install_settings DB table in a follow-up.
  // Null when no cinatra.json sits next to package.json.
  cinatraConfig: CinatraAgentConfig | null;
};

// Sibling `<agent>/cinatra.json` schema (lives next to
// package.json, NOT inside `<agent>/cinatra/` which holds OAS files).
export type CinatraAgentConfig = {
  limits?: { maxRecipients?: number };
  requiredConnections?: Array<{ type: string; preferred?: string }>;
  defaults?: { senderName?: string | null };
};

/** What the compile's own sibling `package.json` read found about
 * `cinatra.lifecycle` (cinatra#4264 A1b), reported only on request
 * (`reportSiblingLifecycle`). `readable: false` = no sibling, or one that does
 * not parse: the writer keeps its stored column. `readable: true` carries the
 * raw block (`undefined` when the manifest declares none: the writer clears). */
export type SiblingLifecycleReading =
  | { readable: false }
  | { readable: true; lifecycle: unknown };

// Discriminated union eliminates mixed null/throw.
export type CompileOasResult =
  | { ok: true; value: CompiledAgentOas; siblingLifecycle?: SiblingLifecycleReading }
  | { ok: false; error: string };

// Exhaustive component_type list for steppable nodes. Adding a new
// component_type to the steppableNodeIds filter without a matching branch in
// the map body produces a compile-time `never` error.
const COMPONENT_TYPES_HANDLED = ["AgentNode", "InputMessageNode", "FlowNode", "TriggerWaitNode"] as const;
type HandledComponentType = (typeof COMPONENT_TYPES_HANDLED)[number];

function assertHandledComponentType(
  t: string,
  location: string,
): asserts t is HandledComponentType {
  if (!(COMPONENT_TYPES_HANDLED as readonly string[]).includes(t)) {
    throw new Error(
      `OAS compile error at ${location}: unhandled component_type "${t}". ` +
        `Update COMPONENT_TYPES_HANDLED + add a matching branch in the steppableNodeIds.map body.`,
    );
  }
}

// cinatra#4457: the keys of every value-surfacing gate inside a FlowNode's
// wrapped subflow. A gate in a subflow reaches the root approval policy only as
// a step of its FlowNode (a gateStep, or the plain FlowNode step), so that step
// lists the declared input titles of every InputMessageNode in the INLINED
// subflow whose `metadata.cinatra.surfaceGateInputs` is strictly `true` (the
// loader's identity), at any depth and in any position. The
// host cannot tell which gate of the subflow paused, so every step of the
// FlowNode lists the keys of all of them. When the ref is absent or not
// inlined, there are no keys and the step is as before (no list).
function subflowSurfaceGateInputKeys(
  subflowRef: string | undefined,
  localRefs: Record<string, unknown>,
): string[] {
  if (!subflowRef) return [];
  const subflow = localRefs[subflowRef];
  if (!subflow || typeof subflow !== "object") return [];
  const keys: string[] = [];
  const visit = (o: unknown): void => {
    if (o === null || typeof o !== "object") return;
    if (Array.isArray(o)) {
      for (const v of o) visit(v);
      return;
    }
    const node = o as Record<string, unknown>;
    if (node["component_type"] === "InputMessageNode") {
      const cin =
        ((node["metadata"] as { cinatra?: Record<string, unknown> } | undefined)?.cinatra) ??
        {};
      if (cin["surfaceGateInputs"] === true) {
        const inputs = node["inputs"];
        const titles = Array.isArray(inputs)
          ? (inputs as unknown[]).map((i) =>
              i !== null && typeof i === "object" ? (i as { title?: unknown }).title : undefined,
            )
          : [];
        for (const k of readKeyList(titles)) if (!keys.includes(k)) keys.push(k);
      }
    }
    for (const v of Object.values(node)) visit(v);
  };
  visit(subflow);
  return keys;
}

// #839: does a FlowNode's wrapped subflow fire a real (non-context) runtime
// HITL pause? A subflow pauses at runtime only where it declares an
// InputMessageNode with `metadata.cinatra.requiresApproval === true`. The one
// pause of a flow that a context marker wraps (`contextFlows`, cinatra#5996: the
// one reading, `readContextFlows`) is the host's context pause and is EXCLUDED
// here; every other pause of that flow counts. Only structural nesting is read
// (NESTING_KEYS): what a step's payload holds is data, neither a marker nor a
// pause. A context pause is handled transparently at runtime by the #824
// renderer-gate index (payload-shape detection) and never consumes a
// renderer-gate slot, so it must not count as a "real reviewer pause" that
// would keep a FlowNode's review gateSteps alive. What a gate is called never
// makes it a context pause.
//
// Used to distinguish a genuine review gateStep (email-outreach: subflow has
// recipients-review_gate / drafts-approval_gate) from a metadata-only phantom
// (blog-pipeline: subflows only emit ctx-* context-selector gates, so the
// authored review gateSteps never actually pause). `subflow` is the flow the
// FlowNode holds (resolveHeldComponent: in place, or by a reference in either
// form the loader accepts); when it holds none we return true (safe default:
// treat as firing so a real gate is never dropped).
// The flow's own graph keys, and the ends of an edge: the only holders a
// marked flow read whole may carry.
const CONTEXT_FLOW_GRAPH_KEYS: ReadonlySet<string> = new Set(["start_node", "nodes", "control_flow_connections", "data_flow_connections", "$referenced_components"]);
const EDGE_END_KEYS: ReadonlySet<string> = new Set(["from_node", "to_node", "source_node", "destination_node"]);

// cinatra#5996: the one pause of a marked flow that the compiler reads whole, or
// null. ONE deep walk (`forEachValueDeep`) visits every value of the flow at
// every depth, under every key, payload included, objects and arrays of any
// nesting. The flow is whole only when that walk finds nothing but:
//   * the flow's plain graph: its `start_node`, each item of its `nodes`, and
//     the ends of each edge its `control_flow_connections` and
//     `data_flow_connections` list, each a reference, in either form, to a
//     component of the flow's own `$referenced_components`;
//   * the components of that own `$referenced_components`, none of which holds
//     anything through a structural holder (NESTING_KEYS);
//   * exactly one pause.
// Any other reference (`$component_ref`, in any form and position), any other
// holder key, a flow written in place, or a second pause, at any depth, makes
// the flow firing: the walk follows no reference, so what one names is not read.
function contextPauseOfWholeFlow(
  flow: Record<string, unknown>,
  isPause: (node: Record<string, unknown>) => boolean,
): object | null {
  const refsMap = flow["$referenced_components"];
  const local = refsMap !== null && typeof refsMap === "object" && !Array.isArray(refsMap) ? (refsMap as Record<string, unknown>) : {};
  const plainRefs = new Set<object>();
  let whole = true;
  /** A plain graph position: it must hold one reference to a component of the flow's own. */
  const plainRef = (value: unknown): void => {
    const id = componentRefId(value);
    const single = typeof value === "string" || (value !== null && typeof value === "object" && Object.keys(value).length === 1);
    if (id === null || !single || !Object.prototype.hasOwnProperty.call(local, id)) whole = false;
    else if (typeof value === "object" && value !== null) plainRefs.add(value);
  };
  const listOf = (key: string): unknown[] => {
    if (!(key in flow)) return [];
    const list = flow[key];
    if (!Array.isArray(list)) whole = false;
    return Array.isArray(list) ? list : [];
  };
  if ("start_node" in flow) plainRef(flow["start_node"]);
  listOf("nodes").forEach(plainRef);
  const edges = new Set<object>();
  for (const key of ["control_flow_connections", "data_flow_connections"]) {
    for (const edge of listOf(key)) {
      if (edge === null || typeof edge !== "object" || Array.isArray(edge)) {
        whole = false;
        continue;
      }
      edges.add(edge);
      for (const end of EDGE_END_KEYS) if (end in edge) plainRef((edge as Record<string, unknown>)[end]);
    }
  }
  const pauses: object[] = [];
  forEachValueDeep(flow, (value) => {
    if (!whole) return false;
    if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
    if (plainRefs.has(value)) return false;
    const node = value as Record<string, unknown>;
    if ("$component_ref" in node || (node !== flow && node["component_type"] === "Flow")) {
      whole = false;
      return false;
    }
    if (node !== refsMap) {
      for (const key of NESTING_KEYS) {
        if (!(key in node)) continue;
        if ((node === flow && CONTEXT_FLOW_GRAPH_KEYS.has(key)) || (edges.has(node) && EDGE_END_KEYS.has(key))) continue;
        whole = false;
        return false;
      }
    }
    if (isPause(node)) pauses.push(node);
    return true;
  });
  return whole && pauses.length === 1 ? pauses[0]! : null;
}

// `anyPause`: every InputMessageNode of the flow counts, the host's context pause
// and a pause with no approval flag included (cinatra#6050: a retry's way back
// must ask the person nothing, so what is not a renderer gate counts too).
function subflowFiresNonContextRuntimeGate(
  subflow: Record<string, unknown> | null,
  contextFlows: ReadonlySet<object>,
  anyPause = false,
): boolean {
  if (!subflow) return true;
  const isPause = (node: Record<string, unknown>): boolean =>
    node["component_type"] === "InputMessageNode" &&
    (anyPause || ((node["metadata"] as { cinatra?: Record<string, unknown> } | undefined)?.cinatra)?.["requiresApproval"] === true);
  /** The structural children of a node (NESTING_KEYS), `$referenced_components` by its entries. */
  const children = (node: Record<string, unknown>): unknown[] =>
    NESTING_KEYS.map((key) => (key === "$referenced_components" && node[key] !== null && typeof node[key] === "object" ? Object.values(node[key] as object) : node[key]));
  // A context flow holds one pause, the context pause: the run tells it by its
  // payload and gives it no renderer-gate slot. Its pause is left out only when
  // the compiler reads the whole flow (`contextPauseOfWholeFlow`); every other
  // marked flow is read as firing (fail closed), whatever it holds.
  const contextPauses = new Set<object>();
  for (const flow of anyPause ? [] : contextFlows) {
    const pause = contextPauseOfWholeFlow(flow as Record<string, unknown>, isPause);
    if (pause) contextPauses.add(pause);
  }
  let fires = false;
  // The scan reads the flow the review step holds as it is written: it follows
  // no reference out of it. A reference, in either form, that names no component
  // of a flow the scan is inside (the held flow, or a flow within it) could name
  // a real pause the scan never sees, so such a flow is read as firing (fail
  // closed), as a marked flow is.
  const visit = (o: unknown, scopes: readonly Record<string, unknown>[]): void => {
    if (fires || o === null || typeof o !== "object") return;
    if (Array.isArray(o)) {
      for (const v of o) visit(v, scopes);
      return;
    }
    const node = o as Record<string, unknown>;
    const own = node["$referenced_components"];
    const here = node["component_type"] === "Flow" ? [own !== null && typeof own === "object" ? (own as Record<string, unknown>) : {}, ...scopes] : scopes;
    if (isPause(node) && !contextPauses.has(node)) {
      fires = true;
      return;
    }
    for (const key of NESTING_KEYS) {
      if (key === "$referenced_components") continue;
      // Through lists of any nesting (`forEachHeldValue`).
      forEachHeldValue(node[key], (held) => {
        const id = componentRefId(held);
        if (id !== null && !here.some((s) => Object.prototype.hasOwnProperty.call(s, id))) fires = true;
      });
      if (fires) return;
    }
    for (const held of children(node)) visit(held, here);
  };
  visit(subflow, []);
  return fires;
}

// cinatra#4150: the publishing-step declaration. A pack marks the node that
// performs a publication with `metadata.cinatra.publishes: true`; a later
// consumer is to stop the run in front of it (this reader adds no stop). The
// flag is meant only to ADD a stop, so the reader is an allow-list: only the
// literal boolean `true` on a TOP-LEVEL flow node of an action type counts.
// Anything else that carries the key refuses the compile instead of being
// ignored: a non-boolean value, `true` on a node that cannot be the action (or
// inside a nested subflow, where a stop could not be inserted, or on a subflow
// definition or the flow root), and any node id that takes the host's reserved
// gate prefix. `false` is an explicit "writes, but does not publish" and is
// allowed on any node down to INJECT_MAX_DEPTH levels of subflow nesting;
// below that depth any publishes key, `false` included, refuses the compile.
const PUBLISH_GATE_ID_PREFIX = "cinatra_publish_gate__";
// The node kinds that can be the publishing action. Every other kind refuses, a
// kind this compiler does not know and a node with no kind included.
const PUBLISHES_ACTION_KINDS = new Set(["ApiNode", "AgentNode", "FlowNode", "ParallelFlowNode"]);

// Error texts name the field and the node id only, never a value or a kind
// the pack wrote: the id is quoted with JSON escaping and cut at 120 characters,
// and the line and paragraph separators U+2028 and U+2029, which JSON.stringify
// leaves as they are, are escaped too, so the text stays on one line.
function describePublishesType(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "an array" : `a ${typeof value}`;
}
function quoteNodeId(id: string): string {
  return JSON.stringify(id.length > 120 ? `${id.slice(0, 120)}...` : id)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function collectPublishingSteps(
  parsed: Record<string, unknown>,
): { ok: true; steps: string[] } | { ok: false; error: string } {
  const topLevelIds = new Set(
    ((parsed.nodes as Array<{ $component_ref?: unknown }> | undefined) ?? [])
      .map((n) => n?.$component_ref)
      .filter((ref): ref is string => typeof ref === "string"),
  );
  const steps: string[] = [];
  const readPublishes = (owner: unknown): { present: boolean; value?: unknown } => {
    const metadata = (owner as { metadata?: unknown } | null)?.metadata;
    if (!metadata || typeof metadata !== "object") return { present: false };
    const cinatra = (metadata as { cinatra?: unknown }).cinatra;
    if (!cinatra || typeof cinatra !== "object" || !Object.prototype.hasOwnProperty.call(cinatra, "publishes")) {
      return { present: false };
    }
    return { present: true, value: (cinatra as Record<string, unknown>).publishes };
  };

  const root = readPublishes(parsed);
  if (root.present && typeof root.value !== "boolean") {
    return { ok: false, error: `PUBLISHES_MALFORMED: the flow root declares metadata.cinatra.publishes as ${describePublishesType(root.value)}; it must be the JSON boolean true or false` };
  }
  if (root.value === true) {
    return { ok: false, error: `PUBLISHES_MISPLACED: the flow root declares metadata.cinatra.publishes; declare it on the node that publishes` };
  }
  for (const ref of [...topLevelIds, (parsed.start_node as { $component_ref?: unknown } | undefined)?.$component_ref]) {
    if (typeof ref === "string" && ref.startsWith(PUBLISH_GATE_ID_PREFIX)) {
      return { ok: false, error: `RESERVED_NODE_ID: node ${quoteNodeId(ref)} uses the reserved prefix "${PUBLISH_GATE_ID_PREFIX}"` };
    }
  }

  const asNode = (comp: unknown): Record<string, unknown> | null =>
    comp && typeof comp === "object" && !Array.isArray(comp) ? (comp as Record<string, unknown>) : null;
  const childrenOf = (node: Record<string, unknown>): Array<[string | undefined, unknown]> => {
    const children: Array<[string | undefined, unknown]> = [];
    const refs = node.$referenced_components;
    if (refs && typeof refs === "object" && !Array.isArray(refs)) children.push(...Object.entries(refs as Record<string, unknown>));
    const inline = (v: unknown): boolean => !!v && typeof v === "object" && !("$component_ref" in (v as object));
    if (inline(node.subflow)) children.push([undefined, node.subflow]);
    if (Array.isArray(node.subflows)) {
      for (const s of node.subflows) if (inline(s)) children.push([undefined, s]);
    }
    // cinatra#6415: the runtime library's catch node holds the wrapped step under `flow`.
    if (node.component_type === "PluginCatchExceptionNode" && inline(node.flow)) children.push([undefined, node.flow]);
    return children;
  };
  const reservedIdError = (key: string | undefined, node: Record<string, unknown>): string | null => {
    for (const candidate of [key, typeof node.id === "string" ? node.id : undefined]) {
      if (candidate !== undefined && candidate.startsWith(PUBLISH_GATE_ID_PREFIX)) {
        return `RESERVED_NODE_ID: node ${quoteNodeId(candidate)} uses the reserved prefix "${PUBLISH_GATE_ID_PREFIX}"`;
      }
    }
    return null;
  };
  // Below INJECT_MAX_DEPTH levels the reader stops recursing and reads the rest
  // without recursion: a reserved id refuses as at any depth, and any publishes
  // key refuses the compile, since it is not checked that deep. A subtree with
  // neither compiles as before: the depth check runs only for a declaration.
  const belowLimit = (key: string | undefined, comp: unknown): string | null => {
    const stack: Array<[string | undefined, unknown]> = [[key, comp]];
    while (stack.length > 0) {
      const [k, c] = stack.pop()!;
      const node = asNode(c);
      if (!node) continue;
      const reserved = reservedIdError(k, node);
      if (reserved) return reserved;
      if (readPublishes(node).present) {
        return `OAS_NESTING_TOO_DEEP: metadata.cinatra.publishes is declared below ${INJECT_MAX_DEPTH} levels of subflow nesting`;
      }
      stack.push(...childrenOf(node));
    }
    return null;
  };

  const visit = (key: string | undefined, comp: unknown, nested: boolean, depth: number): string | null => {
    const node = asNode(comp);
    if (!node) return null;
    if (depth > INJECT_MAX_DEPTH) return belowLimit(key, node);
    const name = key ?? (typeof node.id === "string" ? node.id : undefined);
    const who = name === undefined ? "an inline subflow" : `node ${quoteNodeId(name)}`;
    const reserved = reservedIdError(key, node);
    if (reserved) return reserved;
    const flag = readPublishes(node);
    if (flag.present && typeof flag.value !== "boolean") {
      return `PUBLISHES_MALFORMED: ${who} declares metadata.cinatra.publishes as ${describePublishesType(flag.value)}; it must be the JSON boolean true or false`;
    }
    if (flag.value === true) {
      if (nested || key === undefined || !topLevelIds.has(key)) {
        return `PUBLISHES_MISPLACED: ${who} declares metadata.cinatra.publishes but is not a top-level node of the flow (a node inside a nested subflow, or a subflow definition); a stop could not be inserted in front of it`;
      }
      if (typeof node.component_type !== "string" || !PUBLISHES_ACTION_KINDS.has(node.component_type)) {
        return `PUBLISHES_MISPLACED: ${who} declares metadata.cinatra.publishes, but only a node of kind ApiNode, AgentNode, FlowNode or ParallelFlowNode can be the publishing action`;
      }
      steps.push(key);
    }
    for (const [childKey, child] of childrenOf(node)) {
      const error = visit(childKey, child, true, depth + 1);
      if (error) return error;
    }
    return null;
  };

  const rootRefs = (parsed.$referenced_components as Record<string, unknown> | undefined) ?? {};
  for (const [key, comp] of Object.entries(rootRefs)) {
    const error = visit(key, comp, false, 0);
    if (error) return { ok: false, error };
  }
  // Node order, not map order: the list follows the flow's `nodes` array.
  const order = [...topLevelIds];
  steps.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return { ok: true, steps };
}

// cinatra#4150: the rows the publish card shows. A declared publishing node may
// add `metadata.cinatra.publishRows`: one to four rows, each over one of the
// node's own inputs (the values the stop surfaces), with a label in the pack's
// own words. A row is a TEXT row, `{ label, input }` (or the same with
// `kind: "text"`, which compiles to exactly that), drawn as the label over one
// plain value; or a LIST row (W4), `{ kind: "list", label, input, columns }`
// with one to four `{ label, field }` columns, drawn as a table over a surfaced
// list of records, `field` naming a key of each record; or an ARTIFACTS row
// (C1b), `{ kind: "artifacts", label, input }`, whose input holds the artifact
// revisions the stop surfaced, drawn through the review-target island, which
// reads them from the decision and proves the run made each one. No other kind compiles:
// a row the card cannot draw would leave a person deciding on content they
// cannot see. The rows are read only; the card decides whether the change is
// made, never what it holds. The key is valid only beside `publishes: true` on
// a top-level node; anywhere else, and in any form but the ones above, it
// refuses the compile. Errors name the field and the node id only, never a
// label, an input or a field the pack wrote.
export type { PublishRowDeclaration } from "./publish-decision-card";
export type PublishRows = PublishRowsMap;
const keysAre = (o: object, keys: string) => Object.keys(o).sort().join(",") === keys;
const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function declaredRowsOf(owner: unknown): { present: boolean; value?: unknown } {
  const metadata = (owner as { metadata?: unknown } | null)?.metadata;
  const cinatra = metadata && typeof metadata === "object" ? (metadata as { cinatra?: unknown }).cinatra : undefined;
  if (!cinatra || typeof cinatra !== "object" || !hasOwn(cinatra, "publishRows")) return { present: false };
  return { present: true, value: (cinatra as Record<string, unknown>).publishRows };
}

// The row maps this compiler produced. A client-callable writer accepts publishRows only as one of these (the same
// object), so a map a caller wrote, valid-looking or not, never bypasses the reader above.
const COMPILED_PUBLISH_ROWS = new WeakSet<object>();

/** True only for a publishRows map that collectPublishRows returned (by identity). */
export function isCompiledPublishRows(value: unknown): boolean {
  return typeof value === "object" && value !== null && COMPILED_PUBLISH_ROWS.has(value);
}

export function collectPublishRows(
  parsed: Record<string, unknown>,
  publishingSteps: readonly string[],
): { ok: true; rows: PublishRows } | { ok: false; error: string } {
  const rootRefs = (parsed.$referenced_components as Record<string, unknown> | undefined) ?? {};
  const allowed = new Map<unknown, string>();
  for (const step of publishingSteps) if (hasOwn(rootRefs, step)) allowed.set(rootRefs[step], step);
  const rows: PublishRows = {};
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    if (Array.isArray(value)) {
      stack.push(...value);
      continue;
    }
    stack.push(...Object.values(value));
    const declared = declaredRowsOf(value);
    if (!declared.present) continue;
    const step = allowed.get(value);
    const id = (value as { id?: unknown }).id;
    const who = step !== undefined ? `node ${quoteNodeId(step)}` : typeof id === "string" ? `node ${quoteNodeId(id)}` : "a component";
    if (step === undefined) {
      return { ok: false, error: `PUBLISH_ROWS_MISPLACED: ${who} declares metadata.cinatra.publishRows, but only a top-level node that declares publishes: true can carry it` };
    }
    const list = declared.value;
    if (!Array.isArray(list) || list.length < 1 || list.length > PUBLISH_ROWS_MAX) {
      return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${who} declares metadata.cinatra.publishRows that is not a list of 1 to ${PUBLISH_ROWS_MAX} rows` };
    }
    const inputs = (value as { inputs?: unknown }).inputs;
    const titles = new Set(
      (Array.isArray(inputs) ? inputs : [])
        .map((p) => (p && typeof p === "object" ? (p as { title?: unknown }).title : undefined))
        .filter((t): t is string => typeof t === "string"),
    );
    const out: PublishRowDeclaration[] = [];
    for (const [index, row] of list.entries()) {
      const where = `${who} metadata.cinatra.publishRows[${index}]`;
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${where} must be an object` };
      }
      const kind = hasOwn(row, "kind") ? (row as { kind: unknown }).kind : "text";
      if (kind !== "text" && kind !== "list" && kind !== "artifacts") {
        return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${where}.kind must be text, list or artifacts` };
      }
      const keys = kind === "list" ? "columns,input,kind,label" : hasOwn(row, "kind") ? "input,kind,label" : "input,label";
      if (!keysAre(row, keys)) {
        return {
          ok: false,
          error: kind === "list"
            ? `PUBLISH_ROWS_MALFORMED: ${where} must be an object with exactly the keys kind, label, input and columns`
            : kind === "artifacts"
              ? `PUBLISH_ROWS_MALFORMED: ${where} must be an object with exactly the keys kind, label and input`
              : `PUBLISH_ROWS_MALFORMED: ${where} must be an object with exactly the keys label and input (and kind text)`,
        };
      }
      const { label, input } = row as { label: unknown; input: unknown };
      if (!isPublishRowLabel(label)) {
        return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${where}.label must be one line of 1 to ${PUBLISH_ROW_LABEL_MAX} characters with no leading or trailing space` };
      }
      if (typeof input !== "string" || !titles.has(input)) {
        return { ok: false, error: `PUBLISH_ROWS_UNKNOWN_INPUT: ${where}.input does not name an input of the node` };
      }
      // The decision store freezes no declaration whose input is empty or longer, so such a row would compile and then
      // lose its frozen rows at dispatch; it is refused here, by the store's own predicate.
      if (!isPublishRowInput(input)) {
        return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${where}.input must name an input of 1 to ${PUBLISH_ROW_INPUT_MAX} characters` };
      }
      if (out.some((r) => r.input === input)) {
        return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${where}.input repeats an input another row shows` };
      }
      if (kind === "text") {
        out.push(Object.freeze({ label, input }));
        continue;
      }
      if (kind === "artifacts") {
        // The row's island is addressed by a ref that carries this input name (cinatra#4738). A name the ref cannot
        // carry would compile into a row that never draws, so it is refused here, under the ref codec's own bound.
        if (!publishDecisionIslandRefInputFits(input)) {
          return {
            ok: false,
            error: `PUBLISH_ROWS_MALFORMED: ${where}.input of an artifacts row must name an input of at most ${PUBLISH_DECISION_ISLAND_REF_FIELD_MAX} characters (${PUBLISH_DECISION_ISLAND_REF_FIELD_MAX} bytes)`,
          };
        }
        out.push(Object.freeze({ kind: "artifacts" as const, label, input }));
        continue;
      }
      const columns = (row as { columns: unknown }).columns;
      if (!Array.isArray(columns) || columns.length < 1 || columns.length > PUBLISH_ROW_COLUMNS_MAX) {
        return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${where}.columns must be a list of 1 to ${PUBLISH_ROW_COLUMNS_MAX} columns` };
      }
      const cols: PublishRowColumn[] = [];
      for (const [c, column] of columns.entries()) {
        const at = `${where}.columns[${c}]`;
        if (!column || typeof column !== "object" || Array.isArray(column) || !keysAre(column, "field,label")) {
          return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${at} must be an object with exactly the keys label and field` };
        }
        const { label: columnLabel, field } = column as { label: unknown; field: unknown };
        if (!isPublishRowLabel(columnLabel)) {
          return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${at}.label must be one line of 1 to ${PUBLISH_ROW_LABEL_MAX} characters with no leading or trailing space` };
        }
        if (!isPublishRowField(field)) {
          return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${at}.field must be one line of 1 to ${PUBLISH_ROW_FIELD_MAX} characters with no leading or trailing space` };
        }
        if (cols.some((x) => x.field === field)) {
          return { ok: false, error: `PUBLISH_ROWS_MALFORMED: ${at}.field repeats a field another column shows` };
        }
        cols.push(Object.freeze({ label: columnLabel, field }));
      }
      out.push(Object.freeze({ kind: "list" as const, label, input, columns: Object.freeze(cols) }));
    }
    // A defined own property, so a node id such as "__proto__" stays a plain key.
    Object.defineProperty(rows, step, { value: Object.freeze(out), enumerable: true });
  }
  // Frozen through, so no caller can change a map, a list or a row after the reader checked it.
  Object.freeze(rows);
  COMPILED_PUBLISH_ROWS.add(rows);
  return { ok: true, rows };
}

// cinatra#4762: the host routes that check a publishing call when it is made (publishCallAllowed: the decision is
// released and the review fence still holds). WayFlow calls any other URL itself, with no check, so a call made by a
// publishing step must go to one of these. Only the exact template form counts: the loader sends the run's token and
// the step's signature only to the CINATRA_BASE_URL host, and a host route outside this list does not check the call.
// The passthrough form is read through isHostPassthroughUrl (cinatra#5542), the rule every reader of a step shares.
const PUBLISH_LLM_BRIDGE_ROUTE = "{{CINATRA_BASE_URL}}/api/llm-bridge";
const PUBLISH_ADDRESS_KEY = /(?:url|uri|endpoint)$/i;

/** Every component of a publishing step that carries a `url` (the step itself, and each component inside it, a subflow
 *  or agent its `$component_ref` names included) must name the model bridge or the passthrough route; any other value
 *  refuses the compile. A reference resolves where the compile later resolves it: the nearest enclosing `$referenced_components`
 *  first, then the global registry. A reference that resolves nowhere refuses the compile too, because the component
 *  it names cannot be checked. The error names the node id only, never the URL. */
export function checkPublishingCallRoutes(
  parsed: Record<string, unknown>,
  publishingSteps: readonly string[],
  globalRegistry: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  type Scope = Record<string, unknown>;
  const rootRefs = (parsed.$referenced_components as Scope | undefined) ?? {};
  for (const step of publishingSteps) {
    const seen = new Set<object>();
    // Each entry: the value, its reference scopes (nearest first, the global registry last), the nearest component id.
    const stack: Array<[unknown, Scope[], string]> = [[rootRefs[step], [rootRefs, globalRegistry], step]];
    while (stack.length > 0) {
      const [value, outer, owner] = stack.pop()!;
      if (!value || typeof value !== "object" || seen.has(value)) continue;
      seen.add(value);
      if (Array.isArray(value)) {
        for (const item of value) stack.push([item, outer, owner]);
        continue;
      }
      const comp = value as Record<string, unknown>;
      const own = comp.$referenced_components;
      const scopes = own && typeof own === "object" && !Array.isArray(own) ? [own as Scope, ...outer] : outer;
      const who = typeof comp.component_type === "string" && typeof comp.id === "string" ? comp.id : owner;
      const fail = (what: string) => ({ ok: false as const, error: `PUBLISH_CALL_UNCHECKED: node ${quoteNodeId(who)} of publishing step ${quoteNodeId(step)} ${what}, so its call would skip the publish check` });
      if (typeof comp.component_type === "string") {
        if (hasOwn(comp, "url") && comp.url !== PUBLISH_LLM_BRIDGE_ROUTE && !isHostPassthroughUrl(comp.url)) {
          return fail("calls a URL that is not the host's model bridge or passthrough");
        }
        // An A2AAgent's calls go straight to its agent_url (agent card and send_message), never through ApiCallStep or a
        // host route, so no host route checks them; any other address field (agent_url, base_url, an *_uri or endpoint)
        // is an outward call form the routes above do not cover either.
        if (comp.component_type === "A2AAgent" || Object.keys(comp).some((k) => k !== "url" && PUBLISH_ADDRESS_KEY.test(k))) {
          return fail("calls a remote agent or address that is not the host's model bridge or passthrough");
        }
      }
      if (hasOwn(comp, "$component_ref")) {
        const ref = comp.$component_ref;
        const scope = typeof ref === "string" ? scopes.find((s) => hasOwn(s, ref)) : undefined;
        const target = scope ? scope[ref as string] : undefined;
        if (!target || typeof target !== "object") return fail("references a component that resolves nowhere");
        stack.push([target, scopes, who]);
      }
      for (const child of Object.values(comp)) stack.push([child, scopes, who]);
    }
  }
  return { ok: true };
}

/** cinatra#4762: checkPublishingCallRoutes on the source a run EXECUTES (the loader's selected declaration source),
 *  so a template compiled before the route check is refused before its first send, never trusted for having compiled.
 *  The publishing steps are the source's own: every top-level node whose `metadata.cinatra.publishes` is the boolean
 *  true, the nodes the loader puts a publish gate in front of. References resolve inside the source only, as the
 *  runtime resolves them (it has no global registry); one that resolves nowhere refuses. A source that is not a JSON
 *  object refuses too, since its steps cannot be read. */
export function checkExecutedPublishingCallRoutes(source: string): { ok: true } | { ok: false; error: string } {
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch {
    doc = null;
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, error: "PUBLISH_CALL_UNCHECKED: the executed source cannot be read, so the calls of its publishing steps cannot be checked" };
  }
  const parsed = doc as Record<string, unknown>;
  const refs = parsed.$referenced_components;
  const rootRefs = refs && typeof refs === "object" && !Array.isArray(refs) ? (refs as Record<string, unknown>) : {};
  const steps = (Array.isArray(parsed.nodes) ? parsed.nodes : [])
    .map((n) => (n && typeof n === "object" ? (n as { $component_ref?: unknown }).$component_ref : undefined))
    .filter((id): id is string => typeof id === "string" && hasOwn(rootRefs, id))
    .filter((id) => {
      const cinatra = ((rootRefs[id] as { metadata?: { cinatra?: unknown } } | null)?.metadata)?.cinatra;
      return !!cinatra && typeof cinatra === "object" && (cinatra as { publishes?: unknown }).publishes === true;
    });
  return checkPublishingCallRoutes(parsed, steps, {});
}

// ---------------------------------------------------------------------------
// Main compile entry point
// ---------------------------------------------------------------------------

export async function compileOasAgentJson(opts: {
  packageName: string | null | undefined;
  registryPath?: string;
  oasSourcePath?: string;
  // cinatra#4264: the OAS source as bytes. When given, the compile reads these
  // bytes and never opens `oasSourcePath` for the flow itself; the path still
  // locates the sibling package.json and cinatra.json. The direct publisher
  // passes the exact bytes it packages, so the compiled flow and the shipped
  // file cannot differ. Bytes that are not valid UTF-8 refuse the compile.
  oasSource?: Buffer;
  // Runtime classification override used by deriveTriggerMode
  // when the OAS itself does not declare `metadata.cinatra.runtime`. Falls back
  // to undefined → "full" (DESIGN.md default). Callers in mcp/handlers.ts may
  // pass the template's executionProvider so legacy/unannotated agents still
  // get the right triggerMode classification.
  executionProvider?: string;
  // cinatra#4264: the `regenerate` entries a writer keeps from the stored row
  // when it has no readable manifest. Checked against THIS flow only when no
  // sibling package.json is readable; a readable sibling is the one authority.
  retainedRegenerate?: unknown;
  // cinatra#4264 A1b: report what this compile's sibling read found about
  // `cinatra.lifecycle` (`siblingLifecycle` on the result), so a writer (the MCP
  // recompile) projects the lifecycle column from the same manifest the
  // regenerate check read. Off by default: every other caller's result is
  // unchanged.
  reportSiblingLifecycle?: boolean;
  // cinatra#5630: the package manifest's text, read as the sibling package.json
  // instead of the file beside `oasSourcePath`. The run dispatch passes the
  // manifest the runtime mounted with the source, so the compile of that source
  // checks and keeps its artifact bindings as the install compile does.
  packageManifest?: string;
}): Promise<CompileOasResult> {
  if (!opts.packageName) {
    return { ok: false, error: "packageName is required" };
  }

  // 1. Resolve OAS source path (with traversal guard)
  let oasSourcePath = opts.oasSourcePath ?? null;
  if (opts.oasSource !== undefined && !oasSourcePath) {
    return { ok: false, error: "oasSourcePath is required with oasSource" };
  }
  if (!oasSourcePath) {
    const lookupArgs = definitionLookupByName(opts.packageName);
    if (!lookupArgs) {
      return {
        ok: false,
        error: `packageName ${opts.packageName} failed path-traversal guard`,
      };
    }
    // The first directory that holds ANY definition file decides (cinatra#4920).
    const found = findAgentDefinition(lookupArgs);
    if (found?.kind === "old") return { ok: false, error: found.message };
    if (found?.kind !== "oas") {
      const tried = lookupArgs.vendors.map((v) => agentOasPath(lookupArgs.root, v, lookupArgs.slug));
      return {
        ok: false,
        error: `OAS source not found for ${opts.packageName} (tried ${tried.join(", ")})`,
      };
    }
    oasSourcePath = found.path;
  }

  // 2. Load OAS source: the handed bytes (cinatra#4264), else the file.
  let raw: string;
  if (opts.oasSource !== undefined) {
    try {
      raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(opts.oasSource);
    } catch {
      return {
        ok: false,
        error: `OAS source at ${oasSourcePath} is not valid UTF-8`,
      };
    }
  } else {
    try {
      raw = await readFile(oasSourcePath, "utf8");
    } catch (err) {
      return {
        ok: false,
        error: `OAS source at ${oasSourcePath} could not be read: ${(err as Error).message}`,
      };
    }
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    return {
      ok: false,
      error: `OAS source at ${oasSourcePath} is malformed JSON: ${(err as Error).message}`,
    };
  }

  // cinatra#5062: the flow service fills only {{CINATRA_BASE_URL}} and refuses
  // any other environment placeholder. Refuse it here too, before anything is
  // derived, so the ZIP import, the registry install and the publish (all of
  // which compile first) never take such a flow. Both the raw text (what the
  // loader reads) and the decoded document are read.
  const refusedPlaceholders = [
    ...new Set([
      ...findRefusedEnvironmentPlaceholders(raw),
      ...findRefusedEnvironmentPlaceholdersInDocument(parsed),
    ]),
  ];
  if (refusedPlaceholders.length > 0) {
    return {
      ok: false,
      error: `ENV_PLACEHOLDER_REFUSED: ${describeRefusedEnvironmentPlaceholders(opts.packageName, refusedPlaceholders)}`,
    };
  }

  // 3. Structural validation
  const structuralErrors = validateOasFlowStructural(parsed);
  if (structuralErrors.length > 0) {
    return {
      ok: false,
      error: `OAS structural validation failed for ${opts.packageName}:\n${structuralErrors.join("\n")}`,
    };
  }

  // cinatra#4150: read the publishing-step declaration before any pass mutates
  // the document. A malformed or misplaced flag, or a reserved node id, fails
  // the compile here; it is never ignored.
  const publishing = collectPublishingSteps(parsed);
  if (!publishing.ok) {
    return { ok: false, error: publishing.error };
  }
  const publishRows = collectPublishRows(parsed, publishing.steps);
  if (!publishRows.ok) {
    return { ok: false, error: publishRows.error };
  }
  // The route check resolves references against the same global registry the compile reads below.
  const globalRegistry = await loadGlobalRegistry(opts.registryPath);
  const publishRoutes = checkPublishingCallRoutes(parsed, publishing.steps, globalRegistry);
  if (!publishRoutes.ok) {
    return { ok: false, error: publishRoutes.error };
  }
  // cinatra#6415: a step its agent declared optional; every misuse refuses the compile.
  const optionalSteps = checkOptionalSteps(parsed, await readOptionalStepToolReadingsFor(parsed));
  if (!optionalSteps.ok) {
    return { ok: false, error: optionalSteps.error };
  }
  // cinatra#5542: a step that names the passthrough path in any other form is refused, so every reader of a step
  // (this publish check, the artifact collectors, the runtime lint) gives the same answer for every compiled flow.
  const otherPassthroughForms = findOtherPassthroughUrlForms(parsed);
  if (otherPassthroughForms.length > 0) {
    return {
      ok: false,
      error: `PASSTHROUGH_URL_FORM_REFUSED: ${opts.packageName}: node ${otherPassthroughForms.map(quoteNodeId).join(", ")} calls the passthrough path in a form other than ${HOST_PASSTHROUGH_URL}; write that exact URL.`,
    };
  }

  // Fan out `metadata.cinatra.llm` to every
  // `/api/llm-bridge`-targeting ApiNode at all nesting depths (top-level and
  // FlowNode-embedded subflows). No-op when `metadata.cinatra.llm` is absent
  // The mutation is on `parsed`; the on-disk persistence
  // is handled by the caller (mcp/handlers.ts:agent_source_compile) which
  // re-applies the same helper to its own parse before writing.
  {
    const llmMetadata = (parsed.metadata as
      | { cinatra?: { llm?: OasCinatraLlm } }
      | undefined)?.cinatra?.llm;
    injectCinatraLlmIntoApiNodes(parsed, llmMetadata);
  }

  // Fan out `metadata.cinatra.toolboxes`
  // onto every bridge-targeting ApiNode's `data.toolbox_ids`. Before this
  // pass, the declaration was dead metadata — the bridge defaulted
  // `body.toolbox_ids ?? ["cinatra-mcp"]` and an agent declaring
  // `toolboxes: ["web_search"]` got the full ~130-primitive Cinatra MCP
  // suite. Non-destructive: existing `data.toolbox_ids` overrides win.
  {
    const toolboxes = (parsed.metadata as
      | { cinatra?: { toolboxes?: unknown } }
      | undefined)?.cinatra?.toolboxes;
    if (Array.isArray(toolboxes) && toolboxes.every((t) => typeof t === "string")) {
      propagateToolboxesIntoApiNodes(parsed, toolboxes as string[]);
    }
  }

  // 4. Load registries (the global registry was loaded for the publishing route check above)
  const localRefs = (parsed.$referenced_components as Record<string, unknown>) ?? {};
  // The flows that hold the host's context steps (cinatra#5996).
  const contextFlows = readContextFlows(parsed);

  // 5. Topology: derive step order via BFS from StartNode following control_flow_connections
  //    (do NOT rely on parsed.nodes array index).
  const nodes = parsed.nodes as Array<{ "$component_ref": string }>;
  const arrayNodeIds = nodes.map((n) => n.$component_ref);
  // The shared reading (cinatra#3035): the same topology a run-time reader of
  // the executed gates takes.
  const { reachable } = readFlowControlTopology(parsed);
  const startEntryId = (parsed.start_node as { $component_ref: string }).$component_ref;
  const nodeIds: string[] = [...reachable];
  const visited = new Set<string>(reachable);
  // Safety: append any disconnected nodes in array order (structural validator should reject).
  for (const id of arrayNodeIds) if (!visited.has(id)) nodeIds.push(id);

  const nodeOrder = new Map<string, number>();
  nodeIds.forEach((id, idx) => nodeOrder.set(id, idx));

  // AgentNodes (excluding StartNode/EndNode) — 1-indexed stepNumber assignment.
  const agentNodeIds = nodeIds.filter((id) => {
    const comp = localRefs[id] as Record<string, unknown> | undefined;
    return comp?.component_type === "AgentNode";
  });

  // InputMessageNodes are also numbered HITL steps.
  const inputMessageNodeIds = nodeIds.filter((id) => {
    const comp = localRefs[id] as Record<string, unknown> | undefined;
    return comp?.component_type === "InputMessageNode";
  });

  // Derive EndNode by graph structure — do NOT use array.last.
  const endNodeId = nodeIds.find((id) => {
    const comp = localRefs[id] as Record<string, unknown> | undefined;
    return comp?.component_type === "EndNode";
  });
  if (!endNodeId) {
    return {
      ok: false,
      error: `flow has no EndNode (expected exactly one node with component_type: "EndNode")`,
    };
  }

  // 6. Build approvalPolicy.steps — StartNode step 0 (inferred) + one per AgentNode.
  const dataFlowEdges = (parsed.data_flow_connections as Array<Record<string, unknown>>) ?? [];

  // Step 0: StartNode is an implied HITL checkpoint when it has visible required inputs.
  // Inferred from the node's own inputs + metadata.cinatra.required/hidden — no new fields.
  const _sn = localRefs[startEntryId] as
    | { name?: string; metadata?: { cinatra?: { required?: string[]; hidden?: string[] } } }
    | undefined;
  const _snReq = (_sn?.metadata?.cinatra?.required ?? []) as string[];
  const _snHid = (_sn?.metadata?.cinatra?.hidden ?? []) as string[];
  const startNodeStep: CompiledAgentOasStep | null = _snReq.some((f) => !_snHid.includes(f))
    ? {
        stepNumber: 0,
        name: _sn?.name ?? "Setup",
        description: _sn?.name ?? "Setup",
        requiresApproval: true,
        riskClass: "read_only",
        hitlOwnedBy: "self",
        skipLlm: true,
      }
    : null;

  // Build the steppable-node sequence in BFS order, mixing
  // AgentNodes and InputMessageNodes. Both contribute to stepNumber so their
  // ordering reflects the graph topology. InputMessageNodes are validated
  // (must have at least one output) before reaching this block.
  // ApiNode is intentionally excluded here: WayFlow calls it directly at runtime
  // without Cinatra approval-policy involvement. Only AgentNode (A2A child agents)
  // and InputMessageNode (HITL gates) produce Cinatra approval steps.
  const steppableNodeIds: string[] = nodeIds.filter((id) => {
    const comp = localRefs[id] as Record<string, unknown> | undefined;
    return (
      comp?.component_type === "AgentNode" ||
      comp?.component_type === "InputMessageNode" ||
      comp?.component_type === "FlowNode"
    );
  });
  // cinatra#5964: a wait for a trigger inside a flow has no run side (no run
  // waits for it and nothing releases it), so a flow that holds one is refused.
  const triggerWait = findTriggerWaitNode(parsed);
  if (triggerWait) {
    const nodeId = typeof triggerWait.id === "string" ? quoteNodeId(triggerWait.id) : "(no id)";
    return {
      ok: false,
      error: `TRIGGER_WAIT_NOT_SUPPORTED: node ${nodeId} waits for a trigger inside the flow, which is not supported; a run is scheduled by the schedule step before the flow starts`,
    };
  }
  // Validate InputMessageNodes: must have outputs[0]; throw OasCompileError-style
  // surface; errors flow through the discriminated result.
  for (const id of inputMessageNodeIds) {
    const comp = localRefs[id] as { outputs?: unknown } | undefined;
    if (!Array.isArray(comp?.outputs) || (comp!.outputs as unknown[]).length === 0) {
      return {
        ok: false,
        error: `MISSING_INPUT_MESSAGE_OUTPUT: InputMessageNode "${id}" must declare at least one output`,
      };
    }
  }
  // cinatra#5971: the declared place of a step's drawing hint. Only a gate of
  // the root flow's own steps can declare it (a gate elsewhere is no step the
  // host reads it from); it names one of the gate's own declared inputs, whose
  // value reaches the host only in the gate's own message (surfaceGateInputs).
  // An input named like a key the host sets itself (HOST_TRANSPORT_KEYS) is
  // stripped from the gate's values, so it is no place for a hint either.
  // Core draws an artifact review and a context ask itself and reads no hint
  // there, so neither gate can declare one (the choice rule below refuses both).
  // Any other declaration is a compile error, so it is never silently unread.
  const drawingHintFromByNode = new Map<string, string>();
  {
    const rootGates = new Map<unknown, string>(inputMessageNodeIds.map((id) => [localRefs[id], id]));
    let refused: string | undefined;
    forEachNestedObject(parsed, (value) => {
      if (refused !== undefined || value["component_type"] !== "InputMessageNode") return;
      const cinatra = (value["metadata"] as { cinatra?: unknown } | undefined)?.cinatra;
      if (cinatra === null || typeof cinatra !== "object" || !hasOwn(cinatra, "drawingHintFrom")) return;
      const where = `INVALID_DRAWING_HINT_DECLARATION: InputMessageNode ${JSON.stringify(value["id"] ?? null)} in ${opts.packageName ?? "(no package)"} metadata.cinatra.drawingHintFrom`;
      const rootId = rootGates.get(value);
      if (rootId === undefined) {
        refused = `${where} is on a gate that is not a step of the root flow (a gate of a subflow or of a tool flow); only a step of the root flow can declare it`;
        return;
      }
      const from = (cinatra as { drawingHintFrom?: unknown }).drawingHintFrom;
      if (typeof from !== "string" || from === "") {
        refused = `${where} is not a non-empty text naming one of the gate's declared inputs`;
        return;
      }
      const inputs = value["inputs"];
      const titles = Array.isArray(inputs) ? inputs.map((i) => (i as { title?: unknown } | null)?.title) : [];
      if (!titles.includes(from)) {
        refused = `${where} names no declared input of this step: ${JSON.stringify(from)}`;
        return;
      }
      if (CONTEXT_SELECTOR_SIGNATURE_KEYS.every((k) => titles.includes(k))) {
        refused = `${where} cannot be on a gate whose inputs carry the context-selector signature (${CONTEXT_SELECTOR_SIGNATURE_KEYS.join(", ")}); core draws that step itself`;
        return;
      }
      if (readArtifactReviewTargetsInput(value) !== undefined) {
        refused = `${where} cannot be on a gate that declares metadata.cinatra.artifactReview; core draws that step itself`;
        return;
      }
      if (HOST_TRANSPORT_KEYS.includes(from)) {
        refused = `${where} names ${JSON.stringify(from)}, a key the host sets itself and strips from the gate's inputs; rename the input`;
        return;
      }
      if ((cinatra as { surfaceGateInputs?: unknown }).surfaceGateInputs !== true) {
        refused = `${where} needs metadata.cinatra.surfaceGateInputs to be true (the gate's inputs reach the host only in its own message)`;
        return;
      }
      drawingHintFromByNode.set(rootId, from);
    });
    if (refused !== undefined) return { ok: false, error: refused };
  }
  // cinatra#5666: a choice is admitted only on a gate listed directly in this
  // flow's own nodes, whose id is written once in the whole document and is
  // named by a `$component_ref` only in this flow's own node list and edges.
  // The reading counts text and resolves no scope, so a request payload that
  // carries the gate's id under an `id` or `$component_ref` key is refused too
  // (the author renames the gate). Any other choice is a compile error.
  const choiceByNode = new Map<string, { choice: CompiledChoiceDeclaration; gateNode: string }>();
  const retryWaysBack: Array<{ refused: string; nodes: string[] }> = [];
  const gateText = readChoiceGateText(parsed);
  const rootPositionRefs = readRootPositionRefs(parsed);
  {
    const text = gateText;
    const rootRefs = rootPositionRefs;
    for (const gateNode of text.gates) {
      const gateId = gateNode["id"];
      const where = (code: string) =>
        `${code}: InputMessageNode ${JSON.stringify(gateId ?? null)} in ${opts.packageName ?? "(no package)"} metadata.cinatra.choice`;
      const key = arrayNodeIds.find((id) => typeof id === "string" && hasOwn(localRefs, id) && localRefs[id] === gateNode);
      if (key === undefined) {
        return { ok: false, error: `${where("CHOICE_GATE_NOT_IN_ROOT_FLOW")} is on a gate that the root flow does not list in its own nodes (a gate of a subflow, of a tool flow or one only referenced from elsewhere); only a gate of the root flow's nodes can declare a choice` };
      }
      if (typeof gateId !== "string" || gateId === "") {
        return { ok: false, error: `${where("CHOICE_GATE_ID_INVALID")} is on a gate without a non-empty string id; the runtime names a pause only by that id` };
      }
      if (gateId !== key) {
        return { ok: false, error: `${where("CHOICE_GATE_ID_NOT_ITS_NAME")} is on a gate whose id is not the name "${key}" the root flow lists it by` };
      }
      if (text.ids.get(gateId) !== 1) {
        return { ok: false, error: `${where("CHOICE_GATE_ID_NOT_UNIQUE")} is on a gate whose id is also the value of another "id" key in the document (anywhere, request payloads included); rename the gate` };
      }
      if (text.refs.get(gateId) !== rootRefs.filter((r) => r === gateId).length) {
        return { ok: false, error: `${where("CHOICE_GATE_REFERENCED_ELSEWHERE")} is on a gate that a "$component_ref" names outside the root flow's own nodes and edges (anywhere, request payloads included); rename the gate` };
      }
      const gateCinatra = (gateNode["metadata"] as { cinatra?: { choice?: unknown; surfaceGateInputs?: unknown } }).cinatra;
      const inputs = gateNode["inputs"];
      const titles = Array.isArray(inputs) ? inputs.map((i) => (i as { title?: unknown } | null)?.title) : [];
      const read = readChoiceDeclaration(gateCinatra?.choice, titles);
      if (!read.ok) return { ok: false, error: `${where("INVALID_CHOICE_DECLARATION")}${read.key ? `.${read.key}` : ""} ${read.reason}` };
      // A pause of these gates takes its own branch, where no choice is read.
      if (CONTEXT_SELECTOR_SIGNATURE_KEYS.every((k) => titles.includes(k))) {
        return { ok: false, error: `${where("CHOICE_GATE_CONTEXT_SELECTOR")} cannot be on a gate whose inputs carry the context-selector signature (${CONTEXT_SELECTOR_SIGNATURE_KEYS.join(", ")})` };
      }
      if (readArtifactReviewTargetsInput(gateNode) !== undefined) {
        return { ok: false, error: `${where("CHOICE_GATE_ARTIFACT_REVIEW")} cannot be on a gate that declares metadata.cinatra.artifactReview` };
      }
      if (gateCinatra?.surfaceGateInputs !== true) {
        // The runtime hands a gate's input values to the host only in the
        // gate's own message, which it renders only for a gate with this flag.
        return { ok: false, error: `${where("CHOICE_GATE_INPUTS_NOT_SURFACED")} needs metadata.cinatra.surfaceGateInputs to be true (the gate's inputs reach the host only in its own message)` };
      }
      const { retryValue } = read.value;
      if (retryValue !== undefined) {
        const routed = readChoiceRetryRoute(parsed, localRefs, gateId, { ...read.value, retryValue });
        const refused = `${where("CHOICE_RETRY_NOT_ROUTED")}.retryValue`;
        if (typeof routed === "string") return { ok: false, error: `${refused} ${routed}` };
        retryWaysBack.push({ refused, nodes: routed });
      }
      choiceByNode.set(key, { choice: read.value, gateNode: gateId });
    }
  }
  // cinatra#5291: the node a root gate's pause is signed with (the runtime signs
  // the id of the step that paused). Stamped as `pauseNode` only under the
  // choice rule above: the gate is listed in the root flow's own nodes by its
  // own id, that id is the value of one "id" key in the whole document, and no
  // "$component_ref" names it outside the root flow's nodes and edges. Then no
  // other pause can be signed with that node. Any other gate has no stamp, and
  // the host places its pause by position, as before.
  const rootGatePauseNode = (id: string): string | undefined => {
    if (!arrayNodeIds.includes(id) || !hasOwn(localRefs, id)) return undefined;
    const gateId = (localRefs[id] as { id?: unknown } | null)?.id;
    if (typeof gateId !== "string" || gateId === "" || gateId !== id) return undefined;
    if (gateText.ids.get(gateId) !== 1) return undefined;
    if (gateText.refs.get(gateId) !== rootPositionRefs.filter((r) => r === gateId).length) return undefined;
    return gateId;
  };

  // Pre-expand steppableNodeIds so FlowNodes that declare gateSteps produce one
  // logical entry per gate rather than one per node. The inner map below stays
  // a plain .map() — expansion happens here so step numbering is simply idx+1.
  type GateStepMeta = { name?: string; description?: string; renderer?: string; hitlOwnedBy?: string; gateCount?: number; requiresApproval?: boolean; riskClass?: string };
  const expandedEntries: Array<{ id: string; gateStep?: GateStepMeta }> = steppableNodeIds.flatMap((id) => {
    const comp = localRefs[id] as { component_type?: string; metadata?: { cinatra?: { gateSteps?: unknown[] } } } | undefined;
    if (comp?.component_type === "FlowNode") {
      const raw = comp?.metadata?.cinatra?.gateSteps;
      if (Array.isArray(raw) && raw.length > 0) {
        return (raw as GateStepMeta[]).map((gs) => ({ id, gateStep: gs }));
      }
    }
    return [{ id }];
  });

  const agentSteps: CompiledAgentOasStep[] = expandedEntries.map(({ id, gateStep }, idx) => {
    const stepNumber = idx + 1;
    const compType = (localRefs[id] as { component_type?: string } | undefined)
      ?.component_type;
    // Assign to a new const before asserting so TypeScript can narrow
    // the const (the original `compType` is `string | undefined` and cannot be
    // narrowed by an assertion on the expression `compType ?? "<missing>"`).
    const handledCompType = compType ?? "<missing>";
    assertHandledComponentType(handledCompType, `node "${id}"`);

    // ----- InputMessageNode branch -----
    if (handledCompType === "InputMessageNode") {
      const ime = localRefs[id] as {
        name?: string;
        outputs?: Array<{ id?: string; title?: string }>;
        inputs?: Array<{ id?: string; title?: unknown; schema?: Record<string, unknown> }>;
        metadata?: { cinatra?: { description?: string; inputRenderers?: Record<string, string>; renderer?: string; inputMessageSchema?: Record<string, unknown>; artifactReview?: { targetsInput?: unknown }; surfaceGateInputs?: unknown } };
      };
      const out0 = ime.outputs?.[0] ?? {};
      const field = out0.title ?? out0.id ?? id;
      const declaredSchema = ime.metadata?.cinatra?.inputMessageSchema ?? ime.inputs?.[0]?.schema;
      const inputSchema: Record<string, unknown> =
        declaredSchema && Object.keys(declaredSchema).length > 0
          ? declaredSchema
          : { type: "object" };
      const renderer =
        ime.metadata?.cinatra?.inputRenderers?.[field] ??
        ime.metadata?.cinatra?.renderer ??
        SCHEMA_FIELD_FALLBACK_RENDERER_ID;
      // Artifact-review gate marker (cinatra#1796): propagate
      // `metadata.cinatra.artifactReview.targetsInput` — the flow input carrying
      // the immutable review targets — onto the compiled step so the runtime
      // interrupt hook can pin the gate + route to the generic review surface.
      // Only a NON-EMPTY string marks the gate; anything else leaves it unset so
      // the gate stays an ordinary (byte-identical) HITL gate.
      const artifactReviewTargetsInput = readArtifactReviewTargetsInput(ime);
      // cinatra#4457: the keys of a value-surfacing gate's message. The flag is
      // read with the loader's own strict identity (`=== true`, never a truthy
      // coercion); each declared input's title is a key of the message. An
      // `inputs` that is not an array lists no key (the compile never throws).
      const surfaceGateInputKeys =
        ime.metadata?.cinatra?.surfaceGateInputs === true
          ? readKeyList(Array.isArray(ime.inputs) ? ime.inputs.map((i) => i?.title) : [])
          : [];
      const choice = choiceByNode.get(id);
      const pauseNode = rootGatePauseNode(id);
      const drawingHintFrom = drawingHintFromByNode.get(id);
      return {
        nodeType: "input_message",
        stepNumber,
        requiresApproval: true,
        riskClass: "read_only",
        hitlOwnedBy: "self",
        skipLlm: true,
        name: ime.name ?? field,
        description: ime.metadata?.cinatra?.description ?? ime.name ?? field,
        xRenderer: renderer,
        inputMessageField: field,
        inputMessageSchema: inputSchema,
        ...(artifactReviewTargetsInput ? { artifactReviewTargetsInput } : {}),
        ...(surfaceGateInputKeys.length > 0 ? { surfaceGateInputKeys } : {}),
        ...(choice ? { choice: choice.choice, choiceGateNode: choice.gateNode } : {}),
        ...(pauseNode ? { pauseNode } : {}),
        ...(drawingHintFrom ? { drawingHintFrom } : {}),
      };
    }

    // ----- AgentNode branch -----
    // Wrapping the
    // AgentNode body in an explicit `if (handledCompType === "AgentNode")`
    // block lets the never-guard below narrow `handledCompType` to `never`,
    // which fails compilation if a future entry is added to
    // COMPONENT_TYPES_HANDLED without a matching branch here.
    if (handledCompType === "AgentNode") {
      const node = localRefs[id] as {
        name?: string;
        metadata?: { cinatra?: Record<string, unknown> };
        agent?: { $component_ref?: string };
      };
      const parentCinatra = node.metadata?.cinatra; // AgentNode's own metadata
      const agentRef = node.agent?.$component_ref;

      // Resolve the referenced Agent/A2AAgent. Leaf cinatra/oas.json files back their
      // AgentNode with an Agent (no UI metadata); orchestrator cinatra/oas.json files
      // back each AgentNode with an A2AAgent whose metadata.cinatra carries the
      // leaf-default renderer/requiresApproval/riskClass/a2uiSurfaceId/packageName.
      let resolvedAgent: Record<string, unknown> | null = null;
      if (agentRef) {
        try {
          resolvedAgent = resolveComponentRef(agentRef, localRefs, globalRegistry, new Set());
        } catch {
          // unresolved — leave null; merge falls through to parentCinatra
        }
      }
      const leafCinatra = (resolvedAgent as { metadata?: { cinatra?: Record<string, unknown> } } | null)
        ?.metadata?.cinatra;

      const effective = mergeParentLeafCinatra(parentCinatra, leafCinatra);

      // Build childAgent field when the resolved backing is an A2AAgent.
      let childAgent: { packageName: string; inputMapping: Record<string, string> } | undefined;
      if (
        resolvedAgent &&
        (resolvedAgent as { component_type?: string }).component_type === "A2AAgent"
      ) {
        const childPackageName =
          ((resolvedAgent as { metadata?: { cinatra?: { packageName?: string } } })
            .metadata?.cinatra?.packageName as string | undefined) ?? "";
        const inputMapping: Record<string, string> = {};
        for (const edge of dataFlowEdges) {
          const e = edge as {
            source_node: { $component_ref: string };
            source_output: string;
            destination_node: { $component_ref: string };
            destination_input: string;
          };
          if (e.destination_node?.$component_ref !== id) continue;
          const srcId = e.source_node.$component_ref;
          const srcComp = localRefs[srcId] as { component_type?: "StartNode" | "AgentNode" | "EndNode" } | undefined;
          const srcType = (srcComp?.component_type ?? "AgentNode") as "StartNode" | "AgentNode" | "EndNode";
          const srcIdx = srcType === "StartNode" ? -1 : (nodeOrder.get(srcId) ?? -1);
          const destIdx = nodeOrder.get(id) ?? -1;
          inputMapping[e.destination_input] = deriveInputMappingTemplateVar({
            sourceNodeId: srcId,
            sourceOutput: e.source_output,
            sourceNodeType: srcType,
            sourceNodeIndex: srcIdx,
            destinationNodeIndex: destIdx,
          });
        }
        childAgent = { packageName: childPackageName, inputMapping };
      }

      const step: CompiledAgentOasStep = {
        nodeType: "agent",
        stepNumber,
        requiresApproval: (effective.requiresApproval as boolean | undefined) ?? false,
        description:
          (parentCinatra?.description as string | undefined) ?? node.name,
        name: node.name,
      };
      if (effective.riskClass !== undefined) step.riskClass = effective.riskClass;
      if (effective.renderer !== undefined) step.xRenderer = effective.renderer;
      if (effective.a2uiSurfaceId !== undefined) step.a2uiSurfaceId = effective.a2uiSurfaceId;
      if (effective.hitlOwnedBy !== undefined) step.hitlOwnedBy = effective.hitlOwnedBy;
      if (childAgent) step.childAgent = childAgent;
      return step;
    }

    // ----- FlowNode branch: local subflow composition -----
    // FlowNode is the agent-spec primitive that embeds a Flow as a step. The
    // runtime class is FlowExecutionStep (wayflowcore.steps). Unlike AgentNode,
    // there is no leaf A2AAgent to merge — metadata.cinatra is authoritative
    // and the packageName is read directly from parentCinatra.
    if (handledCompType === "FlowNode") {
      const node = localRefs[id] as {
        name?: string;
        metadata?: { cinatra?: Record<string, unknown> };
        subflow?: { $component_ref?: string };
      };
      const parentCinatra = node.metadata?.cinatra;
      // No leaf to merge — pass undefined and let the merge function project
      // parentCinatra fields through the same 5-key surface as AgentNode.
      const effective = mergeParentLeafCinatra(parentCinatra, undefined);
      // cinatra#4457: the keys of the value-surfacing gates in the subflow,
      // written on the gateStep return and on the plain FlowNode return below.
      const nestedGateKeys = subflowSurfaceGateInputKeys(node.subflow?.$component_ref, localRefs);

      // Build inputMapping from data_flow_connections targeting this FlowNode.
      // Same logic as the AgentNode arm.
      const inputMapping: Record<string, string> = {};
      for (const edge of dataFlowEdges) {
        const e = edge as {
          source_node: { $component_ref: string };
          source_output: string;
          destination_node: { $component_ref: string };
          destination_input: string;
        };
        if (e.destination_node?.$component_ref !== id) continue;
        const srcId = e.source_node.$component_ref;
        const srcComp = localRefs[srcId] as {
          component_type?: "StartNode" | "AgentNode" | "EndNode" | "FlowNode";
        } | undefined;
        const srcType = (srcComp?.component_type === "StartNode"
          ? "StartNode"
          : "AgentNode") as "StartNode" | "AgentNode" | "EndNode";
        const srcIdx = srcType === "StartNode" ? -1 : (nodeOrder.get(srcId) ?? -1);
        const destIdx = nodeOrder.get(id) ?? -1;
        inputMapping[e.destination_input] = deriveInputMappingTemplateVar({
          sourceNodeId: srcId,
          sourceOutput: e.source_output,
          sourceNodeType: srcType,
          sourceNodeIndex: srcIdx,
          destinationNodeIndex: destIdx,
        });
      }

      const childPackageName =
        (parentCinatra?.packageName as string | undefined) ?? "";
      const childAgent = { packageName: childPackageName, inputMapping };

      const step: CompiledAgentOasStep = {
        nodeType: "agent",
        stepNumber,
        requiresApproval: (effective.requiresApproval as boolean | undefined) ?? false,
        description: (parentCinatra?.description as string | undefined) ?? node.name,
        name: node.name,
        childAgent,
      };
      // When a gateStep override is provided (from pre-expanded gateSteps), use
      // its properties instead of the FlowNode's own metadata.cinatra fields.
      if (gateStep) {
        if (gateStep.name) { step.name = gateStep.name; step.description = gateStep.description ?? gateStep.name; }
        if (gateStep.riskClass !== undefined) step.riskClass = gateStep.riskClass;
        if (gateStep.renderer !== undefined) step.xRenderer = gateStep.renderer;
        if (gateStep.hitlOwnedBy !== undefined) step.hitlOwnedBy = gateStep.hitlOwnedBy as "childAgent" | "self";
        if (gateStep.gateCount !== undefined) step.gateCount = gateStep.gateCount;
        if (gateStep.requiresApproval !== undefined) step.requiresApproval = gateStep.requiresApproval;
        if (effective.a2uiSurfaceId !== undefined) step.a2uiSurfaceId = effective.a2uiSurfaceId;
        // #839: a gateStep is a metadata-only PHANTOM (does not fire a runtime
        // renderer gate) when its wrapped subflow never pauses at a non-context
        // HITL node. Proved structurally against the INLINED subflow; if the
        // subflow is not inlined/inspectable we leave the flag unset (safe:
        // include, never drop a real gate). blog-pipeline's four review
        // gateSteps become firesRendererGate:false; email-outreach's gateSteps
        // (subflows carry real reviewer InputMessageNodes) stay unset/included,
        // so its compiled policy is byte-identical.
        if (!subflowFiresNonContextRuntimeGate(resolveHeldComponent(node.subflow, [localRefs]), contextFlows)) {
          step.firesRendererGate = false;
        }
        if (nestedGateKeys.length > 0) step.surfaceGateInputKeys = nestedGateKeys;
        return step;
      }

      if (effective.riskClass !== undefined) step.riskClass = effective.riskClass;
      if (effective.renderer !== undefined) step.xRenderer = effective.renderer;
      if (effective.a2uiSurfaceId !== undefined) step.a2uiSurfaceId = effective.a2uiSurfaceId;
      if (effective.hitlOwnedBy !== undefined) step.hitlOwnedBy = effective.hitlOwnedBy;
      else step.hitlOwnedBy = "childAgent";

      // Derive renderer + riskClass from the child's own OAS when the parent
      // FlowNode doesn't redeclare them. Child self-contained: parent only
      // needs packageName.
      if (!step.xRenderer && childPackageName) {
        const derived = readChildOasRendererInfo(childPackageName);
        if (derived?.renderer) step.xRenderer = derived.renderer;
        if (derived?.riskClass && step.riskClass === undefined) step.riskClass = derived.riskClass;
      }
      if (nestedGateKeys.length > 0) step.surfaceGateInputKeys = nestedGateKeys;

      return step;
    }

    // ----- TriggerWaitNode branch -----
    // OAS-native primitive for in-flight trigger pause. There is no native
    // OAS Wait/Schedule primitive in 26.1.0 — this is a
    // Cinatra extension recognized by the compiler + WayFlow Python executor
    // (docker/wayflow/cinatra_executors/trigger_wait.py).
    //
    // Runtime contract: when WayFlow encounters a TriggerWaitNode it yields
    // with task_state="input-required" + metadata.cinatra.resumeSource=
    // "trigger-release". The TS worker detects
    // the marker, persists a row in agent_run_trigger_waits, and transitions
    // the run from `running` → `waiting_trigger`. trigger-release-job later
    // resumes by sending an A2A message into the held a2aContextId.
    if (handledCompType === "TriggerWaitNode") {
      const node = localRefs[id] as {
        name?: string;
        outputs?: Array<{ id?: string; title?: string }>;
        metadata?: { cinatra?: Record<string, unknown> };
      };
      const meta = node.metadata?.cinatra ?? {};
      return {
        nodeType: "input_message", // closest existing nodeType — TriggerWaitNode is also a pause primitive
        stepNumber,
        requiresApproval: false, // trigger-released, not human-approved
        riskClass: "read_only",
        hitlOwnedBy: "self",
        skipLlm: true,
        name: node.name ?? "Wait for trigger",
        description:
          (meta.description as string | undefined) ??
          node.name ??
          "Wait for scheduled trigger to fire",
        xRenderer:
          (meta.renderer as string | undefined) ??
          TRIGGER_WAIT_STATUS_RENDERER_ID,
      };
    }

    // Exhaustiveness check. assertHandledComponentType narrowed
    // handledCompType to "AgentNode" | "InputMessageNode" | "FlowNode" |
    // "TriggerWaitNode"; all arms above return, so this assignment is
    // unreachable. If a future entry is added to COMPONENT_TYPES_HANDLED
    // without a matching `if` branch, TypeScript will flag the assignment
    // to `never`. NOTE: use handledCompType (string narrowed to
    // HandledComponentType), NOT compType (still string | undefined —
    // assigning it to `never` would always error). Do NOT replace this
    // with `as never` — that would silence the exhaustiveness check.
    const _exhaustive: never = handledCompType;
    throw new Error(`unreachable: unhandled component_type "${String(_exhaustive)}"`);
  });

  expandedEntries.forEach(({ id }, idx) => {
    const optional = optionalSteps.steps.get(id);
    if (optional) agentSteps[idx]!.optional = optional;
  });
  // cinatra#6415: a declared root API step is no compiled step; its declaration is kept by node id.
  const optionalApiSteps: Record<string, CompiledOptionalStep> = {};
  for (const [id, optional] of optionalSteps.steps) {
    if ((localRefs[id] as { component_type?: unknown } | undefined)?.component_type === "ApiNode") optionalApiSteps[id] = optional;
  }

  // cinatra#6050: the steps after a retry are placed by how many gates the run
  // has shown, and the recorded answers are read in their order. A step that asks
  // on the way back would be asked and answered once more on every retry, and
  // would ask before the list is read again. What asks is read from the node, not
  // from the place it takes in the run's list of shown gates: a step with a
  // renderer gate (its compiled step), a pause of any kind (a node that is one,
  // or a flow that holds one), and the host's own context step, which draws no
  // renderer gate and still pauses for the person.
  const asksThePerson = (id: string): boolean => {
    if (expandedEntries.some((entry, i) => entry.id === id && stepFiresRendererGate(agentSteps[i]!))) return true;
    const node = hasOwn(localRefs, id) ? (localRefs[id] as Record<string, unknown> | null) : null;
    if (node === null || typeof node !== "object") return false;
    const holdsAPause = (held: unknown): boolean =>
      subflowFiresNonContextRuntimeGate(resolveHeldComponent(held, [localRefs]), new Set(), true);
    switch (node["component_type"]) {
      case "InputMessageNode":
        return true;
      case "FlowNode":
        return readContextMarker(node) !== null || holdsAPause(node["subflow"]);
      case "ParallelFlowNode":
        return !Array.isArray(node["subflows"]) || node["subflows"].some(holdsAPause);
      default:
        return false;
    }
  };
  for (const { refused, nodes } of retryWaysBack) {
    const asking = nodes.find(asksThePerson);
    if (asking !== undefined) {
      return { ok: false, error: `${refused} passes the step "${asking}", which asks the person again on every retry: the way back to the list must ask nothing` };
    }
  }

  const steps: CompiledAgentOasStep[] = startNodeStep
    ? [startNodeStep, ...agentSteps]
    : agentSteps;

  // 7. Reconstruct inputSchema
  const startRef = (parsed.start_node as { $component_ref: string }).$component_ref;
  const startNode = localRefs[startRef] as
    | {
        inputs?: Array<{
          title: string;
          type: string;
          format?: string;
          description?: string;
          enum?: unknown;
          const?: unknown;
          items?: unknown;
          properties?: Record<string, unknown>;
          required?: string[];
          json_schema?: { items?: unknown; properties?: Record<string, unknown>; required?: string[]; minLength?: unknown };
        }>;
        metadata?: {
          cinatra?: {
            required?: string[];
            hidden?: string[];
            inputRenderers?: Record<string, string>;
            inputTitles?: Record<string, string>;
            inputDataSources?: Record<string, string>;  // parallel to inputRenderers
          };
        };
      }
    | undefined;
  const startInputs = startNode?.inputs ?? [];
  // The FLOW's own `inputs` — the descriptor pyagentspec starts the
  // conversation from, and therefore the only one whose `default` decides
  // whether the runtime will accept an omission (cinatra#3003). The StartNode
  // copy can drift from it; taking the default from THERE would let a
  // StartNode-only default land in the stored schema and clear the
  // pre-dispatch guard's suspicion before it ever reads the Flow.
  const flowInputDefaults = new Map<string, unknown>(
    (Array.isArray(parsed.inputs) ? parsed.inputs : [])
      .filter(
        (i): i is Record<string, unknown> =>
          !!i && typeof i === "object" && !Array.isArray(i),
      )
      .filter((i) => "default" in i && typeof i.title === "string")
      .map((i) => [i.title as string, i.default]),
  );
  const startRequired = startNode?.metadata?.cinatra?.required ?? [];
  const startHidden = startNode?.metadata?.cinatra?.hidden ?? [];
  const startRenderers = startNode?.metadata?.cinatra?.inputRenderers ?? {};
  const startDataSources = startNode?.metadata?.cinatra?.inputDataSources ?? {};
  const startInputTitles = startNode?.metadata?.cinatra?.inputTitles ?? {};
  const inputSchemaProperties: Record<string, unknown> = {};
  for (const prop of startInputs) {
    const { title, type, format, description } = prop;
    // `items` may live at the top level of the input definition OR nested
    // under `json_schema.items` (the agentspec 26.1.0 convention — see
    // contact-discovery-agent + apollo-prospecting-agent OAS files). Without
    // this fallback the compiled `inputSchema` declares arrays without
    // `items`, which OpenAI structured-output then rejects with
    // `400 array schema missing items` (observed live in the autonomous
    // chat campaign — Apollo prospecting silently dispatched with empty
    // inputParams and stuck in pending_approval).
    const nesting = readPropertyNesting(prop);
    const items = nesting.items;
    // title is the field identifier (camelCase); inputTitles maps it to a human-readable label.
    const displayTitle = startInputTitles[title] ?? title;
    const propShape: Record<string, unknown> = { type, title: displayTitle };
    if (format) propShape.format = format;
    if (description) propShape.description = description;
    if (items) propShape.items = items;
    // An OBJECT-typed input carries its sub-shape under `json_schema.properties`
    // (+ `json_schema.required`) — the same agentspec nesting as
    // `json_schema.items` for arrays. Without this lift the compiled
    // `inputSchema` declares a bare `{type:"object"}`, the Setup form has no
    // sub-fields to build and degrades to ONE free-text box that happily
    // accepts a bare string (cinatra#2484). Lifting the properties is what lets
    // the schema-field renderer build real sub-fields and emit a real object.
    // (readPropertyNesting lifts them only for an object, and never an array as `properties`.)
    if (nesting.properties) {
      propShape.properties = nesting.properties;
      if (nesting.required) propShape.required = nesting.required;
    }
    // PRESENTATION HINTS authored on the input's own `json_schema` ride through
    // verbatim. `x-…` is the extension hint namespace: every consumer that does
    // not know a given key ignores it (jsonSchemaToZod reads only type /
    // properties / required / items), so one generic copy carries the whole
    // namespace — today `x-object-text-property`, `x-multiline`,
    // `x-placeholder` — instead of one bespoke lift per hint. Copied BEFORE the
    // metadata-derived hints below so `metadata.cinatra` stays authoritative on
    // the keys it owns (`x-renderer`, `x-data-source`, `x-hidden`).
    const inputHints = prop.json_schema as Record<string, unknown> | undefined;
    for (const key of ["enum", "const"] as const) {
      if (Object.hasOwn(prop, key)) propShape[key] = prop[key];
      else if (inputHints && Object.hasOwn(inputHints, key)) propShape[key] = inputHints[key];
    }
    if (inputHints && typeof inputHints === "object" && !Array.isArray(inputHints)) {
      for (const [hintKey, hintValue] of Object.entries(inputHints)) {
        if (hintKey.startsWith("x-")) propShape[hintKey] = hintValue;
      }
    }
    if (startRenderers[title]) propShape["x-renderer"] = startRenderers[title];
    if (startDataSources[title]) propShape["x-data-source"] = startDataSources[title];
    if (startHidden.includes(title)) propShape["x-hidden"] = true;
    // `default` decides whether the RUNTIME accepts a start message that omits
    // this input — a flow input without one MUST be in the message or
    // `start_conversation` refuses the run (cinatra#3003). Without this copy a
    // template compiled at install time lost the single field the pre-dispatch
    // satisfiability check reads. Taken from the FLOW descriptor (see
    // `flowInputDefaults` above), not from `prop`, so the stored schema can
    // never claim a default the runtime will not honour. Membership rather than
    // truthiness: `"default": ""` is the canonical hidden-input declaration and
    // satisfies the runtime like any other value.
    if (flowInputDefaults.has(title)) propShape.default = flowInputDefaults.get(title);
    // cinatra#3582 — a declared MINIMUM LENGTH is a constraint the setup screen
    // and the approval road both read, so it has to survive compilation like
    // `items` and the `x-` hints above. Without this copy a minimum an agent
    // declares is inert end to end. Same nesting fallback as `items`: top level
    // or under `json_schema`.
    const declaredMinLength =
      (prop as { minLength?: unknown }).minLength ?? prop.json_schema?.minLength;
    if (
      typeof declaredMinLength === "number" &&
      Number.isInteger(declaredMinLength) &&
      declaredMinLength > 0
    ) {
      propShape.minLength = declaredMinLength;
    }
    inputSchemaProperties[title] = propShape;
  }
  const inputSchema: Record<string, unknown> = {
    type: "object",
    required: startRequired,
    properties: inputSchemaProperties,
  };

  // 8. Derive outputSchema — use graph-derived EndNode id.
  const endNode = localRefs[endNodeId] as
    | { outputs?: Array<{ title: string; type: string; format?: string; description?: string; items?: unknown; json_schema?: { items?: unknown } }> }
    | undefined;
  const endOutputs = endNode?.outputs ?? [];
  let outputSchema: Record<string, unknown> | null = null;
  if (endOutputs.length > 0) {
    const endProps: Record<string, unknown> = {};
    for (const prop of endOutputs) {
      const { title, type, format, description } = prop;
      // Same fallback as startInputs above — outputs follow the same
      // agentspec convention (`json_schema.items` or top-level `items`).
      const items = readPropertyNesting(prop).items;
      const shape: Record<string, unknown> = { type, title };
      if (format) shape.format = format;
      if (description) shape.description = description;
      if (items) shape.items = items;
      endProps[title] = shape;
    }
    outputSchema = { type: "object", properties: endProps };
  }

  // 9. Resolve Agent.system_prompt
  let prompt: string | null = null;
  for (const id of agentNodeIds) {
    const node = localRefs[id] as { agent?: { $component_ref?: string } };
    const agentRef = node?.agent?.$component_ref;
    if (!agentRef) continue;
    const agent = localRefs[agentRef] as
      | { component_type?: string; system_prompt?: string }
      | undefined;
    if (!agent) continue;
    if (agent.component_type === "Agent" && typeof agent.system_prompt === "string") {
      prompt = agent.system_prompt;
      break;
    }
  }

  // 12. Resolve Agent.llm_config — "first Agent wins" mirrors block 9 (prompt).
  //     Accepts either inline OpenAiConfig or $component_ref to local/global.
  let llmConfig: CompiledAgentOasLlmConfig | null = null;
  for (const id of agentNodeIds) {
    const node = localRefs[id] as { agent?: { $component_ref?: string } };
    const agentRef = node?.agent?.$component_ref;
    if (!agentRef) continue;
    let agent: Record<string, unknown> | null = null;
    try {
      agent = resolveComponentRef(agentRef, localRefs, globalRegistry, new Set());
    } catch {
      continue;
    }
    if ((agent as { component_type?: string }).component_type !== "Agent") continue;
    const rawCfg = (agent as { llm_config?: unknown }).llm_config;
    if (!rawCfg || typeof rawCfg !== "object") continue;
    let cfg: Record<string, unknown> | null = null;
    if ("$component_ref" in rawCfg) {
      try {
        cfg = resolveComponentRef(
          (rawCfg as { $component_ref: string }).$component_ref,
          localRefs,
          globalRegistry,
          new Set(),
        );
      } catch {
        cfg = null;
      }
    } else {
      cfg = rawCfg as Record<string, unknown>;
    }
    if (!cfg) continue;
    const modelId = (cfg as { model_id?: unknown }).model_id;
    if (typeof modelId !== "string") continue;
    const apiType = (cfg as { api_type?: unknown }).api_type;
    llmConfig = {
      modelId,
      apiType:
        apiType === "chat_completions" || apiType === "responses"
          ? apiType
          : undefined,
    };
    break;
  }

  // 13. Resolve Agent.toolboxes — "first Agent wins" mirrors block 12.
  //     Each toolbox entry may be inline MCPToolBox or $component_ref.
  let toolboxes: CompiledAgentOasToolbox[] = [];
  for (const id of agentNodeIds) {
    const node = localRefs[id] as { agent?: { $component_ref?: string } };
    const agentRef = node?.agent?.$component_ref;
    if (!agentRef) continue;
    let agent: Record<string, unknown> | null = null;
    try {
      agent = resolveComponentRef(agentRef, localRefs, globalRegistry, new Set());
    } catch {
      continue;
    }
    if ((agent as { component_type?: string }).component_type !== "Agent") continue;
    const rawList = (agent as { toolboxes?: unknown }).toolboxes;
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const resolvedToolboxes: CompiledAgentOasToolbox[] = [];
    for (const entry of rawList) {
      if (!entry || typeof entry !== "object") continue;
      let tb: Record<string, unknown> | null = null;
      if ("$component_ref" in entry) {
        try {
          tb = resolveComponentRef(
            (entry as { $component_ref: string }).$component_ref,
            localRefs,
            globalRegistry,
            new Set(),
          );
        } catch {
          tb = null;
        }
      } else {
        tb = entry as Record<string, unknown>;
      }
      if (!tb) continue;
      if ((tb as { component_type?: string }).component_type !== "MCPToolBox") continue;
      const tbId = (tb as { id?: unknown }).id;
      const transport = (tb as { client_transport?: Record<string, unknown> }).client_transport;
      const tbUrl = transport?.url;
      if (typeof tbId !== "string" || typeof tbUrl !== "string") continue;
      resolvedToolboxes.push({ id: tbId, url: tbUrl });
    }
    if (resolvedToolboxes.length > 0) {
      toolboxes = resolvedToolboxes;
      break;
    }
  }

  // 14. Resolve per-step connectionConfig for A2AAgent-backed AgentNodes.
  //     Mutates the existing `steps` array in place (built at block 6).
  //     Self-hosted AgentNodes (Agent backing) leave step.connectionConfig undefined.
  // `steps` mixes AgentNode and InputMessageNode entries,
  // so we walk `expandedEntries` (which mirrors `agentSteps` 1-to-1) instead of
  // indexing `agentNodeIds` directly. The StartNode setup step (when present)
  // is prepended LATER, so expandedEntries[i] still aligns with agentSteps[i].
  for (let i = 0; i < agentSteps.length; i++) {
    const agentNodeId = expandedEntries[i]?.id ?? steppableNodeIds[i];
    const node = localRefs[agentNodeId] as
      | { agent?: { $component_ref?: string }; component_type?: string }
      | undefined;
    if (node?.component_type !== "AgentNode") continue;
    const agentRef = node?.agent?.$component_ref;
    if (!agentRef) continue;
    let resolvedAgent: Record<string, unknown> | null = null;
    try {
      resolvedAgent = resolveComponentRef(agentRef, localRefs, globalRegistry, new Set());
    } catch {
      continue;
    }
    if ((resolvedAgent as { component_type?: string }).component_type !== "A2AAgent") continue;
    const rawCc = (resolvedAgent as { connection_config?: unknown }).connection_config;
    if (!rawCc || typeof rawCc !== "object") continue;
    let cc: Record<string, unknown> | null = null;
    if ("$component_ref" in rawCc) {
      try {
        cc = resolveComponentRef(
          (rawCc as { $component_ref: string }).$component_ref,
          localRefs,
          globalRegistry,
          new Set(),
        );
      } catch {
        cc = null;
      }
    } else {
      cc = rawCc as Record<string, unknown>;
    }
    if (!cc) continue;
    const timeout = (cc as { timeout?: unknown }).timeout;
    const verify = (cc as { verify?: unknown }).verify;
    if (typeof timeout !== "number" || typeof verify !== "boolean") continue;
    agentSteps[i].connectionConfig = { timeout, verify };
  }

  // 10. Load sibling package.json
  const sibling = await readSiblingPackageJson(oasSourcePath, opts.packageManifest);
  const cinatraConfig = await readSiblingCinatraJson(oasSourcePath);

  // 10a. The produces MIRROR may not disagree with the manifest (cinatra#3095).
  // Checked BEFORE the binding/materialize parity below so a run of the two
  // readings that differ is named for what it is — a disagreeing copy — rather
  // than surfacing later as a confusing binding error. Skipped when no sibling
  // package.json is readable, exactly as the binding parity is.
  if (sibling) {
    const mirror = compareAgentProducesMirror(
      (parsed.metadata as { cinatra?: { produces?: unknown } } | undefined)?.cinatra?.produces,
      sibling.producesRefs,
      sibling.producesReadable,
    );
    if (!mirror.ok) {
      return {
        ok: false,
        error: `artifact produces-mirror validation failed for ${opts.packageName}:\n${mirror.error}`,
      };
    }
  }

  // 10a2. The regenerate declaration (cinatra#4264) must fit this flow: the
  // sibling manifest's entries, or, with no readable sibling, the entries the
  // writer retains from the stored row. A failure refuses the compile, so no
  // writer persists a declaration the flow cannot honour.
  {
    const regenerate = sibling ? sibling.regenerate : opts.retainedRegenerate;
    if (regenerate !== undefined) {
      const check = checkRegenerateDeclaration(parsed, regenerate);
      if (!check.ok) {
        return { ok: false, error: `regenerate declaration invalid for ${opts.packageName}: ${check.error}` };
      }
    }
  }

  // 10b. Declarative artifact bindings (cinatra#923) — grammar + graph-local
  // reference validation, plus binding↔`cinatra.produces` parity when the
  // sibling package.json is readable (install/publish layouts; the builder
  // path without a package.json skips parity — the install seed re-runs this
  // compile with the manifest present). Grammar single-sourced in
  // artifact-binding.ts; registry checks (extension installed, accepts)
  // deliberately stay at run time.
  //
  // hasArtifactBindings (cinatra#2498): whether THIS compile found at least
  // one binding, persisted on the compiled root (like triggerMode/gatedSteps)
  // and from there into agent_templates.has_artifact_bindings — the locally
  // persisted authority the run-completion materializer consults BEFORE any
  // registry read, so a registry outage at run time only fails runs whose
  // packages actually declare bindings.
  let hasArtifactBindings = false;
  // cinatra#3208 — the FULL collected declaration, not only its presence. Kept
  // on the compiled root so the install seed / recompile writer can persist it
  // beside package_version; `null` while the sibling manifest is unreadable.
  let artifactBindings: PersistedArtifactBindingDeclaration | null = null;
  {
    const bindingResult = collectArtifactBindingsFromOasDocument(parsed, {
      produces: sibling?.produces ?? null,
      producesRefs: sibling?.producesRefs ?? null,
    });
    if (bindingResult.errors.length > 0) {
      return {
        ok: false,
        error:
          `artifact output-binding validation failed for ${opts.packageName}:\n` +
          bindingResult.errors.join("\n"),
      };
    }
    hasArtifactBindings = bindingResult.bindings.length > 0;
    // Only a compile that SAW the sibling manifest may persist the declaration:
    // the parity check above (`binding.extension` is in `produces`) ran, and the
    // typed produces refs the materializer needs to resolve a binding's declared
    // object type are known. Without it the persisted set would be silently
    // parity-unchecked and produces-blind, so it stays null ("unknown") and the
    // materializer keeps reading the registry exactly as it did before #3208.
    artifactBindings =
      sibling === null
        ? null
        : {
            bindings: bindingResult.bindings,
            producesRefs: sibling.producesRefs,
          };
  }

  // 10c. Deterministic `artifact_materialize` passthrough nodes (cinatra#925)
  // — same statics posture as 10b: literal tool/extension/declaredMime/
  // node_id grammar plus extension↔`cinatra.produces` parity when the
  // sibling package.json is readable; registry checks (extension installed,
  // accepts) and the produces re-check stay at run time (fail-closed in the
  // route's materializer core).
  {
    const materializeResult = collectArtifactMaterializeNodesFromOasDocument(
      parsed,
      { produces: sibling?.produces ?? null, producesRefs: sibling?.producesRefs ?? null },
    );
    if (materializeResult.errors.length > 0) {
      return {
        ok: false,
        error:
          `artifact_materialize node validation failed for ${opts.packageName}:\n` +
          materializeResult.errors.join("\n"),
      };
    }
  }

  // 10d. `list_bind` passthrough nodes (cinatra#5278): the step's input follows
  // the one grammar the host's dispatch reads, so an unknown option is refused here.
  {
    const listBindErrors = collectListBindNodesFromOasDocument(parsed).errors;
    if (listBindErrors.length > 0) {
      return {
        ok: false,
        error: `list_bind node validation failed for ${opts.packageName}:\n` + listBindErrors.join("\n"),
      };
    }
  }

  // 10e. `objects_save_many` passthrough nodes in the list form (cinatra#5278,
  // step three): the same rule for the form that saves one object per entry.
  {
    const listSaveErrors = collectSaveManyListNodesFromOasDocument(parsed).errors;
    if (listSaveErrors.length > 0) {
      return {
        ok: false,
        error: `objects_save_many list form validation failed for ${opts.packageName}:\n` + listSaveErrors.join("\n"),
      };
    }
  }

  // 11. Flow-level metadata
  const flowCinatra = (parsed.metadata as { cinatra: { type: "leaf" | "orchestrator" | "flow" | "node"; hitlScreens?: string[] } })
    .cinatra;

  // Surface the OAS format version so downstream layers can stamp
  // it onto objects saved during agent runs.
  const agentSpecVersion =
    typeof parsed.agentspec_version === "string" ? parsed.agentspec_version : null;

  // The retired `outputs[*].cinatra.object_type` annotation (which compiled
  // into `producesObjectTypes` for install-time dynamic-type minting) is gone
  // (cinatra#1788, epic #1785). Typed output is declared via `cinatra.produces`
  // and enforced against the required artifact-kind claim closure; no object
  // type is derived from the OAS here.

  // Derive triggerMode from runtime + collect gated steps
  // from approvalPolicy.steps[]. Output is persisted on the compiled root and
  // consumed by the trigger gate and UI.
  //
  // Runtime resolution order:
  //   1. parsed.metadata?.cinatra?.runtime  (explicit OAS metadata)
  //   2. opts.executionProvider              (caller-supplied fallback)
  //   3. undefined                            (deriveTriggerMode → "full")
  //
  // For triggerMode === "start-only", gatedSteps is forced to [] — even if
  // internal steps have side-effect riskClass values, the runtime cannot use
  // them.
  const runtimeForGate: string | undefined =
    (parsed.metadata as { cinatra?: { runtime?: string } } | undefined)?.cinatra?.runtime
    ?? opts.executionProvider
    ?? undefined;
  const triggerMode: TriggerMode = deriveTriggerMode(runtimeForGate);
  const gatedSteps: GatedStep[] = triggerMode === "full"
    ? collectGatedSteps({
        packageName: sibling?.packageName ?? null,
        approvalPolicy: { steps },
      } as InferenceCompiledOas)
    : [];

  return {
    ok: true,
    value: {
      approvalPolicy: { steps },
      inputSchema,
      outputSchema,
      prompt,
      packageName: sibling?.packageName ?? null,
      packageVersion: sibling?.packageVersion ?? null,
      agentDependencies: sibling?.agentDependencies ?? {},
      type: flowCinatra.type,
      compiledPlan: [],
      hitlScreens: flowCinatra.hitlScreens ?? [],
      llmConfig,
      toolboxes,
      agentSpecVersion,
      triggerMode,
      gatedSteps,
      // cinatra#2498 — locally-persisted binding-presence authority.
      hasArtifactBindings,
      // cinatra#3208 — the executed declaration itself, persisted alongside it.
      artifactBindings,
      // cinatra#4150 — the nodes declared `publishes: true`.
      publishingSteps: publishing.steps,
      // cinatra#4150 — the publish card's rows per declared node.
      publishRows: publishRows.rows,
      ...(Object.keys(optionalApiSteps).length > 0 ? { optionalApiSteps } : {}),
      // sibling cinatra.json
      cinatraConfig,
    },
    ...(opts.reportSiblingLifecycle
      ? {
          siblingLifecycle: sibling
            ? { readable: true as const, lifecycle: sibling.lifecycle }
            : { readable: false as const },
        }
      : {}),
  };
}
