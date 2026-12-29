import { z } from "zod";

import { builtInRules } from "../../../extensions/check/src/constants.mjs";
import type { ReviewFinding } from "../validate-agent-json";
import {
  collectArtifactBindingsFromOasDocument,
  collectArtifactImageNodesFromOasDocument,
  collectArtifactMaterializeNodesFromOasDocument,
} from "../artifact-binding";

export const CINATRA_AGENT_PACKAGE_TYPE = "agent" as const;
export const CINATRA_AGENT_MANIFEST_VERSION = 1 as const;
export const AGENT_PACKAGE_FORMAT_VERSION = 2 as const;

export const agentPackageTypeSchema = z.enum([
  "leaf", "proxy", "orchestrator", "parallel", "supervisor", "iterative", "node", "flow",
]);
export const agentPackageRiskLevelSchema = z.enum(["low", "medium", "high", "critical"]);

// Keep this list aligned with AgentTemplateRecord.executionProvider in store.ts
// and with the orchestration-layer provider enum.
export const cinatraExtensionKindSchema = z.enum([
  "agent",
  "skill",
  "connector",
  "artifact",
]);

export const agentPackageExecutionProviderSchema = z.enum([
  "openai", "anthropic", "gemini", "langgraph", "wayflow", "default",
]);

// lgGraphId must match the safe-id regex enforced in compiler.ts
// (LG_GRAPH_ID_PATTERN) and langgraph-deploy.ts (SAFE_ID_REGEX).
// Validating at the schema level means a malformed package cannot reach
// install-from-package's post-parse handling.
export const agentPackageLgGraphIdSchema = z
  .string()
  .regex(/^[a-z0-9_-]+$/u, "lgGraphId must match /^[a-z0-9_-]+$/");

export const agentDependenciesSchema = z.record(
  z.string().min(1),
  z.string().min(1),
);

// Agent packages may declare connector dependencies with the same shape as
// `agentDependencies`: a map of `<packageId>` to semver range.
// Persisted end-to-end through publish, install, and the agent_templates row.
// Publish-time validation refuses an agent whose OAS references a primitive
// owned by a connector not declared here.
export const connectorDependenciesSchema = z.record(
  z.string().min(1),
  z.string().min(1),
);

// Canonical cross-kind dependency edge. Mirrors
// `packages/extensions/src/canonical-types.ts ExtensionDependency` + the
// `inventory.mjs isValidExtensionDependency` validator; the cross-package import
// is skipped to avoid a new agents<->extensions dependency edge (same pattern as
// `produces` above). Carried end-to-end through publish so the marketplace can
// dependency-order extraction; without it the closed `cinatra` object below
// silently strips the field on publish (unknown keys are dropped).
export const cinatraVersionConstraintSchema = z.union([
  z.object({ kind: z.literal("semver-range"), range: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("exact"), version: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("git-ref"), ref: z.string().min(1) }).strict(),
]);

export const cinatraExtensionDependencySchema = z
  .object({
    packageName: z.string().min(1),
    // All four kinds — `dependencies` carries cross-kind edges (the depended-on
    // extension's kind). cinatraExtensionKindSchema above is the narrower
    // package-self enum.
    kind: z.enum(["agent", "connector", "artifact", "skill"]).optional(),
    // The declared skill-edge ROLE (cinatra#2090 S3) — mirrors
    // `canonical-types.ts DEPENDENCY_SKILL_ROLES`. This object is `.strict()`,
    // so the field is not merely undocumented without this line: an edge
    // carrying a role would be REFUSED outright at publish/install parse, and a
    // consumer that declares which surface each of its skill edges feeds could
    // not be published at all.
    role: z.enum(["matcher", "authoring"]).optional(),
    edgeType: z.enum(["runtime", "install-time", "peer"]),
    versionConstraint: cinatraVersionConstraintSchema,
    requirement: z.enum(["required", "optional"]),
  })
  .strict()
  // The authority's second role rule: a role is meaningful ONLY on a
  // kind:"skill" edge (`validateExtensionDependencyShape`). Keyed on the target
  // KIND alone — `edgeType` is deliberately not constrained, so a role on an
  // install-time or peer skill edge parses here exactly as it does at install.
  .superRefine((dep, ctx) => {
    if (dep.role !== undefined && dep.kind !== "skill") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["role"],
        message: `role is only meaningful on a kind:"skill" edge (got kind ${JSON.stringify(dep.kind ?? null)})`,
      });
    }
  });

export const cinatraDependenciesSchema = z.array(cinatraExtensionDependencySchema);

// Structured `cinatra.consumes` declaration (engineering-spec'd consumed-
// primitive contract; SEMANTIC MIRROR of the authoritative sdk-extensions
// consumes.ts parser — the cross-package import is skipped per the
// `dependencies`/`produces` precedent above, so the zod shape must accept and
// refuse EXACTLY what `parseConsumedPrimitives` does: a primitive must be
// non-blank after trim, duplicate primitives are refused, extra entry keys are
// TOLERATED (the SDK shape-check ignores them; here they are stripped — a
// consumes entry is a claim, never trusted as the dependency itself). Optional
// for back-compat; MUST be carried here because the closed cinatra object
// strips unknown keys, and dropping it would erase a capability-binding claim
// of the INSTALLED manifest (cinatra#1032 deliverable 3).
export const cinatraConsumedPrimitiveSchema = z.object({
  primitive: z
    .string()
    .refine((s) => s.trim().length > 0, "primitive must be a non-empty string"),
  requirement: z.enum(["required", "optional"]),
});
export const cinatraConsumesSchema = z
  .array(cinatraConsumedPrimitiveSchema)
  .superRefine((arr, ctx) => {
    const seen = new Set<string>();
    arr.forEach((c, i) => {
      if (seen.has(c.primitive)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, "primitive"],
          message: `duplicate consumes entry for primitive ${c.primitive}`,
        });
      }
      seen.add(c.primitive);
    });
  });

// The `produces` array schema (cinatra#1788) — the ONLY path for typed agent
// output. Extracted so the PUBLISH path can validate a source manifest's
// `cinatra.produces` block FAIL-CLOSED with the SAME strict schema (a malformed
// entry — bad `extension`, a smuggled key, or a malformed `objectTypeId` — is
// REFUSED, never silently laundered into a coarse `{ extension }` entry).
// Byte-mirrors `packages/objects/src/semantic-manifest.ts semanticProducesSchema`
// and the `agent-produces-reader` leaf; the objectTypeId regex is pinned equal
// by the byte-mirror test.
export const agentProducesSchema = z.array(
  z
    .object({
      extension: z.string().min(1),
      objectTypeId: z
        .string()
        .regex(/^@[\w-]+\/[\w-]+:[\w-]+$/, {
          message:
            "produces objectTypeId must be a namespaced object type id (@scope/package:local-id)",
        })
        .optional(),
    })
    .strict(),
);

