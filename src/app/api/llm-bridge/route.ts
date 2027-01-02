import type { VerifiedExecutedRunSource } from "@cinatra-ai/sdk-extensions";
import { openModelStepAnswer } from "@cinatra-ai/a2a";
import { filedAnswerOutputs, rememberFiledAnswer, verifyRunExecutedSource, readCurrentRunStepToolPolicy, readTrustedOptionalModelStep } from "@cinatra-ai/agents/store";
import type { LlmMcpServerTool, StepToolOfferPolicy } from "@cinatra-ai/llm";
import { SkillNotInstalledError, installedSkillAtPath, runSkillEntry, isSkillNotInstalled, withRunSkillOrganization } from "@cinatra-ai/skills/run-skill";
import { keepRunModel, readRunModel } from "@cinatra-ai/agents/run-model-store";
import "server-only";

import * as path from "node:path";
import { existsSync, realpathSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { NextResponse } from "next/server";
import {
  runResolvedSkillAwareDeterministicLlmTask,
  resolveProviderAdapter,
  READ_ONLY_STEP_BUILTIN_TOOLS,
  createLocalSkillShellTool,
  deliverInjectedSkillsInline,
  readPinnedSkillRevision,
  readSkillReferenceFile,
  buildLlmMcpServerToolForAgentRun,
  buildLlmMcpServerTool,
  PreferredProviderUnavailableError,
  type LlmTool,
  type PinnedSkillRevision,
  type SkillExposureEntry,
} from "@cinatra-ai/llm";
import { resolveAgentRuntimeMountDir } from "@cinatra-ai/agents/agent-runtime-mount";
import {
  getCustomSkillForCurrentUserAndAgent,
  isRuntimeDeliverableLifecycleState,
  readSkillsCatalog,
  registerExtensionSkill,
  resolveDeclaredSkillEdgeForExtensionDir,
  resolveDeclaredSkillEdgeForExtensionPackage,
} from "@cinatra-ai/skills";
import { TEST_RUN_REFUSED, isTestAgentRun } from "@/lib/authz/test-agent-run";
import { readSkillLifecycleStates } from "@/lib/database";
import {
  recordSkillExposure,
  recordSkillInjectionDrops,
  incrementSkillInvocation,
  type SkillKind,
} from "@/lib/agent-run-skills-used";
import { readRunSkillChoice } from "@/lib/run-selected-skill-revisions";
import { readRevisionBundleFromDatabase } from "@/lib/skill-bundle-store";
import {
  resolveInjectedSkillSet,
  injectedPersonalDelta,
  injectedSkillDrops,
  isEmptyInjectedSkillSet,
  extractOneHopReferences,
  planInlineExpansion,
  resolveInlineSkillBudgetBytes,
  type InjectedSkillDrop,
  type InjectionAuthorization,
  type InjectionPersonalDelta,
  type InjectionResolverPorts,
  type InjectionSkillRef,
  type ResolvedInjectedSkillSet,
} from "@cinatra-ai/skills/injection";
import { resolveSurfaceExecutionBinding } from "@/lib/execution/surface-execution-session";
import {
  readAgentRunByContextId,
  readAgentRunById,
  readAgentRunByTokenHash,
  readAgentRunTokenHashById,
  readAgentTemplateById,
  publishCallAllowed,
  OasCinatraLlmSchema,
  type LlmProvider,
} from "@cinatra-ai/agents";
// llm-providers S1 (#1712, AC4): the native-MCP OBO/durable-binding gate keys on
// the DECLARED capability matrix (single source of truth) rather than a
// hardcoded provider-id union — a provider carries native MCP iff its
// declaration satisfies `native_mcp`. Behavior-identical under the build-known
// catalog (openai|anthropic ⇔ native_mcp). The host app sits above both
// `@cinatra-ai/agents` and `@cinatra-ai/llm`, so importing the agents policy
// here does not invert the package layering.
import { allowedModelIdsFor, canProviderSatisfyCapability } from "@cinatra-ai/agents/llm-provider-policy";
import {
  deriveOboCeilingChain,
  runPlaceHoldsAgent,
} from "@cinatra-ai/mcp-server/obo-ceiling";
import { resolveAgentRunCinatraMcpAllowedTools } from "@cinatra-ai/mcp-server/in-admin-cms-tool-policy";
// #1214 — WHICH agent packages are in-admin CMS content editors is resolved by
// the host from the `relayAgentPackage` bindings, generated or recorded (no extension
// instance named in the mcp-server policy module — core→extension coupling ban).
import {
  contentEditorToolOffer,
} from "@/lib/widget-stream-agents.server";
// Bridge resolver ports support the WayFlow text-only user envelope.
// resolveEntryAttachments() in the orchestration layer consumes the
// ports; without the run.orgId we cannot scope cache/blob reads so
// attachments degrade to the Decision-A manifest (turn proceeds).
import { buildBridgeAttachmentResolverPorts } from "./attachment-resolver-ports";
import { parseUserEnvelope, UserEnvelopeParseError } from "./user-envelope";
import { isPlainSchema, readMediaAnswer, readOpenOutputs, requiredOutputMismatch, requiresOutputs, STEP_OUTPUT_MISMATCH, systemWithOpenOutputs } from "./_open-outputs";
import { isAuthorizedBridgeRequest } from "@/lib/wayflow-bridge-auth";
import { verifyLangGraphBridgeToken } from "@/lib/a2a-auth";
import {
  writeDurableRunContextBinding,
  clearDurableRunContextBindings,
} from "@/lib/agent-run-context-durable";
import { issueAgentRunMcpActorToken } from "@/lib/agent-run-mcp-actor-token";
import {
  resolveAgentRunMcpActor,
  resolveAssignedSkillIdsForRun,
  resolveSkillIdsForRecordedChoice,
} from "@/lib/agent-run-actor-resolve";
import {
  verifyRunToken,
  RUN_TOKEN_HEADER,
  verifyRunStepAttestation,
  verifySourceBoundRunStep,
  verifyRunStepPublishDecision,
  RUN_PUBLISH_DECISION_HEADER, RUN_PUBLISH_DECISION_ATTESTATION_HEADER,
  verifyRunStepCall, RUN_STEP_CALL_HEADER, RUN_STEP_CALL_ATTESTATION_HEADER,
  RUN_RAW_SOURCE_HEADER, RUN_EXECUTED_SOURCE_HEADER, RUN_DECLARATION_SOURCE_HEADER, RUN_EXECUTION_ATTEMPT_HEADER,
  RUN_STEP_NODE_HEADER,
  RUN_STEP_ATTESTATION_HEADER,
} from "@/lib/agent-run-token";
// exec-plane S3 A2 (cinatra#1708): the run-seam fail-closed decision matrix that
// resolves a run's DECLARED L1 environment into a mountable layer + broker
// executor (or refuses a declared env that cannot be honored — never a silent L0
// downgrade). Reaches the execution service through a lightweight DI slot.
import { resolveRunExecutionBinding } from "@/lib/execution/resolve-run-execution-binding";
// …fed from ALL THREE declared-environment sources the epic names (packaged
// manifest / pinned version snapshot / live template config). Supplying fewer
// is a fail-open: an unsupplied source reads as "declared nothing" and the run
// executes on L0.
import { resolveRunEnvironmentSources } from "@/lib/execution/resolve-run-environment-sources";
import { POLICY_VERSION, type ActorContext } from "@/lib/authz/actor-context";
// cinatra#2578: every adapter is metered at its mint point, so this route no
// longer builds a usage row by hand — it PUBLISHES the attribution the transport
// seam cannot see (the calling agent, and the provider the dispatcher requested
// vs resolved) and the seam emits the row with the complete usage the provider
// reported. The hand-built row this replaces hardcoded the cache and reasoning
// counters to zero and fabricated a zero-token row when the provider reported no
// usage at all.
import { withUsageAttribution } from "@cinatra-ai/llm/usage-metering";
import {
  inferMimeTypeFromUrlOrHeader,
  MEDIA_MAX_BYTES,
  readMediaInputStatement,
  streamFetchWithSizeCap,
} from "./_llm-dispatch";
import { resolveStepDispatch } from "./_step-needs";
import {
  BridgeUrlError,
  isUrlHostListed,
  validateExternalUrl,
} from "./_url-validation";
import { safeFetch } from "./_safe-fetch";

// Built-in provider tool names travel in the same `toolbox_ids` list as
// MCP toolbox IDs. The bridge route partitions on this set: members route
// to `extraTools` as provider-native tools; non-members route to
// `declaredToolboxIds` (resolved by resolveMcpToolsForDeclaredIds against
// "cinatra-mcp" + external registry).
const BUILT_IN_BRIDGE_TOOLS: ReadonlySet<string> = new Set(["web_search"]);

// ---------------------------------------------------------------------------
// Unified LLM Bridge
//
// Single endpoint for all WayFlow LLM execution: both the TypeScript ApiNode
// path and the Python container path.
//
// Design principles:
//   - Cinatra owns the LLM runtime — no API keys accepted from callers
//   - Auth: bridge-token (X-Cinatra-Bridge-Token) OR Bearer JWT (A2A token)
//   - Skill IDs resolved from DB via agent_id; callers never pass raw skill lists
// ---------------------------------------------------------------------------

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** The most rounds of tools that one model call gets. */
const MAX_BRIDGE_STEPS = 20;

const RequestSchema = z.object({
  user: z.string(),
  // Explicit opt-in for the WayFlow text-only `{text, attachments}` JSON
  // envelope embedded in `user`. With this flag undefined or false,
  // body.user is passed VERBATIM to orchestration (byte-identical for
  // callers that do not opt in, even when the user literally sends
  // `{"text":"hi"}` as their question). With true, a strict-parse failure
  // is a 400 (no silent fallback to plain text).
  user_envelope: z.boolean().optional(),
  system: z.string().optional(),
  max_steps: z.number().int().positive().optional(),
  agent_run_id: z.string().optional(),
  // Dispatcher-signed run binding. The worker mints this
  // at dispatch over the run's authoritative {runId, orgId, runBy} keyed by
  // BETTER_AUTH_SECRET and threads it alongside `cinatra_run_id` so the OAS
  // author cannot forge a cross-tenant run selection. Verified BEFORE any
  // run is selected for MCP OBO minting. `agent_run_id` alone is NEVER
  // authoritative for run selection.
  agent_id: z.string().optional(),
  package_version: z.string().optional(),
  agent_spec_version: z.string().optional(),
  // Per-agent model override: one of the models the provider that answers the
  // call declares (checked below, once that provider is decided).
  model_id: z.string().optional(),
  // Compiled toolbox IDs — filters MCP injection to only declared toolboxes.
  toolbox_ids: z.array(z.string()).optional(),
  // Structured output schema — passed through to the orchestration layer.
  output_schema: z.record(z.string(), z.unknown()).optional(),
  // The same for a step with an output whose fields it does not name: described
  // and checked here, enforced by no provider (_open-outputs.ts, cinatra#7092).
  open_output_schema: z.record(z.string(), z.unknown()).optional(),
  // The error codes that still end this step as COMPLETED. A step answers a
  // failure with a non-empty top-level `error.code`; the bridge ends the step
  // failed on such an answer (422 STEP_DECLARED_FAILURE, see
  // readDeclaredStepFailure) unless the step's own data lists the code here —
  // e.g. a write step whose update was saved and only its re-read failed.
  completed_error_codes: z.array(z.string()).max(50).optional(),
  // Explicit SKILL.md path on the host filesystem. Must be under an allowed skill root
  // and end with SKILL.md (path traversal guard). When absent, the route
  // auto-discovers from agents/<agent_id>/skills/<agent_id>/SKILL.md.
  skill_source_path: z.string().optional(),
  // The provider field is intentionally absent. The runtime is decided by
  // resolveStepDispatch (_step-needs.ts), not from request input. When multi-provider
  // support accepts caller input here, re-add the field as a Zod enum and
  // thread it into getLlmMcpCredentials.
  // cinatra_llm block: provider/model/capability hint injected by the OAS
  // compiler into every bridge-bound ApiNode body. Schema imported from
  // @cinatra-ai/agents/llm-provider-policy (single source of truth). When
  // undefined, dispatch remains backward-compatible.
  cinatra_llm: OasCinatraLlmSchema,
  // Optional media payload for the media-input branch. `kind` is accepted and
  // never read: the OAS ApiNode renders `kind: '{{ kind }}'`, which is '' when
  // the caller omits the field, and an older caller may send null or any
  // string, so none of those values is refused. The route decides by the
  // provider's declared media_input capability and the URL's host only.
  // Activated by the media branch in POST() only when:
  //   dispatch.kind === "dispatch" &&
  //   body.cinatra_llm?.capabilityRequired === "media_input" &&
  //   the provider in play declares media_input
  // Otherwise the field is silently ignored for backward compatibility.
  media: z
    .object({
      url: z.string().url(),
      kind: z.string().nullish(),
    })
    .strict()
    .optional(),
  // Optional artifact attachments for the prompt turn. `media` (the
  // external-URL media road) is left untouched. The text-only WayFlow resume path can
  // instead embed `{ text, attachments }` as a JSON string in `user`
  // (parsed downstream).
  attachments: z
    .array(
      z
        .object({
          artifactId: z.string().min(1),
          representationRevisionId: z.string().min(1),
          digest: z.string().min(1),
          mime: z.string().min(1),
          originKind: z.enum([
            "upload",
            "email_attachment",
            "agent_generated",
            "external_link",
            "live_generator",
          ]),
          title: z.string().optional(),
          filename: z.string().optional(),
          size: z.number().int().nonnegative().optional(),
        })
        .strict(),
    )
    .max(20)
    .optional(),
});

// ---------------------------------------------------------------------------
// resolveBridgeSkillContent
//
// Reads SKILL.md content as a plain string for the media branch's
// `system` prompt. Mirrors the path-traversal guard logic used by the legacy
// text-dispatch branch (allowed-skill-roots containment, realpathSync against
// symlinks, *.md/SKILL.md suffix gate). Returns "" on any failure so the
// caller can safely concatenate.
//
// Important: this helper does NOT replace the legacy `extraTools` SKILL
// shell-tool injection — the text-dispatch path continues to use that.
// This helper exists so the media branch (which goes direct to the provider
// adapter, NOT through runResolvedSkillAwareDeterministicLlmTask) can still
// inject SKILL.md instructions via `system`.
// ---------------------------------------------------------------------------
// Shared containment allowlist for bridge skill paths (cinatra#793): a
// resolved SKILL.md must live under EITHER the dev/authoring tree (cwd — the
// historical root; explicit skill_source_path inputs) OR the agent RUNTIME
// MOUNT (`<extension-data-root>/.agent-mount` — where installed agents'
// skills/ trees are projected, and where auto-discovery now resolves).
// path.relative(root, p) escapes a root when it starts with ".." or is
// absolute; empty rel ("" — candidate equals the root) counts as inside.
// Single filesystem-safe path segment (cinatra#1196). Mirrors the inline guard
// the sibling run-mount slice (13bb6b97) added to `read-llm-requirement-from-
// mount.ts` / `input-schema-resolver.ts`: rejects `.`/`..`/separators/backslash
// so a segment can never escape the mount before it is join()ed. Kept INLINE
// (no `@cinatra-ai/registries` barrel import) — this route module is in the
// run-start route graph and the no-new-rot dev-perf ratchet is exact.
function isSafeMountSegment(s: string): boolean {
  return (
    s !== "." &&
    s !== ".." &&
    /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9-])?$/.test(s)
  );
}

// The agent's full package identity `@<vendor>/<slug>`, split into the two
// segments of its projection `<root>/<vendor>/<slug>/`. Null for a name that is
// not scoped or whose segments are not filesystem-safe.
function splitAgentPackageName(packageName: string): { vendor: string; slug: string } | null {
  const m = /^@([^/]+)\/([^/]+)$/.exec(packageName);
  if (!m || !isSafeMountSegment(m[1]) || !isSafeMountSegment(m[2])) return null;
  return { vendor: m[1], slug: m[2] };
}

