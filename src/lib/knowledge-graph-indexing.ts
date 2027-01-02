import "server-only";

// ---------------------------------------------------------------------------
// Knowledge-graph (Graphiti) indexing state + provider-key resolution.
// cinatra#2582 — the operational-honesty layer on the current deployment.
//
// THE DEFECT THIS EXISTS FOR. `docker-compose.yml` used to hand the indexer
// `${OPENAI_API_KEY:-}`. That interpolation reads the SHELL env, and the app's
// OpenAI key does not live there — it lives in the app database, configured
// in-app. So a normal install started the indexer with an EMPTY key. Graphiti
// then logs "No LLM client configured - entity extraction will be limited" and,
// because extraction runs BEFORE the Neo4j write, every episode is accepted and
// then dropped. The knowledge graph was silently empty on every default install
// and nothing anywhere said so.
//
// THIS MODULE IS THE ONE ANSWER TO "IS INDEXING ON?" — used by
//   - `scripts/gen-graphiti-env.mjs` (bring-up: hands the key to the indexer
//     container through the environment of the compose command that creates it —
//     it is never written to a file),
//   - the boot phase that states the answer in the app log,
//   - the objects seam's indexing probe (gates the per-episode usage row).
//
// SECRETS. `resolveKnowledgeGraphProviderKey` is the ONLY export that returns
// the key value. The running application hands it out, read through the
// connector of the selected provider (cinatra#5114), and no function here logs
// it, returns a prefix of it, or puts it in an error.
// ---------------------------------------------------------------------------

import { readMetadataValueInternal } from "@/lib/database-metadata";
import type { IndexerAppAnswer } from "@/lib/indexer-request";

/** Where a resolved key came from. `null` when nothing resolved. */
export type KnowledgeGraphKeySource = "stored-connection" | "environment";

/**
 * Which vendor performs ENTITY EXTRACTION in the indexer (cinatra#2591
 * deliverable 2).
 *
 * These are the two the epic's 2026-08-09 ruling names, and the two this repo
 * runs extraction with. Upstream graphiti also ships Gemini/Groq/Azure
 * branches; they are deliberately NOT offered here, because cinatra has no
 * stored connection to resolve a key from — adding one is a connector question,
 * not a substrate question.
 *
 * The EMBEDDER is a separate axis and is never this value: Anthropic publishes
 * no embeddings API at all, so an Anthropic install always ranks on the local
 * floor (docker/kg-embedder). See `buildGraphitiEnv` in
 * `scripts/gen-graphiti-env.mjs`.
 */
export type KnowledgeGraphExtractionProvider = "openai" | "anthropic";

export type KnowledgeGraphKeyResolution = {
  /** The resolved key, or null. NEVER log, echo, or serialize this. */
  key: string | null;
  /**
   * WHICH vendor the resolved key belongs to, or null when nothing resolved.
   * The generator keys the container's whole provider block off this, so it
   * must never disagree with `key`.
   */
  provider: KnowledgeGraphExtractionProvider | null;
  source: KnowledgeGraphKeySource | null;
  /** Operator-facing explanation. Key-free by construction. */
  reason: string;
  /**
   * TRUE when the saved configuration could not be asked for: the application
   * is not running, or it could not read the key, or no database answers.
   *
   * Distinct from "read fine, and there is no key". The bring-up needs the
   * distinction: "I could not ask" must not overwrite the key a running indexer
   * has, while "the operator removed the key" MUST.
   */
  storedReadFailed: boolean;
};

/**
 * What the APP knows about the indexer's provider key.
 *
 * Deliberately named for what it measures. The app can see its own stored
 * configuration; it cannot see what the already-running container was started
 * with, and the pinned wrapper reports no readiness. So the honest vocabulary
 * is "configured / absent / unknown", never "indexing is on" — a key saved a
 * minute ago is configured and NOT yet in the container.
 */
export type KnowledgeGraphProviderKeyState = {
  providerKey: "configured" | "absent" | "unknown";
  /** Operator-facing explanation. Key-free by construction. */
  reason: string;
};