// Input names a `repairFindingsInput` declaration may never take (cinatra#4424):
// the typed request the repair dispatch drain delivers itself, and every
// property name of `Object.prototype`. Mirrors `RESERVED_REPAIR_FINDINGS_INPUT_NAMES`
// in `src/lib/lifecycle/lifecycle-policy.ts`.
const REPAIR_FINDINGS_RESERVED_INPUTS = new Set([
  "lifecycleRepairRequest",
  ...Object.getOwnPropertyNames(Object.prototype),
]);

/** The one name rule of a declared input that gets the reviewer's words
 * (`repairFindingsInput.input`, `regenerate[].noteInput`): an identifier of at
 * most 128 characters, never reserved. Mirrors `isRepairFindingsInputName`. */
function lifecycleInputNameSchema(label: string) {
  return z
    .string()
    .max(128)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, {
      message: `${label} must name one input as an identifier`,
    })
    .refine((name) => !REPAIR_FINDINGS_RESERVED_INPUTS.has(name), {
      message: `${label} names a reserved input`,
    });
}

/** `cinatra.lifecycle.regenerate` (cinatra#4264): per artifact-filing node, the
 * producing `step` a Regenerate reruns and the `noteInput` of that step the
 * reviewer's note goes into. Keyed by `artifactNode` (unique). Node ids carry no
 * length cap: graph membership, checked at compile time
 * (`checkRegenerateDeclaration` below), is their bound. */
export const regenerateDeclarationSchema = z
  .array(
    z
      .object({
        artifactNode: z.string().min(1),
        step: z.string().min(1),
        noteInput: lifecycleInputNameSchema("regenerate.noteInput"),
      })
      .strict(),
  )
  .min(1)
  .max(16)
  .refine((entries) => new Set(entries.map((e) => e?.artifactNode)).size === entries.length, {
    message: "regenerate artifactNode values must be unique",
  });

export type RegenerateDeclarationEntry = z.infer<typeof regenerateDeclarationSchema>[number];

// ---------------------------------------------------------------------------
// cinatra#4264: the compile-time graph check of a `cinatra.lifecycle.regenerate`
// declaration, run by `compileOasAgentJson` (step 10a2). It lives beside the
// schema, in a module every compile route already loads, so the check adds no
// module to any route graph.

export const REGENERATE_DECLARATION_INVALID = "REGENERATE_DECLARATION_INVALID";

export type RegenerateDeclarationCheck = { ok: true } | { ok: false; error: string };

type RegenerateRec = Record<string, unknown>;

const REGENERATE_STEP_KINDS = new Set(["ApiNode", "AgentNode", "FlowNode"]);

