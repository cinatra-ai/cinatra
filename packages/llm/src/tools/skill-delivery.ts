/**
 * Skill delivery is centralized behind `SkillDeliveryAdapter`.
 *
 * This module keeps one implementation per delivery transport that takes an
 * adapter, chosen by the transport the provider's connector DECLARES
 * (`skillDeliveryTransport` in its `cinatra.llmProvider` block, cinatra#5112),
 * never by the provider's name. The inline transport takes none: core expands
 * its skills itself (`deliverInjectedSkillsInline`) before any adapter is
 * chosen.
 *
 * - `HostedShellSkillDelivery`  — delegates verbatim to `buildSkillTools`
 *   (a provider-neutral `type:"shell"` tool reading SKILL.md off the on-disk
 *   `sourcePath`; each connector's request adapter turns it into its wire form).
 * - `AnthropicContainerSkillDelivery` — references pre-synced Anthropic
 *   Custom Skills via a single `LlmContainerSkillsTool` (translated by the
 *   Anthropic provider into `container.skills` + `code_execution_20250825` +
 *   stacked betas, alongside the native MCP connector). **Never** function
 *   tools.
 *
 * The seam does not change *which* providers do what; it only centralizes
 * construction so the invariant is enforceable and testable. The hard
 * structural enforcement of "no Anthropic function-tool skills" lives at the
 * Anthropic provider boundary (`providers/anthropic.ts`) so it covers callers
 * that build skill tools outside the orchestration arms (chat runner,
 * agent-stream, llm-bridge).
 */

import { runSkillEntry, SkillNotInstalledError } from "@cinatra-ai/skills/run-skill";
import type {
  LlmProvider,
  LlmTool,
  LlmContainerSkillsTool,
  SkillExposureEntry,
} from "../types";
// The skill-delivery ABI types are relocated to the sdk-extensions leaf
// (llm-providers S4.x — cinatra#1964) so a connector can `import type` them and
// implement a compliant adapter, exactly as `LlmProviderAdapter` was relocated
// for the request-translation channel (S4.0). Imported for local use (the
// in-core adapters `implements SkillDeliveryAdapter`) AND re-exported below so
// core keeps compiling byte-for-byte and existing importers are unchanged.
import type {
  SkillSelectionMode,
  SkillDeliveryResult,
  SkillDeliveryAdapter,
  SkillDeliveryFloor,
} from "@cinatra-ai/sdk-extensions/llm-provider-adapter-contract";
export type {
  SkillSelectionMode,
  SkillDeliveryResult,
  SkillDeliveryAdapter,
  SkillDeliveryFloor,
};
// The request's inline budget and the drops of an inline fallback stay inside
// core: the adapter contract a connector implements has neither.
export type CoreSkillDeliveryResult = SkillDeliveryResult & {
  /** The part of `systemContext` that was expanded from installed files. */
  inlineContext?: string;
  dropped?: InjectedSkillDrop[];
};
import type { InjectedSkillDrop } from "@cinatra-ai/skills/injection";
import {
  buildSkillTools,
  inlineInstallations,
  pinnedRevisionState,
  pinnedSkillRevisionFor,
  readSkillContent,
  resolveSkillSummaries,
  uploadMatchesPinnedRevision,
} from "./skills";
import {
  resolveSkillDeliveryMechanism,
  type SkillDeliveryTransportDeclaration,
} from "@cinatra-ai/skills/injection";
// llm-providers S4.x (cinatra#1964): the connector-registered SKILL-DELIVERY
// adapter surface resolver (co-located with the request-translation resolver in
// llm-provider-surfaces so it adds no net-new route-reachable module). Absent
// for every provider in this first slice -> the in-core fallback below runs
// unchanged (zero behavior change); a trusted connector registration wins once
// it relocates, and a malformed/duplicate one fails closed (never silent
// fallback).
import {
  declaredSkillDeliveryTransport,
  getLlmSkillDeliveryAdapterSurface,
} from "@/lib/llm-provider-surfaces";
import {
  getAnthropicSkillSyncMap,
  uploadMatchesInstallation,
  type AnthropicSyncedSkillRef,
} from "./anthropic-skill-sync-map";
import {
  AnthropicSkillNotSyncedError,
  AnthropicSkillCapError,
  PinnedSkillRevisionUnreadableError,
} from "../errors";

