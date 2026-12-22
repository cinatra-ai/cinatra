// Agent UI binding kinds + shared fail-closed validation (cinatra#151 Stage 5).
//
// The SINGLE definition of the neutral renderer KIND vocabulary and
// the validator for the `cinatra.fieldRenderers` / `cinatra.roles` /
// `cinatra.newAgentReview` manifest metadata. Consumed by:
//   - scripts/extensions/generate-extension-manifest.mjs (build-time: validates
//     every on-disk manifest FAIL-CLOSED before emitting
//     src/lib/generated/agent-bindings.ts — an invalid declaration fails
//     generation and therefore the byte-pinned `--check` CI step; nothing
//     invalid can become exempt generated data);
//   - packages/agents/src/field-renderer-bindings.server.ts (runtime: the
//     installed-package collector applies the SAME validator SKIP-WARN — a
//     hostile/typo'd runtime manifest can never break the host, it is just
//     not registered).
//
// KIND names are deliberately host-neutral (no extension package names): the
// host's component table in packages/agents/src/register-default-renderers.ts
// keys on these names, and a repo test pins set-equality between that table
// and KNOWN_FIELD_RENDERER_KINDS so the two cannot drift.
//
// Dependency-free on purpose (imported by build scripts, TS host code via
// `allowJs`, and tests).

export const KNOWN_FIELD_RENDERER_KINDS = Object.freeze([
  "blog-idea-selection",
  "campaign-recipients-review",
  "context-selector",
  "cta",
  "email-drafts-review",
  "final-list-review",
  "follow-up-cadence",
  "gmail-sender",
  "list-picker",
  "scrape-schema-review",
  "send-confirmation",
  "test-delivery-input",
  "wayflow-setup-form",
]);

// Mirrors RENDERER_NAMESPACE_RE in packages/agents/src/field-renderer-registry.ts
// (pinned by a set-equality test there).
export const BINDING_ID_RE = /^@[\w-]+\/[\w-]+:[\w-]+$/;

// Role names: kebab-case, host-neutral (a role is NOT a package name).
export const ROLE_NAME_RE = /^[a-z][a-z0-9-]*$/;

// The kind whose renderer is core's own context step screen (cinatra#5988). The
// run draws it only for a pause it reads as a context ask
// (`asOrdinaryQuestion`, packages/agents/src/field-renderer-bindings.server.ts).
export const CONTEXT_ASK_FIELD_RENDERER_KIND = "context-selector";

