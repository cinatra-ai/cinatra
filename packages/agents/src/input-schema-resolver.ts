import "server-only";

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Validator } from "@cfworker/json-schema";
import { resolveAgentRuntimeMountDir } from "./agent-runtime-mount";
import {
  PLATFORM_SUPPLIED_FLOW_INPUTS,
  isExemptFromUnsatisfiableInputCheck,
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore — dependency-free .mjs data module (allowJs)
} from "../../../scripts/extensions/platform-supplied-flow-inputs.mjs";

/**
 * Runtime resolver for agent_templates.inputSchema.
 *
 * Background: `cinatra agents install` can derive inputSchema from
 * cinatra/oas.json, the definition file of a published tarball.
 * Some existing `agent_templates` rows still carry
 * `input_schema: {}` empty, which makes the setup loop short-circuit
 * (`requiredFields = []`), dispatch the run with empty inputs, and
 * WayFlow rejects with `Cannot start conversation because of missing
 * inputs "url"`.
 *
 * Fix shape: when the DB row's inputSchema is empty AND the package has a
 * mounted source OAS, derive the full inputSchema from the StartNode
 * component in its `cinatra/oas.json` at runtime. Multi-vendor (cinatra#1196):
 * the on-disk path is derived SCOPE-DERIVED from the package's OWN vendor via
 * `resolveInstalledOasMountPath` below, so a first-party `@cinatra-ai/<slug>`
 * and an operator/third-party `@vendor/<slug>` agent both derive from their
 * own `<mount>/<vendor>/<slug>/cinatra/oas.json` identically (no literal
 * `cinatra-ai` segment, no `@cinatra-ai`-only regex). Cache by
 * packageName@packageVersion so each worker process pays I/O at most once
 * per stale row.
 *
 * The resolver derives the full schema (properties + required + hidden
 * flag + renderer hints), not just required[]. The setup loop downstream
 * needs all of them.
 *
 * The resolver intentionally does not repair DB rows after derivation;
 * write semantics should be reviewed in isolation before adding
 * persistence here.
 *
 * This module ALSO owns the declared-type guard for setup values
 * (`assertValuesMatchDeclaredObjectTypes`, cinatra#2484 — see its own docblock
 * at the bottom of this file). That is deliberate co-location, not a grab bag:
 * the guard asserts values against the `properties` map THIS module resolves,
 * and its callers (`execution.ts` setup loop, `review-task-actions.ts`
 * setup-resume, `trigger-schedule-propose.ts`) already import `resolveTemplateInputSchema` from here to obtain
 * that very map. A separate leaf module would be one more first-party module in
 * the reachable graph of all five LOCKED dev-perf routes for zero new
 * capability — the same route-graph no-new-rot ratchet already called out on
 * `resolveInstalledOasMountPath` below. Folding it in keeps the "shared leaf
 * both chokepoints call" property (the point of the guard: neither server
 * chokepoint imports the other) at no graph cost.
 */

export type ResolvedInputSchema = {
  type: "object";
  required: string[];
  properties: Record<string, Record<string, unknown>>;
  /** Hidden fields per the source OAS — never shown to the user; flowed via DFE. */
  hidden?: string[];
};

export function isEmptyDeclaredValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value as object).length === 0;
  return false;
}

/**
 * cinatra#3582 — IS THIS REQUIRED FIELD ALREADY ANSWERED?
 *
 * The setup loop used to read KEY PRESENCE alone, so a run created with
 * `brief: ""` had nothing pending: it never parked, never asked, and dispatched
 * with an empty brief that failed at the agent's first step. Presence is not an
 * answer — a blank value is the same silence an absent key is, read with `isEmptyDeclaredValue`.
 *
 * A field that declares a `default` IS answered, by that default: the run
 * carries it and the loop must not ask (the same ruling the approval road takes
 * in review-task-actions.ts, cinatra#3452).
 */
export function setupFieldIsAlreadyAnswered(
  fieldSchema: Record<string, unknown>,
  inputParams: Record<string, unknown>,
  fieldName: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(inputParams, fieldName)) return false;
  if (Object.prototype.hasOwnProperty.call(fieldSchema, "default")) return true;
  return !isEmptyDeclaredValue(inputParams[fieldName]);
}

/** The required inputs a run would still ask for. One rule for the start and for a schedule set in the chat. */
export function missingRequiredInputs(
  schema: ResolvedInputSchema,
  values: Record<string, unknown>,
): string[] {
  return schema.required.filter((name) => {
    const field = schema.properties[name] ?? {};
    return !field["x-hidden"] && !setupFieldIsAlreadyAnswered(field, values, name);
  });
}

