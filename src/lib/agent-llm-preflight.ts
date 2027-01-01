import "server-only";

// Run-enqueue LLM-provider availability preflight (cinatra#1062, wave 7 of
// #1055). The ratified LLM-provider dependency vocabulary is the OAS
// `metadata.cinatra.llm` block (docs/internals/contracts/llm-provider-dependency-vocabulary.md); this
// module surfaces an agent's declared provider requirement at run-enqueue,
// before the run reaches its `/api/llm-bridge` step.
//
// It REUSES the same pure resolver as the runtime bridge
// (`resolveCinatraLlmDispatch`) with the real `resolveProviderAdapter`
// availability probe, so the enqueue gate and the runtime dispatch CANNOT drift
// (they share one capability matrix + one branch algebra). We deliberately do
// NOT reimplement "is a compatible provider available" here.
//
// Why not a `kind:"connector"` dependency edge on the provider connector: the
// LLM provider connectors are admin-only surfaces, so routing the requirement
// through the #1056 connector-access preflight would deny non-admin runs. See
// the decision doc. Provider USABILITY is adapter availability — exactly what
// the resolver below checks.

import { z } from "zod";
import { resolveConfiguredLlmRuntime, resolveProviderAdapter } from "@cinatra-ai/llm";
import { OasCinatraLlmSchema, type LlmCapability, type LlmProvider, type OasCinatraLlm } from "@cinatra-ai/agents";
import {
  resolveCinatraLlmDispatch,
  type AdapterAvailabilityProbe,
} from "@/app/api/llm-bridge/_llm-dispatch";

/** The page where the LLM providers are configured. */
const SETTINGS_HREF = "/configuration/llm";

export class LlmProviderNotConfiguredError extends Error {
  override readonly name = "LlmProviderNotConfiguredError";
  readonly code = "LLM_PROVIDER_NOT_CONFIGURED" as const;
  /** Deep-link to the LLM provider configuration surface. */
  readonly settingsHref = SETTINGS_HREF;
  /** The resolver's 503 body (capability, requestedProvider, message, …). */
  readonly detail: Record<string, unknown>;

  constructor(detail: Record<string, unknown>) {
    super(
      typeof detail.message === "string"
        ? detail.message
        : "Agent run blocked: no installed and configured LLM provider satisfies this agent's requirement.",
    );
    this.detail = detail;
  }
}

// Real adapter-availability probe — parity with `/api/llm-bridge`'s
// `isAdapterAvailable` (a provider is available iff its adapter resolves, which
// means a credential is configured). Injectable so tests drive the resolver
// without touching the LLM registry.
const defaultAdapterAvailabilityProbe: AdapterAvailabilityProbe = async (
  provider: LlmProvider,
): Promise<boolean> => (await resolveProviderAdapter(provider).catch(() => null)) !== null;

/** What the resolver says of one need. The start of a run and an installation both ask here, so they agree. */
async function askResolver(requirement: NonNullable<OasCinatraLlm>, probe: AdapterAvailabilityProbe) {
  const outcome = await resolveCinatraLlmDispatch(requirement, probe);
  const refused = outcome.kind === "error" && outcome.status === 503;
  return { outcome, refusal: refused ? new LlmProviderNotConfiguredError(outcome.body) : null };
}

/**
 * Throw `LlmProviderNotConfiguredError` when an agent's declared LLM-provider
 * requirement cannot be satisfied by any installed-and-configured provider.
 *
 * Blocks ONLY on the resolver's 503 (`capability_unsatisfiable`) outcome — no
 * available provider satisfies a `capabilityRequired` (or a `preferredProvider`
 * that is itself capability-incompatible). Everything the resolver would let
 * proceed passes here too, matching runtime:
 *   - a resolved dispatch (a compatible provider is available), and
 *   - a soft fallback (a bare `preferredProvider` is down but no capability gate
 *     forces a hard error — the bridge falls back to the configured default).
 * A 400 `model_provider_mismatch` is a publish-time validation concern
 * (`validate-agent-json`), not a provider-availability failure, so it is not a
 * run-enqueue block here.
 *
 * `undefined` requirement (no OAS llm block, or none could be read) => no gate.
 */
export async function assertLlmProviderAvailableForRun(
  requirement: OasCinatraLlm | undefined,
  probe: AdapterAvailabilityProbe = defaultAdapterAvailabilityProbe,
): Promise<void> {
  if (!requirement) return; // no preflight signal
  const { refusal } = await askResolver(requirement, probe);
  if (refusal) throw refusal;
}

/** One thing an installation says about the LLM providers an agent needs (cinatra#7016). */
export type LlmProviderNotice = {
  /**
   * - `capability-missing`: the start of a run refuses this need.
   * - `other-provider`: the preferred provider cannot be used, and another one is used.
   * - `no-provider`: the preferred provider cannot be used, and no default one takes its place.
   * - `not-known`: the question could not be answered for a need, or for the whole entry.
   */
  state: "capability-missing" | "other-provider" | "no-provider" | "not-known";
  capability?: LlmCapability;
  preferredProvider?: LlmProvider;
  sentence: string;
};

