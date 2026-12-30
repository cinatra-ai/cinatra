import "server-only";
import {
  resolveConfiguredLlmRuntime,
  runResolvedDeterministicLlmTask,
  parseStructuredJson,
} from "@cinatra-ai/llm";
import { objectTypeRegistry } from "../registry";
import { GENERIC_OBJECT_TYPE_ID } from "../namespace";
import { buildClassifierOutputSchema, type ClassifierOutput } from "./schema";
import { buildClassifierSystemPrompt, summarizeZodSchema } from "./prompt";

/**
 * JSON Schema for structured output — passed to the LLM provider as the
 * `outputSchema` field (type: Record<string, unknown>). This is the JSON
 * Schema representation of `ClassifierOutput`; the Zod schema in schema.ts
 * is used for post-parse validation only.
 */
// normalizedData is serialized as a JSON string because OpenAI structured output
// requires additionalProperties: false on every nested object — which is incompatible
// with a free-form key/value map. The LLM outputs it as a JSON string; we parse it
// back to an object before Zod validation.
// "type" is renamed to "objectTypeId" in the JSON Schema to avoid gpt-4o-mini
// confusing the output field with the JSON Schema keyword "type":"object".
// We remap objectTypeId → type before Zod validation.
const CLASSIFIER_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["objectTypeId", "confidence", "normalizedData", "isNewType", "inferredTypeName", "inferredCategory", "canonicalKeys"],
  properties: {
    objectTypeId: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    normalizedData: { type: "string" },
    isNewType: { type: "boolean" },
    inferredTypeName: { anyOf: [{ type: "string" }, { type: "null" }] },
    inferredCategory: {
      anyOf: [
        { type: "string", enum: ["profile", "content", "project", "idea", "report"] },
        { type: "null" },
      ],
    },
    canonicalKeys: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
  },
};

/**
 * Classify raw agent output against the registered type catalog.
 *
 * - Confidence ≥ 0.8 → matched type, caller writes to Graphiti with that type.
 * - Confidence 0.4–0.8 → matched with low-confidence flag; caller writes but
 *   stores the flag.
 * - Confidence < 0.4 OR isNewType=true → the save is REFUSED at the write
 *   boundary (there is no dynamic-type mint any more — engine teardown, epic
 *   cinatra#1785 entry 95, #1793; types exist only by installation).
 *
 * Short-circuit: when typeHint exactly matches a statically registered type,
 * skip the LLM call entirely and return high-confidence (1.0). This avoids
 * the actorContext ALS requirement that blocks objects_save calls made from
 * within MCP tool handlers (which run outside the llm ALS frame).
 *
 * MODEL: none is passed. The per-purpose `objects_classification_model`
 * override was retired (cinatra#2335) — the resolved runtime's adapter applies
 * its own `input.model ?? configuredModel` fallback, so the call always lands
 * on a model the resolved provider actually serves (an OpenAI id forwarded to
 * an Anthropic-default instance was a per-call provider failure), and it stays
 * correct across provider switches and ordered failover.
 */