function isRegenerateRec(value: unknown): value is RegenerateRec {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function regenerateRefId(value: unknown): string | null {
  const id = isRegenerateRec(value) ? value.$component_ref : undefined;
  return typeof id === "string" ? id : null;
}

/** Why `ports` does not carry exactly one canonical string port `name`, or null. */
function regeneratePortProblem(ports: unknown, name: string, where: string): string | null {
  const matching = Array.isArray(ports) ? ports.filter((p) => isRegenerateRec(p) && p.title === name) : [];
  if (matching.length === 0) return `${where} has no port "${name}"`;
  if (matching.length > 1) return `${where} has two ports titled "${name}"`;
  if ((matching[0] as RegenerateRec).type !== "string") {
    return `${where} port "${name}" is not a canonical { title, type: "string" } port`;
  }
  return null;
}

/** Why a node's `inputs` / `outputs` is present but not a list of port objects,
 * or null. An absent list is no problem here; the port checks refuse it where a
 * port is needed. */
function regenerateListProblem(node: RegenerateRec, where: string): string | null {
  for (const key of ["inputs", "outputs"]) {
    const list = node[key];
    if (list !== undefined && (!Array.isArray(list) || !list.every(isRegenerateRec))) {
      return `${where} "${key}" is not a list of ports`;
    }
  }
  return null;
}

/**
 * Check a regenerate declaration against the parsed OAS Flow document. Pure:
 * reads the document and the entries, never the filesystem.
 *
 * A Regenerate reruns one producing `step` of the flow with the reviewer's note
 * in the step's `noteInput` and files the result through `artifactNode`. Per
 * entry this check refuses unless:
 *   1. the entry passes `regenerateDeclarationSchema`;
 *   2. `step` and `artifactNode` are top-level nodes of the flow;
 *   3. `step` is an ApiNode, AgentNode or FlowNode, and `artifactNode` is an
 *      ApiNode (only an ApiNode signs its own step id when it files);
 *   4. a data edge runs from `step` to `artifactNode` (unless they are equal);
 *   5. the step exposes exactly one canonical `{ title: noteInput, type: "string" }`
 *      input (for a FlowNode: on its subflow's StartNode, and on its own
 *      `inputs` when it lists them); the step's, the subflow StartNode's and
 *      the StartNode's `inputs` / `outputs`, when present, are lists of ports;
 *   6. exactly one edge ends at (`step`, `noteInput`); it starts at the flow's
 *      StartNode on a canonical string output that the root `inputs` declare,
 *      and that output feeds nothing else.
 */
export function checkRegenerateDeclaration(
  parsedOas: unknown,
  entries: unknown,
): RegenerateDeclarationCheck {
  const schema = regenerateDeclarationSchema.safeParse(entries);
  if (!schema.success) {
    const issues = schema.error.issues.map((i) => `${i.path.join(".") || "regenerate"}: ${i.message}`);
    return { ok: false, error: `${REGENERATE_DECLARATION_INVALID}: ${issues.join("; ")}` };
  }
  const oas = isRegenerateRec(parsedOas) ? parsedOas : {};
  const refs = isRegenerateRec(oas.$referenced_components) ? oas.$referenced_components : {};
  const topIds = new Set((Array.isArray(oas.nodes) ? oas.nodes : []).map(regenerateRefId));
  const edges = (Array.isArray(oas.data_flow_connections) ? oas.data_flow_connections : []).filter(isRegenerateRec);
  const startId = regenerateRefId(oas.start_node);
  const start = startId !== null ? refs[startId] : undefined;

  for (const entry of schema.data) {
    const { artifactNode, step, noteInput } = entry;
    const refuse = (why: string): RegenerateDeclarationCheck => ({
      ok: false,
      error: `${REGENERATE_DECLARATION_INVALID}: ${why} (entry ${JSON.stringify(entry)})`,
    });
    for (const id of [step, artifactNode]) {
      if (!topIds.has(id) || !isRegenerateRec(refs[id])) return refuse(`"${id}" is not a top-level node of the flow`);
    }
    const stepNode = refs[step] as RegenerateRec;
    const stepListProblem = regenerateListProblem(stepNode, "step");
    if (stepListProblem) return refuse(stepListProblem);
    if (!REGENERATE_STEP_KINDS.has(stepNode.component_type as string)) {
      return refuse(`step must be an ApiNode, AgentNode or FlowNode, not ${String(stepNode.component_type)}`);
    }
    if ((refs[artifactNode] as RegenerateRec).component_type !== "ApiNode") {
      return refuse("artifactNode must be an ApiNode");
    }
    const linked = edges.some(
      (e) => regenerateRefId(e.source_node) === step && regenerateRefId(e.destination_node) === artifactNode,
    );
    if (artifactNode !== step && !linked) return refuse("no data edge runs from step to artifactNode");

    // 5. The note port.
    let portProblem: string | null;
    if (stepNode.component_type === "FlowNode") {
      const subId = regenerateRefId(stepNode.subflow);
      const sub = subId !== null ? refs[subId] : undefined;
      if (!isRegenerateRec(sub) || sub.component_type !== "Flow") return refuse("step's subflow is missing or not a Flow");
      const subStartId = regenerateRefId(sub.start_node);
      const subRefs = isRegenerateRec(sub.$referenced_components) ? sub.$referenced_components : {};
      const subStart = subStartId !== null ? (subRefs[subStartId] ?? refs[subStartId]) : undefined;
      if (!isRegenerateRec(subStart) || subStart.component_type !== "StartNode") {
        return refuse("step's subflow has no StartNode");
      }
      const subStartListProblem = regenerateListProblem(subStart, "the subflow's StartNode");
      if (subStartListProblem) return refuse(subStartListProblem);
      portProblem = regeneratePortProblem(subStart.inputs, noteInput, "the subflow's StartNode");
      if (!portProblem && Array.isArray(stepNode.inputs)) {
        portProblem = regeneratePortProblem(stepNode.inputs, noteInput, "step");
      }
    } else {
      portProblem = regeneratePortProblem(stepNode.inputs, noteInput, "step");
    }
    if (portProblem) return refuse(portProblem);

    // 6. Exclusive delivery from the StartNode.
    const incoming = edges.filter(
      (e) => regenerateRefId(e.destination_node) === step && e.destination_input === noteInput,
    );
    if (incoming.length !== 1) {
      return refuse(`exactly one edge must end at step input "${noteInput}" (found ${incoming.length})`);
    }
    const output = incoming[0].source_output;
    if (regenerateRefId(incoming[0].source_node) !== startId || !isRegenerateRec(start) || typeof output !== "string") {
      return refuse("the note edge must start at the flow's StartNode");
    }
    const startListProblem = regenerateListProblem(start, "the StartNode");
    if (startListProblem) return refuse(startListProblem);
    const exposed = Array.isArray(start.outputs) ? start.outputs : start.inputs;
    const startProblem =
      regeneratePortProblem(exposed, output, "the StartNode") ??
      regeneratePortProblem(oas.inputs, output, "the flow's root inputs");
    if (startProblem) return refuse(startProblem);
    const fanOut = edges.filter((e) => regenerateRefId(e.source_node) === startId && e.source_output === output);
    if (fanOut.length !== 1) return refuse(`the StartNode output "${output}" feeds another input too`);
  }
  return { ok: true };
}

// The `lifecycle` block (cinatra#2038 S0 → cinatra#2047 D-1) — the agent
// manifest's LIFECYCLE declarations, compiled onto `agent_templates.lifecycle_config`
// exactly as `trigger_mode` / `gated_steps` are (epic #2037's "agent-manifest
// declarations (`metadata.cinatra` block compiled onto `agent_templates`,
// trigger-style)"). STRICT: an unknown key or a bad checkpoint name REFUSES the
// manifest at parse time rather than silently laundering a typo into an absent
// declaration — a silently-dropped `repairCapable` is exactly the D-1 failure.
export const agentLifecycleDeclarationSchema = z
  .object({
    /** Checkpoints the agent requests SKIPPED. Honored ONLY where the org is
     * silent AND the class is non-external (the lattice enforces both). */
    requestedSkips: z.array(z.enum(["recommendation", "review", "verification"])).optional(),
    /** Artifact types this agent declares it produces. */
    producedTypes: z.array(z.string().min(1)).optional(),
    /** Whether this producer implements the typed repair round-trip (S2). The
     * `changes_requested` route keys on it: true ⇒ the repair is dispatched to
     * the producer; absent/false ⇒ an org route or a human escalation. */
    repairCapable: z.boolean().optional(),
    /** The root input of this template that a dispatched repair run gets the
     * reviewer's findings in (cinatra#4424), e.g. `{ input: "instructions" }`.
     * An identifier, never the drain's own `lifecycleRepairRequest` and never
     * a property name of `Object.prototype`. Mirrors `isRepairFindingsInputName` in
     * `src/lib/lifecycle/lifecycle-policy.ts` (pinned equal by
     * `lifecycle-repair-findings-input.test.ts`). */
    repairFindingsInput: z
      .object({ input: lifecycleInputNameSchema("repairFindingsInput.input") })
      .strict()
      .optional(),
    /** The step-scoped Regenerate declaration (cinatra#4264). */
    regenerate: regenerateDeclarationSchema.optional(),
  })
  .strict();

export type AgentLifecycleDeclaration = z.infer<typeof agentLifecycleDeclarationSchema>;

export const cinatraAgentPackageMetadataSchema = z.object({
  packageType: z.literal(CINATRA_AGENT_PACKAGE_TYPE),
  manifestVersion: z.literal(CINATRA_AGENT_MANIFEST_VERSION),
  sourceTemplateId: z.string().min(1),
  sourceVersionId: z.string().min(1),
  sourceVersionNumber: z.number().int().min(1),
  type: agentPackageTypeSchema.default("leaf"),
  riskLevel: agentPackageRiskLevelSchema,
  hasApprovalGates: z.boolean(),
  toolAccess: z.array(z.string()),
  agentDependencies: agentDependenciesSchema.optional(),
  connectorDependencies: connectorDependenciesSchema.optional(),
  // Canonical cross-kind dependency edges. Optional for back-compat with
  // already-published packages; preserved through publish (see verdaccio/client.ts)
  // so the marketplace can dependency-order extraction.
  dependencies: cinatraDependenciesSchema.optional(),
  // Consumed cross-extension primitives/capabilities. Optional for back-compat;
  // preserved through publish (see verdaccio/client.ts) so a capability-binding
  // claim (e.g. `pm-work-store`) survives the closed-object rebuild.
  consumes: cinatraConsumesSchema.optional(),
  ownerOrgId: z.string().nullable(),
  uiAdapter: z.literal("ag-ui").optional(),
  // Optional execution-provider hint in manifest.cinatra.
  // Publishers may omit for non-LangGraph templates.
  executionProvider: agentPackageExecutionProviderSchema.optional(),
  // What the flow needs (cinatra#7022), written from the flow when the package is
  // built. A badly formed value reads as absent; the shared check warns about it.
  llmRequirements: z
    .array(
      z
        .object({
          preferredProvider: z.string().regex(new RegExp(String(builtInRules().llmProviderIdPattern))).optional(),
          capabilityRequired: z.enum(["media_input", "function_tools", "native_mcp"]).optional(),
        })
        .strict()
        .refine((item) => Object.keys(item).length > 0),
    )
    .min(1)
    .optional()
    .catch(undefined),
  // Optional marketplace kind and API-version tags allow existing published
  // packages without these fields to continue validating.
  kind: cinatraExtensionKindSchema.optional(),
  apiVersion: z.string().optional(),
  // The SDK versions the package works with (cinatra#7023). A value that is no
  // text reads as absent, as the loader reads it.
  sdkAbiRange: z.string().optional().catch(undefined),
  // The agent's SELF-DECLARED card logo (cinatra#2469 — "every extension kind
  // must be able to self-define `cinatra.logo`"). Optional for back-compat with
  // every already-published package.
  //
  // This schema is a plain `z.object` (neither `.strict()` nor `.passthrough()`),
  // so Zod's default STRIP behavior applies: an undeclared key parses without
  // error but is silently removed from the parsed value. Declaring `logo` here is
  // therefore load-bearing — without it the publish path's carried declaration
  // (see `verdaccio/client.ts`) is erased again the moment the manifest is parsed.
  //
  // A path STRING only. Deliberately unvalidated beyond the type: `.svg`-only,
  // in-package containment, symlink escape, size budget and the SVG-sanitizer
  // verdict are owned FAIL-CLOSED by `resolveDeclaredLogo` at manifest generation
  // (`scripts/extensions/generate-extension-manifest.mjs`), which is also the
  // ONLY producer of the inline data URI any surface renders. Nothing downstream
  // of this schema turns the string into markup.
  logo: z.string().min(1).optional(),
  // The agent's SELF-DECLARED card identity — `displayName` (human name) and
  // `vendor` (`{key,name}`) — the sibling keys #1570/#1605 admit cross-kind
  // and #2469 named but deliberately scoped out of its own mandate
  // (cinatra#2494: "worth its own issue"). Optional for back-compat with
  // every already-published package.
  //
  // Load-bearing for the SAME reason `logo` above is: this schema is a plain
  // `z.object`, so Zod's default STRIP behavior silently removes an
  // undeclared key on parse. Declaring these two here keeps the publish-side
  // carry (`verdaccio/client.ts` `carryManifestDisplayName` /
  // `carryManifestVendor`) from being erased again the moment the manifest is
  // parsed.
  //
  // Carried UNVALIDATED beyond shape — ownership/uniqueness is the
  // marketplace publish gate's job (see
  // `@cinatra-ai/sdk-extensions/artifact-contract`'s `vendor`/`displayName`
  // doc comment, the SAME cross-kind PRESENTATION reasoning this schema
  // mirrors), not this contract's.
  //
  // FAIL-SOFT, deliberately UNLIKE `logo` above (codex round-0, cinatra#2494):
  // `logo` is a build-time contract the generator enforces fail-closed, so a
  // malformed carried value must surface loudly. `displayName`/`vendor` are
  // soft presentation hints the generator's own resolvers
  // (`resolveDisplayName`/`resolveVendor`) silently degrade to absent for
  // anything malformed — never a build error. A STRICT sub-schema here would
  // contradict that: it would make `parseAgentPackageManifestForInstall`
  // (called at every agent install) REJECT THE WHOLE MANIFEST for a
  // malformed value in an otherwise-optional, install-irrelevant field —
  // install-time is not a context that can act on the "fix your declaration"
  // signal the WRITE side gives an author. `.catch(undefined)` makes a
  // malformed value degrade to absent, matching `carryManifestDisplayName` /
  // `carryManifestVendor`'s own fail-soft posture exactly, rather than
  // failing the whole parse. `.trim().length > 0` (not bare `.min(1)`,
  // which a whitespace-only string satisfies) mirrors the carry functions'
  // own blank check.
  displayName: z
    .string()
    .refine((v) => v.trim().length > 0)
    .optional()
    .catch(undefined),
  vendor: z
    .object({
      key: z.string().refine((v) => v.trim().length > 0),
      name: z.string().refine((v) => v.trim().length > 0),
    })
    .optional()
    .catch(undefined),
  // The release note the publisher supplied (`changelog` on the publish tools).
  // Optional for back-compat with every already-published package. A plain
  // `z.object`, so an undeclared key is STRIPPED on parse: declaring it here
  // keeps the publish-side carry (`verdaccio/client.ts`,
  // `verdaccio/package-files.ts`) from being erased again. The registry read
  // (`toSummary` in @cinatra-ai/registries) takes the summary's `changelog`
  // from this block. FAIL-SOFT like `displayName`: a malformed value degrades
  // to absent instead of failing the whole manifest at install.
  changelog: z
    .string()
    .refine((v) => v.trim().length > 0)
    .optional()
    .catch(undefined),
  // `produces: SemanticArtifactRef[]` declarations are the ONLY path for typed
  // agent output (cinatra#1788, epic #1785): each entry names a REQUIRED
  // artifact-kind dependency (`extension`) and OPTIONALLY the exact
  // `@scope/pkg:local-id` type it produces (`objectTypeId` — the #1452
  // discriminator, completing that direction for `produces`). The typed-
  // production contract (evaluateTypedProducesContract, wired into the publish
  // gate + install preflight) resolves every entry to a required artifact-kind
  // closure member whose manifest declares the referenced `objectTypes` claim,
  // FAIL-CLOSED before any write — runtime dynamic-type minting is retired.
  // Schema is optional and byte-mirrors
  // `packages/objects/src/semantic-manifest.ts semanticProducesSchema`; the
  // cross-package import is skipped to avoid a new agents<->objects dependency
  // edge. Equivalence (incl. the objectTypeId regex) is pinned by
  // `packages/extensions/src/__tests__/agent-produces-reader.test.ts`, which
  // parses against both schemas and asserts byte-equivalent acceptance.
  produces: agentProducesSchema.optional(),
  // The manifest LIFECYCLE declaration (cinatra#2047 D-1). Optional for
  // back-compat with every already-published package; when present it compiles
  // onto `agent_templates.lifecycle_config` at install, trigger-style.
  lifecycle: agentLifecycleDeclarationSchema.optional(),
});

export type CinatraAgentPackageMetadata = z.infer<typeof cinatraAgentPackageMetadataSchema>;

export const agentPackageManifestSchema = z
  .object({
    name: z.string().min(1),
    version: z.string().min(1),
    description: z.string().nullable().optional(),
    keywords: z.array(z.string()).optional(),
    publishConfig: z
      .object({
        registry: z.string().min(1),
      })
      .optional(),
    cinatra: cinatraAgentPackageMetadataSchema,
  })
  .passthrough()
  .superRefine((value, ctx) => {
    if (value && typeof value === "object" && "dependencies" in value) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Top-level 'dependencies' is not allowed on Cinatra agent packages; use cinatra.agentDependencies",
        path: ["dependencies"],
      });
    }
  });

