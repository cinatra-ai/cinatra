/**
 * Client-safe AgentAuthPolicy types and schema.
 *
 * Extracted from auth-policy.ts so client components (permissions-tab-client.tsx)
 * can import AgentAuthPolicy + AgentAuthPolicySchema without pulling in the
 * `import "server-only"` guard that lives in auth-policy.ts.
 *
 * auth-policy.ts re-exports everything here — consumers that already import
 * from auth-policy.ts on the server side need no changes.
 */
import { z } from "zod";
// The token vocabulary and its canonicalisation rule live beside the access
// picker that draws them (@cinatra-ai/sdk-ui, already a dependency of this
// package). They are re-exported here under this module's own names, so every
// caller of auth-policy-types is unchanged. The policy SHAPE, its schema and
// every authorization decision stay here.
import {
  normalizeVisibilitySelection,
  type AccessVisibility,
  type AccessVisibilitySelection,
} from "@cinatra-ai/sdk-ui/lib/access-visibility";

export { normalizeVisibilitySelection };

// ---------------------------------------------------------------------------
// Widened token union. Backward-compatible superset of the original
// "owner" | "org" | "admin" set. JSONB columns accept the wider string
// literal range without a DB-level change (no CHECK constraint).
//
// This is the type of a SINGLE visibility token. The three run-access fields
// on AgentAuthPolicy each hold a NON-EMPTY ARRAY of these tokens (a union of
// grants) — see AgentAuthPolicyVisibilitySelection below.
// ---------------------------------------------------------------------------

export type AgentAuthPolicyVisibility = AccessVisibility;

/**
 * A visibility SELECTION: a NON-EMPTY array of visibility tokens. Multi-scope
 * access (#1069) makes each run-access field a union of grants — a user
 * matching ANY token is admitted.
 *
 * Non-emptiness is encoded as a tuple `[T, ...T[]]` so that `selection[0]` is
 * always a defined token (never `T | undefined`) and the empty selection is
 * structurally unrepresentable. Every write is an array; stored scalar
 * policies coerce to a one-element array at parse time (see the schema).
 */
export type AgentAuthPolicyVisibilitySelection = AccessVisibilitySelection;

export type AgentAuthPolicy = {
  runListVisibility: AgentAuthPolicyVisibilitySelection;
  runDataVisibility: AgentAuthPolicyVisibilitySelection;
  runExecuteVisibility: AgentAuthPolicyVisibilitySelection;
  allowRunSharing: boolean;
  description?: string;
};

/**
 * Visibility inputs for a non-published agent_template read; the admin-standing
 * trio (admin-parity P4, cinatra#1129) is built by
 * `resolveTemplateVisibilityActor` (./auth-policy) and consumed by the store's
 * `applyAgentTemplateVisibility`.
 */
export type AgentTemplateVisibilityOptions = {
  actorUserId?: string | null;
  includeNonPublished?: boolean;
  actorPlatformRole?: "platform_admin" | "member";
  actorOrgRole?: "org_owner" | "org_admin" | "member";
  actorOrganizationId?: string | null;
};

export const DEFAULT_AGENT_AUTH_POLICY: AgentAuthPolicy = Object.freeze({
  // Inner arrays are frozen too: the default is shared by reference
  // (resolveEffectivePolicy returns it directly), so an accidental in-place
  // mutation of a field must fail fast rather than corrupt every caller.
  runListVisibility: Object.freeze(["owner"]),
  runDataVisibility: Object.freeze(["owner"]),
  runExecuteVisibility: Object.freeze(["owner"]),
  allowRunSharing: false,
}) as unknown as AgentAuthPolicy;

// ---------------------------------------------------------------------------
// Visibility token schema — a union with ONE bounded-opaque id grammar on the
// org:/team:/project: prefix tails (cinatra#1907, owner-ratified spec).
// ---------------------------------------------------------------------------

// Live entity ids come in at least three shapes — canonical UUIDs, legacy
// 32-char base62 better-auth ids, and the supported seed namespace
// (`org-*`/`team-*`/`proj-*`) — so tail validation is format-AGNOSTIC:
// authorization and SQL parameterization are the security boundary, not id
// shape. The grammar stays anchored and bounded (URL-safe charset, 1–64
// chars): whitespace, colons, slashes, quotes and control/bidi characters
// never validate. Policy home: src/lib/id-policy.ts (not importable from
// packages/*, hence stated here too).
const SCOPE_ID_TAIL = /^[A-Za-z0-9_-]{1,64}$/;