// Conventional SKILL.md auto-discovery for an agent id (cinatra#793).
//
// By the full package name (cinatra#5563): the request carries only the BARE
// agent slug (the caller guard rejects any `/`), but a request bound to a
// verified run knows the run's agent package `@<vendor>/<slug>` from the run's
// own template row. When that name is given (and its slug is the requested
// one), ONLY that vendor's projection is probed, in each root in order — the
// runtime mount first, then the authoring tree — so two vendors that ship the
// same slug each get their own skill, a first-party agent of the same slug
// never shadows it, and another vendor's skill is never delivered in its place
// (a miss stays a miss).
//
// Without a package name the scope is DERIVED from the projection on disk
// (cinatra#1196): each root is probed for the first-party `<root>/cinatra-ai/
// <slug>/skills/<slug>/SKILL.md` FIRST, and only on a first-party miss do we
// consider the OTHER vendor dirs projected under the roots (`<root>/<vendor>/
// <slug>/…`), each vendor segment validated filesystem-safe. A bare slug cannot
// disambiguate two vendors shipping the same slug, so resolution FAILS CLOSED
// when 2+ DISTINCT vendors project the slug (returns the non-existent
// first-party path — the downstream existsSync gate then rejects it, identical
// to a probe-miss). One vendor projected in BOTH roots (the in-product authoring
// road writes the mount and the source tree) is one vendor, not an ambiguity:
// the mount copy is taken. The legacy flat `<root>/<slug>/…` fallback is
// preserved when no vendor projects the slug.
// No registries import (the route-graph ratchet).
function discoverBridgeSkillPath(agentId: string, agentPackageName?: string): string {
  // Defense-in-depth: a `.`-only / otherwise-unsafe slug (which the caller's
  // `..`/`/`/`\\` guard lets through) must not collapse into a probe path.
  if (!isSafeMountSegment(agentId)) return "";

  const roots = [resolveAgentRuntimeMountDir(), path.join(process.cwd(), "extensions")];
  const scoped = agentPackageName ? splitAgentPackageName(agentPackageName) : null;
  if (scoped && scoped.slug === agentId) {
    const own = roots.map((root) =>
      path.join(root, scoped.vendor, agentId, "skills", agentId, "SKILL.md"),
    );
    return own.find((candidate) => existsSync(candidate)) ?? own[0];
  }

  const firstPartyCandidates: string[] = [];
  const vendorCandidates: Array<{ vendor: string; path: string }> = [];
  const flatCandidates: string[] = [];
  for (const root of roots) {
    firstPartyCandidates.push(
      path.join(root, "cinatra-ai", agentId, "skills", agentId, "SKILL.md"),
    );
    let vendors: string[] = [];
    try {
      vendors = readdirSync(root, { withFileTypes: true })
        .filter(
          (e) =>
            e.isDirectory() &&
            e.name !== "cinatra-ai" &&
            isSafeMountSegment(e.name),
        )
        .map((e) => e.name)
        .sort();
    } catch {
      // Root absent / unreadable — no additional vendors from this root.
    }
    for (const vendor of vendors) {
      vendorCandidates.push({
        vendor,
        path: path.join(root, vendor, agentId, "skills", agentId, "SKILL.md"),
      });
    }
    flatCandidates.push(
      path.join(root, agentId, "skills", agentId, "SKILL.md"),
    );
  }

  // First-party precedence — unchanged from the single-vendor probe.
  for (const candidate of firstPartyCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  // Scope-derived multi-vendor: resolve ONLY when exactly one vendor projects
  // the slug (in one root or in both). 2+ vendors = ambiguous (no vendor in the
  // bare-slug request to pick one) → fail closed to the miss path below.
  const vendorHits = vendorCandidates.filter((c) => existsSync(c.path));
  const hitVendors = new Set(vendorHits.map((c) => c.vendor));
  if (hitVendors.size === 1) return vendorHits[0].path;
  if (hitVendors.size === 0) {
    for (const candidate of flatCandidates) {
      if (existsSync(candidate)) return candidate;
    }
  }
  // Miss (or ambiguous multi-vendor): the first-party canonical path — the
  // downstream existsSync gate rejects it (identical to the legacy fallback).
  return firstPartyCandidates[0];
}

// The full package name of the agent a VERIFIED run executes (cinatra#5563),
// read from the run's own template row. Returned only when its slug is the
// requested bare `agent_id`, so a step that names another agent keeps the
// bare-slug probe. Any read failure or an unscoped name yields undefined (the
// bare-slug probe, as before). Takes the server-verified run only, never a
// body id.
async function readRunAgentPackageName(
  run: { templateId?: string | null } | null | undefined,
  agentId: string | undefined,
): Promise<string | undefined> {
  if (!run?.templateId || typeof agentId !== "string" || !isSafeMountSegment(agentId)) {
    return undefined;
  }
  try {
    const template = await readAgentTemplateById(run.templateId);
    const name = template?.packageName;
    if (typeof name !== "string") return undefined;
    const scoped = splitAgentPackageName(name);
    return scoped && scoped.slug === agentId ? name : undefined;
  } catch {
    return undefined;
  }
}

// The declared skill edge of the requesting agent (cinatra#2090 S3). With the
// run's full package name the consumer is found by that name (cinatra#5563), so
// two vendors' agents of the same slug each reach their own edge; without it
// the bare directory slug is used, as before (ambiguous → none).
async function resolveAgentDeclaredSkillEdge(
  agentId: string,
  agentPackageName: string | undefined,
): Promise<Awaited<ReturnType<typeof resolveDeclaredSkillEdgeForExtensionDir>>> {
  if (agentPackageName) {
    try {
      return await resolveDeclaredSkillEdgeForExtensionPackage(agentPackageName);
    } catch {
      return null;
    }
  }
  return resolveDeclaredSkillEdgeForExtensionDir(agentId);
}

// Derive the extension package name from a RESOLVED SKILL.md path (cinatra#1196).
// Scope-derived multi-vendor replacement for the old `resolvedPath.includes(
// "/cinatra-ai/")` substring test (which mislabelled EVERY dev-tree path because
// the repo itself lives under a `cinatra-ai/` folder). The vendor is the first
// segment under whichever skill root contains the file, in the exact projection
// shape `<root>/<vendor>/<slug-dir>/skills/<skill-dir>/SKILL.md`; the package
// slug stays `skillSlug` (the SKILL.md's own dir — the agent dir and skill dir
// legitimately differ, e.g. `email-delivery-agent`/`email-delivery`). `cwd` is
// deliberately NOT a root here (a bare `packages/<x>/skills/<x>/SKILL.md` would
// mislabel `packages` as a vendor). Anything not matching the canonical shape
// (legacy-flat, arbitrary explicit `skill_source_path`) has no vendor scope and
// resolves to the bare slug. Inline; no registries import (route-graph ratchet).
function deriveSkillPackageName(resolvedPath: string, skillSlug: string): string {
  if (isSafeMountSegment(skillSlug)) {
    for (const root of [
      resolveAgentRuntimeMountDir(),
      path.join(process.cwd(), "extensions"),
    ]) {
      const rel = path.relative(root, resolvedPath);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const seg = rel.split(path.sep);
      if (
        seg.length === 5 &&
        seg[2] === "skills" &&
        seg[4] === "SKILL.md" &&
        isSafeMountSegment(seg[0])
      ) {
        return `@${seg[0]}/${skillSlug}`;
      }
    }
  }
  return skillSlug;
}

/**
 * The package and the catalog id of the agent's own skill at a resolved
 * SKILL.md path. A declared-edge mount already KNOWS its provider package and
 * the catalog id that package's bundle registers under
 * (`deriveSkillRegistration`), so it never goes through the path-shape
 * derivation: that derivation reads the vendor from the path and the slug from
 * the BUNDLE dir, which for a provider package (`@cinatra-ai/web-research-skill`
 * shipping `skills/web-research/`) would invent `@cinatra-ai/web-research` and
 * register a second, divergent catalog row for the same bytes.
 */
function bridgeSkillIdentity(
  edge: Awaited<ReturnType<typeof resolveDeclaredSkillEdgeForExtensionDir>>,
  resolvedPath: string,
): { packageName: string; skillId: string } {
  const skillSlug = path.basename(path.dirname(resolvedPath));
  const packageName = edge?.packageName ?? deriveSkillPackageName(resolvedPath, skillSlug);
  return { packageName, skillId: edge?.skillId ?? `${packageName}:${skillSlug}` };
}

async function bridgeInstallation(
  candidate: string,
  edge: Parameters<typeof bridgeSkillIdentity>[0],
  explicit: boolean,
) {
  let resolved = path.resolve(candidate);
  try { resolved = realpathSync(resolved); } catch { /* Missing files are checked before mounting. */ }
  const matched = explicit ? await resolveBridgeCatalogSkillAtPath(resolved) : null;
  const catalogSkillId = matched?.catalogSkillId ??
    (explicit && resolved.includes(path.sep + "skill" + path.sep) ? await installedSkillAtPath(resolved) : null);
  const id = catalogSkillId ?? bridgeSkillIdentity(edge, resolved).skillId;
  const lookup = explicit ? catalogSkillId : edge || existsSync(resolved);
  const entry = lookup ? await runSkillEntry({ id, packageId: matched?.packageId }) : null;
  if (entry) {
    const { assertSkillFilePathInsideRoot } = await import("@cinatra-ai/skills/store");
    if (!entry.sourcePath) throw new SkillNotInstalledError(entry.name);
    assertSkillFilePathInsideRoot(entry.sourcePath);
  }
  return {
    entry,
    catalogSkillId: catalogSkillId ?? null,
    deliverable: (matched?.deliverable ?? true) && (!entry || isBridgeSkillRuntimeDeliverable(id)),
  };
}

function isInsideBridgeSkillRoots(resolvedPath: string): boolean {
  const roots = [process.cwd(), resolveAgentRuntimeMountDir()];
  return roots.some((root) => {
    const rel = path.relative(root, resolvedPath);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  });
}

// ---------------------------------------------------------------------------
// Lifecycle runtime-delivery gates (A3, cinatra#1363)
// ---------------------------------------------------------------------------

/**
 * FAIL-CLOSED lifecycle gate for a single already-resolved skill id (the
 * personal-delta path). True only when the lifecycle read succeeds AND the
 * state is runtime-deliverable (active/deprecated, or a derived NULL). A read
 * error, a missing row, or a draft/archived/unknown state → false (withheld).
 */
function isBridgeSkillRuntimeDeliverable(skillId: string): boolean {
  const r = readSkillLifecycleStates([skillId]);
  return (
    r.ok &&
    isRuntimeDeliverableLifecycleState(r.states.has(skillId) ? r.states.get(skillId) : undefined)
  );
}

/**
 * FAIL-CLOSED lifecycle gate for a bridge skill delivered by FILESYSTEM PATH.
 * Only an EXPLICIT `skill_source_path` can resolve to a custom/personal skill's
 * on-disk SKILL.md (auto-discovery probes only the extension/agent mount, whose
 * skills are derived); callers apply this ONLY for the explicit-path case. When
 * `resolvedPath` is the sourcePath of a custom/personal skill, its
 * lifecycle_state governs delivery — an archived/draft skill's bytes are never
 * delivered as direct content or a shell-injected skill. A path that is not a
 * catalog custom skill (extension mount / dev tree) is derived → deliverable.
 * A catalog-read failure fails closed (the path could be a custom skill).
 */
async function resolveBridgeCatalogSkillAtPath(
  resolvedPath: string,
): Promise<{ deliverable: boolean; catalogSkillId: string | null; packageId?: string }> {
  let packageId: string | undefined;
  let skillId: string | null = null;
  try {
    const catalog = await readSkillsCatalog();
    // Match the path to ANY catalog skill (personal OR team/org/project custom —
    // whose `isCustomSkill` flag is often unset while their state is non-null —
    // AND extension/derived skills). The lifecycle_state of whatever skill owns
    // the path is the authority: a non-null draft/archived state (custom of any
    // tier) is withheld; a NULL state (derived/extension) delivers. Classifying
    // "is it custom?" is unnecessary — the state column already encodes it.
    for (const s of catalog.skills) {
      if (typeof s.sourcePath !== "string" || s.sourcePath.length === 0) continue;
      let sp: string;
      try {
        sp = realpathSync(path.resolve(s.sourcePath));
      } catch {
        sp = path.resolve(s.sourcePath);
      }
      if (sp === resolvedPath) {
        skillId = s.id;
        packageId = s.packageId;
        break;
      }
    }
  } catch {
    // Catalog unreadable ⇒ cannot rule out a non-deliverable skill ⇒ fail closed.
    return { deliverable: false, catalogSkillId: null };
  }
  // The path is not a catalog skill at all (raw dev-tree file) ⇒ deliverable.
  if (!skillId) return { deliverable: true, catalogSkillId: null };
  // Otherwise gate on the owning skill's lifecycle_state (NULL/derived and
  // active/deprecated deliver; draft/archived/unknown are withheld, fail-closed).
  return { deliverable: isBridgeSkillRuntimeDeliverable(skillId), catalogSkillId: skillId, packageId };
}

/**
 * Every catalog id the agent's own skill can be assigned or chosen under, the
 * matched catalog row first: an explicit path can name a catalog skill whose id
 * is not the one its folder derives.
 */
function ownSkillIds(catalogSkillId: string | null, derivedSkillId: string): string[] {
  return catalogSkillId && catalogSkillId !== derivedSkillId
    ? [catalogSkillId, derivedSkillId]
    : [derivedSkillId];
}

/**
 * The revision (SKILL.md text and files) the run chose for the agent's own skill,
 * or null when it chose none. The route delivers that skill itself and excludes it
 * from the injected set, so the choice has to be kept here (cinatra#6534). A
 * chosen revision that cannot be read throws, as it does for an injected skill.
 */
async function readChosenOwnSkill(
  run: VettedRunHandle,
  skillIds: readonly string[],
  assignments: AgentRunInjectionPortsInput["resolveAssignedSkillIds"],
): Promise<PinnedSkillRevision | null> {
  if (!run) return null;
  const chosen = runSelectedSkills({ runId: run.id });
  const matches = chosen?.filter((ref) => skillIds.includes(ref.skillId));
  if (!matches?.length) return null;
  const permitted = await assignments(run.runBy ?? null, "run");
  const pick = matches.find((ref) => permitted.includes(ref.skillId));
  return pick
    ? readPinnedSkillRevision(pick.skillId, pick.revisionId, readRevisionBundleFromDatabase)
    : null;
}

/** The agent's own skill as the media road carries it. */
type BridgeOwnSkill = {
  /** The instruction text, "" when none is delivered. */
  content: string;
  /** The catalog ids it goes by, empty when no text is delivered. */
  skillIds: readonly string[];
  /** The declared skill edge it was found through, if any. */
  declaredEdgeSkillId: string | null;
};

async function resolveBridgeSkillContent(
  body: {
    agent_id?: string;
    skill_source_path?: string;
  },
  run: Awaited<ReturnType<typeof readAgentRunById>>,
  assignments: AgentRunInjectionPortsInput["resolveAssignedSkillIds"],
): Promise<BridgeOwnSkill> {
  // Resolve a candidate path (explicit input OR conventional auto-discovery).
  const autoDiscoverSkillPath = discoverBridgeSkillPath;
  const agentIdLooksLikePath =
    typeof body.agent_id === "string" &&
    (body.agent_id.includes("..") ||
      body.agent_id.includes("/") ||
      body.agent_id.includes("\\"));
  // An explicit path chooses the text. Assignments still use the run's package.
  const agentPackageName = body.agent_id
    ? await readRunAgentPackageName(run, body.agent_id)
    : undefined;
  let candidateSkillPath = body.skill_source_path
    ? body.skill_source_path
    : body.agent_id && !agentIdLooksLikePath
      ? autoDiscoverSkillPath(body.agent_id, agentPackageName)
      : "";
  // Declared-edge projection (cinatra#2090 S3): an extension that no longer
  // EMBEDS its bundle names the skill extension it depends on. Consulted only
  // when the co-located probe missed, so an agent that still ships its own
  // bundle resolves byte-identically to before.
  let edge: Awaited<ReturnType<typeof resolveAgentDeclaredSkillEdge>> = null;
  if (
    !body.skill_source_path &&
    body.agent_id &&
    !agentIdLooksLikePath &&
    !existsSync(candidateSkillPath)
  ) {
    edge = await resolveAgentDeclaredSkillEdge(body.agent_id, agentPackageName);
    if (edge) candidateSkillPath = edge.sourcePath;
  }
  const undelivered: BridgeOwnSkill = {
    content: "",
    skillIds: [],
    declaredEdgeSkillId: edge?.skillId ?? null,
  };
  if (!candidateSkillPath) return undelivered;
  const matched = await bridgeInstallation(candidateSkillPath, edge, !!body.skill_source_path);
  if (!matched.deliverable) return undelivered;
  candidateSkillPath = matched.entry?.sourcePath ?? candidateSkillPath;

  // Path-traversal guard: must resolve under an allowed skill root (the dev
  // tree OR the agent runtime mount) AND end with SKILL.md.
  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(path.resolve(candidateSkillPath));
  } catch {
    resolvedPath = path.resolve(candidateSkillPath);
  }
  if (
    !candidateSkillPath.endsWith("SKILL.md") ||
    (!matched.entry && !isInsideBridgeSkillRoots(resolvedPath)) ||
    !existsSync(resolvedPath)
  ) {
    return undelivered;
  }

  const { catalogSkillId } = matched;
  const skillIds = ownSkillIds(catalogSkillId, bridgeSkillIdentity(edge, resolvedPath).skillId);
  const chosen = matched.entry ? null : await readChosenOwnSkill(run, skillIds, assignments);

  // Read the router + its ONE-HOP references. cinatra#2091 S4: the media branch
  // is the ONE place a skill reaches an INLINE-mechanism provider (Gemini) as
  // literal system text, and until now it inlined the SKILL.md body ALONE — a
  // router that says "read references/guide.md" pointed at a file the model
  // could never reach on that provider. The expansion runs through the SAME
  // core planner the entry points use (whole-file granularity, per-request byte
  // budget, whole-skill drop on overflow), so the two inline paths cannot drift.
  let routerBody: string;
  try {
    routerBody = chosen?.body ?? (await readFile(resolvedPath, "utf8"));
  } catch {
    return undelivered;
  }
  const skillDir = path.dirname(resolvedPath);
  const budgetBytes = resolveInlineSkillBudgetBytes(process.env);
  const references: Array<{ path: string; content: string }> = [];
  let oversized = false;
  for (const relativePath of extractOneHopReferences(routerBody)) {
    // The delivery's own reference read: the chosen revision's stored file, else
    // the installed one (contained, and size-checked before it is read). A
    // named-but-absent file is skipped; one over the whole budget marks the skill
    // oversized and the planner drops it.
    const read = await readSkillReferenceFile(chosen ?? skillDir, relativePath, budgetBytes);
    if (read.kind === "content") references.push({ path: relativePath, content: read.content });
    else if (read.kind === "oversized") oversized = true;
  }
  const plan = planInlineExpansion({
    units: [
      {
        skillId: path.basename(skillDir),
        rank: "declared_dependency",
        body: routerBody,
        references,
        oversized,
      },
    ],
    budgetBytes,
  });
  if (plan.dropped.length > 0) {
    console.warn(
      `[llm-bridge] media-branch inline expansion dropped the skill at ` +
        `${resolvedPath}: ${plan.dropped.map((d) => d.reason).join(", ")}`,
    );
  }
  if (!plan.systemContext) return undelivered;
  return {
    ...undelivered,
    content: plan.systemContext,
    skillIds,
  };
}