export type AgentPackageManifest = z.infer<typeof agentPackageManifestSchema>;

export const agentPackagePayloadSchema = z
  .object({
    formatVersion: z.literal(AGENT_PACKAGE_FORMAT_VERSION),
    packageName: z.string().min(1),
    packageVersion: z.string().min(1),
    publishedAt: z.string().min(1),
    title: z.string().min(1),
    description: z.string().nullable(),
    changelog: z.string().nullable(),
    template: z.object({
      sourceTemplateId: z.string().min(1),
      ownerOrgId: z.string().nullable(),
      name: z.string().min(1),
      description: z.string().nullable(),
      sourceNl: z.string(),
      type: agentPackageTypeSchema.default("leaf"),
      compiledPlan: z.unknown(),
      inputSchema: z.record(z.string(), z.unknown()),
      outputSchema: z.record(z.string(), z.unknown()).nullable(),
      approvalPolicy: z.unknown(),
      taskSpec: z.string().nullable(),
      status: z.string(),
      // LangGraph template fields remain optional so non-LangGraph packages
      // stay compatible. The lgGraphId regex here is the single source of
      // truth for the install path (see install-from-package.ts; no extra
      // type-guard is needed after schema validation).
      lgGraphCode: z.string().nullable().optional(),
      lgGraphId: agentPackageLgGraphIdSchema.nullable().optional(),
      executionProvider: agentPackageExecutionProviderSchema.optional(),
      hitlScreens: z.array(z.string()).optional(),
    }),
    version: z.object({
      sourceVersionId: z.string().min(1),
      sourceVersionNumber: z.number().int().min(1),
      contentHash: z.string().min(1),
      snapshot: z.record(z.string(), z.unknown()),
    }),
    publish: z.object({
      riskLevel: agentPackageRiskLevelSchema,
      toolAccess: z.array(z.string()),
      hasApprovalGates: z.boolean(),
      agentDependencies: agentDependenciesSchema.optional(),
      connectorDependencies: connectorDependenciesSchema.optional(),
    }),
  })
  .passthrough();