class InputFailure extends Error {
  constructor(readonly names: string[], message: string, readonly path?: string) {
    super(message);
  }
}

type InputCheck = {
  values: Record<string, unknown>;
  wrong: { name: string; reason: string }[];
  missing: string[];
  cannotStart?: { names: string[]; message: string };
};

// Validator checks instances, but malformed keyword shapes can otherwise pass silently.
function checkDeclaration(schema: unknown): void {
  if (typeof schema === "boolean") return;
  if (!isPlainJsonObject(schema)) throw new Error("Invalid schema");
  if (Object.hasOwn(schema, "type")) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const allowed = ["null", "boolean", "object", "array", "number", "integer", "string"];
    if (!types.length || new Set(types).size !== types.length || !types.every(type => allowed.includes(type))) {
      throw new Error("Invalid type");
    }
  }
  for (const key of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]) {
    if (!Object.hasOwn(schema, key)) continue;
    const map = schema[key];
    if (!isPlainJsonObject(map)) throw new Error("Invalid schema map");
    Object.values(map).forEach(checkDeclaration);
  }
  for (const key of ["items", "prefixItems", "additionalProperties", "unevaluatedProperties",
    "unevaluatedItems", "contains", "propertyNames", "oneOf", "anyOf", "allOf", "not", "if", "then", "else"]) {
    const child = schema[key];
    if (Array.isArray(child)) child.forEach(checkDeclaration);
    else if (child !== undefined) checkDeclaration(child);
  }
}

function pointerKeys(pointer: string) {
  return pointer.split("/").slice(1).map(key => key.replaceAll("~1", "/").replaceAll("~0", "~"));
}

function statedErrors(properties: DeclaredProperties, values: Record<string, unknown>) {
  const reasons = new Map<string, InputCheck["wrong"][number]>();
  for (const [name, stated] of Object.entries(values)) {
    if (!Object.hasOwn(properties, name)) {
      reasons.set(name, { name, reason: `input "${name}" is not declared.` });
      continue;
    }
    const declaration = properties[name];
    let result;
    try {
      checkDeclaration(declaration);
      // Validator uses `in` for required and properties.
      const value = isPlainJsonObject(stated) ? Object.assign(Object.create(null), stated) : stated;
      result = new Validator(declaration as never, "2020-12", false).validate(value);
    } catch {
      reasons.set(name, { name, reason: `input "${name}" has an invalid declaration.` });
      continue;
    }
    if (result.valid) continue;

    const before = reasons.size;
    const generic = "does not match its declaration";
    function report(path: string, detail: string) {
      if (!reasons.has(path)) reasons.set(path, { name, reason: `input "${path}" ${detail}.` });
    }
    // A failed alternative can report contradictory requirements. Keep its summary only.
    const branches = result.errors.flatMap(({ keyword, keywordLocation }) => {
      if (keyword === "if") return ["then", "else"].map(key => keywordLocation.slice(0, -2) + key);
      return ["oneOf", "anyOf", "allOf", "not"].includes(keyword) ? [keywordLocation] : [];
    });
    for (const { instanceLocation, keyword, keywordLocation } of result.errors) {
      if (branches.some(parent => keywordLocation.startsWith(parent + "/"))) continue;
      if (["properties", "patternProperties", "additionalProperties", "unevaluatedProperties",
        "items", "prefixItems", "additionalItems", "unevaluatedItems", "propertyNames"].includes(keyword)) continue;

      let path = name;
      let value = stated;
      for (const key of pointerKeys(instanceLocation)) {
        path += Array.isArray(value) ? `[${key}]` : `.${key}`;
        value = (value as Record<string, unknown>)?.[key];
      }
      const expected = pointerKeys(keywordLocation).reduce<unknown>(
        (node, key) => (node as Record<string, unknown>)?.[key], declaration,
      );
      if (keyword === "required" && Array.isArray(expected) && isPlainJsonObject(value)) {
        for (const key of expected) {
          if (typeof key === "string" && !Object.hasOwn(value, key)) report(`${path}.${key}`, "is missing");
        }
      } else if (keyword === "type" && (typeof expected === "string" || Array.isArray(expected))) {
        const received = isPlainJsonObject(value) ? "an object" : describeJsonType(value);
        report(path, `expects ${[expected].flat().join(" or ")} but received ${received}`);
      } else {
        report(path, keyword === "enum" || keyword === "const" ? "is outside its allowed values" : generic);
      }
    }
    if (reasons.size === before) report(name, generic);
  }
  return reasons;
}