function trimmed(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * The operator's COMMITTED default LLM provider, narrowed to the two the
 * indexer can actually run (cinatra#2591).
 *
 * Read straight from the connector-config metadata key rather than through
 * `@/lib/database#readDefaultLlmProviderFromDatabase`. Two reasons, both about
 * this module's callers: `scripts/gen-graphiti-env.mjs` imports this file
 * during a bring-up whose database may not exist yet, and the whole point of
 * the lazy import there is a SMALL module graph that fails soft. `database.ts`
 * pulls the connector-config cache and the sealing layer with it; the metadata
 * primitive this file already imports does not.
 *
 * The return distinguishes four states, because "the operator chose openai" and
 * "the operator has not chosen yet" must NOT be treated alike — see the
 * cross-vendor rule in `resolveKnowledgeGraphProviderKey`:
 *
 *   "openai" / "anthropic" — BOUND to a vendor this indexer can run.
 *   "unsupported"          — bound to a vendor cinatra stores no connection
 *                            for (gemini/groq/azure). It is still a CHOICE, so
 *                            it binds like any other: extraction resolves
 *                            NOTHING. "We hold no key for your vendor" explains
 *                            why THAT key cannot run extraction; it is not an
 *                            argument for spending a different vendor's.
 *   "unbound"              — the operator has not named a vendor anywhere. No
 *                            choice exists to violate.
 *
 * TWO ROWS, NOT ONE. `llm_default_provider` is written by the setup saga's
 * COMMIT step, but the wizard persists the operator's pick to
 * `setup_provider_selection` BEFORE that — at click time
 * (`src/app/setup/model/actions.ts` -> `selectSetupProviderAction`). Between
 * those two writes, and after a readiness failure that never reached commit, an
 * install has NO committed row while the operator has explicitly chosen a
 * vendor and may already have saved its credential. Reading only the committed
 * row would treat that operator as undecided and route their row content to
 * whichever vendor happened to be tried first. So a selection binds too; the
 * commitment simply outranks it.
 *
 * Both keys are read through the metadata primitive rather than imported from
 * their owning modules on purpose — see the module-graph note above.
 */
type BoundExtractionProvider =
  | KnowledgeGraphExtractionProvider
  | "unsupported"
  | "unbound";

/**
 * The binding, plus the vendor's own NAME when it is one cinatra cannot run.
 *
 * The name is operator-facing only, and it is the whole difference between
 * "extraction is off" and "extraction is off because this install is bound to
 * gemini". Since the choice is binding, "off" now has a vendor-specific cause,
 * and an operator with a perfectly good OpenAI key on file has no other way to
 * learn why it is deliberately not being used.
 */
type BindingRead = { bound: BoundExtractionProvider; vendor: string | null };

/**
 * The vendor name lands in a reason string that is logged and shown. It comes
 * from a database row, so it is narrowed to a short lowercase identifier before
 * it goes anywhere — a name that does not fit is simply omitted, and the
 * sentence still reads. The binding itself never depends on this.
 */
function displayableVendorName(stored: unknown): string | null {
  if (typeof stored !== "string") return null;
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(stored) ? stored : null;
}

function narrowBoundProvider(stored: unknown): BindingRead | null {
  // `null` as the fallback is load-bearing: it is how "no row" is told apart
  // from a row that actually says `openai`.
  if (stored === null || stored === undefined || stored === "") return null;
  if (stored === "anthropic") return { bound: "anthropic", vendor: "anthropic" };
  if (stored === "openai") return { bound: "openai", vendor: "openai" };
  return { bound: "unsupported", vendor: displayableVendorName(stored) };
}

function readBoundExtractionProvider(): BindingRead {
  const committed = narrowBoundProvider(
    readMetadataValueInternal<unknown>("connector_config:llm_default_provider", null),
  );
  if (committed) return committed;
  // Not committed yet — fall to the wizard's own selection row.
  const selected = narrowBoundProvider(
    readMetadataValueInternal<unknown>("connector_config:setup_provider_selection", null),
  );
  return selected ?? { bound: "unbound", vendor: null };
}

/** How the resolution asks the running application for the saved key. */
export type AskApplication = () => Promise<IndexerAppAnswer>;

/**
 * The key comes from the application: the connector of the selected provider
 * reads it (cinatra#5114). `OPENAI_API_KEY` is the fallback, never for another
 * provider than the selected one. Never throws, and never names a key.
 */
export async function resolveKnowledgeGraphProviderKey(
  ask: AskApplication,
): Promise<KnowledgeGraphKeyResolution> {
  // The selection is the host's own row, so it reads without the application.
  let selection: BindingRead | null = null;
  try {
    selection = readBoundExtractionProvider();
  } catch {
    selection = null;
  }

  let answer: IndexerAppAnswer;
  try {
    answer = await ask();
  } catch {
    answer = { state: "unreadable" };
  }

  if (answer.state === "configured") {
    const named = narrowBoundProvider(answer.provider);
    if (!named || named.bound === "unsupported" || named.bound === "unbound") {
      return unresolved(unsupportedReason(named?.vendor ?? null, false), false);
    }
    return {
      key: answer.key.trim(),
      provider: named.bound,
      source: "stored-connection",
      reason: `resolved from the ${named.bound} connection saved in the application`,
      storedReadFailed: false,
    };
  }

  const answered =
    answer.state === "absent"
      ? (narrowBoundProvider(answer.provider) ?? selection ?? { bound: "unbound" as const, vendor: null })
      : selection;
  const bound = answered?.bound;
  // A damaged selection behind a running application is no reason to guess.
  const envRefused =
    bound === "anthropic" || bound === "unsupported" || (!answered && answer.state === "unreadable");
  // With no provider selected there is no saved key the application could hand out.
  const couldNotAsk =
    answer.state === "unreadable" || (answer.state === "not-running" && bound !== "unbound");
  const envSet = trimmed(process.env.OPENAI_API_KEY) !== null;

  const fromEnv = envRefused ? null : trimmed(process.env.OPENAI_API_KEY);
  if (fromEnv) {
    return {
      key: fromEnv,
      provider: "openai",
      source: "environment",
      reason: "resolved from OPENAI_API_KEY in the environment (legacy path)",
      storedReadFailed: couldNotAsk,
    };
  }

  if (bound === "unsupported") {
    return unresolved(unsupportedReason(answered?.vendor ?? null, envSet), couldNotAsk);
  }
  if (answer.state === "not-running") {
    return unresolved(
      envRefused
        ? "the application is not running, so the key saved in it could not be asked for: " +
            "start the application and run `npm run kg:up` again"
        : "the application is not running, so the key saved in it could not be asked for: " +
            "start the application and run `npm run kg:up` again, or set OPENAI_API_KEY",
      couldNotAsk,
    );
  }
  if (answer.state === "unreadable") {
    return unresolved(
      "the running application did not hand out the saved provider key" +
        (envRefused && envSet ? ", and OPENAI_API_KEY is set but NOT substituted" : ""),
      couldNotAsk,
    );
  }
  return unresolved(
    bound === "anthropic" || bound === "openai"
      ? `the selected extraction provider (${bound}) has no key saved in the application` +
          (envRefused && envSet
            ? ", and OPENAI_API_KEY is set but belongs to the OTHER vendor"
            : ", and OPENAI_API_KEY is unset") +
          `. A key for the other vendor is deliberately NOT substituted — extraction ` +
          `sends row content, so it runs on the vendor you chose.`
      : "no provider key is saved in the application and OPENAI_API_KEY is unset",
    false,
  );
}

function unresolved(reason: string, storedReadFailed: boolean): KnowledgeGraphKeyResolution {
  return { key: null, provider: null, source: null, reason, storedReadFailed };
}

function unsupportedReason(vendor: string | null, envSet: boolean): string {
  return (
    `the selected extraction provider${vendor ? ` (${vendor})` : ""} is one ` +
    `cinatra cannot run for knowledge-graph extraction, so there is no key to resolve. ` +
    `A DIFFERENT vendor's key is deliberately NOT substituted` +
    (envSet ? ", including OPENAI_API_KEY, which is set but belongs to another vendor" : "") +
    `, because extraction sends row content and must run on the vendor this install ` +
    `actually names. Select OpenAI or Anthropic to turn extraction on.`
  );
}

// The probe runs on the projection path, which fires every repair cycle. The
// underlying read is a synchronous metadata query, so cache the ANSWER (never
// the key) briefly: long enough that a busy outbox drain does not re-query per
// episode, short enough that configuring a key becomes visible within a minute.
const PROVIDER_KEY_STATE_TTL_MS = 60_000;

let cachedState: { at: number; state: KnowledgeGraphProviderKeyState } | null = null;

/**
 * Presence-only view of {@link resolveKnowledgeGraphProviderKey}, cached.
 *
 * `unknown` is deliberate and distinct from `absent`: it means the question
 * could not be answered (no database yet, a key that will not decrypt), and
 * callers that must not over-claim — the usage-metering gate — treat it
 * differently from a confirmed "no key".
 *
 * SCOPE, stated rather than papered over: this answers "does the APP hold a
 * key", which is what the bring-up injects. It cannot see what the
 * already-running container was started with, and the pinned wrapper reports no
 * readiness. Between saving a key and re-running the bring-up, the app reports
 * `configured` while the container still has none — episode rows are then
 * counted for a fan-out that did not happen (they carry no dollars, so the
 * error is a count, not a bill), and the reverse gap under-counts for one
 * restart. Every operator-facing string therefore says the key applies from the
 * next bring-up, and never claims the indexer is running with it.
 */
export async function readKnowledgeGraphProviderKeyState(
  ask: AskApplication,
  options?: { now?: number },
): Promise<KnowledgeGraphProviderKeyState> {
  const now = options?.now ?? Date.now();
  if (cachedState && now - cachedState.at < PROVIDER_KEY_STATE_TTL_MS) {
    return cachedState.state;
  }
  let state: KnowledgeGraphProviderKeyState;
  try {
    const resolved = await resolveKnowledgeGraphProviderKey(ask);
    if (resolved.key) {
      state = { providerKey: "configured", reason: resolved.reason };
    } else if (resolved.storedReadFailed) {
      // We could not ASK. Answering "absent" here would be a claim we cannot
      // make, and the metering gate treats the two differently on purpose.
      state = { providerKey: "unknown", reason: resolved.reason };
    } else {
      state = { providerKey: "absent", reason: resolved.reason };
    }
  } catch (err) {
    state = {
      providerKey: "unknown",
      reason: `provider-key resolution failed: ${
        err instanceof Error ? err.constructor.name : "unknown error"
      }`,
    };
  }
  cachedState = { at: now, state };
  return state;
}

/** Test seam: drop the memoized answer. */
export function __resetKnowledgeGraphIndexingCacheForTests(): void {
  cachedState = null;
}

/**
 * The single operator-facing sentence for the current state. Used by the boot
 * phase and by the bring-up generator so both say the SAME thing.
 *
 * None of these sentences claims the indexer IS indexing: the app cannot see
 * inside the running container. They say what the app has, and what to do to
 * make the container agree.
 */
export function describeKnowledgeGraphIndexing(state: KnowledgeGraphProviderKeyState): string {
  if (state.providerKey === "configured") {
    return (
      `knowledge-graph provider key CONFIGURED — ${state.reason}. ` +
      "The indexer container uses it from its next bring-up (`npm run kg:refresh`); " +
      "a container started before the key was saved is still running without one."
    );
  }
  if (state.providerKey === "absent") {
    return (
      `knowledge-graph EXTRACTION OFF — no provider key (${state.reason}). ` +
      "Objects are still saved and listed, and they are still SEEDED and RANKED " +
      "through their deterministic anchor nodes on the local embedder floor " +
      "(cinatra#2591); what is off is entity extraction. Configure OpenAI or " +
      "Anthropic in the app, then re-run the bring-up (`npm run kg:refresh`)."
    );
  }
  return (
    `knowledge-graph provider key UNKNOWN — ${state.reason}. ` +
    "Treated as possibly configured; re-run the bring-up (`npm run kg:refresh`) once the " +
    "app's configuration is readable."
  );
}