export type AgentPackagePayload = z.infer<typeof agentPackagePayloadSchema>;

export function parseAgentPackageManifest(input: unknown): AgentPackageManifest {
  return agentPackageManifestSchema.parse(input);
}

export function parseAgentPackagePayload(input: unknown): AgentPackagePayload {
  return agentPackagePayloadSchema.parse(input);
}

export function isAgentPackageManifest(input: unknown): input is AgentPackageManifest {
  return agentPackageManifestSchema.safeParse(input).success;
}

// ---------------------------------------------------------------------------
// Install-time metadata-contract violation — a STRUCTURED, actionable error.
//
// The install path (install-from-package.ts) validates every closure member's
// `package.json#cinatra` block against the fail-closed metadata contract. A
// member missing a required field (packageType, manifestVersion, riskLevel,
// hasApprovalGates, toolAccess, ownerOrgId, and the source* fields) used to
// throw a raw ZodError that surfaced as an OPAQUE HTTP 500, forcing operators
// to read server stacks to learn which package/field was at fault. This typed
// error carries the offending package name + the exact failing contract fields
// so every surface (MCP result, CLI, operator log) can name them precisely.
//
// `code` is a STABLE string literal (mirrors the REQUIRES_REBUILD convention):
// the batch saga re-throws it RAW past its BatchMemberInstallError wrapping and
// the MCP install surface keys on it to return a structured result (not a 500)
// — both WITHOUT importing this module, so no new cross-package edge is added.
// `statusCode` (422) marks the failure as invalid PACKAGE CONTENT, not a server
// fault, for any HTTP surface that maps a thrown error's statusCode.
// ---------------------------------------------------------------------------

export const AGENT_PACKAGE_CONTRACT_VIOLATION_CODE =
  "AGENT_PACKAGE_CONTRACT_VIOLATION" as const;

export class AgentPackageContractViolationError extends Error {
  readonly code = AGENT_PACKAGE_CONTRACT_VIOLATION_CODE;
  readonly statusCode: number;
  readonly packageName: string;
  /**
   * The exact contract fields that failed, as dotted paths (e.g.
   * `cinatra.riskLevel`). Named for the dominant/observed case (the fields are
   * ABSENT), but includes any field that fails the contract — a present-but-
   * malformed value appears here too, and the message reads "missing or
   * invalid" accordingly.
   */
  readonly missingFields: readonly string[];

  constructor(opts: {
    packageName: string;
    missingFields: readonly string[];
    statusCode?: number;
  }) {
    super(
      `Agent package "${opts.packageName}" fails the metadata contract — ` +
        `missing or invalid required field(s): ` +
        `${opts.missingFields.length > 0 ? opts.missingFields.join(", ") : "(unknown)"}. ` +
        `Republish the package with these fields populated.`,
    );
    this.name = "AgentPackageContractViolationError";
    this.statusCode = opts.statusCode ?? 422;
    this.packageName = opts.packageName;
    this.missingFields = opts.missingFields;
  }
}

/**
 * Validate an extracted agent package manifest at install time. On success
 * returns the parsed manifest (identical to `agentPackageManifestSchema.parse`).
 * On failure throws a STRUCTURED {@link AgentPackageContractViolationError}
 * naming `packageName` and the EXACT failing contract fields — never a raw
 * ZodError.
 *
 * Field precision: the required `cinatra` block IS the metadata contract, so it
 * is re-validated against the raw block (or `{}` when the block is entirely
 * absent). This enumerates EVERY missing/invalid nested field — a top-level
 * parse alone would report only the bare `cinatra` path for an absent block,
 * hiding which fields are required.
 */