// ---------------------------------------------------------------------------
// Injection ports for this surface (cinatra#2091, epic #2086 S4).
//
// `resolveInjectedSkillSet` owns the POLICY and no I/O; this is where THIS
// surface supplies the facts. Co-located with its only caller on purpose: the
// factory closes over `runForPorts` — the run this request already PROVED it
// owns — and the returned authorization port compares the INTENT against that
// handle, so a caller cannot widen its own authority by editing the intent.
// ---------------------------------------------------------------------------

/** The minimal shape of a server-vetted run row the ports need. */
export type VettedRunHandle = {
  id: string;
  runBy?: string | null;
  orgId?: string | null;
  /**
   * The run's IMMUTABLE `assignment_scope_snapshot` (cinatra#2815 S3, epic
   * #2812), carried RAW. It is what decides which of the agent's per-scope
   * assignments this dispatch receives, and it comes from the same vetted run
   * handle as the owner id — so a caller cannot widen the scopes it reads
   * assignments from by editing the intent any more than it can widen the
   * owner.
   */
  assignmentScopeSnapshot?: unknown;
} | null;

/**
 * The DECLARED runtime skill dependency of a consumer extension — the S3
 * dependency-to-injection projection at top rank. Fail-soft by contract: the
 * projection returns null (never throws) on this surface, and a null means
 * "this extension declares no runtime skill edge", not an error.
 */
async function declaredDependencySkills(
  consumerRef: string,
): Promise<InjectionSkillRef[]> {
  if (!consumerRef) return [];
  try {
    const edge = await resolveDeclaredSkillEdgeForExtensionDir(consumerRef);
    return edge ? [{ skillId: edge.skillId }] : [];
  } catch {
    return [];
  }
}

/** Only null falls back to all assignments. An empty list is an explicit choice. */
function runSelectedSkills(input: { runId?: string }): InjectionSkillRef[] | null {
  if (!input.runId) return null;
  const choice = readRunSkillChoice(input.runId);
  if (choice.kind === "unanswered") return null;
  if (choice.kind === "none") return [];
  return choice.selections.map(({ skillId, skillRevisionId }) => ({
    skillId,
    revisionId: skillRevisionId,
  }));
}

export type AgentRunInjectionPortsInput = {
  /** The run this request already PROVED it owns. Null ⇒ unattributable call. */
  run: VettedRunHandle;
  /** The agent the dispatch names. */
  agentId: string;
  /**
   * The consumer's DECLARED runtime skill dependencies, when the surface
   * ALREADY resolved the S3 projection for its own purposes. Supplying them
   * keeps the filesystem scan to ONE per request and — critically — lets the
   * surface exclude a bundle it is mounting through another channel, so the
   * same bytes are never delivered twice and never consume two cap slots.
   * Absent ⇒ these ports resolve the projection themselves.
   */
  declaredDependencySkillIds?: readonly string[];
  /**
   * Catalog skill ids the SURFACE already delivers through another channel
   * (the bridge's own path-mounted SKILL.md shell tool). Excluded from EVERY
   * rank, not just declared dependencies: an assignment or a recommendation can
   * name the same catalog id, and delivering it twice would put the same bytes
   * in front of the model through two channels and count it twice.
   */
  alreadyDeliveredSkillIds?: ReadonlySet<string>;
  /**
   * Resolve the computed assignment for an actor (or actor-less when null) —
   * supplied by the surface because the scope-aware actor build is surface
   * logic, not injection policy.
   */
  resolveAssignedSkillIds: (
    actorUserId: string | null,
    scope: "run" | "dispatch",
  ) => Promise<readonly string[]>;
  /**
   * Filter a resolved personal delta down to the runtime-deliverable ones
   * (lifecycle gate). Absent ⇒ no filtering.
   */
  isPersonalDeltaDeliverable?: (skillId: string) => boolean;
};

export function buildAgentRunInjectionPorts(
  input: AgentRunInjectionPortsInput,
): InjectionResolverPorts {
  const vettedRunId = input.run?.id ?? null;
  const vettedOwnerUserId =
    typeof input.run?.runBy === "string" && input.run.runBy.length > 0
      ? input.run.runBy
      : null;

  const excluded = input.alreadyDeliveredSkillIds ?? new Set<string>();
  const withoutExcluded = (refs: readonly InjectionSkillRef[]): InjectionSkillRef[] =>
    refs.filter((r) => !excluded.has(r.skillId));

  return {
    async authorizeAgentRun(intent): Promise<InjectionAuthorization> {
      // Guard against drift in the dispatch identity. Only unanswered runs
      // use that identity for assignments. Choices belong to the verified run.
      if (intent.agentId !== input.agentId) {
        return {
          ok: false,
          reason: `intent names agent "${intent.agentId}" but the surface passed "${input.agentId}"`,
        };
      }
      // A CLAIMED run must be the run this request proved it owns. Claiming a
      // different run id is a confused-deputy attempt and is refused.
      if (intent.runId) {
        if (!vettedRunId || intent.runId !== vettedRunId) {
          return {
            ok: false,
            reason:
              "the intent claims a run this request did not prove ownership of",
          };
        }
        return { ok: true, runOwnerUserId: vettedOwnerUserId };
      }
      // No run claimed ⇒ an unattributable dispatch. Allowed, but with NO
      // verified owner, so the personal delta is withheld and the assignment
      // resolves actor-less. Strictly less than the run-bound path.
      return { ok: true, runOwnerUserId: null };
    },

    async resolveDeclaredDependencySkills({ consumerRef }) {
      if (input.declaredDependencySkillIds) {
        return withoutExcluded(
          input.declaredDependencySkillIds.map((skillId) => ({ skillId })),
        );
      }
      return withoutExcluded(await declaredDependencySkills(consumerRef));
    },

    async resolveRunRecommendedSkills({ runId, actorUserId }) {
      const selected = runSelectedSkills({ runId });
      if (selected?.length === 0) return [];
      const assigned = await input.resolveAssignedSkillIds(
        actorUserId ?? null, selected === null ? "dispatch" : "run",
      );
      if (selected === null) return withoutExcluded(assigned.map((skillId) => ({ skillId })));

      const permitted = new Set(assigned);
      return withoutExcluded(selected.filter(({ skillId }) => permitted.has(skillId)));
    },

    async resolvePersonalDelta({ agentId, userId }) {
      if (!agentId) return null;
      try {
        const skill = await getCustomSkillForCurrentUserAndAgent(
          agentId,
          userId,
        );
        return toPersonalDelta(skill, input.isPersonalDeltaDeliverable);
      } catch {
        return null;
      }
    },
  };
}

/** A chosen skill that is still assigned and cannot be delivered to the step. */
class ChosenSkillNotDeliverableError extends Error {
  readonly code = "SKILL_NOT_DELIVERABLE";
  constructor(skillId: string, reason: string) {
    super(`The chosen skill ${skillId} cannot be delivered to this run (reason: ${reason}).`);
    this.name = "ChosenSkillNotDeliverableError";
  }
}

// The assigned skills a step is checked against: for a choice the list of the
// RUN's own agent, whatever agent the request names; for a run nobody answered
// the list of the agent the request names, so a step of a child agent keeps that
// agent's own skills. The run's list is shared with the separately mounted own
// skill and read only when needed. A read that fails stops the step of a run with
// a choice: an unread assignment would drop a chosen skill without a word.
export function bridgeAssignments(
  run: Awaited<ReturnType<typeof readAgentRunById>>,
  dispatchAgentId: string | undefined,
): AgentRunInjectionPortsInput["resolveAssignedSkillIds"] {
  let permitted: readonly string[] | undefined;
  return async (_actorUserId, scope) => {
    if (scope === "run" && permitted) return permitted;
    let agentId: string | null | undefined = dispatchAgentId;
    if (scope === "run") {
      const template = run?.templateId ? await readAgentTemplateById(run.templateId) : null;
      agentId = template?.packageName;
      if (!agentId) throw new Error("The agent of a run with chosen skills could not be read.");
    } else {
      agentId = (await readRunAgentPackageName(run, dispatchAgentId)) ?? dispatchAgentId;
    }
    // Both ports derive the owner from this same vetted run. No owner resolves actor-less.
    // "run" checks a recorded choice; "dispatch" is the list of a run without one.
    const stopped: [skillId: string, reason: string][] = [];
    const ids = !agentId
      ? []
      : scope === "run"
        ? await resolveSkillIdsForRecordedChoice(run, agentId, (...skill) => void stopped.push(skill))
        : await resolveAssignedSkillIdsForRun(run, agentId, { failOnReadError: false });
    if (stopped[0]) {
      // A chosen skill that cannot be delivered stops the step by name.
      const [skillId, reason] = stopped[0];
      console.warn(`[skill-injection] run ${run?.id} stops: chosen skill ${skillId} (${reason})`);
      if (reason === "archived" || reason === "not-installed") throw new SkillNotInstalledError(skillId);
      throw new ChosenSkillNotDeliverableError(skillId, reason);
    }
    if (scope === "run") permitted = ids;
    return ids;
  };
}

/**
 * The skills of one model step: those chosen when the run was started, else
 * those a person assigned, with the declared dependency and the personal
 * delta, ranked and capped. The ONE resolution of this route: the text road and
 * the media road (cinatra#6800) both call it. `run` is the run this request
 * proved it owns, never one a body field claims.
 */
async function resolveBridgeInjectedSkills(input: {
  assignments: AgentRunInjectionPortsInput["resolveAssignedSkillIds"];
  agentId: string | undefined;
  run: Awaited<ReturnType<typeof readAgentRunById>>;
  declaredEdgeSkillId: string | null;
  alreadyDeliveredSkillIds: ReadonlySet<string>;
}): Promise<ResolvedInjectedSkillSet> {
  const { agentId, run, declaredEdgeSkillId, alreadyDeliveredSkillIds } = input;
  const injectionPorts = buildAgentRunInjectionPorts({
    run: run
      ? {
          id: run.id,
          runBy: run.runBy ?? null,
          orgId: run.orgId ?? null,
          assignmentScopeSnapshot: run.assignmentScopeSnapshot ?? null,
        }
      : null,
    agentId: agentId ?? "",
    // The S3 declared-edge projection was ALREADY resolved by the caller to
    // find the agent's own skill, so it is handed over rather than re-scanned.
    // A bundle the caller delivers itself (mounted on the text road, as text on
    // the media road) is EXCLUDED: injecting it again would double-deliver the
    // bytes and burn a second cap slot. When the caller did not deliver it (a
    // registration failure; the shell-incompatible-model skip is retired,
    // cinatra#2094 F11) the edge is still delivered, through the contract, at
    // declared-dependency rank.
    declaredDependencySkillIds: declaredEdgeSkillId
      ? [declaredEdgeSkillId]
      : [],
    // Excluded from EVERY rank (an assignment can name the same id), so the
    // own bundle is delivered exactly once and counted once.
    alreadyDeliveredSkillIds,
    resolveAssignedSkillIds: input.assignments,
    // A3 (cinatra#1363): a personal delta whose lifecycle_state is not
    // runtime-deliverable (archived/draft/unknown) is withheld, fail-closed.
    isPersonalDeltaDeliverable: (skillId) =>
      isBridgeSkillRuntimeDeliverable(skillId),
  });
  return resolveInjectedSkillSet(
    {
      kind: "agent-run",
      agentId: agentId ?? "",
      ...(run?.id ? { runId: run.id } : {}),
      ...(typeof run?.runBy === "string" && run.runBy.length > 0
        ? { userId: run.runBy }
        : {}),
    },
    injectionPorts,
  );
}

/**
 * S10 efficacy loop (cinatra#1368). Record a step's skill exposure +
 * attributable invocations against the vetted run. ONLY a server-resolved run
 * (the same handle that scopes personal-delta delivery and OBO minting) keys
 * the ledger; an unattributable call records nothing. Personal deltas (skill
 * id === the resolved delta's id) are kind 'custom'; every other delivered
 * skill is an installed catalog skill. Best-effort: ledger writes must never
 * fail a bridge run.
 */