// The runtime union (literals + refined strings) infers as `string` in zod —
// we narrow the schema's output type to AgentAuthPolicyVisibility via an
// explicit ZodType annotation so consumers (store.ts, permissions-actions.ts)
// preserve the precise union after `safeParse`.
//
// Exported so the client form can compose its own schema against the canonical
// visibility shape. A permissive client schema would downgrade server-side
// rejections of malformed values into an indistinguishable "transient failure"
// toast.
export const AgentAuthPolicyVisibilitySchema: z.ZodType<AgentAuthPolicyVisibility> = z.union([
  z.literal("owner"),
  z.literal("org"),
  z.literal("admin"),
  z.literal("workspace"),
  z
    .string()
    .regex(/^org:/)
    .refine((s) => SCOPE_ID_TAIL.test(s.slice("org:".length)), {
      message: "org:<id> tail must be an organization id",
    }) as unknown as z.ZodType<`org:${string}`>,
  z
    .string()
    .regex(/^team:/)
    .refine((s) => SCOPE_ID_TAIL.test(s.slice("team:".length)), {
      message: "team:<id> tail must be a team id",
    }) as unknown as z.ZodType<`team:${string}`>,
  z
    .string()
    .regex(/^project:/)
    .refine((s) => SCOPE_ID_TAIL.test(s.slice("project:".length)), {
      message: "project:<id> tail must be a project id",
    }) as unknown as z.ZodType<`project:${string}`>,
]);

// ---------------------------------------------------------------------------
// Selection schema — a single token OR a non-empty array of tokens, coerced to
// a non-empty array on read. Stored scalar policies (pre-multi-scope) parse to
// a one-element array; explicit arrays must be non-empty. This is COERCION
// ONLY — canonicalization of the token SET (dedupe / workspace-collapse /
// owner-strip) is normalizeVisibilitySelection()'s job, applied at write time.
// ---------------------------------------------------------------------------

export const AgentAuthPolicyVisibilitySelectionSchema: z.ZodType<AgentAuthPolicyVisibilitySelection> =
  z
    .union([
      AgentAuthPolicyVisibilitySchema,
      z.array(AgentAuthPolicyVisibilitySchema).nonempty(),
    ])
    .transform(
      (v) => (Array.isArray(v) ? v : [v]) as AgentAuthPolicyVisibilitySelection,
    ) as unknown as z.ZodType<AgentAuthPolicyVisibilitySelection>;