// Anthropic's hard per-request Custom Skills maximum. Inlined here (the
// `anthropic-skill-tools` leaf that once held it relocated into the anthropic
// connector — cinatra#1715; the connector keeps its own copy for the provider
// boundary). This is the value the core delivery floor uses to rank-and-cap the
// selected skill set before it reaches any provider.
const ANTHROPIC_MAX_SKILLS_PER_REQUEST = 8;

// `SkillSelectionMode`, `SkillDeliveryResult`, and `SkillDeliveryAdapter` are
// defined canonically in the sdk-extensions leaf
// (`@cinatra-ai/sdk-extensions/llm-provider-adapter-contract`) and imported +
// re-exported at the top of this module (llm-providers S4.x — cinatra#1964).
// The in-core adapters below `implements SkillDeliveryAdapter` unchanged.

// ---------------------------------------------------------------------------
// Hosted shell — the `hosted_shell` transport, for any provider declaring it
// ---------------------------------------------------------------------------

/**
 * Delegates verbatim to `buildSkillTools`: tool-based shell delivery, and NO
 * system-prompt skill context (a model that reads SKILL.md through the shell
 * and also sees a read_skill cue calls the DB-backed read_skill instead).
 * Provider-neutral: it serves whichever provider declared the `hosted_shell`
 * transport, and that provider's connector turns the shell tool into its wire
 * form (cinatra#5112).
 */
export class HostedShellSkillDelivery implements SkillDeliveryAdapter {
  constructor(readonly provider: LlmProvider) {}

  async deliver(input: {
    skillIds: string[];
    // `selectionMode` is intentionally ignored — hosted shell delivery has no
    // per-request skill cap.
    selectionMode?: SkillSelectionMode;
    onSkillRead?: (skillId: string) => void;
  }): Promise<SkillDeliveryResult> {
    // Capture the skills actually MOUNTED as shell tools (some requested ids may
    // lack an on-disk sourcePath and are silently dropped by buildSkillTools).
    // Only mounted skills are exposed. `onSkillRead` fires later, when the model
    // reads a named `/skills/<slug>` file — an attributable invocation.
    let mountedSkillIds: string[] = [];
    const tools = await buildSkillTools({
      skillIds: input.skillIds,
      onMounted: (ids) => {
        mountedSkillIds = ids;
      },
      onSkillRead: input.onSkillRead,
    });
    return {
      tools,
      systemContext: "",
      exposure: mountedSkillIds.map((skillId) => ({
        skillId,
        deliveryMode: "hosted_shell" as const,
        invocationAttributable: true,
      })),
    };
  }
}

// ---------------------------------------------------------------------------
// Anthropic — container.skills only, never function tools
// ---------------------------------------------------------------------------

/**
 * Use a versioned upload when its bundle matches the installation.
 * Otherwise send the installation's instructions in the prompt.
 */
export class AnthropicContainerSkillDelivery implements SkillDeliveryAdapter {
  readonly provider = "anthropic" as const;