// A field-renderer COMPONENT entry (cinatra#1625, epic #1620 S8 — M3): the
// optional `cinatra.fieldRenderers[].component` declaration by which a claiming
// extension ships the migrated React renderer for its binding id (own keyspace,
// separate from the neutral KIND table). `entry` is a package-RELATIVE subpath
// (no leading slash, no `..` traversal, no bare package specifier) the generator
// resolves to a real file + an importable subpath (package.json exports OR a
// tsconfig path alias). This SHARED validator is fs-free (it also runs in the
// runtime collector), so it shape-checks only; the file/exports resolution is a
// generator-side check (generate-extension-manifest.mjs), mirroring the
// cinatra.artifact.ui renderer-entry resolution.
export const COMPONENT_ENTRY_RE = /^(\.\/)?[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

// The semantic-floor artifact role ("artifact-default-floor") and its dedicated
// pure-data constant were retired with @cinatra-ai/default-artifact (epic
// cinatra#1785 wave A5): there is no longer a structural fallback artifact type,
// so the generator requires no role claimant and emits no floor constant.

// `params` is public renderer metadata (it crosses a "use server" boundary to
// the client and is registered into the client-side renderer registry). It
// must be a small plain-JSON object and MUST NOT carry secrets.
export const MAX_PARAMS_JSON_BYTES = 2048;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Validate one `cinatra.fieldRenderers` array. Returns
 * `{ entries: [...normalized], errors: [...strings] }`, plus
 * `warnings: [...strings]` when `keepUnknownKind` is passed.
 * Callers decide the failure posture (generator: any error -> throw; runtime
 * collector: any error -> skip entry + warn).
 *
 * `keepUnknownKind` (the runtime collector only, cinatra#5849): an entry of an
 * already installed package whose kind is not in the vocabulary is KEPT, with a
 * warning instead of an error, so its step is drawn by the plain schema form
 * (registerFieldRendererBindings) rather than left with no renderer. The
 * generator does not pass it: a package built into core with an unknown kind
 * still fails generation.
 */
export function validateFieldRendererDeclarations(packageName, raw, { keepUnknownKind = false } = {}) {
  const errors = [];
  const warnings = [];
  const entries = [];
  // The result carries `warnings` only for a caller that asked to keep.
  const result = () => (keepUnknownKind ? { entries, errors, warnings } : { entries, errors });
  if (raw === undefined || raw === null) return result();
  if (!Array.isArray(raw)) {
    errors.push(`${packageName}: cinatra.fieldRenderers must be an array`);
    return result();
  }
  raw.forEach((e, i) => {
    const where = `${packageName} cinatra.fieldRenderers[${i}]`;
    if (!isPlainObject(e)) {
      errors.push(`${where}: entry must be an object`);
      return;
    }
    const { id, kind, priority, midRunHitl, a2uiTranslator, params, component, ...rest } = e;
    const unknownKeys = Object.keys(rest);
    if (unknownKeys.length > 0) {
      errors.push(`${where}: unknown key(s) ${unknownKeys.join(", ")}`);
      return;
    }
    if (typeof id !== "string" || !BINDING_ID_RE.test(id)) {
      errors.push(`${where}: id must match @scope/package:local-id (got ${JSON.stringify(id)})`);
      return;
    }
    // Set only for a kept unknown kind; its warning is written once the entry
    // has passed every other check (an entry refused later says only that).
    let unknownKindMessage;
    if (typeof kind !== "string" || !KNOWN_FIELD_RENDERER_KINDS.includes(kind)) {
      const message = `${where}: unknown kind ${JSON.stringify(kind)} (known: ${KNOWN_FIELD_RENDERER_KINDS.join(", ")})`;
      if (!keepUnknownKind || typeof kind !== "string" || kind === "") {
        errors.push(message);
        return;
      }
      unknownKindMessage = message;
    }
    if (!Number.isInteger(priority) || priority < 1 || priority > 100) {
      errors.push(`${where}: priority must be an integer 1..100 (got ${JSON.stringify(priority)})`);
      return;
    }
    if (midRunHitl !== undefined && typeof midRunHitl !== "boolean") {
      errors.push(`${where}: midRunHitl must be a boolean when present`);
      return;
    }
    // A name only: core holds no translator of its own (cinatra#5849), so a name
    // draws nothing, and the step is drawn by its kind as without it.
    if (a2uiTranslator !== undefined && (typeof a2uiTranslator !== "string" || a2uiTranslator === "")) {
      errors.push(`${where}: a2uiTranslator must be a non-empty string when present`);
      return;
    }
    if (params !== undefined) {
      if (!isPlainObject(params)) {
        errors.push(`${where}: params must be a plain object when present`);
        return;
      }
      let serialized;
      try {
        serialized = JSON.stringify(params);
      } catch {
        errors.push(`${where}: params must be JSON-serializable`);
        return;
      }
      if (serialized === undefined || serialized.length > MAX_PARAMS_JSON_BYTES) {
        errors.push(`${where}: params must serialize to <= ${MAX_PARAMS_JSON_BYTES} bytes of JSON`);
        return;
      }
      if (JSON.stringify(JSON.parse(serialized)) !== serialized) {
        errors.push(`${where}: params must round-trip as plain JSON`);
        return;
      }
    }
    // Optional migrated-component declaration (cinatra#1625, epic #1620 S8):
    // { entry: <package-relative subpath>, propsApiVersion?: <int >= 1> }. The
    // component the claiming extension ships for THIS binding id. Shape-only
    // here (fs-free shared validator); the generator resolves the subpath.
    let normalizedComponent;
    if (component !== undefined) {
      if (!isPlainObject(component)) {
        errors.push(`${where}: component must be a plain object when present`);
        return;
      }
      const { entry, propsApiVersion, ...componentRest } = component;
      const componentUnknown = Object.keys(componentRest);
      if (componentUnknown.length > 0) {
        errors.push(`${where}: component has unknown key(s) ${componentUnknown.join(", ")}`);
        return;
      }
      if (
        typeof entry !== "string" ||
        !COMPONENT_ENTRY_RE.test(entry) ||
        entry.includes("..")
      ) {
        errors.push(
          `${where}: component.entry must be a package-relative subpath (no leading slash, no "..") (got ${JSON.stringify(entry)})`,
        );
        return;
      }
      if (
        propsApiVersion !== undefined &&
        (!Number.isInteger(propsApiVersion) || propsApiVersion < 1)
      ) {
        errors.push(
          `${where}: component.propsApiVersion must be a positive integer when present (got ${JSON.stringify(propsApiVersion)})`,
        );
        return;
      }
      normalizedComponent = {
        entry,
        ...(propsApiVersion !== undefined ? { propsApiVersion } : {}),
      };
    }
    if (unknownKindMessage !== undefined) warnings.push(`${unknownKindMessage}; kept, drawn by the plain schema form`);
    entries.push({
      id,
      kind,
      priority,
      ...(midRunHitl === true ? { midRunHitl: true } : {}),
      ...(a2uiTranslator !== undefined ? { a2uiTranslator } : {}),
      ...(params !== undefined ? { params: JSON.parse(JSON.stringify(params)) } : {}),
      ...(normalizedComponent !== undefined ? { component: normalizedComponent } : {}),
      declaredBy: packageName,
    });
  });
  return result();
}

/**
 * The canonical comparable form for duplicate-divergence checks (the
 * deep-equal contract: kind, priority, midRunHitl, a2uiTranslator, params,
 * component). ONE definition — the generator's merge and the runtime collector's
 * generated-vs-runtime divergence warning both consume it. `component`
 * (cinatra#1625 S8) is INCLUDED so a duplicate id that disagrees on the migrated
 * component (a different entry/ABI, or one declaring it and the other not) is a
 * fail-closed conflict at generation instead of a silent first-wins dedupe that
 * could bake the wrong claimant (or none) into the component map. The generated
 * bindings file never carries `component` (separate keyspace), so a runtime
 * package re-declaring a bundled id without one is the only case that turns this
 * into a (benign) divergence warning — and a runtime package cannot own a
 * bundled package's namespaced id, so that case does not occur in practice.
 */
export function comparableFieldRendererBinding(e) {
  return JSON.stringify({
    kind: e.kind,
    priority: e.priority,
    midRunHitl: e.midRunHitl === true,
    a2uiTranslator: e.a2uiTranslator ?? null,
    params: e.params ?? null,
    component: e.component ?? null,
  });
}

/**
 * Merge per-package validated entries with the cross-declaration rules:
 *   - duplicate id with DEEP-EQUAL (kind, priority, midRunHitl,
 *     a2uiTranslator, params) -> dedupe (first declarer recorded);
 *   - duplicate id with ANY divergence -> error naming both declarers.
 * Input: array of entries (each carrying `declaredBy`). Output:
 * `{ merged: [...], errors: [...] }` with `merged` sorted by id for
 * deterministic emission.
 */
export function mergeFieldRendererBindings(allEntries) {
  const errors = [];
  const byId = new Map();
  const comparable = comparableFieldRendererBinding;
  for (const e of allEntries) {
    const prev = byId.get(e.id);
    if (!prev) {
      byId.set(e.id, e);
      continue;
    }
    if (comparable(prev) !== comparable(e)) {
      errors.push(
        `conflicting fieldRenderers declarations for ${e.id}: ` +
          `${prev.declaredBy} vs ${e.declaredBy} disagree on kind/priority/flags/params`,
      );
    }
    // deep-equal duplicate -> keep first declarer
  }
  const merged = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  return { merged, errors };
}

/**
 * Validate + merge `cinatra.roles` declarations.
 * Input: array of { packageName, roles } (raw). Output:
 * `{ roles: { role -> packageName } (sorted keys), errors }`.
 * A role claimed by two packages is an ERROR (global uniqueness — the
 * fail-loud role resolution depends on a single authority per role).
 */
export function mergeRoleDeclarations(declarations) {
  const errors = [];
  const claims = new Map();
  for (const { packageName, roles } of declarations) {
    if (roles === undefined || roles === null) continue;
    if (!Array.isArray(roles)) {
      errors.push(`${packageName}: cinatra.roles must be an array`);
      continue;
    }
    for (const role of roles) {
      if (typeof role !== "string" || !ROLE_NAME_RE.test(role)) {
        errors.push(`${packageName}: invalid role name ${JSON.stringify(role)}`);
        continue;
      }
      const prev = claims.get(role);
      if (prev && prev !== packageName) {
        errors.push(`role "${role}" claimed by BOTH ${prev} and ${packageName} (roles must have exactly one claimant)`);
        continue;
      }
      claims.set(role, packageName);
    }
  }
  const roles = Object.fromEntries(
    [...claims.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
  return { roles, errors };
}

// A new-agent review lane id (cinatra#5378): kebab-case, chosen by the
// declaring agent, at most 64 characters. A lane id is not a package name.
export const NEW_AGENT_REVIEW_LANE_RE = /^[a-z][a-z0-9-]{0,63}$/;

// The kinds of a newly created package a reviewer agent may review
// (cinatra#6305), in their canonical order. A declaration without `kinds`
// reviews new agents only, as every declaration did before kinds existed.
export const CREATION_REVIEW_KINDS = Object.freeze(["agent", "artifact", "skill"]);

/**
 * Validate + merge `cinatra.newAgentReview` declarations (cinatra#5378): an
 * agent package states that it takes part in the review of a newly created
 * package, in the form
 * `{ lane: <lane id>, skipOneStepFlow?: <boolean>, kinds?: <kind[]> }`.
 * `kinds` (cinatra#6305) names the kinds of new package it reviews, a
 * non-empty list of CREATION_REVIEW_KINDS without repeats; absent means
 * "agent" only (the meaning before kinds existed).
 * Input: array of { packageName, kind, newAgentReview } (raw). Output:
 * `{ reviewers: [{ lane, packageName, skipOneStepFlow, kinds? }] (sorted by
 * lane), errors }`; `kinds` is present only when declared, in canonical order.
 * Only a `kind:"agent"` package may declare it, unknown keys are refused, and
 * a lane declared by two packages is an ERROR (each lane has one declarer).
 */
export function mergeNewAgentReviewDeclarations(declarations) {
  const errors = [];
  const byLane = new Map();
  for (const { packageName, kind, newAgentReview } of declarations) {
    if (newAgentReview === undefined) continue;
    const where = `${packageName} cinatra.newAgentReview`;
    if (kind !== "agent") {
      errors.push(
        `${where}: only a package of kind "agent" may declare it (this package is of kind ${JSON.stringify(kind)})`,
      );
      continue;
    }
    if (!isPlainObject(newAgentReview)) {
      errors.push(`${where}: must be an object { lane, skipOneStepFlow?, kinds? }`);
      continue;
    }
    const { lane, skipOneStepFlow, kinds, ...rest } = newAgentReview;
    const unknownKeys = Object.keys(rest);
    if (unknownKeys.length > 0) {
      errors.push(`${where}: unknown key(s) ${unknownKeys.join(", ")}`);
      continue;
    }
    if (typeof lane !== "string" || !NEW_AGENT_REVIEW_LANE_RE.test(lane)) {
      errors.push(
        `${where}: lane must be kebab-case, 1 to 64 characters, starting with a letter (got ${JSON.stringify(lane)})`,
      );
      continue;
    }
    if (skipOneStepFlow !== undefined && typeof skipOneStepFlow !== "boolean") {
      errors.push(`${where}: skipOneStepFlow must be a boolean when present`);
      continue;
    }
    if (kinds !== undefined) {
      const kindsError = newAgentReviewKindsError(kinds);
      if (kindsError) {
        errors.push(`${where}: ${kindsError}`);
        continue;
      }
    }
    const prev = byLane.get(lane);
    if (prev && prev.packageName !== packageName) {
      errors.push(
        `new-agent review lane "${lane}" declared by BOTH ${prev.packageName} and ${packageName} (a lane has exactly one declarer)`,
      );
      continue;
    }
    const reviewer = { lane, packageName, skipOneStepFlow: skipOneStepFlow === true };
    if (kinds !== undefined) {
      reviewer.kinds = CREATION_REVIEW_KINDS.filter((k) => kinds.includes(k));
    }
    byLane.set(lane, reviewer);
  }
  const reviewers = [...byLane.values()].sort((a, b) => a.lane.localeCompare(b.lane));
  return { reviewers, errors };
}

// The reason a declared `kinds` value is refused, or null when it is valid.
function newAgentReviewKindsError(kinds) {
  const allowed = CREATION_REVIEW_KINDS.map((k) => JSON.stringify(k)).join(", ");
  if (!Array.isArray(kinds) || kinds.length === 0) {
    return `kinds must be a non-empty array of ${allowed} when present (got ${JSON.stringify(kinds)})`;
  }
  const seen = new Set();
  for (const k of kinds) {
    if (typeof k !== "string" || !CREATION_REVIEW_KINDS.includes(k)) {
      return `kinds names ${JSON.stringify(k)}, which is not one of ${allowed}`;
    }
    if (seen.has(k)) return `kinds names ${JSON.stringify(k)} more than once`;
    seen.add(k);
  }
  return null;
}

/**
 * The roles host code reads a TYPE from (cinatra#4849): the dashboards twin
 * writes the type the `artifact-dashboard-twin` claimant owns. A claimed role
 * in this list must resolve to exactly one owned type, or generation fails.
 */
export const TYPE_BEARING_ROLES = Object.freeze(["artifact-dashboard-twin"]);

/**
 * The object type each role's claimant OWNS (cinatra#4849), for host code that
 * needs the claimant's TYPE rather than its package.
 * Input: the merged `{ role -> packageName }` map and
 * `{ packageName -> declared objectTypes }`. Output: `{ types, errors }`, where
 * `types` is `{ role -> type }` (sorted keys) for every role whose claimant owns
 * exactly ONE type (an id namespaced by the claimant's own package; a foreign
 * claim is not owned). A claimant that owns none or several has no entry; for a
 * role in TYPE_BEARING_ROLES that is an ERROR naming the role, the claimant and
 * the count, while any other role still binds its package with no type. An
 * unclaimed role has no entry and no error: a presence-degraded universe (a
 * fresh clone without the extension tree) still generates. Single claimant per
 * role is enforced by `mergeRoleDeclarations`; what a pack accepts plays no part.
 */
export function resolveRoleArtifactTypes(roleBindings, objectTypesByPackage) {
  const out = [];
  const errors = [];
  for (const [role, packageName] of Object.entries(roleBindings)) {
    const declared = objectTypesByPackage[packageName];
    const owned = [
      ...new Set(
        (Array.isArray(declared) ? declared : [])
          .map((t) => (t && typeof t.type === "string" ? t.type : null))
          .filter((type) => type !== null && type.startsWith(`${packageName}:`)),
      ),
    ];
    if (owned.length === 1) {
      out.push([role, owned[0]]);
    } else if (TYPE_BEARING_ROLES.includes(role)) {
      errors.push(
        `role "${role}" is claimed by ${packageName}, which owns ${owned.length} object types ` +
          `(a role that carries a type must resolve to exactly one)`,
      );
    }
  }
  return { types: Object.fromEntries(out.sort(([a], [b]) => a.localeCompare(b))), errors };
}