export const AgentAuthPolicySchema: z.ZodType<AgentAuthPolicy> = z.object({
  runListVisibility: AgentAuthPolicyVisibilitySelectionSchema,
  runDataVisibility: AgentAuthPolicyVisibilitySelectionSchema,
  runExecuteVisibility: AgentAuthPolicyVisibilitySelectionSchema,
  allowRunSharing: z.boolean(),
  description: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Selection helpers — shared by the access picker and every server write path.
// `normalizeVisibilitySelection` is re-exported at the top of this file from
// the package that owns the picker; the helpers below stay here.
// ---------------------------------------------------------------------------

/**
 * True iff the selection is exactly the single `owner` token. Replaces the
 * pre-array `field === "owner"` exact gates (a selection that merely CONTAINS
 * `owner` is not owner-only — normalization strips a mixed `owner` anyway).
 */
export function isExactlyOwner(
  selection: readonly AgentAuthPolicyVisibility[],
): boolean {
  return selection.length === 1 && selection[0] === "owner";
}

/**
 * The one reading of a row of extension_access_policy: the value may be a JSON string, and a
 * value the schema refuses counts as no policy.
 */
export function parseStoredAccessPolicy(stored: unknown): (AgentAuthPolicy & { seededDefault?: true }) | null {
  let raw = stored;
  if (typeof stored === "string") {
    try {
      raw = JSON.parse(stored);
    } catch {
      return null;
    }
  }
  if (raw == null) return null;
  const parsed = AgentAuthPolicySchema.safeParse(raw);
  if (!parsed.success) return null;
  // The connect-time seed marker (cinatra#3408): the schema strips it, so it is put back,
  // and only the literal `true` the stored row carried.
  return (raw as { seededDefault?: unknown }).seededDefault === true
    ? { ...parsed.data, seededDefault: true }
    : parsed.data;
}

/**
 * May a run of this agent have co-owners? `parent` is the agent's stored row in
 * extension_access_policy, or nothing when it has none. The one rule of the run's
 * page and of the copy to a scheduled run.
 */
export function templateAdmitsRunCoOwners(parent: AgentAuthPolicy | null | undefined): boolean {
  return !isExactlyOwner(parent?.runListVisibility ?? ["owner"]);
}

// ---------------------------------------------------------------------------
// Agent-creation approval access-scope mapping (cinatra#1327).
//
// A chat-created agent is authored INSIDE the product and is never
// store-installed, so admin APPROVAL is the install-equivalent moment: the
// reviewer must choose WHO can access the agent, exactly as the marketplace
// install step does. This is the agent-approval analogue of
// packages/extensions/src/install-access-target.ts — a PURE mapping. It lives
// HERE (rather than a standalone module) so both the agent-MCP primitive and the
// app-layer approval helper reach it via an ALREADY-loaded module — a standalone
// file would enlarge the reachable first-party graph of the hot agent routes
// (route-graph ratchet). Pure (no IO, no server-only) so it stays unit-testable.
//
// DELIBERATE divergence from accessTargetToInstallPolicy: that helper returns
// `undefined` for the organization target so setExtensionInstallAccess applies
// the KIND default. For "agent_template" that default is OWNER-scoped
// (owner-only) — NOT what "organization access" means. So this mapper returns an
// EXPLICIT policy for every level (never undefined): organization → `workspace`
// (every same-org member), team → `team:<id>`, project → `project:<id>`. An
// approval can therefore never silently fall back to owner-only, and the
// org/team/project semantics match the agent install path
// (installRegistryPackageAtScope), whose organization target grants org-wide
// access.
// ---------------------------------------------------------------------------

/** The access target a reviewer picks at approval — the SAME three levels the
 *  agent / extension install-scope dialogs offer. "user" / "workspace" are not
 *  selectable targets (parity with the install-at-scope schema). */
export type AgentApprovalAccessTarget = {
  level: "organization" | "team" | "project";
  id: string;
};

/** The place an agent is installed for (cinatra#7661); the two workspace levels name no id. */
export type AgentInstallPlace =
  | AgentApprovalAccessTarget
  | { level: "workspace" | "admin"; id: null };

/** The place as it is stored, from the target a person chose. */
export function agentInstallPlace(target: {
  level: AgentInstallPlace["level"];
  id: string;
}): AgentInstallPlace {
  return target.level === "workspace" || target.level === "admin"
    ? { level: target.level, id: null }
    : { level: target.level, id: target.id };
}

/**
 * Zod schema for the accessTarget the agent-creation approve decision carries.
 * `level` INTENTIONALLY omits "user" and "workspace".
 */
export const AgentApprovalAccessTargetSchema: z.ZodType<AgentApprovalAccessTarget> =
  z.object({
    level: z.enum(["organization", "team", "project"]),
    id: z.string().min(1),
  });

/**
 * The approval-time access decision: the target chosen on the approval screen,
 * or given with an administrator's proposal that is published at once
 * (cinatra#6315). Making this a required parameter of the shared
 * approve→publish pipeline means a publish can never be reached WITHOUT a
 * stated access; there is no silent default.
 */
export type AgentApprovalAccessDecision = { mode: "scoped"; target: AgentApprovalAccessTarget };

/**
 * Map the reviewer's chosen access target to the agent_template access policy
 * persisted at approval. Explicit for every level (never undefined):
 *   organization → ["workspace"]  (every same-org member)
 *   team         → ["team:<id>"]
 *   project      → ["project:<id>"]
 * Run-sharing disabled — parity with the marketplace install-time per-scope
 * policy (accessTargetToInstallPolicy).
 */
export function agentApprovalAccessPolicy(
  target: AgentApprovalAccessTarget,
): AgentAuthPolicy {
  if (target.level === "organization") {
    return {
      runListVisibility: ["workspace"],
      runDataVisibility: ["workspace"],
      runExecuteVisibility: ["workspace"],
      allowRunSharing: false,
    };
  }
  const visibility =
    target.level === "team"
      ? (`team:${target.id}` as const)
      : (`project:${target.id}` as const);
  return {
    runListVisibility: [visibility],
    runDataVisibility: [visibility],
    runExecuteVisibility: [visibility],
    allowRunSharing: false,
  };
}

// ---------------------------------------------------------------------------
// Install-scope picker value adapter (cinatra#1327).
//
// The AccessCombobox (installMode) emits an id-carrying token — "org:<id>" /
// "team:<id>" / "project:<id>" (legacy bare "org"). This is the SAME adapter the
// install-scope dialogs use to turn that token into the {level, id} target; the
// agent-creation APPROVAL scope step reuses it so both surfaces map identically.
// Co-located HERE (a pure, client-safe, already-widely-reachable module) rather
// than a standalone file so it does not enlarge the reachable first-party graph
// of the hot agent routes (route-graph ratchet). owner / admin / workspace are
// NOT selectable targets — the guard returns null so a stray value can never
// reach the server with a malformed target.
// ---------------------------------------------------------------------------

/**
 * Map an AccessCombobox picker value to the {level, id} target, or null when the
 * value is not a selectable target (owner / admin / workspace / empty / an empty
 * prefixed id like "team:"). `activeOrgId` backs the legacy bare "org" token —
 * but with NO active org (activeOrgId === "") the bare token cannot resolve to a
 * real target, so it too returns null rather than forwarding an empty id.
 */
export function pickerValueToTarget(
  value: string,
  activeOrgId: string,
): AgentApprovalAccessTarget | null {
  if (value.startsWith("org:")) {
    const id = value.slice("org:".length);
    return id ? { level: "organization", id } : null;
  }
  if (value === "org")
    return activeOrgId ? { level: "organization", id: activeOrgId } : null;
  if (value.startsWith("team:")) {
    const id = value.slice("team:".length);
    return id ? { level: "team", id } : null;
  }
  if (value.startsWith("project:")) {
    const id = value.slice("project:".length);
    return id ? { level: "project", id } : null;
  }
  // owner / admin / workspace / "" — not a selectable target. Defensive guard.
  return null;
}

/**
 * Required-ness predicate for the approval / install scope step: a scope
 * selection is REQUIRED, so a submit is only allowed when the picker value
 * resolves to a valid target. No selection and the non-target rows both return
 * false — the single source of truth the approval dialog's submit `disabled`
 * binds to, so "cannot approve without a scope" is one pure, unit-tested function.
 */
export function canSubmitApprovalScope(
  value: string,
  activeOrgId: string,
): boolean {
  return pickerValueToTarget(value, activeOrgId) !== null;
}

// ---------------------------------------------------------------------------
// Approval scope-picker model (cinatra#1327, shared by cinatra#2597).
//
// TWO surfaces decide an agent-creation request: the inbox row dialog
// (src/lib/approvals/agent-decision-actions.tsx) and the approvals DETAIL page
// (src/app/configuration/agents/approvals/[id]/decision-form.tsx). Both must
// offer the SAME rows the marketplace install dialog offers — otherwise the two
// approve surfaces drift on which scopes exist, which are disabled, and whether
// the reviewer can grant access at all. This PURE mapper turns the
// server-computed install-target context into the AccessCombobox (installMode)
// props both surfaces bind to, so that question is answered in ONE
// unit-testable place.
//
// Co-located HERE (an already-reachable, client-safe, dependency-free module)
// rather than in a standalone file for the same reason pickerValueToTarget is:
// a new module would enlarge the reachable first-party graph of the hot agent
// routes (route-graph ratchet).
// ---------------------------------------------------------------------------

/**
 * The structural slice of an `InstallTarget` row this mapper reads. Declared
 * structurally instead of importing `./install-targets` so this client-safe
 * module keeps its zero-dependency shape.
 */
export type ApprovalScopeTargetRow = {
  value: string;
  label: string;
  level: string;
  id: string;
  disabled: boolean;
  reason?: string;
};

export type ApprovalScopePickerModel = {
  /** `AccessCombobox` (single/installMode) `availableScopes` prop. */
  availableScopes: {
    teams: { id: string; name: string }[];
    projects: { id: string; name: string }[];
    orgName: string;
    orgId: string;
    workspaceExposed: false;
  };
  disabledScopes: string[];
  disabledReasons: Record<string, string>;
  /**
   * No grantable scope at all — the reviewer holds no org-admin / team-admin /
   * project-ownership standing anywhere, so they cannot grant access and
   * therefore cannot approve. Install-dialog empty-state parity; derived from
   * the server's `defaultValue === null` (the server picks the default from the
   * ENABLED rows, so a null default means none are grantable).
   */
  noInstallableScope: boolean;
};

export function approvalScopePickerModel(ctx: {
  installTargets: readonly ApprovalScopeTargetRow[];
  ownerEntityNames: Record<string, string>;
  defaultValue: string | null;
  activeOrgId: string;
}): ApprovalScopePickerModel {
  const named = (t: ApprovalScopeTargetRow) => ({
    id: t.id,
    name: ctx.ownerEntityNames[t.value] ?? t.label,
  });
  const disabled = ctx.installTargets.filter((t) => t.disabled);
  return {
    availableScopes: {
      teams: ctx.installTargets.filter((t) => t.level === "team").map(named),
      projects: ctx.installTargets.filter((t) => t.level === "project").map(named),
      // Multi-scope W1: keyed by the id-carrying `org:<id>` token. Fall through
      // to the empty string so the combobox renders its OWN "Your organization"
      // fallback only when the org genuinely has no name.
      orgName: ctx.ownerEntityNames[`org:${ctx.activeOrgId}`] ?? "",
      orgId: ctx.activeOrgId,
      workspaceExposed: false,
    },
    disabledScopes: disabled.map((t) => t.value),
    disabledReasons: Object.fromEntries(
      disabled.map((t) => [t.value, t.reason ?? "Not available"]),
    ),
    noInstallableScope: ctx.defaultValue === null,
  };
}