export async function checkRunInputs(
  schema: ResolvedInputSchema,
  supplied: Record<string, unknown>,
  template: { packageName?: string | null; packageVersion?: string | null },
  source: "stated" | "worker",
): Promise<InputCheck> {
  const result: InputCheck = { values: supplied, wrong: [], missing: [] };
  let values = supplied;
  let errors;
  if (source === "stated") {
    result.missing = missingRequiredInputs(schema, supplied);
    values = Object.fromEntries(Object.entries(supplied).filter(([name]) => !result.missing.includes(name)));
    errors = statedErrors(schema.properties, values);
  }
  try {
    assertValuesMatchDeclaredObjectTypes(schema.properties, values, "Run cannot start");
    await assertUnsatisfiableHiddenInputs({
      properties: schema.properties, alreadySupplied: supplied,
      packageName: template.packageName ?? "<unknown agent>",
      packageVersion: template.packageVersion,
    });
  } catch (error) {
    if (!(error instanceof InputFailure)) throw error;
    result.cannotStart = { names: error.names, message: error.message };
    if (source === "worker") return result;
    if (error.path !== undefined) errors?.delete(error.path);
  }
  if (errors) result.wrong = [...errors.values()];
  else result.missing = missingRequiredInputs(schema, values);
  return result;
}

export function changedInputsMessage(schema: ResolvedInputSchema, check: InputCheck): string | null {
  const names = new Set([...check.wrong.map(item => item.name), ...check.missing,
    ...(check.cannotStart?.names ?? [])]);
  if (!names.size) return null;
  const labels = Array.from(names, name => {
    const title = schema.properties[name]?.title;
    return typeof title === "string" && title.trim() ? title.trim() : name;
  });
  return `This agent's inputs have changed. Ask again and state: ${labels.join(", ")}.`;
}

type CacheKey = string; // `${packageName}@${packageVersion}`
const cache = new Map<CacheKey, ResolvedInputSchema>();

// Scope-derived multi-vendor mount path (cinatra#1196). Split `@vendor/slug`
// on its single `/` and validate BOTH parts as single filesystem-safe segments
// (rejects `.`/`..`/separators/backslash) BEFORE the join, so a traversal
// payload can never escape the mount; a malformed/unscoped name resolves to
// `null`. Kept INLINE rather than the registries-backed shared
// `resolveInstalledOasPathForRead`: this module is transitively reachable from
// run-start routes (the setup loop), and importing the `@cinatra-ai/registries`
// barrel here would inflate the route-graph first-party module count (the
// no-new-rot dev-perf ratchet). The security trust root (the context routes,
// slice 1) uses the full shared resolver; this is a best-effort derivation
// over an already-install-validated package name.
function resolveInstalledOasMountPath(packageName: string): string | null {
  const m = /^@([^/]+)\/([^/]+)$/.exec(packageName);
  if (!m) return null;
  const vendor = m[1];
  const slug = m[2];
  if (!isSafeMountSegment(vendor) || !isSafeMountSegment(slug)) return null;
  const oasPath = join(
    resolveAgentRuntimeMountDir(),
    vendor,
    slug,
    "cinatra",
    "oas.json",
  );
  return existsSync(oasPath) ? oasPath : null;
}

function isSafeMountSegment(s: string): boolean {
  return (
    s !== "." &&
    s !== ".." &&
    /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s)
  );
}