export function parseAgentPackageManifestForInstall(
  raw: unknown,
  packageName: string,
): AgentPackageManifest {
  const parsed = agentPackageManifestSchema.safeParse(raw);
  if (parsed.success) return parsed.data;

  const rawObj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const blockParse = cinatraAgentPackageMetadataSchema.safeParse(rawObj.cinatra ?? {});
  const cinatraFields = blockParse.success
    ? []
    : blockParse.error.issues.map((issue) =>
        ["cinatra", ...issue.path].map(String).join("."),
      );
  // Non-`cinatra` top-level contract failures (name, version, the top-level
  // `dependencies` refusal) keep their own paths.
  const topFields = parsed.error.issues
    .filter((issue) => issue.path[0] !== "cinatra")
    .map((issue) => issue.path.map(String).join("."));
  const missingFields = [...new Set([...cinatraFields, ...topFields])].sort();
  throw new AgentPackageContractViolationError({ packageName, missingFields });
}

// ---------------------------------------------------------------------------
// Layer 2 — publish-time artifact-produces materialization contract (cinatra#924).
//
// A package that declares `cinatra.produces` must actually materialize each
// declared extension: an EndNode `outputs[].cinatra.artifact` binding or an
// `artifact_materialize` passthrough ApiNode per produced extension. This is
// the PUBLISH-CONTRACT view of the #922 epic invariant "declared production ⇒
// runnable materialization edge"; the runtime OAS-lint view is
// `scanOasForArtifactParityFindings` (validate-oas-runtime-invariants.ts).
//
// THE MATERIALIZATION ROADS. A declared extension is reached by an EndNode
// `outputs[].cinatra.artifact` binding, by an `artifact_materialize`
// passthrough ApiNode, by the AUTHORING EMIT — the road a publisher mints an
// edited revision on, through the required `artifact_authoring_emit` consumed
// primitive and with no terminal binding of its own — or by an IMAGE-TOOL STEP
// (cinatra#3035): a passthrough ApiNode that calls the host's image tool
// (`artifact_image_generate`, or the page capture tool `artifact_page_capture`,
// cinatra#4223) with a literal extension the produces list
// declares and names itself as the ledger's node. All four are named side by
// side as the roads that resolve a produces entry; the authoring emit is read
// from `cinatra.consumes` because it is a capability edge, not a node
// annotation. A publisher on that road has a resolving declaration, so a gate
// that cannot see it refuses a package that is correct.
//
// Ratchet (R3 — the adoption gate blocks):
//   - Grammar violations (malformed `cinatra.artifact`, binding.extension ∉
//     produces) are BLOCKER (already hard-blocked by the compile gate — this
//     is the defense-in-depth publish view).
//   - A produces entry no materialization road resolves "names nothing": its
//     severity follows `ARTIFACT_PRODUCES_ENFORCEMENT`, so the flip below is
//     what turns the finding itself from advisory into refusal.
//   - `ARTIFACT_PRODUCES_ENFORCEMENT` is the single WARN→BLOCK phase switch
//     and this file now ships "block": the declarations wave brings the fleet's
//     producers to the shape the ratchet asks for, and a declaration that does
//     not resolve is refused at publish.
// The single binding-grammar source (#923 `artifact-binding.ts`) is reused —
// there is no duplicate parser.
// ---------------------------------------------------------------------------

/**
 * The WARN→BLOCK phase for the produces-materialization publish contract —
 * the adoption gate.
 * "warn": findings are advisory (the publish path logs them, never refuses).
 * "block": the caller refuses republish of a produces-declaring package whose
 * contract has any finding, and an unresolved declaration is itself a blocker.
 * Flipped to "block" by the declarations wave (cinatra#924 Phase 2; ratchet R3
 * of the review plan) once the fleet's producers carry a resolving declaration.
 */
export const ARTIFACT_PRODUCES_ENFORCEMENT: "warn" | "block" = "block";

/**
 * The consumed primitive that IS the authoring-emit materialization road. A
 * required claim on it resolves the produces entry of a SINGLE-ENTRY
 * declaration — the emit targets the one artifact type the manifest declares.
 * Which entry of a MULTI-entry declaration it reaches cannot be decided from
 * statics, so the claim resolves nothing there: a multi-entry producer states
 * a per-entry road (a binding or a materialize node) or is refused.
 */
export const ARTIFACT_AUTHORING_EMIT_PRIMITIVE = "artifact_authoring_emit" as const;

/**
 * Evaluate the produces-materialization contract for a package at publish time.
 * Pure: no I/O, no registry. `produces` = the manifest `cinatra.produces`
 * extension ids; `oasDoc` = the parsed `cinatra/oas.json` Flow document.
 *
 * `consumes` = the manifest `cinatra.consumes` entries, read for the
 * authoring-emit road (a required `artifact_authoring_emit` claim). An absent
 * `consumes` means the caller knows of no claim, never that the claim is absent
 * from a manifest it did not read — pass the block wherever it is available.
 *
 * Returns `ReviewFinding[]`:
 *   - BLOCKER `ARTIFACT-CONTRACT-BINDING` — an invalid binding/materialize
 *     annotation.
 *   - `ARTIFACT-CONTRACT-PRODUCES-UNMATERIALIZED` — a produces entry no
 *     materialization road resolves. BLOCKER while
 *     `ARTIFACT_PRODUCES_ENFORCEMENT` is "block", advisory while it is "warn".
 * Empty `produces` ⇒ no findings (nothing declared, nothing to materialize).
 */