  async deliver(input: {
    skillIds: string[];
    selectionMode?: SkillSelectionMode;
    // Anthropic container skills run automatically — no per-skill invocation
    // signal at our boundary; never called.
    onSkillRead?: (skillId: string) => void;
    /** What is left of the request's inline budget; absent ⇒ the whole budget. */
    inlineBudgetBytes?: number;
  }): Promise<CoreSkillDeliveryResult> {
    if (input.skillIds.length === 0) {
      return { tools: [], systemContext: "", exposure: [] };
    }

    // Absent ⇒ "creation" (hard cap). Only an EXPLICIT "general" engages
    // rank-and-truncate. Creation dispatch sites pin "creation" explicitly as
    // belt-and-suspenders against a future default flip.
    const mode: SkillSelectionMode = input.selectionMode ?? "creation";

    // Capture each catalog id's FIRST-SEEN position in the ORIGINAL input
    // (pre-dedupe). `input.skillIds` arrives already tier-ranked by
    // `getAssignedSkillIdsForAgent` (agent self-match → assigned → custom →
    // recommender-scored → system; dedup keeps earliest position). This index IS the
    // deterministic rank. Captured BEFORE any Set so iteration order can never
    // influence it.
    const firstSeenIndex = new Map<string, number>();
    input.skillIds.forEach((id, i) => {
      if (!firstSeenIndex.has(id)) firstSeenIndex.set(id, i);
    });

    const installations = new Set<string>();
    const inline = new Map<string, string>();
    const syncMap = getAnthropicSkillSyncMap();
    const refs: AnthropicSyncedSkillRef[] = [];
    const unsynced: string[] = [];

    for (const catalogSkillId of input.skillIds) {
      const entry = await runSkillEntry({ id: catalogSkillId });
      if (entry) {
        if (!entry.sourcePath) throw new SkillNotInstalledError(entry.name);
        installations.add(catalogSkillId);
      }
      const ref = await syncMap.resolve(catalogSkillId);
      if (entry?.sourcePath && !(await uploadMatchesInstallation(entry.sourcePath, ref))) {
        inline.set(catalogSkillId, entry.sourcePath);
      } else if (ref) {
        refs.push(ref);
      } else {
        unsynced.push(catalogSkillId);
      }
    }

    // Fail loud — never silently degrade to a function tool. This
    // runs BEFORE any truncation so an unsynced skill can never be silently
    // dropped by rank-and-truncate to hide it: it is ALWAYS a config error.
    if (unsynced.length > 0) {
      throw new AnthropicSkillNotSyncedError(unsynced);
    }

    // A pinned chosen skill is referenced only by an upload made from its
    // pinned revision (cinatra#6534), whether or not that revision is the
    // active one. The mirror keeps one upload per skill; an upload of another
    // revision, or one that records no revision, fails the step, never falling
    // back to whatever bytes were uploaded last.
    for (const ref of refs) {
      if (installations.has(ref.catalogSkillId)) continue;
      const pin = pinnedSkillRevisionFor(ref.catalogSkillId);
      if (pin === null || pinnedRevisionState(ref.catalogSkillId, pin) === "none") continue;
      if (!uploadMatchesPinnedRevision(ref.catalogSkillId, pin, ref.revisionId)) {
        throw new PinnedSkillRevisionUnreadableError(
          ref.catalogSkillId,
          pin,
          `the provider container holds the upload of ${ref.revisionId ? `revision "${ref.revisionId}"` : "an unrecorded revision"}, not of the pinned one`,
        );
      }
    }

    // Dedupe by Anthropic skill id (a catalog set may map to the same
    // uploaded skill; the container must not list it twice). The retained
    // entry keeps the EARLIEST catalog-id input position via firstSeenIndex.
    const seen = new Set<string>();
    const deduped: AnthropicSyncedSkillRef[] = [];
    for (const ref of refs) {
      if (seen.has(ref.skillId)) continue;
      seen.add(ref.skillId);
      deduped.push(ref);
    }

    let selected = deduped;
    let droppedSkillIds: string[] | undefined;
    let selectionReason: string | undefined;

    if (deduped.length > ANTHROPIC_MAX_SKILLS_PER_REQUEST) {
      if (mode === "creation") {
        // Fixed pre-synced allowlist — NEVER silently truncate. Fail loud.
        // (Creation lanes resolve 2-3 skills; reaching here is a real
        // mis-configuration that must surface, not be papered over.)
        throw new AnthropicSkillCapError(
          deduped.length,
          deduped.map((r) => r.catalogSkillId),
        );
      }
      // General selectable path: DETERMINISTIC rank-and-truncate.
      // Primary key = first-seen input position (the tier ranking). Total-
      // order tiebreak = ascending catalogSkillId (lexicographic) — a pure
      // function of the input so identical input ⇒ identical selection. No
      // Date / RNG / Set-iteration dependence (firstSeenIndex was built from
      // the raw input array before any Set existed).
      const ranked = [...deduped].sort((a, b) => {
        const ai = firstSeenIndex.get(a.catalogSkillId) ?? Number.MAX_SAFE_INTEGER;
        const bi = firstSeenIndex.get(b.catalogSkillId) ?? Number.MAX_SAFE_INTEGER;
        if (ai !== bi) return ai - bi;
        return a.catalogSkillId < b.catalogSkillId
          ? -1
          : a.catalogSkillId > b.catalogSkillId
            ? 1
            : 0;
      });
      selected = ranked.slice(0, ANTHROPIC_MAX_SKILLS_PER_REQUEST);
      const dropped = ranked.slice(ANTHROPIC_MAX_SKILLS_PER_REQUEST);
      droppedSkillIds = dropped.map((r) => r.catalogSkillId);
      selectionReason =
        `Anthropic allows at most ${ANTHROPIC_MAX_SKILLS_PER_REQUEST} Custom ` +
        `Skills per request; ${deduped.length} were resolved for this general ` +
        `(non-creation) Anthropic request. Deterministically ranked by ` +
        `resolved-order tier (agent self-match → recommender-scored → system ` +
        `→ custom; stable tiebreak by skill id) and truncated to the top ` +
        `${ANTHROPIC_MAX_SKILLS_PER_REQUEST}. Kept: ` +
        `${selected.map((r) => r.catalogSkillId).join(", ")}. Dropped: ` +
        `${droppedSkillIds.join(", ")}.`;
      // Visible, never silent (the bridge ALSO returns this on the response).
      console.warn(
        `[anthropic-skill-delivery] general-path rank-and-truncate: ` +
          `kept=${selected.length} dropped=${droppedSkillIds.length} ` +
          `droppedSkillIds=[${droppedSkillIds.join(",")}]`,
      );
    }

    const containerTool: LlmContainerSkillsTool = {
      type: "container_skills",
      skills: selected.map((r) => ({
        skillId: r.skillId,
        version: r.version,
        catalogSkillId: r.catalogSkillId,
      })),
    };

    // Anthropic-specific availability cue. Lists ONLY the selected (post-
    // truncation) skills so the model is never told about a skill that is not
    // actually in `container.skills`. Deliberately does NOT say "use the
    // read_skill tool" (false here; read_skill is forbidden on this path).
    const selectedIds = new Set(selected.map((r) => r.catalogSkillId));
    const summaries = (await resolveSkillSummaries(input.skillIds.filter(id => !inline.has(id)))).filter((s) =>
      selectedIds.has(s.id),
    );
    const lines = summaries.length > 0
      ? summaries.map((s) => `- ${s.id}: ${s.description || s.name}`)
      : selected.map((r) => `- ${r.catalogSkillId}`);
    const systemContext = selected.length ? [
      "The following skills are loaded into your code-execution container " +
        "and applied automatically — follow their instructions:",
      ...lines,
    ].join("\n") : "";

    // Exposure = the SELECTED (post-truncation) skills only; a rank-and-truncate
    // drop was never delivered. Container skills apply automatically → invocation
    // is NON-attributable at our boundary.
    const exposure: SkillExposureEntry[] = selected.map((r) => ({
      skillId: r.catalogSkillId,
      deliveryMode: "provider_container" as const,
      invocationAttributable: false,
    }));

    const expanded = inline.size ? await inlineInstallations(inline, input.inlineBudgetBytes) : null;
    if (expanded) exposure.push(...expanded.exposure);
    return {
      tools: selected.length ? [containerTool] : [],
      systemContext: [systemContext, expanded?.systemContext].filter(Boolean).join("\n\n"),
      droppedSkillIds, selectionReason, exposure,
      ...(expanded?.systemContext ? { inlineContext: expanded.systemContext } : {}),
      ...(expanded?.dropped.length ? { dropped: expanded.dropped } : {}),
    };
  }
}