async function readInstalledOasAsync(
  packageName: string,
): Promise<Record<string, unknown> | null> {
  const oasPath = resolveInstalledOasMountPath(packageName);
  if (!oasPath) return null;
  try {
    const raw = (await readFile(oasPath, "utf8")) as string;
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function deriveFullSchemaFromOas(
  oas: Record<string, unknown>,
): ResolvedInputSchema | null {
  if (oas.component_type !== "Flow") return null;
  const startRef =
    (oas.start_node as { $component_ref?: string } | undefined)?.$component_ref;
  const refs = oas.$referenced_components as Record<string, unknown> | undefined;
  if (!startRef || !refs) return null;
  const startNode = refs[startRef] as Record<string, unknown> | undefined;
  if (!startNode || startNode.component_type !== "StartNode") return null;

  const inputs = Array.isArray(startNode.inputs)
    ? (startNode.inputs as Array<Record<string, unknown>>)
    : [];
  const meta = (startNode.metadata as { cinatra?: Record<string, unknown> } | undefined)?.cinatra;
  const required = Array.isArray(meta?.required)
    ? (meta!.required as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  const hidden = Array.isArray(meta?.hidden)
    ? (meta!.hidden as unknown[]).filter((s): s is string => typeof s === "string")
    : [];
  // THE HUMAN LABEL A FIELD IS MAPPED TO (cinatra#3047 fix leg 8, convergence).
  //
  // `oas-compiler.ts` reads `metadata.cinatra.inputTitles` and writes the
  // mapped label into the compiled property's `title`; this resolver wrote no
  // `title` at all, so an agent whose stored `input_schema` is empty — the very
  // case this resolver exists for — lost every display name it declared and
  // fell back to the generic step label. The two pipelines must agree, which is
  // the rule this module already states for the `x-` presentation hints below:
  // a label that survived only one path would name a step on a freshly
  // compiled template and not on a derived one.
  const inputTitles =
    meta?.inputTitles && typeof meta.inputTitles === "object" && !Array.isArray(meta.inputTitles)
      ? (meta.inputTitles as Record<string, unknown>)
      : {};

  const properties: Record<string, Record<string, unknown>> = {};
  for (const input of inputs) {
    if (typeof input.title !== "string") continue;
    const prop: Record<string, unknown> = {
      type: typeof input.type === "string" ? input.type : "string",
    };
    for (const key of ["enum", "const"]) {
      if (Object.hasOwn(input, key)) prop[key] = input[key];
      else if (isPlainJsonObject(input.json_schema) && Object.hasOwn(input.json_schema, key)) {
        prop[key] = input.json_schema[key];
      }
    }
    // `input.title` is the field IDENTIFIER (it is this loop's property key
    // below); the display label is what `inputTitles` maps it to. Only a mapped
    // label is written, so a field with no mapping carries no title rather than
    // its own key restated — the same thing the compiler writes, read the same
    // way by `run-input-steps.ts`.
    // Stored TRIMMED, which is the form it is compared and drawn in
    // (codex convergence, fix leg 8): a mapped label validated after a trim and
    // then stored untrimmed reads back as a different string than the one that
    // was checked.
    const mappedTitle = inputTitles[input.title];
    if (typeof mappedTitle === "string" && mappedTitle.trim().length > 0) {
      prop.title = mappedTitle.trim();
    }
    if (typeof input.format === "string") prop.format = input.format;
    if (typeof input.description === "string") prop.description = input.description;
    if ("default" in input) prop.default = input.default;
    // `items` may live at the top level OR nested under `json_schema.items`
    // (agentspec 26.1.0 convention). Without this fallback, the resolved
    // input schema for an array-typed input is `{type: "array"}` with no
    // `items` — OpenAI structured-output then rejects it as
    // `400 array schema missing items` and the chat extractor falls back
    // to empty `{}` inputs. See `oas-compiler.ts` line ~1490 for the matching
    // fix on the persisted compiled inputSchema path.
    const inputAny = input as Record<string, unknown>;
    const inputJsonSchema = inputAny.json_schema as
      | { items?: unknown; properties?: unknown; required?: unknown; minLength?: unknown }
      | undefined;
    const inputItems = inputAny.items ?? inputJsonSchema?.items;
    if (inputItems !== undefined) prop.items = inputItems;
    // Object sub-shape (cinatra#2484). Mirrors the `items` lift above: an
    // OBJECT-typed input declares `{title, summary, outline}` under
    // `json_schema.properties` (+ `json_schema.required`). Without the lift the
    // resolved schema is a bare `{type:"object"}` and the Setup form renders one
    // free-text box for it — which accepts a bare string and sends a
    // type-violating `input_params` downstream.
    const inputProperties = inputAny.properties ?? inputJsonSchema?.properties;
    const inputRequired = inputAny.required ?? inputJsonSchema?.required;
    // `!Array.isArray` matters: `typeof [] === "object"`, and lifting an array
    // as `properties` would produce a schema whose sub-fields are index keys.
    if (
      prop.type === "object" &&
      inputProperties &&
      typeof inputProperties === "object" &&
      !Array.isArray(inputProperties)
    ) {
      prop.properties = inputProperties;
      if (Array.isArray(inputRequired)) prop.required = inputRequired;
    }
    // PRESENTATION HINTS (`x-…`) authored on the input's own `json_schema` ride
    // through verbatim, exactly as `oas-compiler.ts` step 7 does for the
    // persisted compiled inputSchema. The two pipelines must agree: a row with
    // an empty DB inputSchema resolves through HERE, and a hint that survived
    // only one of the paths would render one form on a freshly compiled
    // template and a different one on a derived template.
    if (inputJsonSchema && typeof inputJsonSchema === "object" && !Array.isArray(inputJsonSchema)) {
      for (const [hintKey, hintValue] of Object.entries(
        inputJsonSchema as Record<string, unknown>,
      )) {
        if (hintKey.startsWith("x-")) prop[hintKey] = hintValue;
      }
    }
    // cinatra#3582 — the DERIVED road carries the declared minimum too. The two
    // pipelines must agree: a constraint that survived only one of them would
    // be honoured on a freshly compiled template and dropped on a derived one.
    const declaredMinLength = inputAny.minLength ?? inputJsonSchema?.minLength;
    if (
      typeof declaredMinLength === "number" &&
      Number.isInteger(declaredMinLength) &&
      declaredMinLength > 0
    ) {
      prop.minLength = declaredMinLength;
    }
    properties[input.title] = prop;
  }

  return {
    type: "object",
    required,
    properties,
    ...(hidden.length > 0 ? { hidden } : {}),
  };
}

function inputSchemaIsEmpty(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return true;
  const s = schema as { required?: unknown; properties?: unknown };
  const requiredCount = Array.isArray(s.required) ? s.required.length : 0;
  const propertyCount =
    s.properties && typeof s.properties === "object"
      ? Object.keys(s.properties).length
      : 0;
  return requiredCount === 0 && propertyCount === 0;
}

/**
 * Resolve the effective inputSchema for a template.
 *
 * Always returns a usable schema (never null). When the DB row carries
 * a non-empty inputSchema, it's returned verbatim. When empty AND the
 * package has a mounted source OAS (any vendor — resolved scope-derived via
 * the shared multi-vendor resolver), derives from the on-disk OAS StartNode.
 * Memoized per `${packageName}@${packageVersion}`.
 *
 * Callers: `execution.ts` setup-loop, `instance-screens.tsx` initial-
 * inputs form, `review-task-actions.ts` validation.
 */
export async function resolveTemplateInputSchema(
  template: {
    packageName?: string | null;
    packageVersion?: string | null;
    inputSchema?: unknown;
  },
): Promise<ResolvedInputSchema> {
  // Use DB schema when present and non-empty.
  if (!inputSchemaIsEmpty(template.inputSchema)) {
    const dbSchema = template.inputSchema as ResolvedInputSchema;
    return {
      type: "object",
      required: Array.isArray(dbSchema.required) ? dbSchema.required : [],
      properties:
        dbSchema.properties && typeof dbSchema.properties === "object"
          ? (dbSchema.properties as Record<string, Record<string, unknown>>)
          : {},
      ...(Array.isArray(dbSchema.hidden) ? { hidden: dbSchema.hidden } : {}),
    };
  }

  if (typeof template.packageName !== "string") {
    // No package identity — empty schema stays empty.
    return { type: "object", required: [], properties: {} };
  }

  const cacheKey = `${template.packageName}@${template.packageVersion ?? "unknown"}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const oas = await readInstalledOasAsync(template.packageName);
  if (!oas) {
    return { type: "object", required: [], properties: {} };
  }
  const derived = deriveFullSchemaFromOas(oas);
  if (!derived) {
    return { type: "object", required: [], properties: {} };
  }
  cache.set(cacheKey, derived);
  // eslint-disable-next-line no-console
  console.info(
    `[input-schema-resolver] derived inputSchema from disk OAS for ${template.packageName}@${template.packageVersion} (cache=${cache.size})`,
  );
  return derived;
}

/** Test-only: reset cache between tests. */
export function __resetInputSchemaResolverCache(): void {
  cache.clear();
}

/** Test-only export of the synchronous derivation helper. */
export const __testOnly = {
  deriveFullSchemaFromOas,
  inputSchemaIsEmpty,
};

// ---------------------------------------------------------------------------
// Declared-type guard for setup inputs (cinatra#2484).
//
// The defect: an agent StartNode input declared `type: "object"` was satisfiable
// by a bare string. The Setup form rendered it as one free-text field, the run
// started with `inputParams.idea = "<a sentence>"`, and the step downstream got
// a string where its contract required an object — failing far from the cause
// (`titleFrom output "title" did not resolve to a non-empty string`).
//
// The renderer now makes that unsubmittable, but the renderer is only ONE entry
// point. `inputParams` is also populated at run CREATION (the `agent_run` MCP
// tool, chat extraction, the API) — and the setup loop's pending-field filter
// tests key PRESENCE only, so a pre-supplied `{"idea": "bare text"}` skips the
// gate entirely and dispatches. These are the shared assertion both server
// chokepoints call, so the invariant does not depend on which door the value
// came through:
//
//   - `execution.ts` setup loop — before dispatch, over the whole inputParams.
//   - `review-task-actions.ts` setup-resume — before the inputParams merge.
//
// PURITY CONTRACT: the guard itself is pure — no React, no `"use client"`, no
// DB, no host `@/` imports — so a shared leaf is what keeps those two callers
// from importing each other. It rides this module (which is `server-only` and
// already imported by BOTH callers for the schema it validates against) rather
// than a file of its own, per the route-graph note in the module docblock.
// Mirrors the constraints documented in `hitl-gate-submit.ts` and
// `agent-builder-ids.ts`.
// ---------------------------------------------------------------------------

/** Human-readable JSON type, for the rejection message. */
export function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "string") return "a string";
  if (typeof value === "object") {
    const name = (value as object).constructor?.name;
    // Name the class so a rejected `Date` does not read as "an object".
    return name && name !== "Object" ? `a ${name}` : "an object";
  }
  return `a ${typeof value}`;
}

/**
 * A JSON OBJECT — not merely `typeof x === "object"` (codex round 1).
 *
 * `typeof`+`!Array.isArray` admits CLASS INSTANCES, and a class instance is not
 * interchangeable with a JSON object at the boundary this guard protects. A
 * `Date` is the concrete bypass: server-action deserialization revives real
 * `Date` instances, so `{idea: <Date>}` would clear a `typeof` check and then
 * `JSON.stringify` it to `"2026-08-07T…"` — landing a STRING in an
 * object-typed input, which is exactly the defect this guard exists to stop.
 * `Map`/`Set` are the same class of problem one step quieter: they stringify to
 * `{}`, silently emptying the input.
 *
 * Accepts only a plain object literal or a null-prototype object (what
 * `JSON.parse` and the DB's `jsonb` round-trip actually produce).
 */
function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

export type DeclaredProperties = Record<string, Record<string, unknown>>;

/**
 * Throw when a value violates its input's DECLARED `object` type.
 *
 * Deliberately narrow in TYPE: only `object`-typed inputs are checked, because
 * that is the class that silently degraded. A string input receiving a number
 * is left alone, so no existing agent's setup changes behaviour beyond the
 * defect being fixed. Undeclared keys are also left alone — the grouped
 * setup-resume path's own allowlist owns that check.
 *
 * Deliberately DEEP in shape: recursion follows declared sub-`properties`, so
 * `{details: {metadata: "bare text"}}` is caught when both are declared
 * objects. A one-level check would only move the hole down a level.
 *
 * `undefined` is ABSENCE, not a violation: a grouped form leaves an untouched
 * optional object field `undefined` and `JSON.stringify` drops the key on the
 * way to the merge. Requiredness is the setup loop's own concern — it re-emits
 * the gate for a still-missing required field — so rejecting absence here would
 * break every blank optional object input.
 *
 * @param errorPrefix prepended to the thrown message so each call site reads in
 *   its own terms ("Setup approval rejected" vs "Run cannot start").
 */
export function assertValuesMatchDeclaredObjectTypes(
  properties: DeclaredProperties,
  values: Record<string, unknown>,
  errorPrefix: string,
  path: string[] = [],
): void {
  for (const [key, value] of Object.entries(values)) {
    const declared = properties[key] as
      | { type?: string; properties?: DeclaredProperties }
      | undefined;
    if (declared?.type !== "object") continue;
    if (value === undefined) continue;
    const label = [...path, key].join(".");
    if (!isPlainJsonObject(value)) {
      throw new InputFailure([path[0] ?? key],
        `${errorPrefix}: input "${label}" is declared type "object" but received ` +
          `${describeJsonType(value)}. Submit a JSON object for this input.`, label,
      );
    }
    if (declared.properties && typeof declared.properties === "object") {
      assertValuesMatchDeclaredObjectTypes(
        declared.properties,
        value as Record<string, unknown>,
        errorPrefix,
        [...path, key],
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Pre-dispatch satisfiability guard (cinatra#3003).
//
// The RUNTIME refuses to start a conversation when a declared flow input has no
// `default` and is absent from the start message ("Cannot start conversation
// because of missing inputs ..."). The APP only ever collects the fields named
// in `metadata.cinatra.required`. A HIDDEN input in neither — no `default`, not
// app-required — is therefore unsatisfiable unless the platform writes it
// unprompted, and a run of such an agent arms, fires, and dies at the runtime
// naming an input nobody was shown.
//
// OAS-RUNTIME-014 refuses that shape at install/registration. This is the same
// rule at the OTHER chokepoint, for a package that was already installed before
// the invariant existed: it fails the run BEFORE dispatch with a message that
// names the agent and the input, instead of a runtime refusal on a failed child
// run minutes after a tick.
// ---------------------------------------------------------------------------

/** A hidden input the run can never carry, with the agent it belongs to. */
export type UnsatisfiableHiddenInput = { agent: string; input: string };

/**
 * List the hidden inputs this run can never carry. Pure + exported so both the
 * dispatch chokepoint and its tests read the same rule.
 *
 * `alreadySupplied` is the run's stored `inputParams`: a caller that CAN see a
 * hidden input (the `agent_run` MCP tool, chat extraction, the API) may
 * pre-supply it, and a pre-supplied value satisfies the runtime. That — NOT
 * membership of `required` — is the only door a hidden input has here: the
 * setup loop's `pendingFields` filter drops every `x-hidden` field BEFORE it
 * checks presence, so a hidden input is never collected by the form even when
 * the schema marks it required.
 */
export function findUnsatisfiableHiddenInputs(input: {
  properties: Record<string, Record<string, unknown>>;
  alreadySupplied: Record<string, unknown>;
  packageName: string;
  packageVersion?: string | null;
}): UnsatisfiableHiddenInput[] {
  const agent = input.packageVersion
    ? `${input.packageName}@${input.packageVersion}`
    : input.packageName;
  const out: UnsatisfiableHiddenInput[] = [];
  for (const [name, schema] of Object.entries(input.properties ?? {})) {
    if (!schema || typeof schema !== "object") continue;
    if ((schema as { "x-hidden"?: boolean })["x-hidden"] !== true) continue;
    if ("default" in schema) continue;
    if (Object.prototype.hasOwnProperty.call(input.alreadySupplied ?? {}, name)) continue;
    if ((PLATFORM_SUPPLIED_FLOW_INPUTS as readonly string[]).includes(name)) continue;
    if (isExemptFromUnsatisfiableInputCheck(input.packageName, name)) continue;
    out.push({ agent, input: name });
  }
  return out;
}

/**
 * Throw when the run declares a hidden input nothing can supply. The thrown
 * message is what lands on the failed run row, so it names the agent
 * (`vendor/package@version`) and every offending input.
 *
 * CONFIRM-BEFORE-REFUSE. `resolveTemplateInputSchema` hands back a non-empty
 * STORED schema verbatim, and schemas compiled before `default` was carried
 * through (`oas-compiler.ts` step 7) simply do not have the key — so a stored
 * schema alone cannot distinguish "the package declares no default" from "the
 * compiler of the day dropped it". Re-reading the package's own mounted
 * `cinatra/oas.json` settles it.
 *
 * The confirmation reads the FLOW's own `inputs`, because that is the
 * descriptor pyagentspec starts the conversation from — the StartNode copy the
 * compiler reads can drift from it. And it corroborates only the RUNTIME-
 * EFFECTIVE fact ("does the Flow declare this input without a default?"), not
 * hiddenness, which the stored schema already established: re-proving hiddenness
 * against possibly-drifted OAS metadata would clear a suspicion that is real.
 *
 * The mounted declaration is read once per guard call: a stale stored schema
 * cannot reveal new visible inputs. A package whose OAS cannot be read is
 * given the benefit of the doubt: this guard
 * exists to turn a late runtime refusal into an early named one, never to invent
 * a new way for a working run to die.
 */
export async function assertUnsatisfiableHiddenInputs(input: {
  properties: Record<string, Record<string, unknown>>;
  alreadySupplied: Record<string, unknown>;
  packageName: string;
  packageVersion?: string | null;
  /**
   * Reads the package's mounted `cinatra/oas.json`. Defaults to the real
   * runtime-mount reader; injected by tests, which have no mount tree, so the
   * confirm step is exercised rather than short-circuited.
   */
  readOas?: (packageName: string) => Promise<Record<string, unknown> | null>;
}): Promise<void> {
  // One mounted snapshot confirms actual declarations, including inputs absent
  // from a stale stored schema. Keep the public caught-predispatch API unchanged.
  const read = input.readOas ?? readInstalledOasAsync;
  const oas = await read(input.packageName);
  const suspected = findUnsatisfiableHiddenInputs(input);
  if (suspected.length === 0) {
    assertUnsatisfiableVisibleInputs(input, oas);
    return;
  }
  const flowInputs = Array.isArray((oas as { inputs?: unknown } | null)?.inputs)
    ? ((oas as { inputs: unknown[] }).inputs.filter(
        (i): i is Record<string, unknown> =>
          !!i && typeof i === "object" && !Array.isArray(i),
      ))
    : null;
  if (!flowInputs) return;
  // CONFIRM, never re-open: only the inputs the stored schema already suspected
  // are considered, and only the runtime-effective fact is corroborated.
  const bad = suspected.filter(({ input: name }) => {
    const declared = flowInputs.find((i) => i.title === name);
    if (!declared) return false; // the Flow does not declare it — cannot confirm
    return !("default" in declared);
  });
  if (bad.length === 0) {
    assertUnsatisfiableVisibleInputs(input, oas);
    return;
  }
  const names = bad.map((b) => `"${b.input}"`).join(", ");
  throw new InputFailure(bad.map(b => b.input),
    `Run cannot start: ${bad[0].agent} declares hidden input(s) ${names} with ` +
      `no default on the Flow descriptor, not supplied on this run, and ` +
      `written by no product path. The agent runtime would refuse this run ` +
      `with \`Cannot start conversation because of missing inputs\` before ` +
      `any model call. Fix the package — give the Flow input a default ` +
      `(mirroring it onto the StartNode descriptor, whose inputs and outputs ` +
      `pyagentspec requires to stay equal) or drop the input — and reinstall ` +
      `it. Naming it in metadata.cinatra.required does NOT work: the setup ` +
      `loop drops every hidden field whether or not it is required.`,
  );
}


/**
 * cinatra#3759: already-installed visible inputs are checked against the mounted
 * root Flow, without the install-only legacy ceiling. Requiredness comes from
 * the package's actual StartNode declaration, not an inferred host requirement.
 */
function assertUnsatisfiableVisibleInputs(input: {
  properties: Record<string, Record<string, unknown>>;
  alreadySupplied: Record<string, unknown>;
  packageName: string;
  packageVersion?: string | null;
}, oas: Record<string, unknown> | null): void {
  if (!oas || oas.component_type !== "Flow" || !Array.isArray(oas.inputs)) return;
  let schema: ResolvedInputSchema | null;
  try {
    schema = deriveFullSchemaFromOas(oas);
  } catch {
    // Malformed readable descriptors cannot confirm a new visible refusal.
    // Deliberate missing-input errors below stay outside this narrow catch.
    return;
  }
  if (!schema) return; // Preserve the existing unreadable/unconfirmable mount road.
  const bad: string[] = [];
  for (const declared of oas.inputs as unknown[]) {
    if (!declared || typeof declared !== "object" || Array.isArray(declared)) continue;
    const field = declared as Record<string, unknown>;
    const name = field.title;
    if (typeof name !== "string") continue;
    if (schema.required.includes(name) || schema.hidden?.includes(name)) continue;
    if ((PLATFORM_SUPPLIED_FLOW_INPUTS as readonly string[]).includes(name)) continue;
    if (Object.prototype.hasOwnProperty.call(input.alreadySupplied ?? {}, name)) continue;
    // Actual Flow defaults are authoritative even when stored properties,
    // hiddenness, or the StartNode copy drift. Presence admits null/empty/false.
    if (Object.prototype.hasOwnProperty.call(field, "default")) continue;
    bad.push(name);
  }
  if (bad.length === 0) return;
  const agent = input.packageVersion ? `${input.packageName}@${input.packageVersion}` : input.packageName;
  throw new InputFailure(bad, `Run cannot start: ${agent} declares visible input(s) ${bad.map(name => `"${name}"`).join(", ")} with no default, not marked required, and not supplied on this run. Declare these inputs required or give the Flow and StartNode an explicit default and reinstall the package. The application cannot choose a value for them.`);
}