export function evaluateProducesMaterializationContract(args: {
  produces: readonly string[];
  oasDoc: Record<string, unknown>;
  consumes?: readonly { primitive: string; requirement: string }[] | null;
}): ReviewFinding[] {
  const { produces, oasDoc, consumes } = args;
  const findings: ReviewFinding[] = [];
  if (produces.length === 0) return findings;

  // The authoring-emit road — a REQUIRED claim only: an optional claim leaves
  // the emit possibly absent at run time, the same false sense of safety a
  // non-required artifact dependency gives.
  //
  // AND a SINGLE-ENTRY declaration only. The claim names a capability, not a
  // target: the emit picks its extension at call time, so from statics alone it
  // attributes to exactly one declared extension — the only one there is. On a
  // multi-entry declaration the claim would absolve entries it may never reach,
  // which is precisely the escape hatch this gate exists to close. A
  // multi-entry producer takes a per-entry road (a binding or a materialize
  // node), and the emit road resolves nothing for it.
  const authoringEmitClaimed = (consumes ?? []).some(
    (c) =>
      c != null &&
      c.primitive === ARTIFACT_AUTHORING_EMIT_PRIMITIVE &&
      c.requirement === "required",
  );
  const authoringEmitResolves = authoringEmitClaimed && produces.length === 1;

  const bindingResult = collectArtifactBindingsFromOasDocument(oasDoc, { produces });
  const materializeResult = collectArtifactMaterializeNodesFromOasDocument(oasDoc, {
    produces,
  });
  const imageResult = collectArtifactImageNodesFromOasDocument(oasDoc, { produces });

  for (const err of [...bindingResult.errors, ...materializeResult.errors]) {
    findings.push({
      code: "ARTIFACT-CONTRACT-BINDING",
      severity: "blocker",
      message: `Invalid artifact binding / artifact_materialize annotation: ${err}`,
      source: "deterministic",
    });
  }

  const covered = new Set<string>();
  for (const b of bindingResult.bindings) covered.add(b.binding.extension);
  for (const n of materializeResult.nodes) covered.add(n.extension);
  for (const n of imageResult.nodes) covered.add(n.extension);
  for (const ext of produces) {
    if (covered.has(ext) || authoringEmitResolves) continue;
    findings.push({
      code: "ARTIFACT-CONTRACT-PRODUCES-UNMATERIALIZED",
      severity: ARTIFACT_PRODUCES_ENFORCEMENT === "block" ? "blocker" : "warning",
      message:
        `cinatra.produces declares "${ext}" but no materialization road reaches it — ` +
        `no EndNode output binding (outputs[].cinatra.artifact), no ` +
        `artifact_materialize passthrough node, no required ` +
        `${ARTIFACT_AUTHORING_EMIT_PRIMITIVE} claim in cinatra.consumes, and no ` +
        `artifact_image_generate or artifact_page_capture passthrough step filing it — so the ` +
        `declared artifact is never persisted. Add one of the four roads for ` +
        `"${ext}", or declare nothing (cinatra#924).`,
      source: "deterministic",
    });
  }

  return findings;
}

// ---------------------------------------------------------------------------
// Layer 3 — typed-production closure contract (cinatra#1788, epic #1785).
//
// The MANIFEST is the ONLY path for typed agent output. An agent's
// `cinatra.produces` entry must resolve to an artifact-kind package in the
// agent's REQUIRED transitive install closure whose manifest declares the
// referenced object-type claim (the exact `objectTypeId` when the entry
// carries one). Enforced FAIL-CLOSED at BOTH seams — the publish gate
// (verdaccio/client.ts) and the install preflight (install-from-package.ts) —
// against the PLANNED closure BEFORE any template/install write, never by
// querying installed state after writing.
//
// There is no WARN phase (unlike the #924 materialization seam above): the
// epic ruling is "enforced fail-closed at publish and install, before any
// write", and runtime dynamic-type minting — the escape hatch a soft phase
// would have protected — is retired in this SAME slice (producesObjectTypes +
// the outputs[].cinatra.object_type annotation are gone), so the end state is
// BLOCK from day one.
//
// `evaluateTypedProducesContract` is PURE (no I/O, no registry). The caller
// resolves each required artifact-kind dependency's declared claim ids and
// passes them in `closureArtifactClaims`; `resolveTypedProducesContract` is the
// shared FAIL-CLOSED orchestrator that builds that map via an injected manifest
// resolver (the registry summary at publish; the same at install) so both
// seams enforce identically and stay unit-testable.
// ---------------------------------------------------------------------------

/** A produces entry as declared on the agent manifest — structural mirror of
 *  `@cinatra-ai/objects` SemanticArtifactRef (the cross-package import is
 *  skipped per the `produces` schema precedent above). */
export type TypedProducesRef = { extension: string; objectTypeId?: string };

/**
 * Evaluate the typed-production closure contract for one agent package. PURE.
 *   - `produces`: the agent's declared `cinatra.produces` entries.
 *   - `closureArtifactClaims`: extension package name → the object-type ids that
 *     REQUIRED artifact-kind closure member declares
 *     (`cinatra.artifact.objectTypes[].type`). ONLY required artifact-kind
 *     closure members are keys; an absent key means "not provided by a required
 *     artifact-kind dependency in the closure".
 *
 * Returns BLOCKER `ReviewFinding[]` (empty ⇒ conforming). Empty `produces` ⇒
 * no findings. Each finding NAMES the missing claimant/claim so the failure is
 * actionable at publish/install time — never a runtime surprise.
 */
export function evaluateTypedProducesContract(args: {
  produces: readonly TypedProducesRef[];
  closureArtifactClaims: ReadonlyMap<string, ReadonlySet<string>>;
}): ReviewFinding[] {
  const { produces, closureArtifactClaims } = args;
  const findings: ReviewFinding[] = [];
  for (const entry of produces) {
    const claims = closureArtifactClaims.get(entry.extension);
    if (claims === undefined) {
      findings.push({
        code: "ARTIFACT-CONTRACT-PRODUCES-UNCLAIMED",
        severity: "blocker",
        message:
          `cinatra.produces names artifact extension "${entry.extension}"` +
          `${entry.objectTypeId ? ` (type "${entry.objectTypeId}")` : ""} but it is not a ` +
          `REQUIRED artifact-kind dependency in the install closure — declare it as a ` +
          `required cinatra.dependencies edge (kind:"artifact") that ships the type, so ` +
          `the type exists at install time.`,
        source: "deterministic",
      });
      continue;
    }
    if (entry.objectTypeId !== undefined && !claims.has(entry.objectTypeId)) {
      const declared = [...claims].sort();
      findings.push({
        code: "ARTIFACT-CONTRACT-PRODUCES-UNCLAIMED",
        severity: "blocker",
        message:
          `cinatra.produces names type "${entry.objectTypeId}" from artifact extension ` +
          `"${entry.extension}", but that extension's manifest declares no such objectTypes ` +
          `claim (declares: ${declared.length > 0 ? declared.join(", ") : "none"}).`,
        source: "deterministic",
      });
    }
  }
  return findings;
}

/** The object-type claim ids a resolved artifact-kind package manifest declares
 *  (`cinatra.artifact.objectTypes[].type`). Defensive structural read — the
 *  artifact package's OWN publish validated the claim shape (claims.ts); here
 *  we only collect the well-formed namespaced ids. Empty for a descriptor-only
 *  pack (no claims), an unresolved manifest (`null`), or a hostile/malformed
 *  block (fail-closed: an objectTypeId entry then reads as unclaimed → BLOCK). */