const anthropicDelivery = new AnthropicContainerSkillDelivery();

/**
 * The provider-NEUTRAL delivery floor CORE owns and supplies to a
 * connector-registered skill-delivery adapter through the registration
 * surface's factory (the core-owned dependency-injection seam — llm-providers
 * S4.x AC2, cinatra#1964). These three primitives (+ `@cinatra-ai/skills`) STAY
 * in core as the generic delivery floor #1715 AC2 keeps; a relocated connector
 * adapter consumes them here instead of importing core. ZERO
 * `@cinatra-ai/skills` relocation. Bound to the SAME `./skills` exports the
 * in-core adapters use, so a relocated adapter is byte-for-byte equivalent.
 *
 * Built LAZILY (only when a connector surface actually resolves) so this
 * module's import-time surface is unchanged — a caller that never registers a
 * skill-delivery surface never forces the floor primitives to be read.
 */
function coreSkillDeliveryFloor(): SkillDeliveryFloor {
  return { buildSkillTools, readSkillContent, resolveSkillSummaries };
}

/**
 * Resolve the skill-delivery adapter for a provider. This is the seam entry
 * point the orchestration arms use instead of inline provider branching; it
 * runs in core BEFORE `adapter.generate` to PRODUCE the provider's `skillTools`
 * + system-prompt fragment (provider-agnostic).
 *
 * llm-providers S4.x (cinatra#1964): prefer a CONNECTOR-registered
 * `llm-skill-delivery-adapter` surface — when a trusted connector has
 * registered one for this provider it OWNS resolution (the in-core adapters are
 * NOT consulted), and it consumes the core-owned neutral delivery floor via the
 * DI seam. A registered-but-malformed / duplicate surface makes
 * `getLlmSkillDeliveryAdapterSurface` THROW (fail closed), so a broken adapter
 * can never silently downgrade to an in-core adapter.
 *
 * Without a surface, the transport the provider's connector DECLARES chooses
 * the in-core implementation (cinatra#5112): `hosted_shell` takes the hosted
 * shell; a refused declaration fails closed; with nothing declared the transport
 * is inline, which takes no adapter. The container arm stays until its skill
 * sync moves into the connector (cinatra#5117).
 */