function recordBridgeSkillUse(input: {
  run: { id: string } | null;
  injectedSkills: ResolvedInjectedSkillSet;
  exposures: readonly SkillExposureEntry[];
  invokedSkillIds: readonly string[];
  drops: readonly InjectedSkillDrop[];
}): void {
  const { run } = input;
  if (run?.id) {
    const runId = run.id;
    // The delta's identity now comes from the injected SET, not from a
    // separately-resolved row: it is a first-class member of the contract.
    const personalDeltaId =
      injectedPersonalDelta(input.injectedSkills)?.skillId ?? null;
    try {
      const exposures = input.exposures.map((e) => ({
        skillId: e.skillId,
        skillKind: (e.skillId === personalDeltaId ? "custom" : "installed") as SkillKind,
        deliveryMode: e.deliveryMode,
        invocationAttributable: e.invocationAttributable,
      }));
      if (exposures.length > 0) {
        recordSkillExposure({ runId, exposures });
      }
      // invokedSkillIds are attributable hosted shell reads — installed
      // catalog skills, always hosted_shell.
      for (const skillId of input.invokedSkillIds) {
        incrementSkillInvocation({
          runId,
          skillId,
          skillKind: "installed",
          deliveryMode: "hosted_shell",
        });
      }
      // cinatra#2091 S4: a skill the contract RESOLVED but did not deliver
      // (cap truncation, inline-budget overflow) is recorded with its reason
      // so the efficacy surface can tell "never delivered" apart from
      // "delivered and ignored".
      if (input.drops.length > 0) {
        recordSkillInjectionDrops({
          runId,
          drops: input.drops.map((d) => ({
            skillId: d.skillId,
            skillKind: (d.skillId === personalDeltaId
              ? "custom"
              : "installed") as SkillKind,
            reason: d.reason,
          })),
        });
      }
    } catch (err) {
      console.warn(
        `[llm-bridge] skill-efficacy ledger write failed for run ${runId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

// The bridge's answer to a step that answered a failure. WayFlow's ApiCallStep
// fails a step on any non-2xx answer; the runtime's loader reads this code and
// fails the step at once, without the retries it gives other non-2xx answers
// (docker/wayflow/agent_loader.py, _patch_api_call_step_bridge_token).
const STEP_DECLARED_FAILURE = "STEP_DECLARED_FAILURE";
// The step's code is cut at this many Unicode code points (the loader's count).
const STEP_FAILURE_CODE_MAX = 200;
// The caller's agent id is only a label in the log line, cut at this length
// (in code points).
const STEP_FAILURE_LOG_LABEL_MAX = 120;

/**
 * `value` cut after `max` Unicode code points. The runtime's loader counts code
 * points (python slices a string by code point), but `String.prototype.slice`
 * counts UTF-16 code units, so a cut that falls inside a character outside the
 * BMP would leave a lone high surrogate. A surrogate pair counts as ONE code
 * point and a lone surrogate counts as one, as python counts the same text once
 * it is decoded from JSON.
 */
function cutCodePoints(value: string, max: number): string {
  let end = 0;
  for (let counted = 0; counted < max && end < value.length; counted += 1) {
    end += (value.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  }
  return value.slice(0, end);
}

/**
 * A caller-given value as it may stand in a log line: cut at `max` code points
 * and JSON-escaped, so it stays ONE bounded quoted token on ONE line and can
 * neither flood the log nor forge another entry. JSON.stringify escapes the
 * quote, the backslash, every control character below U+0020 and a lone
 * surrogate; the DEL and C1 controls and the separators U+2028 and U+2029,
 * which it leaves raw, are escaped here as well.
 */
function logToken(value: string, max: number): string {
  return JSON.stringify(cutCodePoints(value, max)).replace(
    /[\u007f-\u009f\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * The label of a media-input call that names no agent (`agent_id` absent).
 * It names what core does here, the media road of this route, and is used for
 * the usage record, the provider log label and the declared-failure log line.
 * A call that names its agent keeps that name.
 */
const UNNAMED_MEDIA_CALLER_LABEL = "llm-bridge-media";

/**
 * A step's answer that ends the step FAILED, or null.
 *
 * A bridge step answers a failure in its own declared `error` output: an object
 * whose `code` is a non-empty string. That answer ends the step failed unless
 * the step's data lists the code in `completed_error_codes`. A successful answer
 * carries no `error`, a null one, or one with an empty `code` (a strict
 * structured-output schema makes every declared output appear, so a success
 * answers `error: { code: "", message: "" }`). Only the TOP-LEVEL `error` of an
 * object answer is read: an `error` nested in another output, and every answer
 * that is not a JSON object, are passed on unchanged as before. Only the code is
 * read, cut at STEP_FAILURE_CODE_MAX code points: the model's `message` is never
 * read.
 */
function readDeclaredStepFailure(
  parsed: unknown,
  completedCodes: readonly string[] | undefined,
): { code: string } | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const error = (parsed as { error?: unknown }).error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return null;
  const { code } = error as { code?: unknown };
  if (typeof code !== "string" || code.trim() === "") return null;
  if (completedCodes?.includes(code)) return null;
  return { code: cutCodePoints(code, STEP_FAILURE_CODE_MAX) };
}

/**
 * The step's code as the 422 body carries it: JSON-escaped without the quotes,
 * and every character outside printable ASCII written as a \uXXXX escape, so
 * it is ONE line of printable ASCII. This is the escape the runtime's loader
 * gives the code (docker/wayflow/agent_loader.py, StepDeclaredFailureError:
 * json.dumps, then DEL), for every string: a character outside the BMP is
 * written as the escapes of its surrogate pair, a lone surrogate as its own
 * escape, and U+2028 and U+2029 as escapes. The caller cuts the code first, by
 * code points, as the loader does (cutCodePoints).
 */
function stepCodeText(code: string): string {
  return JSON.stringify(code)
    .slice(1, -1)
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The body of the 422 STEP_DECLARED_FAILURE answer, members in this order. It
 * holds NO model text: a fixed sentence, the fixed code and the step's own code
 * (cut and escaped by stepCodeText). The model's message is never part of it.
 */
type DeclaredStepFailureBody = {
  error: string;
  code: string;
  stepErrorCode: string;
};

/**
 * The ONE outcome rule for a model's answer, read at EVERY branch of this route
 * that calls a model (the text path and both media-input paths): the body of
 * the 422 STEP_DECLARED_FAILURE answer when `said`, the answer as parsed by the
 * check of its outputs or else its text, is a JSON object whose top-level
 * `error` declares a failure the step does not list as completed
 * (readDeclaredStepFailure), else null and the branch answers as before. Text that is not JSON (a transcript, prose) is never a declared
 * failure. The log line names the bounded code and the caller's agent label,
 * each as one cut, JSON-escaped token (logToken). Neither the log line nor the
 * body names the model's message.
 *
 * The helper hands back a plain body, never a response: each branch returns it
 * itself as NextResponse.json(body, { status: 422 }), so every answer of this
 * route is built at the place that returns it.
 */
function declaredStepFailureBody(
  said: unknown,
  completedCodes: readonly string[] | undefined,
  agentLabel: string,
): DeclaredStepFailureBody | null {
  let parsed = said;
  if (typeof said === "string") {
    try {
      parsed = JSON.parse(said);
    } catch {
      return null;
    }
  }
  const declaredFailure = readDeclaredStepFailure(parsed, completedCodes);
  if (!declaredFailure) return null;
  console.warn(
    `[llm-bridge] step answered the error code ` +
      `${logToken(declaredFailure.code, STEP_FAILURE_CODE_MAX)} ` +
      `(agent=${logToken(agentLabel, STEP_FAILURE_LOG_LABEL_MAX)}); ` +
      `its data does not list the code ` +
      `as completed, so the step ends failed (422 ${STEP_DECLARED_FAILURE}).`,
  );
  return {
    error: "The step answered a failure",
    code: STEP_DECLARED_FAILURE,
    stepErrorCode: stepCodeText(declaredFailure.code),
  };
}

/** The body of the 422 answer that stops a step whose answer does not hold its declared outputs. */
function outputMismatchBody(mismatch: string, agentLabel: string) {
  console.warn(
    `[llm-bridge] ${mismatch} (agent=${logToken(agentLabel, STEP_FAILURE_LOG_LABEL_MAX)}) ` +
      `(422 ${STEP_OUTPUT_MISMATCH})`,
  );
  return {
    error: "The step's answer does not hold its declared outputs",
    code: STEP_OUTPUT_MISMATCH,
    message: mismatch,
  };
}

function warnOfRemovedFields(removed: readonly string[] | undefined): void {
  if (removed?.length) {
    console.warn(`[llm-bridge] left out fields no output declares, in ${logToken(removed.join(", "), STEP_FAILURE_LOG_LABEL_MAX)}`);
  }
}

function toPersonalDelta(
  skill: unknown,
  isDeliverable?: (skillId: string) => boolean,
): InjectionPersonalDelta | null {
  if (!skill || typeof skill !== "object") return null;
  const record = skill as { id?: unknown; content?: unknown; revisionId?: unknown };
  const skillId = typeof record.id === "string" ? record.id : "";
  const content = typeof record.content === "string" ? record.content : "";
  if (skillId === "" || content.trim() === "") return null;
  if (isDeliverable && !isDeliverable(skillId)) return null;
  return {
    skillId,
    content,
    revisionId: typeof record.revisionId === "string" ? record.revisionId : null,
  };
}


/**
 * cinatra#3745: the source read that comes before EVERY provider call of a run
 * (the text road and each media road). It proves that a run-bound call's
 * verified executing source is still current: a run re-dispatched since the
 * entry check is refused, and any failure of that read (a refusal, a store
 * error) answers the entry check's fixed 403 `run_source_mismatch`, never its
 * text. Optional model steps get Cinatra's marked reads and the web search.
 * Media calls only verify the source. A run-bound call without a
 * verified executing source is offered no tool; a call with no resolved run is
 * not restricted here.
 */
async function readRunPolicyBeforeProvider(
  run: { id: string; orgId?: string | null } | null,
  verifiedExecutedSource: VerifiedExecutedRunSource | undefined,
  invocation: string | null | undefined,
  ownServers?: WeakSet<LlmMcpServerTool>,
): Promise<{ refused: Response; stepToolPolicy?: undefined } |
  { refused: null; stepToolPolicy: StepToolOfferPolicy | undefined; filed?: FiledAnswer }> {
  if (!run) return { refused: null, stepToolPolicy: undefined };
  if (!verifiedExecutedSource) return { refused: null, stepToolPolicy: { kind: "declared", tools: [] } };
  let source: string;
  let insideOptionalStep: boolean;
  try {
    ({ source } = await readCurrentRunStepToolPolicy(run.id, run.orgId!, verifiedExecutedSource));
    insideOptionalStep = readTrustedOptionalModelStep(source, verifiedExecutedSource.stepId);
  } catch {
    return { refused: NextResponse.json({ error: "Executing source could not be verified", code: "run_source_mismatch" }, { status: 403 }) };
  }
  const filesAnswer = filedAnswerOutputs(source, verifiedExecutedSource.stepId).length > 0;
  if (filesAnswer && !invocation) {
    return { refused: NextResponse.json({ error: "The step's answer could not be prepared for filing", code: "filed_answer_unavailable" }, { status: 503 }) };
  }
  let stepToolPolicy: StepToolOfferPolicy = { kind: "undeclared" };
  if (insideOptionalStep && ownServers) {
    const tools = await import("@/lib/mcp-server")
      .then((m) => m.listAgentRunServedReadOnlyToolNames(run.id))
      .catch(() => []);
    // Only the delegated server uses the run's registration plan.
    stepToolPolicy = {
      kind: "declared", tools, builtinTools: READ_ONLY_STEP_BUILTIN_TOOLS,
      ownServer: (server) => ownServers.has(server),
    };
  }
  return filesAnswer && invocation ? { refused: null, stepToolPolicy, filed: { source, invocation } } : { refused: null, stepToolPolicy };
}

type FiledAnswer = { source: string; invocation: string };

// cinatra#6472: an answer the run's flow hands to a filing step is recorded, so that step can file only it. What is
// recorded is read back from the finished response, so it is what goes out. A record that cannot be written does not
// fail this step: the filing step then finds none and is refused.
async function recordFiledAnswer(
  verifiedExecutedSource: VerifiedExecutedRunSource | undefined,
  filed: FiledAnswer | undefined,
  response: Response,
): Promise<void> {
  if (!verifiedExecutedSource || !filed) return;
  try {
    const { contextId, executionAttemptId, stepId } = verifiedExecutedSource;
    await rememberFiledAnswer({ ...filed, contextId, executionAttemptId, stepId, answer: await response.clone().json() });
  } catch {
    console.warn("[llm-bridge] the answer of a model step could not be recorded for the step that files it");
  }
}

/** cinatra#4762: a publishing call holds its released decision until its answer is built, whatever it is
 *  (publishCallAllowed), so no output or review of its run is written while its effect runs. The release is awaited
 *  before the answer goes back: the run's next node cannot write while it is still pending. A release that cannot be
 *  written is logged and the answer still goes back, since the call's effect has already happened. */
export async function POST(req: Request): Promise<Response> {
  const releases: Array<() => Promise<void>> = [];
  try {
    return await handleBridge(req, (release) => { releases.push(release); });
  } catch (error) {
    if (isSkillNotInstalled(error) || error instanceof ChosenSkillNotDeliverableError) {
      return NextResponse.json({ code: error.code, error: error.message }, { status: 422 });
    }
    throw error;
  } finally {
    for (const release of releases) await release();
  }
}

async function handleBridge(req: Request, holdRelease: (release: () => Promise<void>) => void): Promise<Response> {
  // Dual auth: bridge token (WayFlow TS) OR Bearer JWT (Python containers).
  let bridgeActorContext: ActorContext | undefined;
  const isBridgeAuthorized = isAuthorizedBridgeRequest(req);
  if (!isBridgeAuthorized) {
    const jwtAuthed = await verifyLangGraphBridgeToken(req);
    if (!jwtAuthed.ok) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    bridgeActorContext = jwtAuthed.actorContext;
  }
  // Bridge-token path: WayFlow calls us as an external A2A agent. Build a
  // minimal actor frame so the fail-closed authz gate passes.
  if (!bridgeActorContext) {
    bridgeActorContext = {
      principalType: "ExternalA2AAgent",
      principalId: "wayflow-bridge",
      authSource: "a2a",
      policyVersion: POLICY_VERSION,
    };
  }

  const rawBody = await req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid request body", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const body = parsed.data;

  // ---------------------------------------------------------------------------
  // #1193 RUN-IDENTITY GATE — runs BEFORE dispatch resolution, the media branch,
  // skill loading and any provider call.
  //
  // Placement is load-bearing. The media-input branch below RETURNS a
  // response of its own, so an identity check placed after it would never run for
  // those requests: a caller could claim `agent_run_id` with no credential, have
  // the provider actually execute, and receive 200 with the claim silently
  // dropped. That is the "claimed identity downgraded" shape the run-token spine
  // exists to remove, so the gate is hoisted above every dispatch path.
  // ---------------------------------------------------------------------------
  // #1193 run-token spine (W3) — resolve the run TOKEN-FIRST off the ONE
  // dispatch-minted credential before the legacy context-id / dispatcher-signed
  // binding channels. The loader attaches X-Cinatra-Run-Token on the host-
  // anchored llm-bridge call (a per-task ContextVar the OAS author cannot
  // write); the verifier hashes it and resolves the run by the unique index
  // (never a body id). Semantics, mirroring the context route (W2) and the
  // durable-binding posture (#1195):
  //   - token ABSENT            ⇒ the legacy context-id + binding paths below
  //                               run UNCHANGED (additive + reversible against
  //                               the not-yet-rebuilt WayFlow image);
  //   - token PRESENT+resolved  ⇒ it selects the run; a co-present context-id
  //                               MUST name the same run or OBO is refused;
  //   - token PRESENT+unresolvable (or a probe/re-read divergence) ⇒ FAIL
  //                               CLOSED: suppress the weaker context-id +
  //                               binding channels and degrade to the anonymous
  //                               machine-token path — never downgrade a
  //                               tampered token to a forgeable selector.
  let runFromToken: Awaited<ReturnType<typeof readAgentRunById>> = null;
  let tokenResolvedRunId: string | undefined;
  let runTokenInvalid = false;
  // Only consult the verifier when the loader actually attached the credential
  // on this host-anchored call. A null/empty header is the "absent" case — the
  // legacy context-id + binding paths below then run entirely UNCHANGED
  // (additive + reversible against the not-yet-rebuilt WayFlow image).
  const rawRunToken = isBridgeAuthorized
    ? req.headers.get(RUN_TOKEN_HEADER)
    : null;
  if (rawRunToken) {
    const tokenResult = await verifyRunToken(rawRunToken, readAgentRunByTokenHash);
    if (tokenResult.ok) {
      try {
        // Re-read the FULL row by the SERVER-DERIVED id (the unique-index probe
        // returns {id,orgId,runBy} only; the resolver ports + the OBO mint need
        // the whole record). Deny on any divergence between the probe and the
        // fresh read (fail closed) — never a body id.
        const runById = await readAgentRunById(tokenResult.run.id);
        if (
          runById &&
          runById.id === tokenResult.run.id &&
          runById.orgId === tokenResult.run.orgId &&
          runById.runBy === tokenResult.run.runBy
        ) {
          runFromToken = runById;
          tokenResolvedRunId = runById.id;
        } else {
          runTokenInvalid = true;
        }
      } catch {
        runTokenInvalid = true;
      }
    } else if (tokenResult.reason === "unresolvable") {
      // Present-but-unresolvable ⇒ fail closed (a non-empty token that hashes to
      // no row is tampering / a bug, never a legacy dispatch).
      runTokenInvalid = true;
    }
  }

  // A request that CLAIMS a run must prove it. Enforced for BOTH auth modes: the
  // token is only READ on the bridge-authorized path (a JWT-authed third-party
  // peer is not a first-party WayFlow task and cannot present a run credential),
  // so a JWT request naming a run can never satisfy this and is refused here
  // rather than served unattributed.
  //
  // A request that claims NO run is unaffected — it has no identity to lose.
  const claimsRun =
    typeof body.agent_run_id === "string" && body.agent_run_id.length > 0;
  if (claimsRun && !runFromToken) {
    const code = runTokenInvalid ? "run_token_unresolvable" : "run_token_absent";
    console.warn(
      `[llm-bridge-run-select] REFUSED code=${code} ` +
        `claimed=${String(body.agent_run_id).slice(0, 64)} ` +
        `bridge-auth=${isBridgeAuthorized}`,
    );
    return NextResponse.json(
      { error: "Run identity could not be verified", code },
      { status: 403 },
    );
  }

  // The auth-injected X-Cinatra-A2A-Context-Id header is RETIRED as a run
  // SELECTOR (#1193) but is still read as a CROSS-CHECK: the two dispatch-owned
  // bindings must never disagree. The header itself stays on the wire — other
  // surfaces (the passthrough / auditor bridge-run binding) and the #907
  // per-node context attestation still require it.
  const a2aContextId = req.headers.get("x-cinatra-a2a-context-id");
  let runFromContextId: Awaited<ReturnType<typeof readAgentRunByContextId>> =
    null;
  let contextIdUnresolved = false;
  // cinatra#4150 — a context lookup that FAILED is refused below even when no token
  // resolved a run: the context-id would have been the run the publish check asks
  // about, so a read fault must not let the call go on as a call of no run.
  let contextLookupFailed = false;
  // cinatra#4150 — the context-id is read only on the bridge-token path. A bearer
  // (JWT) caller carries no organization the run could be bound to, and its call
  // can never act as a run (runForPorts is the token's run, read only on the
  // bridge path), so its context header selects nothing and is not looked up: the
  // answer cannot depend on whether another organization's run exists.
  if (a2aContextId && isBridgeAuthorized) {
    try {
      runFromContextId = await readAgentRunByContextId(a2aContextId);
      // PRESENT-but-unresolvable is a POSITIVE conflict signal, not "no
      // cross-check": the header is dispatch-owned, so a value that names no run
      // means the request is corrupt or forged. Treating it as absent would let
      // it fail OPEN — the context routes already 403 this exact shape.
      contextIdUnresolved = runFromContextId === null;
    } catch {
      // A lookup FAILURE is likewise not evidence of agreement — fail closed.
      contextIdUnresolved = true;
      contextLookupFailed = true;
    }
  }

  // BOTH disagreement cases are decided HERE, not later. They must clear the
  // gate before any provider can be reached: the media-input branch below
  // returns its OWN response, so a disagreement resolved after it would have
  // already uploaded and called the model.
  //
  // `bodyRunMismatch` — the caller asserted one run while authenticating as
  // another. The credential outranks the body id, so this could never MISselect;
  // it is refused because asserting a foreign run is a forgery signal, and the
  // context routes 403 the identical shape.
  //
  // `runTokenDivergent` — a co-present context-id names a different run. This is
  // checked even when the body claims NO run: two dispatch-owned bindings
  // disagreeing is a corrupt or forged request either way, and letting it
  // proceed "anonymously" would silently drop a real conflict.
  const bodyRunMismatch =
    claimsRun && !!runFromToken && body.agent_run_id !== runFromToken.id;
  const runTokenDivergent =
    !!runFromToken &&
    (contextIdUnresolved ||
      (!!runFromContextId && runFromContextId.id !== runFromToken.id));
  if (bodyRunMismatch || runTokenDivergent || contextLookupFailed) {
    console.warn(
      `[llm-bridge-run-select] REFUSED code=run_mismatch ` +
        `claimed=${claimsRun ? String(body.agent_run_id).slice(0, 64) : "-"} ` +
        `body-mismatch=${bodyRunMismatch} token-divergent=${runTokenDivergent} ` +
        `context-lookup-failed=${contextLookupFailed}`,
    );
    return NextResponse.json(
      { error: "Run identity could not be verified", code: "run_mismatch" },
      { status: 403 },
    );
  }
  // The run of this call: the one the token proved, else the one the context-id
  // header names.
  const callRun = runFromToken ?? runFromContextId;
  // cinatra#7659: a run without a valid stored scope takes no model step, as it
  // makes no tool call of a flow step.
  if (callRun && !callRun.oboCeiling) {
    return NextResponse.json(
      { error: "This run has no valid stored scope, so it can take no step.", code: "run_scope_missing" },
      { status: 403 },
    );
  }

  // cinatra#3745 — the verified step of the calling model step. The flow
  // runtime signs the executing step's id over the run's context id with its
  // dedicated key. The step is read only on a call whose run token resolved a
  // run (a bridge-authorized call) and whose context-id header names that same
  // run, and only from the runtime's signed pair, verified with that context
  // id. The body and every other header are never read for a step. Without
  // source headers, an absent or unverified `s1` pair gives no step and changes
  // nothing else. A call that carries any source header (the attempt header
  // included) must have a run token that resolved a run and must present an
  // `s2` pair over the step, the attempt the calling task was sent under and
  // the executing source that verifies, with the context id naming that run,
  // and the run must be running under that attempt, the one that source is
  // bound to; otherwise it is refused (403 `run_source_mismatch`, a fixed
  // sentence) before any provider is reached, and the step is the proof's. A
  // call with source headers and without a resolved run (no run token, a run
  // token that resolves no run, or a bearer caller) is refused the same way:
  // the runtime sends source headers only with the run token, as on the
  // passthrough road, where every source-header call is verified.
  // A blank key is no key (cinatra#4154), for `s1` and `s2`, as on the passthrough road.
  const attestKey = process.env.CINATRA_CONTEXT_ATTEST_KEY;
  const stepAttestKey = attestKey && attestKey.trim() !== "" ? attestKey : null;
  let verifiedStepId =
    runFromToken && a2aContextId && runFromContextId?.id === runFromToken.id
      ? (verifyRunStepAttestation({
          key: stepAttestKey,
          contextId: a2aContextId,
          node: req.headers.get(RUN_STEP_NODE_HEADER),
          attestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER),
        }) ?? undefined)
      : undefined;

  let filedInvocation: string | null | undefined;
  let verifiedExecutedSource: VerifiedExecutedRunSource | undefined;
  // cinatra#3745: the publish decision the call was made under, signed beside the source-bound pair (s3). A call that
  // takes a claim below must name it (cinatra#6042).
  let verifiedPublishDecisionId: string | undefined;
  // cinatra#6469: the id of the one visit of the model step this call belongs to, signed beside the same pair (s4).
  let verifiedStepCallId: string | undefined;
  const namesPublishDecision = req.headers.get(RUN_PUBLISH_DECISION_HEADER) !== null ||
    req.headers.get(RUN_PUBLISH_DECISION_ATTESTATION_HEADER) !== null;
  const namesStepCall = req.headers.get(RUN_STEP_CALL_HEADER) !== null || req.headers.get(RUN_STEP_CALL_ATTESTATION_HEADER) !== null;
  if (req.headers.get(RUN_RAW_SOURCE_HEADER) !== null || req.headers.get(RUN_EXECUTED_SOURCE_HEADER) !== null ||
      req.headers.get(RUN_DECLARATION_SOURCE_HEADER) !== null || req.headers.get(RUN_EXECUTION_ATTEMPT_HEADER) !== null) {
    const sourceAttestation = verifySourceBoundRunStep({ key: stepAttestKey,
      contextId: a2aContextId, node: req.headers.get(RUN_STEP_NODE_HEADER),
      executionAttemptId: req.headers.get(RUN_EXECUTION_ATTEMPT_HEADER),
      attestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER),
      sourceSha256: req.headers.get(RUN_RAW_SOURCE_HEADER),
      executedSourceSha256: req.headers.get(RUN_EXECUTED_SOURCE_HEADER),
      declarationSourceSha256: req.headers.get(RUN_DECLARATION_SOURCE_HEADER) });
    try {
      if (!runFromToken || !sourceAttestation || !runFromToken.orgId || runFromContextId?.id !== runFromToken.id) throw new Error("source_binding_invalid");
      // Open before the attempt check so it covers this wait. A delayed call can open last and
      // clear a newer answer. If no record matches, filing is refused and the run must start again.
      filedInvocation = await openModelStepAnswer(sourceAttestation.contextId, sourceAttestation.executionAttemptId,
        sourceAttestation.stepId).catch(() => null);
      verifiedExecutedSource = await verifyRunExecutedSource(runFromToken.id, runFromToken.orgId, sourceAttestation);
      verifiedStepId = verifiedExecutedSource.stepId;
      // A call that names a publish decision must carry its valid signature over this same pair; else it is refused.
      if (namesPublishDecision) {
        const decision = verifyRunStepPublishDecision({ key: stepAttestKey, proof: sourceAttestation,
          publishDecisionId: req.headers.get(RUN_PUBLISH_DECISION_HEADER),
          attestation: req.headers.get(RUN_PUBLISH_DECISION_ATTESTATION_HEADER),
          stepAttestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER) });
        if (decision === null) throw new Error("publish_decision_invalid");
        verifiedPublishDecisionId = decision;
      }
      // The step call id is read the same way (cinatra#6469).
      if (namesStepCall) {
        const stepCall = verifyRunStepCall({ key: stepAttestKey, proof: sourceAttestation,
          stepCallId: req.headers.get(RUN_STEP_CALL_HEADER),
          attestation: req.headers.get(RUN_STEP_CALL_ATTESTATION_HEADER),
          stepAttestation: req.headers.get(RUN_STEP_ATTESTATION_HEADER) });
        if (stepCall === null) throw new Error("step_call_invalid");
        verifiedStepCallId = stepCall;
      }
    } catch {
      return NextResponse.json({ error: "Executing source could not be verified", code: "run_source_mismatch" }, { status: 403 });
    }
  } else if (namesPublishDecision || namesStepCall) {
    // Both are signed only beside a source-bound pair; a call that names one without that pair cannot prove it,
    // and is refused as a bad signature is, never served as a call that names none.
    return NextResponse.json({ error: "Executing source could not be verified", code: "run_source_mismatch" }, { status: 403 });
  }

  // cinatra#4150 — no publish without a released decision, enforced at the call,
  // before any provider is reached. The step is the verified step above, or none.
  const assignments = bridgeAssignments(runFromToken, body.agent_id);
  let claimedDecisionId: string | undefined;
  if (callRun && !(await publishCallAllowed(callRun, verifiedStepId, (release, claim) => {
    holdRelease(release);
    claimedDecisionId = claim?.decisionId;
  }))) {
    return NextResponse.json(
      { error: "This call waits for a publish decision.", code: "publish_not_released" },
      { status: 403 },
    );
  }
  // cinatra#6042 — a call that took a claim is a publishing step's call. It must carry the verified decision of
  // exactly that claim, as on the passthrough road, with the same answers; POST releases the claim.
  if (claimedDecisionId && verifiedPublishDecisionId !== claimedDecisionId) {
    return NextResponse.json(
      verifiedPublishDecisionId === undefined
        ? { error: "This publishing call carries no verified publish decision.", code: "publish_decision_missing" }
        : { error: "The publish decision of this call could not be verified.", code: "publish_decision_invalid" },
      { status: 403 },
    );
  }

  // cinatra#6310: a toolbox of a connector or of an outside server is handed to the provider, which then calls that
  // server itself. A test run works with Cinatra's own tools only, where its limits stand, so such a step is refused.
  const namesOutsideToolbox = body.toolbox_ids?.some((id) => id !== "cinatra-mcp" && !BUILT_IN_BRIDGE_TOOLS.has(id));
  if (callRun && namesOutsideToolbox && (await isTestAgentRun(callRun.id))) {
    return NextResponse.json(
      {
        error: "This agent is being tried out before its approval. Its steps use Cinatra's own tools only, so this step, which names another toolbox, was not run.",
        code: TEST_RUN_REFUSED,
      },
      { status: 403 },
    );
  }

  // ---------------------------------------------------------------------------
  // Provider-aware dispatch resolution.
  //
  // When body.cinatra_llm is undefined → kind: "passthrough" → legacy dispatch
  // path runs unchanged for backward compatibility.
  //
  // Otherwise → effectiveProvider resolution + capability gate + model gate
  // run in the helper. The helper returns:
  //   - "passthrough" (soft fallback OR no override at all)
  //   - "dispatch"    (call orchestration with explicit preferredProvider)
  //   - "error"       (400 model_provider_mismatch OR 503 capability_unsatisfiable)
  // ---------------------------------------------------------------------------
  // cinatra#6978: the step's provider is decided ONCE, here, from what it
  // declares and the tools it carries. Everything below runs `runtime` and
  // `dispatch` as decided and reads `needs`; nothing chooses a provider again.
  // The media road below still looks its adapter up itself.
  const decision = await resolveStepDispatch(
    { cinatraLlm: body.cinatra_llm, toolboxIds: body.toolbox_ids, hasMedia: body.media !== undefined, runId: body.agent_run_id },
    async (provider) => resolveProviderAdapter(provider).catch(() => null),
  );
  if (decision.refused) {
    return NextResponse.json(decision.refused.body, { status: decision.refused.status });
  }
  const { needs, dispatch, runtime: resolvedRuntime } = decision;
  // Cost-DoS defense: a call may name only a model that the active connector of
  // the provider answering it declares (cinatra#5115). The scripted test
  // runtime is no provider and declares none.
  if (
    body.model_id !== undefined &&
    resolvedRuntime.provider !== "scripted" &&
    !allowedModelIdsFor(resolvedRuntime.provider)?.includes(body.model_id)
  ) {
    return NextResponse.json(
      { error: "Unknown model_id", code: "UNKNOWN_MODEL_ID", model_id: body.model_id },
      { status: 400 },
    );
  }
  // Soft fallback log: single machine-parseable warn line.
  if (dispatch.kind === "passthrough" && dispatch.requestedProvider !== null) {
    console.warn(
      "[llm-bridge] preferredProvider %s unavailable, falling back to configured default",
      dispatch.requestedProvider,
    );
  }

  // cinatra#6978: a call that names no model runs on the model its run keeps for
  // the provider that answers it. Asked for directly before the model is called,
  // so a request that is refused before decides nothing. A call that names its
  // own model, or that belongs to no run, never touches what a run keeps.
  const namesModel = body.model_id !== undefined || body.cinatra_llm?.preferredModel !== undefined;
  const modelOfRun = async (
    provider: LlmProvider | null,
    currentDefault: () => Promise<string>,
  ): Promise<string | undefined> => {
    if (namesModel || !runFromToken || provider === null) return undefined;
    return keepRunModel(runFromToken.id, provider, currentDefault);
  };

  // ---------------------------------------------------------------------------
  // Media-input dispatch (skill-aware, telemetry-emitting). Activates ONLY
  // when all four gates are true:
  //   - dispatch.kind === "dispatch"  (caller declared cinatra_llm)
  //   - body.cinatra_llm?.capabilityRequired === "media_input"
  //   - the provider in play DECLARES media_input (cinatra#5113: the gate
  //     asks what the provider can do, never which provider it is; under the
  //     build-known catalog only one provider declares it, so this is
  //     behaviour-identical to the former provider-id check)
  //   - body.media !== undefined
  // When any gate fails, body.media is silently ignored — the legacy text
  // dispatch handles the request via body.user.
  // ---------------------------------------------------------------------------
  const forRunSkills = <T>(work: () => T) => withRunSkillOrganization(runFromToken?.orgId, work);
  const wantsMediaInput =
    dispatch.kind === "dispatch" &&
    body.cinatra_llm?.capabilityRequired === "media_input" &&
    canProviderSatisfyCapability(dispatch.effectiveProvider, "media_input") &&
    body.media !== undefined;

  // A schema the step wrote itself wins, as in the flow loader.
  const openOutputSchema =
    !body.output_schema && isPlainSchema(body.open_output_schema) ? body.open_output_schema : undefined;

  if (wantsMediaInput && dispatch.kind === "dispatch" && body.media) {
    // SSRF defense-in-depth. Validate upfront before any LLM/fetch work
    // runs. Errors propagate to the outer try/catch below, which logs and
    // clears run context.
    let safeUrl: URL;
    try {
      safeUrl = validateExternalUrl(body.media.url);
    } catch (err) {
      if (err instanceof BridgeUrlError) {
        return NextResponse.json(
          { error: err.message, code: err.code, url: body.media.url },
          { status: 400 },
        );
      }
      throw err;
    }
    try {
    // The provider's adapter, resolved ONCE before any decision or fetch
    // (cinatra#5113): its own statement says which media types it accepts by
    // file and which hosts' URLs it reads itself. An adapter that is not
    // available is refused here, before the media is fetched.
    const adapter = await resolveProviderAdapter(dispatch.effectiveProvider);
    if (!adapter) {
      return NextResponse.json(
        {
          error: "preferred_provider_unavailable",
          code: "PREFERRED-PROVIDER-UNAVAILABLE",
          requestedProvider: dispatch.effectiveProvider,
        },
        { status: 503 },
      );
    }
    // Fails closed: an adapter that states nothing accepts no media type and
    // reads no URL itself.
    const mediaInput = readMediaInputStatement(adapter);

    // SKILL.md content reaches the provider via `system`. SKILL goes first
    // (it carries the agent's instructions); any caller-supplied body.system
    // is appended for supplementary context.
    const ownSkill = await forRunSkills(() => resolveBridgeSkillContent(body, runFromToken, assignments));
    // cinatra#6800: the skills chosen at run start or assigned by a person, by
    // the text road's own resolution. A media call runs no tool loop and
    // `generateFromMediaFile` takes text only, so they arrive as instruction
    // text: the delivery the text road uses for an inline provider, within the
    // one per-request budget the agent's own skill has already drawn on.
    const injectedSkills = await forRunSkills(() => resolveBridgeInjectedSkills({
      agentId: body.agent_id,
      assignments,
      run: runFromToken,
      declaredEdgeSkillId: ownSkill.declaredEdgeSkillId,
      alreadyDeliveredSkillIds: new Set(ownSkill.skillIds),
    }));
    const injected = isEmptyInjectedSkillSet(injectedSkills)
      ? null
      : await forRunSkills(() => deliverInjectedSkillsInline({
          set: injectedSkills,
          readSkillRevisionFiles: readRevisionBundleFromDatabase,
          budgetBytes: Math.max(
            0,
            resolveInlineSkillBudgetBytes(process.env) -
              Buffer.byteLength(ownSkill.content, "utf8"),
          ),
        }));
    const recordMediaSkillUse = () =>
      recordBridgeSkillUse({
        run: runFromToken,
        injectedSkills,
        exposures: injected?.exposure ?? [],
        invokedSkillIds: [],
        drops: [...injectedSkillDrops(injectedSkills), ...(injected?.dropped ?? [])],
      });
    const mediaSystem = [ownSkill.content, body.system ?? "", injected?.systemContext ?? ""]
      .filter((s) => s && s.length > 0)
      .join("\n\n");
    const combinedSystem = requiresOutputs(openOutputSchema) ? systemWithOpenOutputs(mediaSystem, openOutputSchema) : mediaSystem;

    const dispatchPreferredModel = dispatch.preferredModel;
    const dispatchRequestedProvider = dispatch.requestedProvider;
    // What the metering seam cannot infer for this branch: which agent is
    // spending, and which provider the dispatcher resolved.
    const mediaCallerLabel = body.agent_id ?? UNNAMED_MEDIA_CALLER_LABEL;
    const mediaUsageAttribution = {
      agentLabel: mediaCallerLabel,
      skillLabel: injected?.exposure[0]?.skillId ?? null,
      // Passed through UNCHANGED. A caller that set `capabilityRequired`
      // without `preferredProvider` expressed no preference, and defaulting the
      // column to the effective provider would record one — inflating the requested-vs-
      // effective honor rate the column exists to measure.
      requestedProvider: dispatchRequestedProvider,
      effectiveProvider: dispatch.effectiveProvider,
    } as const;

    // Decided by the URL's host only, never by the caller's `kind`: a host the
    // adapter states it reads itself (`isUrlHostListed`, an exact comparison).
    const isNativelyRead = isUrlHostListed(body.media.url, mediaInput.urlHosts);

    if (isNativelyRead) {
      // Native-URL branch — the URL goes unread to the provider's text
      // adapter.generate path, which reads it itself.
      const nativeUrlRead = await readRunPolicyBeforeProvider(runFromToken, verifiedExecutedSource, filedInvocation);
      if (nativeUrlRead.refused) return nativeUrlRead.refused;
      const nativeUrlRunModel = await modelOfRun(dispatch.effectiveProvider, async () => adapter.defaultModel);
      const result = await withUsageAttribution(mediaUsageAttribution, () =>
        adapter.generate({
          system: combinedSystem,
          prompt: body.media!.url,
          model: dispatchPreferredModel ?? nativeUrlRunModel,
          maxSteps: 1,
        }),
      );
      recordMediaSkillUse();
      const nativeUrlAnswer = readMediaAnswer(result.text ?? "", body.output_schema, openOutputSchema);
      const nativeUrlFailure = declaredStepFailureBody(
        nativeUrlAnswer.said,
        body.completed_error_codes,
        mediaCallerLabel,
      );
      if (nativeUrlFailure) return NextResponse.json(nativeUrlFailure, { status: 422 });
      warnOfRemovedFields(nativeUrlAnswer.removed);
      if (nativeUrlAnswer.mismatch) {
        return NextResponse.json(outputMismatchBody(nativeUrlAnswer.mismatch, mediaCallerLabel), { status: 422 });
      }
      const response = NextResponse.json(nativeUrlAnswer.answer);
      await recordFiledAnswer(verifiedExecutedSource, nativeUrlRead.filed, response);
      return response;
    }

    // File branch — fetch + stream-count + upload + transcribe.
    // Use safeFetch (undici dispatcher with validated DNS lookup callback).
    // The lookup that validates IS the lookup the socket uses, closing the
    // validate-then-fetch TOCTOU window.
    let fetched: Response;
    try {
      fetched = await safeFetch(safeUrl, { method: "GET" });
    } catch (err) {
      if (err instanceof BridgeUrlError) {
        return NextResponse.json(
          { error: err.message, code: err.code, url: body.media.url },
          { status: 400 },
        );
      }
      return NextResponse.json(
        {
          error: "media_fetch_failed",
          code: "MEDIA-FETCH-FAILED",
          url: body.media.url,
          detail: err instanceof Error ? err.message : String(err),
        },
        { status: 400 },
      );
    }
    if (!fetched.ok) {
      return NextResponse.json(
        {
          error: "media_fetch_failed",
          code: "MEDIA-FETCH-FAILED",
          status: fetched.status,
          url: body.media.url,
        },
        { status: 400 },
      );
    }

    // Fast path: trust Content-Length when it's present and finite.
    const contentLengthHeader = fetched.headers.get("content-length");
    const advertisedLength = Number(contentLengthHeader ?? "");
    if (
      contentLengthHeader !== null &&
      Number.isFinite(advertisedLength) &&
      advertisedLength > MEDIA_MAX_BYTES
    ) {
      return NextResponse.json(
        {
          error: "media_too_large",
          code: "MEDIA-SIZE-EXCEEDED",
          contentLength: advertisedLength,
          max: MEDIA_MAX_BYTES,
        },
        { status: 413 },
      );
    }

    // Stream path: handles missing/untrusted Content-Length.
    const streamResult = await streamFetchWithSizeCap(fetched, MEDIA_MAX_BYTES);
    if (!streamResult.ok) {
      return NextResponse.json(
        {
          error: "media_too_large",
          code: "MEDIA-SIZE-EXCEEDED",
          bytesSeen: streamResult.bytesSeen,
          max: MEDIA_MAX_BYTES,
        },
        { status: 413 },
      );
    }

    // Derive the MIME and require it to be one the adapter states it accepts.
    const mimeType = inferMimeTypeFromUrlOrHeader(
      body.media.url,
      fetched.headers.get("content-type"),
      mediaInput.mimeTypes,
    );
    if (!mimeType || !mediaInput.mimeTypes.has(mimeType)) {
      return NextResponse.json(
        {
          error: "unsupported_media_type",
          code: "MEDIA-MIME-UNSUPPORTED",
          contentType: fetched.headers.get("content-type"),
          inferredMimeType: mimeType ?? null,
          allowlist: Array.from(mediaInput.mimeTypes),
        },
        { status: 400 },
      );
    }

    // Upload → generate → emit telemetry → best-effort delete.
    if (!adapter.uploadFile || !adapter.generateFromMediaFile) {
      return NextResponse.json(
        {
          error: "preferred_provider_unavailable",
          code: "PREFERRED-PROVIDER-UNAVAILABLE",
          requestedProvider: dispatch.effectiveProvider,
        },
        { status: 503 },
      );
    }
    const filename =
      body.media.url.split("/").pop()?.split("?")[0] || "media-input";
    const uploadRead = await readRunPolicyBeforeProvider(runFromToken, verifiedExecutedSource, filedInvocation);
    if (uploadRead.refused) return uploadRead.refused;
    const fileRef = await adapter.uploadFile({
      content: streamResult.bytes,
      filename,
      mimeType,
    });

    try {
      // fileRef.id is the provider's own file reference from uploadFile;
      // the same adapter's generateFromMediaFile accepts it as mediaFileUri.
      const fileRead = await readRunPolicyBeforeProvider(runFromToken, verifiedExecutedSource, filedInvocation);
      if (fileRead.refused) return fileRead.refused;
      const fileRunModel = await modelOfRun(dispatch.effectiveProvider, async () => adapter.defaultModel);
      const result = await withUsageAttribution(mediaUsageAttribution, () =>
        adapter.generateFromMediaFile!({
          system: combinedSystem,
          mediaFileUri: fileRef.id,
          mimeType,
          model: dispatchPreferredModel ?? fileRunModel,
          logLabel: mediaCallerLabel,
        }),
      );
      recordMediaSkillUse();
      const fileAnswer = readMediaAnswer(result.text ?? "", body.output_schema, openOutputSchema);
      const fileFailure = declaredStepFailureBody(
        fileAnswer.said,
        body.completed_error_codes,
        mediaCallerLabel,
      );
      if (fileFailure) return NextResponse.json(fileFailure, { status: 422 });
      warnOfRemovedFields(fileAnswer.removed);
      if (fileAnswer.mismatch) {
        return NextResponse.json(outputMismatchBody(fileAnswer.mismatch, mediaCallerLabel), { status: 422 });
      }
      const response = NextResponse.json(fileAnswer.answer);
      await recordFiledAnswer(verifiedExecutedSource, fileRead.filed, response);
      return response;
    } finally {
      if (adapter.deleteFile) {
        adapter
          .deleteFile(fileRef)
          .catch((err) =>
            console.warn("[llm-bridge] adapter.deleteFile failed", err),
          );
      }
    }
    } catch (err) {
      // Catch-all for the media branch so uploadFile / generateFromMediaFile /
      // safeFetch failures are logged and the response carries a structured
      // code. The run context isn't set until later in the route, so no
      // cleanup is needed here.
      console.error("[llm-bridge] media branch failed:", err);
      if (isSkillNotInstalled(err) || err instanceof ChosenSkillNotDeliverableError) return NextResponse.json({ code: err.code, error: err.message }, { status: 422 });
      if (err instanceof BridgeUrlError) {
        return NextResponse.json(
          { error: err.message, code: err.code, url: body.media?.url ?? null },
          { status: 400 },
        );
      }
      return NextResponse.json(
        {
          error: "media_branch_failed",
          code: "MEDIA-BRANCH-FAILED",
          detail: err instanceof Error ? err.message : String(err),
        },
        { status: 500 },
      );
    }
  }

  // cinatra#2910 — the runtime the resolver returned may be the DETERMINISTIC
  // TEST runtime (scripted), which is not a provider: it has no capability
  // matrix and no usage identity. The reads below that are keyed on a PROVIDER
  // id take this value instead, so a scripted run reports no provider rather
  // than a fabricated one. The scripted runtime is only constructible under the
  // test flag AND an explicit development runtime (the resolver asserts it), so
  // this is `null` on every real install.
  const resolvedRuntimeProvider: LlmProvider | null =
    resolvedRuntime.provider === "scripted" ? null : resolvedRuntime.provider;

  const maxSteps = Math.min(body.max_steps ?? 6, MAX_BRIDGE_STEPS);

  // ---------------------------------------------------------------------------
  // Extra tools: explicit skill_source_path takes precedence; falls back to
  // the conventional agents/<agent_id>/skills/<agent_id>/SKILL.md discovery.
  // Path traversal guard: must be under an allowed skill root and end with SKILL.md.
  // ---------------------------------------------------------------------------
  const extraTools: LlmTool[] = [];
  // cinatra#2091 S4: catalog skill ids this route mounts through its OWN shell
  // channel below. The injection contract must not ALSO deliver them — the same
  // bytes would reach the model twice and consume two of the eight cap slots.
  const bridgeMountedSkillIds = new Set<string>();

  // Both branches (explicit skill_source_path and auto-discovery via agent_id)
  // feed into the same path.relative containment check below, so a malicious
  // agent_id like "../../etc" is also rejected.
  //
  // Auto-discovery probes the canonical layout first
  // (<installDir>/cinatra-ai/<slug>/skills/<slug>/SKILL.md), then the
  // fallback layout (<installDir>/<slug>/skills/<slug>/SKILL.md).
  const autoDiscoverSkillPath = discoverBridgeSkillPath;
  // Slug guard for body.agent_id (defense-in-depth on top
  // of the path.relative containment check below). Matches the pattern in
  // packages/agents/src/mcp/handlers.ts so all agent-id-shaped inputs share
  // the same guard. Non-string inputs are filtered by the Zod schema; empty
  // strings ("") pass schema validation but are filtered by the truthiness
  // check at `body.agent_id && !agentIdLooksLikePath` below.
  const agentIdLooksLikePath =
    typeof body.agent_id === "string" &&
    (body.agent_id.includes("..") ||
      body.agent_id.includes("/") ||
      body.agent_id.includes("\\"));
  // An explicit path chooses the text. Assignments still use the run's package.
  const agentPackageName = body.agent_id
    ? await readRunAgentPackageName(runFromToken, body.agent_id)
    : undefined;
  let candidateSkillPath = body.skill_source_path
    ? body.skill_source_path
    : body.agent_id && !agentIdLooksLikePath
      ? autoDiscoverSkillPath(body.agent_id, agentPackageName)
      : "";
  // Declared-edge projection (cinatra#2090 S3, epic #2086). The separation rule
  // moves a genuine knowledge bundle OUT of the producing extension into its own
  // `kind:"skill"` package, reached by a declared `cinatra.dependencies` edge.
  // The co-located probe above cannot see that bundle (it lives under the
  // PROVIDER's dir, not the agent's), so the edge is resolved here and its
  // provider identity is carried to the mount below — the skillId must be the
  // one the catalog knows the provider's bundle by, never a name derived from
  // the consumer's path. Consulted ONLY on a co-located miss, so an extension
  // that still ships its own bundle keeps resolving byte-identically.
  let declaredSkillEdge: Awaited<
    ReturnType<typeof resolveDeclaredSkillEdgeForExtensionDir>
  > = null;
  if (
    !body.skill_source_path &&
    body.agent_id &&
    !agentIdLooksLikePath &&
    !existsSync(candidateSkillPath)
  ) {
    declaredSkillEdge = await resolveAgentDeclaredSkillEdge(body.agent_id, agentPackageName);
    if (declaredSkillEdge) candidateSkillPath = declaredSkillEdge.sourcePath;
  }

  if (candidateSkillPath) {
    const matched = await forRunSkills(() => bridgeInstallation(candidateSkillPath, declaredSkillEdge, !!body.skill_source_path));
    candidateSkillPath = matched.entry?.sourcePath ?? candidateSkillPath;
    // Path traversal containment against the allowed skill roots (dev tree OR
    // the agent runtime mount — cinatra#793).
    // realpathSync resolves symlinks so a symlink inside a root pointing
    // outside it is caught by the path.relative check.
    // Falls back to lexical path.resolve when the path doesn't exist yet
    // (existsSync below will reject it anyway).
    let resolvedPath: string;
    try {
      resolvedPath = realpathSync(path.resolve(candidateSkillPath));
    } catch {
      resolvedPath = path.resolve(candidateSkillPath);
    }
    if (
      matched.deliverable &&
      candidateSkillPath.endsWith("SKILL.md") &&
      (matched.entry || isInsideBridgeSkillRoots(resolvedPath)) &&
      existsSync(resolvedPath)
    ) {
      const skillDirPath = path.dirname(resolvedPath);
      const skillSlug = path.basename(skillDirPath);
      // SKILL MOUNTING IS MODEL-INDEPENDENT HERE (cinatra#2094 F11).
      // This route used to skip mounting the skill tool entirely when the
      // agent's `preferredModel` was hosted-shell-incompatible (issue #47's
      // `400 Tool 'shell' is not supported with gpt-5`). That gate is retired:
      // the model-aware decision belongs to the PROVIDER ADAPTER, which already
      // owns it and, for a shell-incompatible model, emits the restricted NAMED
      // `skill_file_read` function tool instead of the hosted shell (exec-plane
      // S2's singular-native-shell rule, cinatra#1707). So no `type:"shell"` can
      // reach such a model, and gating here only produced a SILENT
      // no-delivery — the agent ran without its SKILL.md while reporting
      // success.
      {
        // Bridge-side preflight: register the auto-discovered SKILL.md into
        // the catalog so its on-disk copy lives under the default
        // `data/skills` root — matching the chat path's
        // `ensureChatSkillRegistered`. This closes the bridge↔chat asymmetry
        // and eliminates the prior need to widen `readSkillFileContent`'s
        // containment with `allowedRoots`.
        // Scope-derived multi-vendor package name (cinatra#1196): the vendor is
        // read from the resolved path's projection shape, not a `/cinatra-ai/`
        // substring. First-party canonical paths still yield `@cinatra-ai/<slug>`
        // byte-identically; an operator/third-party `<mount>/<vendor>/<slug>/…`
        // now yields `@<vendor>/<slug>` instead of collapsing to a bare slug.
        const { packageName, skillId } = bridgeSkillIdentity(declaredSkillEdge, resolvedPath);
        let mountedSourcePath = resolvedPath;
        let mountedDirectoryPath = skillDirPath;
        if (!matched.entry) {
          try {
            const registered = await registerExtensionSkill({
              skillId,
              packageName,
              skillMdPath: resolvedPath,
            });
            mountedSourcePath = registered.sourcePath;
            mountedDirectoryPath = path.dirname(registered.sourcePath);
          } catch (err) {
            console.warn(
              `[bridge] registerExtensionSkill failed for ${skillId}; falling back to direct extension path:`,
              (err as Error).message,
            );
          }
        }
        const mountedSkillIds = ownSkillIds(matched.catalogSkillId, skillId);
        for (const id of mountedSkillIds) bridgeMountedSkillIds.add(id);
        let chosen: PinnedSkillRevision | null;
        try {
          chosen = matched.entry ? null : await readChosenOwnSkill(runFromToken, mountedSkillIds, assignments);
        } catch (err) {
          if (isSkillNotInstalled(err) || err instanceof ChosenSkillNotDeliverableError) throw err;
          // The step stops and says why, as an unreadable injected skill does below.
          const detail = err instanceof Error ? err.message : "Internal server error";
          console.error("[llm-bridge] the agent's own chosen skill cannot be delivered:", err);
          return NextResponse.json({ error: "Internal server error", detail }, { status: 500 });
        }
        extraTools.push(
          createLocalSkillShellTool({
            mountedSkills: [
              {
                // cinatra#6456: the catalog id (attribution and exposure), not the folder slug.
                id: mountedSkillIds[0]!,
                name: skillSlug,
                slug: skillSlug,
                description: "Agent skill instructions",
                sourcePath: mountedSourcePath,
                directoryPath: mountedDirectoryPath,
                ...(chosen !== null ? { pinned: chosen } : {}),
              },
            ],
          }),
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Run identity for this LLM step — which `agent_runs` row this call belongs
  // to, so MCP writes made during the step can be attributed to it.
  //
  // cinatra#1195: the in-process run-context registry that used to carry this
  // (keyed on a decoded Bearer clientId, with a SHARED per-provider clientId
  // fallback) is DELETED. Attribution now rides two verified channels only: the
  // per-run OBO token, and — for the machine-token fallback — the durable
  // run-token-keyed redis binding written below.
  // ---------------------------------------------------------------------------
  // Resolve effective run ID — WayFlow Python containers always send
  // agent_run_id="" (empty string) because the StartNode binding bug prevents
  // the run ID from flowing into the DFE context.
  //
  // #1193 legacy retirement — the run token is the ONLY accepted run identity.
  // The context-id selection and the dispatcher-signed `cinatra_run_binding`
  // selection are both GONE (the binding is no longer minted or verified
  // anywhere).
  //
  // By the time control reaches here the RUN-IDENTITY GATE far above has already
  // resolved the token and REFUSED every failing shape — absent/unresolvable for
  // a claimed run, a body id that disagrees with the token, and a co-present
  // context-id naming a different run. It does so before dispatch resolution and
  // before the media branch (which returns its own response), so no provider can
  // run on an unproven or contradicted identity. Nothing is left to decide: the
  // token-resolved run, or none.
  //
  // (cinatra#1195) The `effectiveRunId` once computed here fed ONLY the deleted
  // in-process registry and could fall back to the FORGEABLE `body.agent_run_id`
  // for best-effort MCP tagging. Run attribution now rides the per-run OBO token
  // or the durable run-token-keyed binding, both of which resolve through the
  // run row.
  const runForPorts = runFromToken;

  // #1193 which-path-served metric. Only `run_token` and `none` remain emittable
  // now that the legacy selectors are deleted; the LINE SHAPE is unchanged so an
  // existing log pipeline keeps parsing it. Ids and outcome flags only — the raw
  // token and its hash are NEVER logged.
  if (isBridgeAuthorized) {
    const runSelectServedBy: "run_token" | "none" = tokenResolvedRunId
      ? "run_token"
      : "none";
    console.info(
      `[llm-bridge-run-select] served-by=${runSelectServedBy} ` +
        `run=${runForPorts?.id ?? "-"} org=${runForPorts?.orgId ?? "-"} ` +
        `token-invalid=${runTokenInvalid} token-divergent=${runTokenDivergent}`,
    );
  }

  // #1195 — redis keys of the durable run-context bindings THIS request wrote
  // (one per machine-token mint inside cinatraMcpToolOverride below). Keys are
  // per-invocation-unique, so the finally-clear can plain-DEL exactly these.
  //
  // The in-process run-context registry this route used to write ALONGSIDE the
  // durable binding is DELETED (cinatra#1195 flip). It was keyed on a decoded
  // Bearer clientId with a SHARED per-provider clientId FALLBACK, so two
  // concurrent runs on the same provider client could alias each other's
  // binding, and it could not survive a second app instance/worker at all. The
  // durable run-token-keyed binding below is now the only run-context channel
  // the bridge writes; the per-run OBO token is the other (verified) channel.
  const durableBindingKeys: string[] = [];
  // The model answered: it may have acted through its tools, so nothing that
  // goes wrong from here on may have the runtime ask it again (cinatra#7092).
  let answered = false;

  try {
    // Typed injection contract (cinatra#2091, epic #2086 S4). The bridge no
    // longer NAMES the skills it wants: it declares the `agent-run` INTENT and
    // `resolveInjectedSkillSet` derives the members itself — declared runtime
    // skill dependencies (the S3 projection) -> the run's authoritative
    // choice (assigned skills only if unanswered) -> the personal
    // delta — then ranks them and applies the hard cap of 8 TOTAL, delta
    // included. Every prior authorization property is preserved and now lives in
    // ONE place: the ports close over `runForPorts` (the run this request
    // already proved it owns via run-token-first -> context-id ->
    // dispatcher-signed binding), so the personal delta and the scope-aware
    // assignment actor derive SOLELY from that vetted handle and an intent that
    // claims any other run is refused outright.
    const injectedSkills = await forRunSkills(() => resolveBridgeInjectedSkills({
      agentId: body.agent_id,
      assignments,
      run: runForPorts,
      declaredEdgeSkillId: declaredSkillEdge?.skillId ?? null,
      alreadyDeliveredSkillIds: bridgeMountedSkillIds,
    }));
    // Structured drops (cap truncation + inline-budget overflow) land here and
    // are written to the exposure/efficacy ledger below.
    let injectionDrops: readonly InjectedSkillDrop[] = [];

    // Provider dispatch overrides.
    // When kind === "dispatch", the helper picked an explicit
    // preferredProvider. When kind === "passthrough", we pass NO
    // preferredProvider / preferredModel so the orchestration helper takes
    // the backward-compatible path.
    // cinatra#3745: a run-bound model call's source is proven current here,
    // just before the provider is reached (readRunPolicyBeforeProvider; the
    // media roads above read it the same way before each of their provider
    // calls). A verified call keeps the default offer, except a model step
    // inside an optional step, which gets Cinatra's marked reads and the web search.
    const ownServers = new WeakSet<LlmMcpServerTool>();
    const policyRead = await readRunPolicyBeforeProvider(runForPorts, verifiedExecutedSource, filedInvocation, ownServers);
    if (policyRead.refused) return policyRead.refused;
    const stepToolPolicy = policyRead.stepToolPolicy;
    const dispatchOverrides =
      dispatch.kind === "dispatch"
        ? {
            ...(stepToolPolicy ? { stepToolPolicy } : {}),
            preferredProvider: dispatch.effectiveProvider,
            preferredModel: dispatch.preferredModel,
          }
        : { ...(stepToolPolicy ? { stepToolPolicy } : {}) };

    // Telemetry only. requested_provider captures what
    // metadata.cinatra.llm.preferredProvider asked for (NULL when no
    // preference); effective_provider captures the provider that actually
    // dispatched. Both flow into the LlmUsageEvent emitted by the
    // orchestration layer and are persisted on usage_events by the
    // metric-cost subscriber. Honor-rate analytics: SELECT count(*)
    // FILTER (WHERE requested_provider = effective_provider) / count(*).
    const telemetryEffectiveProvider =
      dispatch.kind === "dispatch"
        ? dispatch.effectiveProvider
        : resolvedRuntimeProvider;
    let result;
    try {
      // Partition the caller's `toolbox_ids` into MCP IDs vs built-in
      // provider tool names.
      // `resolveMcpToolsForDeclaredIds` (registry.ts) only handles
      // `"cinatra-mcp"` + external MCP server ids, so a built-in like
      // `"web_search"` would silently fall through. Built-in names are
      // mapped to provider tools and routed via `extraTools` instead.
      // An id named twice counts once: the offer filter of an optional step
      // takes two equal tools as ambiguous and offers neither.
      const allDeclaredToolboxIds = [...new Set(body.toolbox_ids ?? ["cinatra-mcp"])];
      const builtInToolNames = allDeclaredToolboxIds.filter((id) =>
        BUILT_IN_BRIDGE_TOOLS.has(id),
      );
      const mcpToolboxIds = allDeclaredToolboxIds.filter(
        (id) => !BUILT_IN_BRIDGE_TOOLS.has(id),
      );
      for (const name of builtInToolNames) {
        if (name === "web_search") {
          // Provider-native web_search tool; OpenAI emits { type: "web_search" }.
          extraTools.push({ type: "web_search" });
        }
        // No-op for unknown built-ins — defensive guard for future additions.
      }
      // Parse the WayFlow text-only user envelope (`{text, attachments}`)
      // and merge with top-level body.attachments; build the resolver ports
      // scoped to run.orgId (NEVER the bridge-token actor's org, because
      // bridge tokens have no org). Without an orgId the ports stay undefined
      // and attachments degrade to the not-readable manifest (Decision A):
      // never silently dropped, never cross-tenant.
      let envelope: { text: string; attachments?: typeof body.attachments };
      try {
        envelope = parseUserEnvelope(
          body.user,
          body.user_envelope === true,
          body.attachments,
        );
      } catch (e) {
        // user_envelope=true + strict-parse failure is a 400, NEVER a
        // silent plain-text fallback.
        if (e instanceof UserEnvelopeParseError) {
          return NextResponse.json(
            { error: "invalid_user_envelope", code: "INVALID_USER_ENVELOPE", reason: e.message },
            { status: 400 },
          );
        }
        throw e;
      }
      // Ports are built ONLY from the request-bound runForPorts
      // (auth-injected x-cinatra-a2a-context-id); body.agent_run_id alone is
      // caller-controlled and cannot select the resolver namespace. When
      // runForPorts is null, ports stay undefined and the orchestration-layer
      // entry-resolver degrades attachments to the not-readable manifest:
      // never silently dropped, never cross-tenant ingested.
      let attachmentResolverPorts;
      if (
        envelope.attachments &&
        envelope.attachments.length > 0 &&
        runForPorts?.orgId
      ) {
        attachmentResolverPorts = buildBridgeAttachmentResolverPorts({
          orgId: runForPorts.orgId,
          reader: { withoutPerson: "a step of a run opens the files of the organization of its run" },
        });
      }
      // Build the cinatra-mcp delegated-token override ONLY when the
      // bridge has resolved a real agent_run row with an `orgId` and
      // either a `runBy` or a verified executing source (cinatra#3745: a
      // source proof alone installs the override, which answers null when
      // no on-behalf-of actor is possible). The resolver does a LIVE
      // platform-role + membership check at mint time — a demoted user
      // gets `null` and, without a source, the override falls back to the
      // machine `client_credentials` Bearer it now mints itself (same authz
      // outcome as pre-fix, will fail at `enforceMcpBoundary` with
      // `not_org_member`, never an elevation).
      //
      // The provider gate keys on the provider the task actually RUNS on
      // (#1195 codex round-1): a `cinatra_llm` dispatch overrides the
      // configured runtime, and the orchestration attaches MCP tools for
      // THAT provider. Gating on the configured provider would silently
      // skip the OBO + durable-binding path whenever dispatch diverges
      // (configured gemini, dispatched openai), leaving that run's machine
      // token with NO run attribution at all now that the alias-prone
      // process-local registry is gone.
      const mcpEffectiveProvider =
        dispatch.kind === "dispatch"
          ? dispatch.effectiveProvider
          : resolvedRuntimeProvider;
      const cinatraMcpToolOverride =
        runForPorts?.orgId &&
        (runForPorts?.runBy || verifiedExecutedSource) &&
        runForPorts?.id &&
        // cinatra#2910: no effective PROVIDER (the scripted test runtime) ⇒ no
        // native-MCP OBO mint. Nothing is elevated and nothing is skipped that
        // a provider run would have got: there is no provider to mint for.
        mcpEffectiveProvider !== null &&
        // llm-providers S1 (#1712, AC4): native MCP OBO applies iff the
        // effective provider's DECLARED capability matrix satisfies native_mcp
        // (was: `=== "openai" || === "anthropic"`). Behavior-identical under the
        // build-known catalog; a later catalog change flows through with no edit.
        canProviderSatisfyCapability(mcpEffectiveProvider, "native_mcp")
          ? async () => {
              // #1195 durable run-context binding — the machine-token fallback,
              // minted HERE (byte-identical to the orchestration-layer fallback
              // in packages/llm/src/registry.ts resolveCinatraMcpTool) so the
              // bridge can read the exact per-mint access token back off the
              // tool and key the durable binding to it. Every token-endpoint
              // mint carries a random `jti`, so the key is unique per mint:
              // concurrent runs can never alias each other's binding, and the
              // finally-clear's plain DEL can never delete another request's.
              // The binding value is the run's dispatch-minted credential HASH
              // (never a raw run id): the MCP reader resolves it back through
              // readAgentRunByTokenHash, keeping the run ROW the source of
              // truth. A run without a dispatch-minted credential hash writes
              // nothing, and a redis failure writes nothing — post-#1195 there
              // is no legacy channel underneath, so such a step simply carries
              // NO run attribution (an unattributed write, never a misattributed
              // one; a forged x-cinatra-run-id claim is refused at the MCP
              // transport).
              //
              // cinatra#3745: a source-bound step NEVER gets a machine bearer.
              // The bearer outlives its binding (cleared at the end of this
              // request, 300s TTL), and once the binding is gone the MCP reader
              // can only read the bearer as an ordinary caller without the
              // proof. Such a step gets the cinatra tool only through the
              // on-behalf-of token, which carries the proof itself; when that
              // road is unavailable the tool is withheld (null is authoritative:
              // nothing falls back underneath).
              const buildMachineToolWithDurableBinding = async () => {
                if (verifiedExecutedSource) return null;
                // Byte-equivalence with the orchestration fallback this
                // replaces requires the EFFECTIVE provider (the gate above
                // already keys on it): registry.ts would have minted the
                // machine token for the OAuth client of the provider the
                // task actually runs on.
                const machineTool = await buildLlmMcpServerTool(
                  mcpEffectiveProvider,
                );
                if (!machineTool) return null;
                try {
                  const authorization = machineTool.headers?.Authorization;
                  const bearer =
                    typeof authorization === "string" &&
                    authorization.startsWith("Bearer ")
                      ? authorization.slice("Bearer ".length)
                      : undefined;
                  if (bearer) {
                    const runTokenHash = await readAgentRunTokenHashById(
                      runForPorts.id,
                    );
                    if (runTokenHash) {
                      const key = await writeDurableRunContextBinding(bearer, {
                        tokenHash: runTokenHash,
                        // Untrusted provenance for tagging only — never an
                        // authorization input.
                        agentId: body.agent_id,
                        packageVersion: body.package_version,
                        agentSpecVersion: body.agent_spec_version,
                        // The verified step of the calling model step
                        // (cinatra#3745) — written only when verified above.
                        ...(verifiedStepId ? { stepId: verifiedStepId } : {}),
                      });
                      if (key) durableBindingKeys.push(key);
                    }
                  }
                } catch {
                  // best-effort — binding absent ⇒ the step carries no run
                  // attribution (never a weaker, forgeable substitute).
                }
                return machineTool;
              };
              // cinatra#3745: an actor-less run is here only with a verified
              // source; it has no on-behalf-of actor, so the tool is withheld.
              if (!runForPorts.runBy) return buildMachineToolWithDurableBinding();
              const actor = await resolveAgentRunMcpActor({
                runId: runForPorts.id,
                runBy: runForPorts.runBy!,
                orgId: runForPorts.orgId!,
                // cinatra#408 — LOAD-BEARING: the carrier run's source_type
                // drives the resolver's platform-admin suppression. For a
                // `public_site_widget` run this makes the actor resolve to
                // `member` (or null), NEVER `platform_admin`, so the MCP
                // boundary's platform-admin immediate-allow is never reached
                // and the end-user's rights gate the write (with #409).
                sourceType: runForPorts.sourceType,
              });
              if (!actor) return buildMachineToolWithDurableBinding();
              // Re-derive the OBO scope-ceiling from the run's LOCKED template
              // anchor + project launch and compare (containment) against the
              // persisted dispatch ceiling. A corrupt anchor, or a persisted
              // chain that does NOT contain every re-derived element (or is
              // missing entirely), FAILS CLOSED — return null so the caller
              // falls back to the machine token (denied at the boundary). This
              // is the existing demoted-user fallback and is strictly safer than
              // minting an un-ceilinged OBO token; never an elevation. On pass,
              // mint the PERSISTED chain (a superset carrying composed-child
              // parent elements the mint path cannot re-derive), not the
              // re-derived subset. Agent-run OBO tokens ONLY.
              const template = await readAgentTemplateById(runForPorts.templateId);
              const recomputed = deriveOboCeilingChain({
                ownerLevel: template?.ownerLevel ?? null,
                ownerId: template?.ownerId ?? null,
                orgId: runForPorts.orgId!,
                projectId: runForPorts.projectId,
              });
              if (
                !recomputed ||
                !runPlaceHoldsAgent(runForPorts.oboCeiling, recomputed)
              ) {
                return buildMachineToolWithDurableBinding();
              }
              // #1214 — a content editor's run is offered only the Cinatra tools that the
              // content editors' agents declare, whatever system they edit. While the
              // recorded entries cannot be read, this limit applies to every agent's run.
              // `null` is an offer that is not limited (see `contentEditorToolOffer`).
              // cinatra#4530, cinatra#8217: the list is the declared `consumes` of the
              // content editors' agents (an agent whose declaration cannot be read
              // adds no tool; none readable gives no tool, never all tools).
              const limitedOffer = await contentEditorToolOffer({
                packageName: template?.packageName,
                orgId: runForPorts.orgId!,
                // A run of these sources IS a content editor's by construction, so
                // its offer stays limited for its whole lifetime, whatever a lookup
                // of its agent says.
                editorSource:
                  runForPorts.sourceType === "public_site_widget" ||
                  runForPorts.sourceType === "content_editor_dispatch",
              });
              const cinatraMcpAllowedTools =
                resolveAgentRunCinatraMcpAllowedTools(
                  limitedOffer !== null,
                  // The offer filter keeps core's server only with a list of tool names.
                  stepToolPolicy?.kind === "declared" && stepToolPolicy.tools.length > 0
                    ? stepToolPolicy.tools
                    : null,
                  limitedOffer ?? [],
                );
              // cinatra#8217: an empty list is no tool: the server is not named at all.
              if (cinatraMcpAllowedTools?.length === 0) return null;
              const oboTool = await buildLlmMcpServerToolForAgentRun(
                mcpEffectiveProvider as "openai" | "anthropic",
                {
                  ...actor,
                  oboCeiling: runForPorts.oboCeiling!,
                  // `att` claim (cinatra#1939 S3): the run row's CURRENT
                  // attempt id, minted into the OBO token so the org-write
                  // run authority can match claimed-vs-current and refuse a
                  // stale attempt's calls. Absent pre-dispatch → no claim →
                  // that frame just never gets a run authority (fail-closed).
                  ...(runForPorts.executionAttemptId
                    ? { executionAttemptId: runForPorts.executionAttemptId }
                    : {}),
                  // `stp` claim (cinatra#3745): the verified step of the
                  // calling model step, carried to the tool server's frame.
                  ...(verifiedStepId ? { verifiedStepId } : {}),
                  // `pin` claim (cinatra#4220): the run row's host-derived
                  // connector-instance binding, set once at dispatch after the
                  // per-instance use gate. Read from the token-resolved run row
                  // only — never from the request body or a tool argument.
                  ...(runForPorts.connectorInstanceBinding
                    ? { connectorInstancePin: runForPorts.connectorInstanceBinding }
                    : {}),
                  ...(verifiedExecutedSource ? { verifiedExecutedSource } : {}),
                  // `pdc` claim (cinatra#3745): the call's verified publish decision, only beside its proof.
                  ...(verifiedExecutedSource && verifiedPublishDecisionId ? { verifiedPublishDecisionId } : {}),
                  // `sci` claim (cinatra#6469): the visit of the model step, only beside its proof.
                  ...(verifiedExecutedSource && verifiedStepCallId ? { verifiedStepCallId } : {}),
                },
                issueAgentRunMcpActorToken,
                cinatraMcpAllowedTools,
              );
              // The OBO token carries the run id itself (the reader's
              // delegated-actor path wins) — no durable binding needed.
              if (oboTool) {
                ownServers.add(oboTool);
                return oboTool;
              }
              return buildMachineToolWithDurableBinding();
            }
          : // cinatra#3745: a source-bound step on a provider without the
            // on-behalf-of road still gets an authoritative override, so the
            // orchestration never mints its own machine bearer for it.
            // cinatra#8217: the tool goes with the credential of the run, so a call
            // of a run without that credential gets an authoritative null as well.
            verifiedExecutedSource || (runFromContextId && !runFromToken)
            ? async () => null
            : undefined;

      // exec-plane S3 A2 (cinatra#1708 §1.1): resolve the run's DECLARED L1
      // environment into a mountable layer + broker executor, or REFUSE a
      // declared env that cannot be honored (never a silent L0 downgrade). Only
      // a vetted run (a resolved templateId) carries a declared-env source here;
      // absent ⇒ L0 (byte-identical). Today's instances resolve the service
      // `disabled` and no current agent declares an environment, so this stays a
      // no-op L0 until the service is `ready` + a declared env lands.
      let runEnvBinding: Awaited<ReturnType<typeof resolveRunExecutionBinding>> | undefined;
      // cinatra#6956: a person switched execution off for this agent on its settings page.
      let agentExecutionOff = false;
      if (runForPorts?.templateId) {
        const envTemplate = await readAgentTemplateById(runForPorts.templateId);
        agentExecutionOff = envTemplate?.executionEnabled === false;
        runEnvBinding = await resolveRunExecutionBinding({
          liveTemplateEnvironment: envTemplate?.executionEnvironment,
          // cinatra#1708 slice B: the per-agent execution posture authored on
          // the agent-config surface. `null`/absent inherits (today's rows) →
          // byte-identical behaviour.
          executionEnabled: envTemplate?.executionEnabled ?? null,
          orgId: runForPorts.orgId!,
          holder: {
            templateId: runForPorts.templateId,
            ...(envTemplate?.packageName ? { packageName: envTemplate.packageName } : {}),
            ...(body.agent_spec_version ? { versionId: body.agent_spec_version } : {}),
          },
          // epic #1705: the live template row is only ONE of the three sources a
          // run's environment can be declared in. Supplying it alone let a
          // PACKAGED agent's manifest declaration — and a pinned run's snapshot
          // recipe — resolve ABSENT, so the run silently executed on L0 against
          // the "a declared environment resolves or the run refuses" contract,
          // and version pinning was bypassed on this seam. The reader resolves
          // all three (and reports a source it could not READ, which refuses).
          ...(await resolveRunEnvironmentSources({
            templateId: runForPorts.templateId,
            versionId: runForPorts.versionId,
            packageVersion: runForPorts.packageVersion,
            packageName: envTemplate?.packageName,
            liveTemplateEnvironment: envTemplate?.executionEnvironment,
          })),
        });
        if (runEnvBinding.kind === "refuse") {
          return NextResponse.json(
            {
              error: "environment_refused",
              code: "ENVIRONMENT_REFUSED",
              reason: runEnvBinding.auditReason,
              detail: runEnvBinding.detail,
            },
            { status: 409 },
          );
        }
      }
      // exec-plane S1b (cinatra#2138 deliverable 2): the agent-run surface is a
      // TRUSTED execution-session issuer. `runForPorts` is the run this request
      // already proved it owns — resolved from the verified #1192 run token (or
      // the dispatcher-signed binding / auth-injected context id), never from a
      // caller-supplied body id. Binding the session to THAT run id reuses the
      // existing per-run binding rather than inventing a second one: the merged
      // broker's per-command liveness probe re-reads the SAME run row, so a
      // hard-removed run fails the next sandbox command closed.
      const runExecutionBinding = resolveSurfaceExecutionBinding({
        surface: "agent_run",
        orgId: runForPorts?.orgId,
        userId: runForPorts?.runBy,
        runId: runForPorts?.id,
      });
      // cinatra#6978: the orchestration asks for the run's model once the adapter
      // that makes the call is resolved.
      const textRunModel =
        namesModel || !runFromToken
          ? undefined
          : {
              read: (provider: LlmProvider) => readRunModel(runFromToken!.id, provider),
              keep: (provider: LlmProvider, currentDefault: string) => modelOfRun(provider, async () => currentDefault),
            };
      // cinatra#5957: what was picked for the run's agent, for a step the run proved.
      const contextItems =
        runForPorts && verifiedExecutedSource
          ? await (await import("@/lib/artifacts/context-item-tool")).contextItemsForModelStep(runForPorts.id)
          : undefined;
      result = await forRunSkills(() => runResolvedSkillAwareDeterministicLlmTask({
        runtime: resolvedRuntime,
        model: body.model_id,
        runModel: textRunModel,
        declaredToolboxIds: mcpToolboxIds,
        // The AUTHORITATIVE injected set (cinatra#2091 S4) — already ranked and
        // capped at 8 TOTAL including the personal delta. There is no
        // `skillIds` / `customSkillContent` channel any more.
        injectedSkills,
        readSkillRevisionFiles: readRevisionBundleFromDatabase,
        ...(contextItems ? { coreTools: contextItems } : {}),
        // Structured drops back to this route so they reach the efficacy ledger
        // (no new payload field crosses the provider-adapter v1 ABI).
        onInjectionDrops: (drops) => {
          injectionDrops = drops;
        },
        // Forwarded to the provider's delivery adapter, whose own cap is now a
        // defence-in-depth invariant: the authoritative cap already ran.
        skillSelectionMode: "general",
        // llm-providers S1 (#1712): thread the step's requirement down to the
        // adapter so it can fail closed at runtime (Anthropic native_mcp — no
        // silent function-tool degrade). cinatra#6978: a named MCP toolbox
        // requires it as a declaration does. Absent ⇒ no capability gate.
        capabilityRequired: needs.adapterRequirement,
        system: body.system ?? "",
        user: envelope.text,
        // A long item is read in parts, one round each.
        maxSteps: contextItems ? MAX_BRIDGE_STEPS : maxSteps,
        outputSchema: body.output_schema,
        extraTools: extraTools.length > 0 ? extraTools : undefined,
        skipExternalMcpRegistry: true,
        // cinatra#2019 S4: the bridge is an agent-plane surface — surface-
        // gating toolboxes (trusted-site native read-injection) refuse
        // non-"chat" builds fail-closed, so declaring the surface here keeps
        // agent runs on the governed M1 path. `connectorInstancePin` rides
        // this context ONLY when the resolved run row itself carries an
        // instance binding (host-derived, the same pin data the agent-run
        // MCP actor token would carry — NEVER request-payload input);
        // the binding is set at dispatch (cinatra#4220); a run with no binding
        // stays surface-only.
        toolboxBuildContext: {
          surface: "agent_run",
          ...(runForPorts?.connectorInstanceBinding
            ? { connectorInstancePin: runForPorts.connectorInstanceBinding }
            : {}),
        },
        logLabel: body.agent_id ?? "wayflow",
        actorContext: bridgeActorContext,
        // cinatra#7169: an outside server that the agent names is used for the
        // person and the organization of the run, which the actor above does
        // not name. A call without a verified run names nobody.
        connectionCall: {
          userId: runForPorts?.runBy ?? null,
          organizationId: runForPorts?.orgId ?? null,
          runId: runForPorts?.id,
          authSource: "agent",
        },
        telemetryRequestedProvider: dispatch.requestedProvider,
        telemetryEffectiveProvider,
        ...(cinatraMcpToolOverride ? { cinatraMcpToolOverride } : {}),
        ...(envelope.attachments
          ? { attachments: envelope.attachments }
          : {}),
        ...(attachmentResolverPorts ? { attachmentResolverPorts } : {}),
        // exec-plane S1b (cinatra#2138): the run-bound execution session + the
        // boot-wired broker executor. Rollout flag off ⇒ an empty spread ⇒
        // byte-identical dispatch.
        ...runExecutionBinding,
        // cinatra#6956: switched off for this agent, the model call is offered no
        // sandbox. Switched on, or without a setting, the call is unchanged.
        ...(agentExecutionOff ? { executionAvailability: "disabled" as const } : {}),
        // cinatra#7092: no provider gets the schema of a step with an open output;
        // only the scripted test runtime, which is none, shapes its answer from
        // it. Like every step with declared outputs it is offered no sandbox.
        ...(openOutputSchema
          ? {
              system: systemWithOpenOutputs(body.system, openOutputSchema),
              outputSchema: telemetryEffectiveProvider === null ? openOutputSchema : undefined,
              executionAvailability: "disabled" as const,
            }
          : {}),
        // exec-plane S3 A2 (cinatra#1708): supply the broker executor + opaque
        // mount ONLY when a declared environment resolved to a signed layer; the
        // broker re-verifies the signed provenance fail-closed before every
        // mount (AC4). Absent ⇒ byte-identical L0 dispatch. Spread AFTER the S1b
        // binding so a resolved L1 mount's executor wins for that run.
        ...(runEnvBinding?.kind === "mount"
          ? {
              executionExecutor: runEnvBinding.executor,
              executionEnvironment: runEnvBinding.environment,
            }
          : {}),
        ...dispatchOverrides,
      }));
    } catch (err) {
      // Preferred-provider unavailability surfaces as a 503 when a
      // capability gate is set; the helper has already returned an error
      // outcome in that case so reaching here means the adapter was
      // available at resolve-time but disappeared by call-time.
      if (err instanceof PreferredProviderUnavailableError) {
        return NextResponse.json(
          {
            error: "preferred_provider_unavailable",
            code: "PREFERRED_PROVIDER_UNAVAILABLE",
            requestedProvider: err.requestedProvider,
            reason: err.reason,
          },
          { status: 503 },
        );
      }
      throw err;
    }

    answered = true;
    const openOutputs = openOutputSchema ? readOpenOutputs(result.text ?? "", openOutputSchema) : null;
    const text = openOutputs?.text ?? result.text ?? "";

    recordBridgeSkillUse({
      run: runForPorts,
      injectedSkills,
      exposures: result.skillExposure ?? [],
      invokedSkillIds: result.invokedSkillIds ?? [],
      drops: injectionDrops,
    });

    // Visible, non-silent surfacing of the general-path rank-and-truncate
    // decision. Set ONLY when the Anthropic delivery actually dropped
    // over-cap skills (absent for creation/≤8/OpenAI/Gemini). Returned on
    // the bridge response (machine-readable) AND logged.
    const skillSelection = result.skillSelection;
    if (skillSelection) {
      console.warn(
        `[llm-bridge] general-path Anthropic skill rank-and-truncate ` +
          `(agent=${logToken(body.agent_id ?? "wayflow", STEP_FAILURE_LOG_LABEL_MAX)}): ` +
          `dropped=[${skillSelection.droppedSkillIds.join(",")}] — ` +
          `${skillSelection.selectionReason}`,
      );
    }

    const declaredFailure = declaredStepFailureBody(
      openOutputs?.said ?? text,
      body.completed_error_codes,
      body.agent_id ?? "wayflow",
    );
    if (declaredFailure) return NextResponse.json(declaredFailure, { status: 422 });
    warnOfRemovedFields(openOutputs?.removed);
    // An answer that is no JSON goes out as text.
    let parsed: unknown;
    let prose = false;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { output: text };
      prose = true;
    }
    const mismatch = openOutputs?.mismatch ?? requiredOutputMismatch(text, parsed, body.output_schema, prose);
    if (mismatch) return NextResponse.json(outputMismatchBody(mismatch, body.agent_id ?? "wayflow"), { status: 422 });

    // An answer that cannot be written as JSON again goes out as text.
    let response: Response;
    try {
      response = NextResponse.json(
        skillSelection && parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? { ...parsed, skillSelection }
          : skillSelection
            ? { output: parsed, skillSelection }
            : parsed,
      );
    } catch {
      response = NextResponse.json(
        skillSelection ? { output: text, skillSelection } : { output: text },
      );
    }
    await recordFiledAnswer(verifiedExecutedSource, policyRead.filed, response);
    return response;
  } catch (err) {
    if (isSkillNotInstalled(err) || err instanceof ChosenSkillNotDeliverableError) throw err;
    const message = err instanceof Error ? err.message : "Internal server error";
    const stack = err instanceof Error ? err.stack : undefined;
    console.error("[llm-bridge] LLM task failed:", message, stack);
    if (answered) {
      // The runtime tries a 500 three times; this answer stops the step at once.
      return NextResponse.json(
        {
          error: "The step's answer could not be handed on",
          code: STEP_OUTPUT_MISMATCH,
          message: "The step stopped: its answer could not be handed on.",
        },
        { status: 422 },
      );
    }
    return NextResponse.json({ error: "Internal server error", detail: message }, { status: 500 });
  } finally {
    // #1195 — clear exactly the durable bindings this request wrote (keys are
    // per-invocation-unique; the 300s TTL is the crash backstop).
    if (durableBindingKeys.length > 0) {
      await clearDurableRunContextBindings(durableBindingKeys);
    }
  }
}