/** Absent when there is nothing to say: no stated need, or every need is met by the provider it names. */
export type LlmProviderNotices = {
  llmProviderNotices?: { settingsHref: string; notices: LlmProviderNotice[] };
};

/**
 * The looks at the configuration. A look that fails throws, or answers as for a provider that is
 * not configured: a connector can return nothing in both cases. So the sentences name both causes.
 */
export type LlmProviderLooks = {
  connected: AdapterAvailabilityProbe;
  /** Whether the instance's default provider can be used; a step without its preferred one runs on it. */
  defaultConnected: () => Promise<boolean>;
};

const configuredProviders: LlmProviderLooks = {
  connected: async (provider) => (await resolveProviderAdapter(provider)) !== null,
  defaultConnected: async () => (await resolveConfiguredLlmRuntime()) !== null,
};

/**
 * What the answer of an installation says about `cinatra.llmRequirements` of the installed agent
 * (cinatra#7016). It never throws and decides nothing: the package is installed by then.
 *
 * Each need is judged alone, and its sentence speaks of this need only. The entry does not say
 * where in the flow a need stands. The start of a run reads the one of the whole flow; a need of a
 * single step counts when that step begins, and an optional step that cannot run does not stop the
 * run. So the sentence of a refused need names both places, and no sentence says that a run can
 * start or what it does after a step that cannot run.
 *
 * LIMITS: a flow whose need is not in the entry gets no notice (the extension check warns about
 * it). The model and the tools a step names are not in the entry either, and the provider that
 * takes the place of the preferred one may not have them; the sentence says so.
 */
export async function readLlmProviderNotices(
  packageName: string,
  readManifest: () => unknown,
  looks: LlmProviderLooks = configuredProviders,
): Promise<LlmProviderNotices> {
  const notices = new Map<string, LlmProviderNotice>();
  const say = (notice: LlmProviderNotice) => notices.set(JSON.stringify(notice), notice);
  const unanswered: unknown[] = [];
  try {
    const manifest = await readManifest();
    if (manifest === null || typeof manifest !== "object") throw new Error("the installed version gave no manifest");
    const written = (manifest as { cinatra?: { llmRequirements?: unknown } }).cinatra?.llmRequirements;
    if (written === undefined) return {};
    const items = z.array(z.unknown()).nonempty().parse(written);

    // Each provider that a need names or could use is looked at once.
    const seen = new Map<LlmProvider, Promise<boolean>>();
    const connected: AdapterAvailabilityProbe = (provider) => {
      const look = seen.get(provider) ?? looks.connected(provider);
      seen.set(provider, look);
      return look;
    };
    for (const item of new Map(items.map((one) => [JSON.stringify(one), one])).values()) {
      try {
        const notice = await noticeOf(packageName, item, { ...looks, connected });
        if (notice) say(notice);
      } catch (error) {
        unanswered.push(error);
      }
    }
  } catch (error) {
    unanswered.push(error);
  }
  if (unanswered.length > 0) {
    console.warn("[extensions] the LLM providers that %s needs could not all be read after its install:", packageName, unanswered[0]);
    say({ state: "not-known", sentence: `It could not be told whether every LLM provider that ${packageName} needs is configured.` });
  }
  return notices.size > 0 ? { llmProviderNotices: { settingsHref: SETTINGS_HREF, notices: [...notices.values()] } } : {};
}

/** The notice for one item of the entry, or null when it is met. It throws when that could not be told. */
async function noticeOf(packageName: string, item: unknown, looks: LlmProviderLooks): Promise<LlmProviderNotice | null> {
  // The values that the start of a run takes, in the form of the entry: no model, and no empty item.
  const need = OasCinatraLlmSchema.unwrap()
    .omit({ preferredModel: true })
    .refine((stated) => Object.keys(stated).length > 0)
    .parse(item);
  const { preferredProvider, capabilityRequired: capability } = need;
  // A failed look reads as "not configured" at the start of a run. Here it is no ground for a statement.
  const failed: unknown[] = [];
  const probe: AdapterAvailabilityProbe = (provider) =>
    looks.connected(provider).catch((error: unknown) => {
      failed.push(error);
      return false;
    });
  const { outcome, refusal } = await askResolver(need, probe);
  const met = !refusal && (!preferredProvider || (await probe(preferredProvider)));
  if (met) return null;
  if (failed.length > 0) throw failed[0];
  const stated = { ...(capability ? { capability } : {}), ...(preferredProvider ? { preferredProvider } : {}) };
  if (refusal) {
    return {
      state: "capability-missing",
      ...stated,
      sentence: `With the LLM providers that can be used now, ${packageName} cannot start, or the step that has this need cannot run. ${refusal.message}`,
    };
  }
  const missing = `${packageName} prefers the LLM provider "${preferredProvider}", which cannot be used now: it is not configured, or its connection could not be read.`;
  // Without a needed capability only the default provider takes the place of the preferred one.
  return outcome.kind === "dispatch" || (await looks.defaultConnected())
    ? { state: "other-provider", ...stated, sentence: `${missing} Another configured provider will be used. A step that names a model or tools which that provider does not have can fail.` }
    : {
        state: "no-provider",
        ...stated,
        sentence: `${missing} The default LLM provider cannot be used either, so a step that runs on it cannot run.`,
      };
}