export function selectSkillDeliveryAdapter(
  provider: LlmProvider,
  declaration: SkillDeliveryTransportDeclaration = declaredSkillDeliveryTransport(provider),
): SkillDeliveryAdapter {
  const surface = getLlmSkillDeliveryAdapterSurface(provider);
  if (surface) {
    return surface.createSkillDeliveryAdapter(coreSkillDeliveryFloor());
  }

  const mechanism = resolveSkillDeliveryMechanism(provider, declaration);
  switch (mechanism) {
    case "tool-mount":
      return new HostedShellSkillDelivery(provider);
    case "inline":
      // An inline provider takes no delivery adapter: both callers expand its
      // skills in core (`deliverInjectedSkillsInline`) before an adapter is
      // chosen, so reaching this arm is a caller's error (cinatra#5112).
      throw new Error(
        `Provider "${provider}" receives skills inline: core expands them ` +
          "(deliverInjectedSkillsInline) and no SkillDeliveryAdapter is chosen for it",
      );
    case "container":
      return containerSkillDelivery(provider);
    default: {
      const _exhaustive: never = mechanism;
      throw new Error(
        `No SkillDeliveryAdapter for skill delivery mechanism "${String(_exhaustive)}"`,
      );
    }
  }
}

/**
 * The container transport's one in-core implementation reads the skill sync of
 * a single provider; it stays until that sync moves into its connector
 * (cinatra#5117). Any other provider declaring the container transport fails
 * closed.
 */
function containerSkillDelivery(provider: LlmProvider): SkillDeliveryAdapter {
  switch (provider) {
    case "anthropic":
      return anthropicDelivery;
    default:
      throw new Error(
        `No container SkillDeliveryAdapter exists for provider "${provider}"`,
      );
  }
}