export async function classifyObject(
  rawData: unknown,
  typeHint?: string,
  options?: { exact?: boolean },
): Promise<ClassifierOutput> {
  // ---------------------------------------------------------------------------
  // Fast-path: typeHint exactly matches a registered static type.
  // Skip LLM classification — the caller already knows the type. Normalise the
  // rawData as-is (LLM normalisation is optional for known types) and return
  // confidence=1.0 (a matched, registered type — objects_save persists it).
  // ---------------------------------------------------------------------------
  if (typeHint) {
    const staticEntry = objectTypeRegistry.resolve(typeHint);
    if (staticEntry) {
      const normalized = typeof rawData === "object" && rawData !== null
        ? rawData as Record<string, unknown>
        : {};
      return {
        type: typeHint,
        confidence: 1.0,
        normalizedData: normalized,
        isNewType: false,
        inferredTypeName: staticEntry.type,
        inferredCategory: staticEntry.category as "profile" | "content" | "project" | "idea" | "report" | null | undefined,
        canonicalKeys: null,
      };
    }
  }

  // The caller named the type: without its definition nothing goes to a model.
  if (options?.exact) {
    throw new Error(`[objects:classifier] the type "${typeHint ?? ""}" is not registered`);
  }

  const runtime = await resolveConfiguredLlmRuntime();
  if (!runtime) {
    throw new Error(
      "[objects:classifier] No LLM provider configured. Configure a model provider in settings.",
    );
  }

  // Catalog is the STATIC registry only. The former ACTIVE-dynamic-types axis
  // was removed with the engine teardown (epic cinatra#1785 entry 95; #1793):
  // types exist only as explicit installed-extension definitions, so a dynamic
  // candidate could never be saved anyway — the write path fail-closes on
  // dynamic/tombstoned/unregistered ids (packages/objects/src/mcp/handlers.ts).
  //
  // GENERIC_OBJECT_TYPE_ID is excluded here (cinatra#2592): it stays
  // REGISTERED for READ back-compat (register-types.ts), but the write path
  // REFUSES a save that resolves to it (same file) — offering it to the model
  // as a candidate would steer the classifier at an outcome the write path
  // always rejects. Every other handler-refused class (dynamic/tombstoned ids)
  // can never enter this static registry in the first place (registry.ts's
  // tombstone guard). A RETIRED host type (cinatra#4366) is in the registry
  // only so its stored rows fail closed; the write path refuses it, so it is
  // left out of the catalog for the same reason as the generic type.
  const staticTypes = objectTypeRegistry
    .list()
    .filter((t) => t.type !== GENERIC_OBJECT_TYPE_ID && !objectTypeRegistry.isRetired(t.type));
  const catalog = staticTypes.map((t) => ({
    type: t.type,
    category: t.category,
    schemaSummary: summarizeZodSchema(t.schema),
  }));

  const knownTypeIds = catalog.map((c) => c.type);
  const zodOutputSchema = buildClassifierOutputSchema(knownTypeIds);

  const system = buildClassifierSystemPrompt(catalog);
  const user = JSON.stringify({ rawData, typeHint });

  const response = await runResolvedDeterministicLlmTask({
    runtime,
    system,
    user,
    outputSchema: CLASSIFIER_OUTPUT_JSON_SCHEMA,
    maxSteps: 1,
    maxOutputTokens: 4096,
    logLabel: "objects-classify",
    // cinatra#3745: a classifier is offered no tool. Its callers include run-bound
    // code with no run request frame (the unbound-output deriver classifies a
    // run's terminal output), so the empty ceiling is explicit, never inferred.
    stepToolPolicy: { kind: "declared", tools: [] },
  });

  // Parse the LLM text response and validate with the Zod schema (enum constraint).
  const raw = parseStructuredJson<Record<string, unknown>>(response.text ?? "");
  if (raw == null) {
    throw new Error("[objects:classifier] LLM returned empty or non-JSON response.");
  }

  // Remap objectTypeId → type (field was renamed in JSON Schema to avoid collision
  // with JSON Schema's "type" keyword which confuses smaller models like gpt-4o-mini).
  if ("objectTypeId" in raw && !("type" in raw)) {
    raw.type = raw.objectTypeId;
    delete raw.objectTypeId;
  }

  // normalizedData was serialized as a JSON string by the LLM (see schema comment above).
  if (typeof raw.normalizedData === "string") {
    try {
      raw.normalizedData = JSON.parse(raw.normalizedData) as Record<string, unknown>;
    } catch {
      throw new Error("[objects:classifier] LLM returned non-JSON normalizedData string.");
    }
  }

  const parsed = zodOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `[objects:classifier] LLM output failed schema validation: ${parsed.error.message}`,
    );
  }

  return parsed.data;
}