export function readArtifactManifestClaimIds(manifest: unknown): Set<string> {
  try {
    const ids = new Set<string>();
    const cinatra = (manifest as { cinatra?: unknown } | null | undefined)?.cinatra;
    const artifact = (cinatra as { artifact?: unknown } | undefined)?.artifact;
    const objectTypes = (artifact as { objectTypes?: unknown } | undefined)?.objectTypes;
    if (!Array.isArray(objectTypes)) return ids;
    for (const claim of objectTypes) {
      const type = (claim as { type?: unknown } | null | undefined)?.type;
      // Count ONLY well-formed namespaced claim ids — the exact shape a real
      // objectTypes claim carries (claims.ts CLAIMED_OBJECT_TYPE_ID_RE, inlined
      // to keep this leaf import-free). A garbage `type` is not a resolvable
      // claim and must never satisfy a produces objectTypeId.
      if (typeof type === "string" && /^@[\w-]+\/[\w-]+:[\w-]+$/.test(type)) ids.add(type);
    }
    return ids;
  } catch {
    // Hostile manifest (throwing getters / Proxies) anywhere in the walk →
    // EMPTY (fail-closed): a PARTIALLY-built set must never leak, so an
    // objectTypeId entry reads as unclaimed → BLOCK.
    return new Set<string>();
  }
}

/** The raw `cinatra.dependencies` edge fields this helper reads defensively
 *  (structural mirror of `cinatraExtensionDependencySchema`). */
type RawDependencyEdge = {
  packageName?: unknown;
  kind?: unknown;
  edgeType?: unknown;
  requirement?: unknown;
  versionConstraint?: unknown;
};

/** A required artifact-kind closure member + the RAW versionConstraint its edge
 *  pins — carried so the claim check resolves the manifest at the SAME version
 *  the install closure will select (never `latest`). */
export type RequiredArtifactDependency = { packageName: string; versionConstraint: unknown };

/** The REQUIRED, install-blocking, artifact-kind edges in a raw
 *  `cinatra.dependencies` array — the closure members a `produces` entry must
 *  resolve to (a required non-peer artifact-kind edge is guaranteed present in
 *  the transitive install closure), each with the raw `versionConstraint` its
 *  edge pins. Peer/optional edges do NOT guarantee closure membership and are
 *  excluded. Mirrors the shared `isAutoInstallableEdge` predicate (requirement
 *  === "required" && edgeType !== "peer") without importing it (keeps this
 *  contract leaf import-free). */
export function requiredArtifactDependencies(
  cinatraDependencies: unknown,
): RequiredArtifactDependency[] {
  if (!Array.isArray(cinatraDependencies)) return [];
  const deps: RequiredArtifactDependency[] = [];
  for (const raw of cinatraDependencies as RawDependencyEdge[]) {
    if (
      raw &&
      typeof raw.packageName === "string" &&
      raw.packageName.length > 0 &&
      raw.kind === "artifact" &&
      raw.requirement === "required" &&
      raw.edgeType !== "peer"
    ) {
      deps.push({ packageName: raw.packageName, versionConstraint: raw.versionConstraint });
    }
  }
  return deps;
}

/** The concrete registry version lookup a raw `versionConstraint` selects so the
 *  claim check resolves the EXACT manifest version the closure installs — never
 *  `latest`:
 *   - `{ exact }` → fetch that exact version;
 *   - `{ range }` → max-satisfy against the registry (the caller FAILS CLOSED
 *      when nothing satisfies — an unsatisfiable range cannot install, so no
 *      claim is provable);
 *   - `{ unresolvable: true }` → git-ref / absent / malformed: NOT a
 *      registry-version pin, so the registry manifest cannot PROVE the claim at
 *      the pinned ref. The caller FAILS CLOSED (a typed produces entry then
 *      BLOCKS; a coarse entry still passes on required-dep membership alone) —
 *      declare a typed produces against an exact/range-pinned artifact dep.
 *  Pure — the caller performs the (impure) registry resolution + the fail-close. */
export type ArtifactDepVersionQuery =
  | { exact: string }
  | { range: string }
  | { unresolvable: true };

export function artifactDepVersionQuery(versionConstraint: unknown): ArtifactDepVersionQuery {
  const vc = versionConstraint as { kind?: unknown; version?: unknown; range?: unknown } | null | undefined;
  if (vc?.kind === "exact" && typeof vc.version === "string" && vc.version.length > 0) {
    return { exact: vc.version };
  }
  if (vc?.kind === "semver-range" && typeof vc.range === "string" && vc.range.length > 0) {
    return { range: vc.range };
  }
  return { unresolvable: true };
}

/**
 * Resolve + evaluate the typed-production closure contract for one agent
 * package — the shared FAIL-CLOSED orchestrator behind both enforcement seams.
 * Builds `closureArtifactClaims` by resolving each REQUIRED artifact-kind
 * dependency's manifest (via the injected `resolveManifest` seam — the registry
 * summary at publish, the same at install) and reading its declared claim ids,
 * then runs the pure contract. A required artifact dependency that cannot be
 * resolved contributes NO claims (an `objectTypeId` entry then reads as
 * unclaimed → BLOCK), so an unresolvable/unpublished dependency never silently
 * passes a typed entry. Returns BLOCKER findings (empty ⇒ conforming).
 *
 * `resolveManifest` receives the dependency package name AND the raw
 * `versionConstraint` its edge pins (resolve the version via
 * {@link artifactDepVersionQuery} so the claim check reads the SAME manifest
 * version the closure installs — never `latest`), and returns that version's raw
 * manifest (registry packument entry — carries `cinatra`) or `null` for a
 * not-found/unresolvable package; it MUST NOT throw (the caller maps its
 * registry seam's throw to `null`; this function additionally guards).
 */
export async function resolveTypedProducesContract(args: {
  produces: readonly TypedProducesRef[];
  cinatraDependencies: unknown;
  resolveManifest: (packageName: string, versionConstraint: unknown) => Promise<unknown | null>;
}): Promise<ReviewFinding[]> {
  const { produces, cinatraDependencies, resolveManifest } = args;
  if (produces.length === 0) return [];
  const requiredArtifactDeps = requiredArtifactDependencies(cinatraDependencies);
  const closureArtifactClaims = new Map<string, ReadonlySet<string>>();
  for (const dep of requiredArtifactDeps) {
    let manifest: unknown | null = null;
    try {
      manifest = await resolveManifest(dep.packageName, dep.versionConstraint);
    } catch {
      manifest = null;
    }
    closureArtifactClaims.set(dep.packageName, readArtifactManifestClaimIds(manifest));
  }
  return evaluateTypedProducesContract({ produces, closureArtifactClaims });
}
