"use client";

// ---------------------------------------------------------------------------
// The lifecycle card RUNTIME — host declaration + authoritative refetch +
// composer focus (cinatra#2566, epic #2564 S2; the first two moved verbatim
// out of S1's
// `packages/chat/src/renderable-views/lifecycle-card.tsx`, which re-exports it).
// Design: design@6c20871b4108176c1d0193f19ecd2947f6c6355f
// `specs/app-lifecycle-cards.html` §IV, §IX.
//
// WHY IT MOVED, AND ONLY THAT. S1 put the runtime beside the card SHELL because
// the shell was the only consumer. S2 gives the review card three first-party
// hosts (§IX: the chat thread, the run card, the page gate region) and two of
// them live in this package or above it, while `@cinatra-ai/chat` depends on
// `@cinatra-ai/agents` — so a runtime kept in chat could never be reached from
// the run card without inverting that edge. The runtime therefore sits at the
// package both sides can already import, and chat re-exports it so S1's public
// surface (and its tests) are untouched. The BEHAVIOUR is byte-for-byte S1's.
//
// Three properties this module owns, restated because every host depends on
// them (the third is #2566's composer-focus deliverable, documented at its own
// section below):
//
//  1. FAIL-CLOSED SURFACE GATING. A host opts IN via
//     `LifecycleCardSurfaceProvider`. With no provider there is no host, and a
//     card renders nothing — a surface that has not been reviewed for lifecycle
//     cards (the site widget, whose enablement is S8d's) cannot start drawing
//     them by inheriting a default.
//
//  2. NOTHING WITHOUT AN AUTHORIZED RESOLVE. Before the first successful
//     resolve there is no state, so the card renders no DOM at all — not even a
//     skeleton. A placeholder that appears and then vanishes for a reader who
//     may not see the item is exactly the existence oracle §IV's `absent` state
//     forbids ("no card DOM at all").
// ---------------------------------------------------------------------------

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";

import {
  parseLifecycleResolveEnvelope,
  type LifecycleCardHost,
  type LifecycleDataPartViewType,
  type LifecycleResolveAnswerFor,
} from "@cinatra-ai/agent-ui-protocol/renderable-views";

// The run vocabulary, from the state machine that owns it — a leaf module with
// no database and no drizzle, so it costs this client bundle nothing.
import {
  TERMINAL_RUN_STATUSES,
  type AgentRunStatus,
} from "./run-status";
// The pause a review gate belongs to (its id before the leg suffix): a pure
// leaf module with no imports of its own.
import { baseReviewTaskId } from "@/lib/artifacts/artifact-review-target";

/** The server route that re-authorizes a ref and answers with the card envelope. */
export const LIFECYCLE_VIEW_RESOLVE_PATH = "/api/lifecycle-views/resolve";

/**
 * The BROKER read of the recommendation hold (cinatra#2790, epic #2784 S9f).
 *
 * The hold is the one lifecycle kind carried as a typed INTERRUPT rather than a
 * DATA_PART, so it has no view ref to post at the resolve route above and is
 * addressed by its run instead. A card on a COOKIE host never uses this path —
 * it keeps its server action; a card on a credential-declaring host uses it and
 * nothing else, because a server action cannot carry a host credential and would
 * ride the ambient cookie of a same-origin frame.
 */
export const LIFECYCLE_RECOMMENDATION_HOLD_PATH = "/api/lifecycle-views/recommendation-hold";

/** The broker CONFIRM / ADJUST / SKIP for that hold. Same rule as the read. */
export const LIFECYCLE_RECOMMENDATION_DECIDE_PATH =
  "/api/lifecycle-views/recommendation-hold/decide";

/**
 * The BROKER read of the HITL screen (cinatra#2930, lifecycle-b W3).
 *
 * The second kind carried as a typed INTERRUPT, and so the second one with no
 * view ref to post at the resolve route above: the question an agent paused to
 * ask is addressed by the run the transcript already names. Same rule as the
 * hold's path — a cookie host never uses it, a credential-declaring host uses it
 * and nothing else.
 */
export const LIFECYCLE_HITL_SCREEN_PATH = "/api/lifecycle-views/hitl-screen";

/**
 * The BROKER READ of a run's publish card (cinatra#4150). Like the hitl screen, the publish decision is carried as a
 * typed INTERRUPT with no view ref, so a credential-declaring host reads it by the run the transcript names. A GET: the
 * read sends no decision. A cookie host never uses it.
 */
export const LIFECYCLE_PUBLISH_DECISION_PATH = "/api/lifecycle-views/publish-decision";

/**
 * The BROKER ANSWER to the publish card (cinatra#4758): Allow or Do not allow, from a credential-declaring host. A
 * cookie host never uses it and keeps its server action; the server hands the answer to the same decision roads.
 */
export const LIFECYCLE_PUBLISH_DECISION_DECIDE_PATH = "/api/lifecycle-views/publish-decision/decide";

/**
 * The BROKER ANSWER to that question (cinatra#2930, lifecycle-b W3).
 *
 * The other half of the path above, and it exists for the same reason: a server
 * action cannot carry a host credential, and firing one from a frame that is
 * same-origin to the app would ride the ambient Cinatra cookie of whoever else
 * is signed in on that browser. A cookie host never uses this path — it keeps
 * its server action, unchanged. A credential-declaring host uses it and nothing
 * else, and the server hands the answer to the SAME approval core the action
 * calls.
 */
export const LIFECYCLE_HITL_SCREEN_SUBMIT_PATH =
  "/api/lifecycle-views/hitl-screen/submit";

// ---------------------------------------------------------------------------
// Host declaration — absent means "no host", which means no card.
// ---------------------------------------------------------------------------

// Re-exported for the same stated reason `review-gate-card.tsx` re-exports
// `LIFECYCLE_VIEW_SCHEMA_VERSION`: a host that declares a surface already imports
// this module, and a SECOND import edge from a widely-reachable surface (the run
// panel) into the protocol package widens that surface's reachable graph — the
// route-graph ratchet measures it, and it measured +1 on four locked routes for
// exactly this edge. The type is the protocol's; this is the door the hosts
// already use.
export type { LifecycleCardHost };

const LifecycleCardSurfaceContext = createContext<LifecycleCardHost | null>(null);

/**
 * INSIDE A CONVERSATION — true anywhere under a `chat_thread` declaration, the
 * card's own host included and a NESTED declaration's subtree included
 * (cinatra#3481).
 *
 * WHY CONTAINMENT AND NOT THE HOST. The drawing's sentence is about the place a
 * reader is in, not about the prop the nearest mount happened to pass: "No
 * prompt window is drawn inside a conversation — the prompt window is the box
 * outside the chat" (`app-lifecycle-cards.html` §II). The inline run panel
 * mounts the review card under its own `run_card` declaration, and that panel
 * is drawn INSIDE the thread, so a host read alone would answer "run card" for
 * a card the reader sees between the thread's turns and its composer — the very
 * second box the sentence forbids. This flag is inherited rather than
 * recomputed, so a nested declaration cannot step outside the conversation it
 * is drawn in.
 *
 * `site_widget` is NOT named here: the ruling is the conversation's sentence and
 * the widget keeps the window §IX gives it. Widening this is a deliberate act
 * with its own reading.
 */
const InsideConversationContext = createContext<boolean>(false);

/** True when the subtree is drawn inside a conversation — see the context. */
export function useInsideConversation(): boolean {
  return useContext(InsideConversationContext);
}

/**
 * How a host proves who is asking, when a cookie cannot (cinatra#2577, epic
 * #2564 S8d). Returns the headers to put on the resolve request and the
 * credentials mode to send it with.
 *
 * The first-party hosts declare NOTHING here and keep the cookie: they are
 * cookie-session surfaces and their identity travels by itself. The site widget
 * declares one, because it has no session — its reader is proven by the `cwu_`
 * broker token the embed already holds in a closure, and `credentials: "omit"`
 * is load-bearing on that surface: the embed iframe is same-origin to the
 * Cinatra app, so an ambient Cinatra cookie belonging to WHOEVER ELSE uses this
 * browser would otherwise ride along and answer as them.
 *
 * The token itself never enters React state, a prop, a log or the DOM — only
 * this call does, at the moment a request is built, exactly like the turn POST.
 */
export type LifecycleCardAuth = {
  headers: () => Record<string, string>;
  credentials: RequestCredentials;
  /** cinatra#4217: the host's credential RENEWAL, for a host that replaces its
   *  pair while it stays open (the site widget's frame). The server commits a
   *  renewed pair before its answer reaches the frame, so for that gap a
   *  refusal of the pair the frame still holds is not final. Absent on every
   *  other host, whose refusals stay final exactly as before. */
  renewal?: LifecycleCardAuthRenewal;
};

export type LifecycleCardAuthRenewal = {
  /** True while a renewal request is on its way. */
  pending: () => boolean;
  /** Settles when no renewal request is on its way. After a renewal that
   *  succeeded, `headers()` already carries the renewed pair when this settles.
   *  Bounded by the renewal request's own deadline. */
  settled: () => Promise<void>;
};

/**
 * The EMBEDDING CONTEXT a non-first-party host renders in (cinatra#2577).
 *
 * A card on the site widget is drawn inside `/embed/assistant`, which is itself
 * framed by the registered site. So the review card's §III island — a nested
 * first-party document — has TWO ancestors, and a `frame-ancestors` wall that
 * names only `'self'` refuses to render it (Chrome: "Framing '<app origin>'
 * violates the following Content Security Policy directive: frame-ancestors
 * 'self'. The request has been blocked."). The island was blank on the widget
 * for exactly that reason.
 *
 * These are the SAME two disambiguators the embed page itself carries in its
 * URL, and they are passed on to the island for the SAME reason: so the SERVER
 * can re-derive the one registered origin from its own records. They are
 * opaque selectors, never an origin — nothing a caller writes here can put an
 * origin into a policy. `frameAncestorsDirectiveFor` maps them through the
 * CLOSED host-side binding table and the stored instance row, and fails closed
 * to `'self'`-only for anything it cannot resolve to exactly one registered
 * site.
 */
export type LifecycleCardFrame = {
  /** == the embed's `?assistant` == the `cit_`-bound kind. */
  assistant: string;
  /** == the embed's `?instanceId` — the connector instance disambiguator. */
  instanceId: string;
};

const LifecycleCardAuthContext = createContext<LifecycleCardAuth | null>(null);
const LifecycleCardFrameContext = createContext<LifecycleCardFrame | null>(null);

/**
 * "Does this subtree carry a FIRST-PARTY COOKIE SESSION?" (cinatra#2683, epic
 * #2564 S8f.)
 *
 * A separate context from the host and the auth, because those two answer a
 * different question and answer it UNSAFELY for this one. Both are `null` in
 * TWO distinct situations: on a properly declared cookie surface, and on a
 * BROKEN non-cookie declaration that the provider refused. Anything reading
 * "auth === null" as "cookie session" therefore treats a mis-wired widget mount
 * as first-party — and a cookie-bound server action fired from the widget frame,
 * which is same-origin to the app, answers (and records decisions) as whoever
 * else is signed in on that browser.
 *
 * This context is the answer that fails the right way: TRUE only when a
 * COOKIE_SESSION_HOSTS host is declared with no credential — the one shape that
 * really does travel by cookie. No provider, a refused declaration, or any
 * credential-bearing host all read FALSE, so a caller that gates a cookie-bound
 * affordance on it draws nothing and issues no request rather than guessing.
 */
const LifecycleCardCookieSessionContext = createContext<boolean>(false);
// A refused declaration is distinct from no provider: a nested cookie host
// must not recover the identity that an enclosing broker declaration refused.
const LifecycleCardDeclarationRefusedContext = createContext<boolean>(false);

// ---------------------------------------------------------------------------
// THE ANSWERED QUESTION, TOLD BY THE CARD THAT TOOK THE ANSWER (cinatra#4375).
//
// Inside a conversation (`chat_thread`, `site_widget`) the run's question and
// its Continue belong to the conversation's own HITL screen card, a SIBLING of
// the run panel (`runCardOwnsLifecycleCopy`). The panel holds its working slot
// from an accepted Continue until the server resumes by matching the question
// on file against the one the person answered (cinatra#3739, fix leg 19), but it
// learned that only from its OWN submit. A Continue pressed on the sibling card
// never reached it, so on the widget the panel drew its "pending approval"
// progress plate over a run that was working.
//
// So the sibling card says it here, and only this: "on this run, the question
// with this review task, renderer and field was answered". It says it AT THE
// PRESS, before its request, exactly as the panel's own Continue arms its key
// before its own request (cinatra#4011: on the widget the request stayed
// in flight until the run had reached its next gate, 32 s later, so a record
// written on the answer held the working slot only for that one moment). So
// the record exists FROM THE PRESS, before any outcome, and a later press on
// the same run for another question replaces it.
//
// EACH PRESS IS ONE ATTEMPT. The record keeps the attempts still in flight for
// its question and whether any of them was accepted (`outcome.ok === true`).
// An attempt that is not accepted takes back only ITSELF: the record goes only
// when no attempt for it is still in flight and none was accepted. So two
// overlapping submits of the same question (a double press, a card that moved
// and was pressed again) cannot erase each other's answer, in either order, and
// an attempt whose record was replaced by a newer press changes nothing.
// Which outcome is "not accepted" is the card's: on the broker door the server
// already answers "already resolved" as accepted; on the cookie door "already
// resolved" and "no longer pending" are not this submit's accepted answer.
// The panel only ever compares what is on file against it, so a question with
// any other review task, renderer or field still counts as open. It carries no
// credential and no answer, and it authorizes nothing.
//
// ONE REGISTER PER CONVERSATION. The provider below declares one, and a nested
// declaration (the run panel's own `run_card`) inherits the enclosing one, so
// the card and the panel that share a conversation share its register.
// ---------------------------------------------------------------------------

/** What the sibling card tells the panel: the pressed question's identity. */
export type AnsweredHitlQuestion = {
  reviewTaskId: string;
  xRenderer: string;
  fieldName: string | null;
};

/** One press of one card: the token its outcome is settled with. */
export type AnsweredHitlAttempt = {
  readonly runId: string;
  readonly key: string;
  readonly id: number;
};

/** One answered question per run, compared BY VALUE as a string key. */
export type AnsweredHitlQuestionRegister = {
  subscribe: (listener: () => void) => () => void;
  /** The key of the question on record for this run, or `null`. */
  answeredOn: (runId: string) => string | null;
  /**
   * Record that this run's question was answered, from the press on. Returns
   * the attempt to settle, or `null` when nothing was recorded.
   */
  announceAnswered: (runId: string, question: AnsweredHitlQuestion) => AnsweredHitlAttempt | null;
  /** This attempt was accepted: the record stands until another question replaces it. */
  acceptAnswered: (attempt: AnsweredHitlAttempt | null) => void;
  /** This attempt was not accepted: take back only this attempt. */
  withdrawAnswered: (attempt: AnsweredHitlAttempt | null) => void;
};

/** The key a question is matched on: its review task, renderer and field. */
export function answeredHitlQuestionKey(question: {
  reviewTaskId: string;
  xRenderer: string;
  fieldName?: string | null;
}): string {
  return JSON.stringify([question.reviewTaskId, question.xRenderer, question.fieldName ?? ""]);
}

type AnsweredRecord = { key: string; inFlight: Set<number>; accepted: boolean };

export function createAnsweredHitlQuestionRegister(): AnsweredHitlQuestionRegister {
  const answered = new Map<string, AnsweredRecord>();
  const listeners = new Set<() => void>();
  let lastAttempt = 0;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  /** The record this attempt belongs to, or `null` if a newer press replaced it. */
  const recordOf = (attempt: AnsweredHitlAttempt | null): AnsweredRecord | null => {
    if (!attempt) return null;
    const record = answered.get(attempt.runId);
    return record && record.key === attempt.key && record.inFlight.has(attempt.id) ? record : null;
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    answeredOn(runId) {
      return answered.get(runId)?.key ?? null;
    },
    announceAnswered(runId, question) {
      // A run and a question with a review task and a renderer, or nothing.
      if (typeof runId !== "string" || runId.length === 0) return null;
      if (typeof question?.reviewTaskId !== "string" || question.reviewTaskId.length === 0) return null;
      if (typeof question.xRenderer !== "string" || question.xRenderer.length === 0) return null;
      const key = answeredHitlQuestionKey(question);
      const id = (lastAttempt += 1);
      const record = answered.get(runId);
      if (record && record.key === key) {
        // The same question pressed again: one more attempt on the same record.
        record.inFlight.add(id);
      } else {
        // A first press, or a newer press for another question: it replaces.
        answered.set(runId, { key, inFlight: new Set([id]), accepted: false });
        notify();
      }
      return { runId, key, id };
    },
    acceptAnswered(attempt) {
      const record = recordOf(attempt);
      if (!record) return;
      record.inFlight.delete(attempt!.id);
      record.accepted = true;
    },
    withdrawAnswered(attempt) {
      const record = recordOf(attempt);
      if (!record) return;
      record.inFlight.delete(attempt!.id);
      // Only when no attempt for it is in flight and none was accepted.
      if (record.inFlight.size > 0 || record.accepted) return;
      answered.delete(attempt!.runId);
      notify();
    },
  };
}

const AnsweredHitlQuestionContext = createContext<AnsweredHitlQuestionRegister | null>(null);

/** The conversation's register, or `null` outside any host declaration. */
export function useAnsweredHitlQuestionRegister(): AnsweredHitlQuestionRegister | null {
  return useContext(AnsweredHitlQuestionContext);
}

const noAnsweredQuestion = (): string | null => null;

/**
 * The key of the question on record for this run through the conversation's
 * card (pressed and in flight, or accepted), or `null`. Always `null` with no
 * register.
 */
export function useAnsweredHitlQuestionKey(runId: string): string | null {
  const register = useAnsweredHitlQuestionRegister();
  const read = useCallback(
    () => (register ? register.answeredOn(runId) : null),
    [register, runId],
  );
  return useSyncExternalStore(register?.subscribe ?? noopSubscribe, read, noAnsweredQuestion);
}

// ---------------------------------------------------------------------------
// THE RUN'S STEP SURFACES, TOLD BY THE PANEL THAT HOLDS THE STREAM (cinatra#6267).
//
// A paused step that declares a choice publishes its A2UI surface on the run's
// stream (cinatra#5666), and only the run panel holds that stream. Inside a
// conversation the step's question is drawn by the conversation's own HITL
// screen card, a SIBLING of the panel (`runCardOwnsLifecycleCopy`), so the panel
// hands the run's surfaces here and the card reads them. The card still asks
// the server whether the run is asking and which step, and draws a surface only
// for that step (`selectGateSurface`). It carries no credential and no answer,
// and it authorizes nothing. One relay per conversation, inherited by a nested
// declaration exactly as the answered-question register is.
// ---------------------------------------------------------------------------

/** The run's surfaces by surface id, as the run stream hook keeps them. */
export type RunStepSurfaces = Readonly<Record<string, unknown>>;

export type RunStepSurfacesRelay = {
  subscribe: (listener: () => void) => () => void;
  surfacesOf: (runId: string) => RunStepSurfaces | undefined;
  /** The panel's current surfaces for its run; `undefined` takes them back. */
  publish: (runId: string, surfaces: RunStepSurfaces | undefined) => void;
};

export function createRunStepSurfacesRelay(): RunStepSurfacesRelay {
  const surfaces = new Map<string, RunStepSurfaces>();
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    surfacesOf(runId) {
      return surfaces.get(runId);
    },
    publish(runId, next) {
      if (typeof runId !== "string" || runId.length === 0) return;
      if (surfaces.get(runId) === next) return;
      if (next === undefined) surfaces.delete(runId);
      else surfaces.set(runId, next);
      for (const listener of listeners) listener();
    },
  };
}

const RunStepSurfacesContext = createContext<RunStepSurfacesRelay | null>(null);

/** The conversation's surfaces relay, or `null` outside any host declaration. */
export function useRunStepSurfacesRelay(): RunStepSurfacesRelay | null {
  return useContext(RunStepSurfacesContext);
}

const noRunStepSurfaces = (): RunStepSurfaces | undefined => undefined;

/** The surfaces the conversation's panel holds for this run, or `undefined`. */
export function useRunStepSurfaces(runId: string): RunStepSurfaces | undefined {
  const relay = useRunStepSurfacesRelay();
  const read = useCallback(() => relay?.surfacesOf(runId), [relay, runId]);
  return useSyncExternalStore(relay?.subscribe ?? noopSubscribe, read, noRunStepSurfaces);
}

/**
 * The hosts whose identity travels by COOKIE. Every other host must declare a
 * credential, and the provider refuses to mount without one.
 *
 * WHY THIS IS A CLOSED LIST AND NOT AN `auth?:` DEFAULT (codex round 0, finding
 * 2). `auth` used to be optional for every host, so
 * `<LifecycleCardSurfaceProvider host="site_widget">` — one dropped prop, one
 * refactor, one second widget mount — would have sent both the resolve and the
 * DECISION same-origin with an ambient cookie. On a surface that is same-origin
 * to the app, that is the forbidden fallback in its worst form: the server
 * would answer, and record a decision, as whoever else uses that browser. The
 * unsafe shape is removed rather than documented.
 */
const COOKIE_SESSION_HOSTS: ReadonlySet<LifecycleCardHost> =
  new Set<LifecycleCardHost>(["chat_thread", "run_card", "page_gate_region"]);

/**
 * Declare the host a subtree renders lifecycle cards on. A host opts IN; there
 * is no default. S8d (cinatra#2577) turns the widget on: the embed wraps its
 * transcript in `<LifecycleCardSurfaceProvider host="site_widget" auth={…}>`,
 * and a surface that declares nothing still renders no lifecycle card DOM at
 * all.
 *
 * FAIL-CLOSED ON THE CREDENTIAL. A cookie-session host must declare no `auth`
 * and keeps S1's exact same-origin request. Any other host MUST declare one, and
 * it must be `credentials: "omit"` — a broker surface that sent cookies would be
 * asking the server to pick between two identities. A violation declares NO host
 * at all, so the subtree renders no lifecycle card DOM and issues no request:
 * the same silence as a surface that never opted in.
 */
export function LifecycleCardSurfaceProvider({
  host,
  auth,
  frame,
  children,
}: {
  host: LifecycleCardHost;
  auth?: LifecycleCardAuth;
  /** The embedding context, for a host that renders inside another frame. A
   *  cookie-session host is first-party and declares none; one declared there
   *  is IGNORED rather than trusted, so a stray prop can never widen a
   *  first-party wall. */
  frame?: LifecycleCardFrame;
  children: ReactNode;
}): ReactElement {
  // The conversation this subtree is drawn in, if any — inherited, so a nested
  // declaration (the inline run panel's `run_card`) stays inside the thread it
  // is drawn in (cinatra#3481).
  const outerInsideConversation = useContext(InsideConversationContext);
  const outerDeclarationRefused = useContext(LifecycleCardDeclarationRefusedContext);
  // The conversation's answered-question register (cinatra#4375): inherited
  // when an enclosing declaration made one, so the card and the panel share it.
  const outerAnsweredRegister = useContext(AnsweredHitlQuestionContext);
  const [ownAnsweredRegister] = useState(createAnsweredHitlQuestionRegister);
  const answeredRegister = outerAnsweredRegister ?? ownAnsweredRegister;
  // The conversation's step surfaces relay (cinatra#6267), inherited the same way.
  const outerSurfacesRelay = useContext(RunStepSurfacesContext);
  const [ownSurfacesRelay] = useState(createRunStepSurfacesRelay);
  const surfacesRelay = outerSurfacesRelay ?? ownSurfacesRelay;
  const cookieHost = COOKIE_SESSION_HOSTS.has(host);
  // A broker declaration is checked for its SHAPE here; whether it holds a
  // widget user token is asked at each request (`lifecycleRequestCredential`),
  // because the embed's tokens arrive and leave without a re-render (#3051).
  const credentialOk = !outerDeclarationRefused && (cookieHost
    ? auth === undefined
    : auth !== undefined && auth.credentials === "omit");
  // Both fields must be present and non-empty; a half-declared frame is no
  // frame, so the island falls back to the first-party wall rather than being
  // asked to resolve half a binding.
  const frameOk =
    !cookieHost &&
    frame !== undefined &&
    typeof frame.assistant === "string" &&
    frame.assistant.length > 0 &&
    typeof frame.instanceId === "string" &&
    frame.instanceId.length > 0;
  return (
    <LifecycleCardSurfaceContext.Provider value={credentialOk ? host : null}>
      <LifecycleCardAuthContext.Provider value={credentialOk ? (auth ?? null) : null}>
        <LifecycleCardFrameContext.Provider
          value={credentialOk && frameOk ? (frame ?? null) : null}
        >
          {/* TRUE only for a well-formed cookie-session declaration — see the
              context's own note for why "no auth" is not the same question. */}
          <LifecycleCardCookieSessionContext.Provider value={cookieHost && credentialOk}>
            {/* A refused declaration draws no card at all, so only a well-formed
                one opens a conversation; an inherited TRUE is never dropped. */}
            <InsideConversationContext.Provider
              value={outerInsideConversation || (credentialOk && host === "chat_thread")}
            >
              <LifecycleCardDeclarationRefusedContext.Provider value={!credentialOk}>
                <AnsweredHitlQuestionContext.Provider value={answeredRegister}>
                  <RunStepSurfacesContext.Provider value={surfacesRelay}>
                    {children}
                  </RunStepSurfacesContext.Provider>
                </AnsweredHitlQuestionContext.Provider>
              </LifecycleCardDeclarationRefusedContext.Provider>
            </InsideConversationContext.Provider>
          </LifecycleCardCookieSessionContext.Provider>
        </LifecycleCardFrameContext.Provider>
      </LifecycleCardAuthContext.Provider>
    </LifecycleCardSurfaceContext.Provider>
  );
}

/**
 * TRUE only inside a well-formed cookie-session host declaration.
 *
 * Gate every COOKIE-BOUND affordance on this — a server action, a first-party
 * fetch that relies on the ambient session, a deep link into the app that only
 * a signed-in first-party page can follow. Outside such a declaration it is
 * FALSE, including when there is no provider at all, so the default is silence.
 */
export function useCookieSessionSurface(): boolean {
  return useContext(LifecycleCardCookieSessionContext);
}

/** A malformed enclosing declaration stays refused across nested providers. */
export function useLifecycleCardDeclarationRefused(): boolean {
  return useContext(LifecycleCardDeclarationRefusedContext);
}

export function useLifecycleCardHost(): LifecycleCardHost | null {
  return useContext(LifecycleCardSurfaceContext);
}

/**
 * ONE LIFECYCLE CARD PER RUN PER TURN.
 *
 * The inline run panel declares the `run_card` host and mounts the run's
 * lifecycle cards on it. Inside a chat transcript that panel is a SIBLING of
 * the conversation's own mount of the SAME card for the SAME run, so both
 * drawing it shows a person two cards for one decision.
 *
 * This is the rule that settles it, and it is a FUNCTION rather than a line of
 * JSX so the panel and the transcript's own test agree by construction instead
 * of by two copies of the same condition: when an outer CONVERSATION host is
 * already in scope, the conversation's card owns the run and the panel
 * withholds its copy — in every state, held and settled alike. Anywhere else,
 * including the run page where there is no outer host at all, the panel keeps
 * its copy.
 *
 * BOTH CONVERSATION HOSTS, not just `chat_thread` (cinatra#2790, epic #2784
 * S9f). One column serves `/chat` and the site widget, and S9f made it mount
 * the recommendation card on the widget arm too. The duplication the rule
 * exists to prevent is therefore reachable under `site_widget` exactly as it is
 * under `chat_thread`, and the answer is the same one: the transcript owns the
 * copy. Naming only the cookie host here would have made the widget the one
 * surface where a person can be shown two cards for one decision.
 *
 * Gating on the ambient host rather than on a `surface` prop is deliberate: a
 * future embedder of the panel inside a transcript inherits the rule without
 * having to remember to pass anything.
 */
export function runCardOwnsLifecycleCopy(
  ambientHost: LifecycleCardHost | null,
): boolean {
  return ambientHost !== "chat_thread" && ambientHost !== "site_widget";
}

// ---------------------------------------------------------------------------
// THE TURN'S SETTLED SCHEDULE REGISTER (cinatra#3174)
// ---------------------------------------------------------------------------
//
// The schedule card's own section says what may share its turn: "The card is
// the scheduling step, in the turn - and it is the only thing drawn", and "One
// card, five readings, and never a second card". A turn that also carried a
// run-progress panel and a second decidable card was drawing three things where
// the section draws one.
//
// WHY THE TURN CANNOT ANSWER THIS BY ITSELF. The card's payload on the wire is
// a REF and nothing else - deliberately, so a transcript states nothing about a
// gate - and which of the five readings it is in comes back from the
// authoritative resolve, inside the card. A container that wanted to know
// whether it is carrying a settled schedule card would have to resolve the ref
// a second time, on a surface that is not the card's host, which is exactly the
// second dispatch path the lifecycle wire exists to prevent.
//
// SO THE CARD REPORTS, AND THE CONTAINER LISTENS. The same shape the recommendation
// card already uses to tell its turn whether the run panel must wait, moved into
// a context because this card is mounted through the view REGISTRY - a dispatch
// that is identity-agnostic by contract and must not gain a per-kind callback
// prop.
//
// FAIL-CLOSED, LIKE EVERY OTHER DECLARATION HERE. A surface with NO provider -
// the run page, the review page, and any turn that carries no run - has no
// register, the report is a no-op, and nothing about those surfaces changes.
// ---------------------------------------------------------------------------

/** Told by a card: this mount is settled. A turn-level durable view may also
 * identify its run through the admitted body; an opaque ref is never that ID. */
export type SettledScheduleRegister = (cardId: string, settled: boolean, runId?: string | null) => void;

const SettledScheduleRegisterContext = createContext<SettledScheduleRegister | null>(null);

/** Declares that this subtree's container wants to hear about settled schedule
 *  cards drawn inside it. */
export function SettledScheduleRegisterProvider({
  register,
  children,
}: {
  register: SettledScheduleRegister;
  children: ReactNode;
}): ReactElement {
  return (
    <SettledScheduleRegisterContext.Provider value={register}>
      {children}
    </SettledScheduleRegisterContext.Provider>
  );
}

/**
 * Report this card's reading to whatever container declared a register.
 *
 * REPORTED PER MOUNT, NOT PER REF (convergence). The first version keyed the
 * report on the card's own wire ref, which is wrong in the one case that
 * matters: two mounts carrying the SAME ref - a view appended twice into one
 * turn - collapsed into one entry, so the first of them to unmount answered
 * `false` for the other and gave the container back a turn that still draws a
 * settled card. The key is therefore the ref AND this mount's own id, so every
 * mount is counted once and answers only for itself. The ref stays in the key
 * because it is what makes a report readable in a proof.
 *
 * The cleanup reports `false` rather than deleting silently: a card that
 * unmounts, and one that leaves the settled reading, both have to give the
 * container its turn back.
 */
export function useReportSettledSchedule(cardId: string, settled: boolean, runId?: string | null): void {
  const register = useContext(SettledScheduleRegisterContext);
  const mountId = useId();
  const key = `${cardId}#${mountId}`;
  useEffect(() => {
    if (register === null) return;
    register(key, settled, runId);
    return () => register(key, false, runId);
  }, [register, key, settled, runId]);
}

// ---------------------------------------------------------------------------
// COMPOSER FOCUS — which review card the chat composer is bound to
// (cinatra#2566's composer-focus deliverable; the program Done-definition is
// cinatra#2573: "multiple concurrent gates require explicit composer focus").
//
// WHY IT LIVES HERE. It is the same shape as the host declaration above and it
// has the same two-sided reach problem: the CARD (this package) offers the focus
// affordance and the COMPOSER (`@cinatra-ai/chat`, which depends on this
// package and never the other way round) reads the binding. This module is
// already the one both sides import, so the focus state sits beside the host
// declaration rather than in a third module neither could reach.
//
// WHAT FOCUS IS FOR. #2566: "composer routing engages only when exactly one
// eligible gate is active OR the user explicitly focused a card". A comment
// typed into the chat box is a real decision-module call against ONE gate, so
// the composer must never pick a gate for the reader. Two gates and no explicit
// focus is not "use the latest one" — it is a question the surface has to ask.
//
// ELIGIBILITY IS THE SERVER'S ANSWER, NOT A GUESS. A card registers itself only
// after its authoritative resolve says the gate is open AND this reader may
// comment on it (`canComment`). A reader who may read but not respond registers
// nothing, so the composer can never bind to a gate whose comment would be
// refused — the control does not exist rather than failing on press.
//
// FAIL-CLOSED, LIKE THE HOST. A surface with NO provider (the review page, the
// run-detail page — neither has a chat composer) has no store, so its cards
// register nothing and draw no focus affordance at all. Composer focus cannot
// appear on a surface that has not opted in.
// ---------------------------------------------------------------------------

/**
 * What a composer comment answers with. Deliberately NOT the review outcome
 * union: this module is the generic card runtime and must not learn the review
 * vocabulary. The CARD maps its own outcome to this, so the sentence the reader
 * reads in the transcript is written once, where the review copy already lives.
 */
export type ComposerCommentResult = {
  /** The comment reached the decision module and was recorded. */
  ok: boolean;
  /** The one line the composer surface shows back. Never carries identifiers. */
  message: string;
};

/**
 * The comment path of ONE card — the card's own action, handed to the composer
 * rather than re-implemented by it. That is what makes "a typed comment goes
 * through the same path the card's decision bar uses" true by construction: the
 * composer calls the very closure the bar calls, with the card's credential and
 * the card's post-decision re-resolve already inside it.
 */
export type ComposerCommentAction = (comment: string) => Promise<ComposerCommentResult>;

/** What the composer knows about the review gates on screen right now. */
export type ComposerFocusSnapshot = {
  /**
   * The refs of the gates that may currently take a composer comment, in the
   * order their cards registered. The ORDER is not a priority — nothing reads
   * "the latest one"; it exists only so the snapshot is stable and printable.
   */
  eligible: readonly string[];
  /** The ref the reader explicitly focused, or `null` if they have not. */
  focused: string | null;
  /**
   * The reader took the composer BACK — they pressed the bound card's control
   * to release it.
   *
   * This exists because the single-gate case binds with no press at all, and
   * without a release there would be no way out of it: a lone open review would
   * turn every chat message into a comment (which on a single-target automatic
   * gate resolves as `changes_requested` and sends the run into a repair) with
   * no affordance to stop. A binding the reader cannot decline is not a binding,
   * it is a capture.
   */
  released: boolean;
};

/** Where a composer message goes — the ONE answer every caller reads. */
export type ComposerTargetResolution =
  /** No review gate is taking composer input; the composer behaves as before. */
  | { kind: "none" }
  /**
   * The composer is bound to exactly this gate. `explicit` distinguishes the
   * reader's own choice from the single-gate case #2566 allows to bind on its
   * own, because only an EXPLICIT choice may outrank an open field gate.
   */
  | { kind: "target"; ref: string; explicit: boolean }
  /** Several gates could take it and the reader has not said which. */
  | { kind: "ambiguous"; count: number };

const EMPTY_FOCUS_SNAPSHOT: ComposerFocusSnapshot = {
  eligible: [],
  focused: null,
  released: false,
};

/**
 * The focus reducer — PURE, so the one rule the whole deliverable rests on is
 * testable without a browser.
 *
 * Precedence, in order:
 *  1. no eligible gate               → `none` (the composer is untouched);
 *  2. an explicit focus that is still eligible → that gate, explicitly;
 *  3. the reader RELEASED the composer → `none`, and no ambiguity prompt: they
 *     have answered the question the prompt asks;
 *  4. exactly one eligible gate      → that gate, implicitly (#2566);
 *  5. otherwise                      → `ambiguous`.
 *
 * A STALE EXPLICIT FOCUS IS NOT A TARGET. A ref the reader focused that is no
 * longer eligible (decided elsewhere, access lost, the card unmounted) falls
 * through to the rules below it, so a comment can never land on a gate the
 * reader focused a while ago and the surface no longer shows as open.
 */
export function resolveComposerTarget(
  snapshot: ComposerFocusSnapshot,
): ComposerTargetResolution {
  const eligible = snapshot.eligible;
  if (eligible.length === 0) return { kind: "none" };
  if (snapshot.focused !== null && eligible.includes(snapshot.focused)) {
    return { kind: "target", ref: snapshot.focused, explicit: true };
  }
  if (snapshot.released) return { kind: "none" };
  if (eligible.length === 1) return { kind: "target", ref: eligible[0]!, explicit: false };
  return { kind: "ambiguous", count: eligible.length };
}

/**
 * The focus store. An EXTERNAL store rather than component state so a focus
 * press re-renders the cards that subscribe and nothing else — the chat page
 * that owns it reads the binding imperatively at send time and never re-renders
 * a transcript because a card was focused.
 */
export type ComposerFocusStore = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ComposerFocusSnapshot;
  /**
   * Declare a gate able to take a composer comment, WITH the action that takes
   * it. Returns the un-register.
   *
   * REF-COUNTED: the same gate can legitimately be mounted twice (a run card and
   * a thread card for one gate, React's development double-invoke), and one
   * unmount must not strike an identity another mount is still showing. The
   * LATEST registration owns the action, so a re-registering card replaces its
   * own closure rather than accumulating stale ones.
   */
  registerEligible: (ref: string, comment?: ComposerCommentAction) => () => void;
  /**
   * The comment path of an eligible gate, or `undefined` if it is not one.
   *
   * `undefined` is now TWO answers rather than one, and the difference does not
   * matter to any caller: the ref is not eligible at all, or it is eligible and
   * its card has no comment road. A schedule card is the second — its typed road
   * is the server's grant, not a comment — and the one consumer of this lookup
   * already refuses an absent action rather than inventing one.
   */
  getCommentAction: (ref: string) => ComposerCommentAction | undefined;
  /** The reader chose this card. */
  focus: (ref: string) => void;
  /** The reader took the binding back; the composer is a chat box again. */
  clearFocus: () => void;
};

export function createComposerFocusStore(): ComposerFocusStore {
  const entries = new Map<string, { count: number; comment?: ComposerCommentAction }>();
  let focused: string | null = null;
  let released = false;
  // Cached because `useSyncExternalStore` compares snapshots by identity: a
  // fresh object per read would loop forever.
  let snapshot: ComposerFocusSnapshot = EMPTY_FOCUS_SNAPSHOT;
  const listeners = new Set<() => void>();

  const publish = (): void => {
    snapshot = { eligible: Array.from(entries.keys()), focused, released };
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    getCommentAction(ref) {
      return entries.get(ref)?.comment;
    },
    registerEligible(ref, comment) {
      const existing = entries.get(ref);
      // A release is scoped to the reviews that were open when the reader made
      // it. When the last one closes and a NEW one arrives later, the composer
      // is offered again — otherwise one release early in a thread would
      // silently disable the binding for every review after it.
      if (entries.size === 0) released = false;
      entries.set(ref, { count: (existing?.count ?? 0) + 1, comment });
      publish();
      let unregistered = false;
      return () => {
        // Idempotent: a double-call must not decrement another mount's count.
        if (unregistered) return;
        unregistered = true;
        const current = entries.get(ref);
        if (!current) return;
        if (current.count > 1) entries.set(ref, { ...current, count: current.count - 1 });
        else entries.delete(ref);
        // The focus is deliberately LEFT pointing at a ref that just went away.
        // A card re-registers on every re-resolve, and clearing here would drop
        // the reader's choice on a refresh they never saw. `resolveComposerTarget`
        // already refuses to treat a non-eligible focus as a target, so the
        // stale value can never route a comment.
        publish();
      };
    },
    focus(ref) {
      if (focused === ref && !released) return;
      focused = ref;
      released = false;
      publish();
    },
    clearFocus() {
      if (focused === null && released) return;
      focused = null;
      released = true;
      publish();
    },
  };
}

const ComposerFocusContext = createContext<ComposerFocusStore | null>(null);

/**
 * Declare that this subtree's review cards may bind a composer. Mounted by the
 * chat page around the transcript; every other surface mounts nothing and its
 * cards therefore offer no focus affordance.
 */
export function LifecycleComposerFocusProvider({
  store,
  children,
}: {
  store: ComposerFocusStore;
  children: ReactNode;
}): ReactElement {
  return (
    <ComposerFocusContext.Provider value={store}>{children}</ComposerFocusContext.Provider>
  );
}

export function useComposerFocusStore(): ComposerFocusStore | null {
  return useContext(ComposerFocusContext);
}

// ---------------------------------------------------------------------------
// THE SETTLE BUS (cinatra#2853, the picture leg).
//
// THE DEFECT IT CLOSES. A card re-resolved on mount and on window focus, and on
// nothing else. So a decision taken through the card's OWN button settled it —
// the button calls `refresh()` — while a decision taken any other way in the
// same page session did not: the gate was resolved, the person was answered in
// the conversation, and the card underneath kept drawing `pending` with its
// terminal Approve and Reject still pressable until the thread was re-opened.
// Plan (A) §4.1 is explicit that the card "says in place what it did"; a card
// still offering a decision over a resolved gate says the opposite.
//
// WHAT IT IS. One announcement — "this ref has been decided" — and a per-ref
// counter every mounted card for that ref folds into its reload token. It
// carries NO state about the decision: what settled the gate is the server's
// answer, and the card re-reads it under the reader's own access exactly as it
// does on mount. The bus can therefore only ever cost a re-resolve, which is
// why nothing that publishes on it needs to be trusted.
//
// WHO ANNOUNCES. Two roads, and the card takes whichever arrives first:
//   · THE DECIDE'S OWN RESULT — the conversation announces the refs a message
//     carried a grant for once that turn has finished, because the one thing
//     that could have pressed them is that message's own single-use grant;
//   · THE GATE ROW — the conversation's registry of open gates announces a card
//     whose gate has closed underneath it.
// A card's own button announces too, so a gate drawn twice (a run card and a
// thread card for one run) settles in both places rather than in the one that
// was pressed.
// ---------------------------------------------------------------------------

/** Announce and observe "this card has been decided" within one page session. */
export type LifecycleCardSettleBus = {
  subscribe: (listener: () => void) => () => void;
  /** How many times this ref has been announced. Compared BY VALUE. */
  settledAt: (ref: string) => number;
  /** Say that this ref has been decided. Costs the mounted cards a re-resolve. */
  announceSettled: (ref: string) => void;
  /**
   * THE REF THAT REPLACED THIS ONE, or `null` (cinatra#2853, the second leg).
   *
   * A schedule proposal cannot be edited — a proposal ref IS the proposal — so
   * changing one RE-PROPOSES and mints a replacement. A card mounted on the old
   * ref has to be told, or it keeps drawing the schedule the person just asked
   * to change with its own Confirm still live.
   */
  replacementFor: (ref: string) => string | null;
  /**
   * Say that `supersededRef`'s card is now drawn from `replacementRef`.
   *
   * IT IS STILL ONLY A RE-RESOLVE. Like `announceSettled`, this carries no claim
   * the card acts on: the card swaps the ref it asks about and re-resolves under
   * the READER'S OWN ACCESS, exactly as it does on mount, and a ref that is not
   * theirs answers `absent`. It is the same swap the card's own Adjust button
   * performs from the endpoint's answer, reached from the typed road.
   *
   * A CHAIN CONVERGES, AND IT CANNOT CLOSE. Two adjusts in one session announce
   * a→b then b→c; a card on `a` follows to `b`, reads `b`'s own entry and
   * follows to `c`. An announcement whose replacement already leads BACK to the
   * ref being replaced is refused, so the walk a card performs is always finite
   * — a cycle here would be a card re-pointing itself forever.
   */
  announceReplacement: (supersededRef: string, replacementRef: string) => void;
};

export function createLifecycleCardSettleBus(): LifecycleCardSettleBus {
  const generations = new Map<string, number>();
  const replacements = new Map<string, string>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    settledAt(ref) {
      return generations.get(ref) ?? 0;
    },
    announceSettled(ref) {
      // An empty ref is not an address. Announcing one would bump every card
      // that asked about the empty string, which is none of them today and is
      // not a behaviour worth leaving available.
      if (typeof ref !== "string" || ref.length === 0) return;
      generations.set(ref, (generations.get(ref) ?? 0) + 1);
      notify();
    },
    replacementFor(ref) {
      if (typeof ref !== "string" || ref.length === 0) return null;
      return replacements.get(ref) ?? null;
    },
    announceReplacement(supersededRef, replacementRef) {
      // Two real, different addresses or nothing happened. A self-replacement
      // is the one input that could make a mounted card follow itself forever.
      if (typeof supersededRef !== "string" || supersededRef.length === 0) return;
      if (typeof replacementRef !== "string" || replacementRef.length === 0) return;
      if (supersededRef === replacementRef) return;
      // NO CYCLE, EVER. A card follows this map during render, so a chain that
      // led back to where it started would re-point that card forever rather
      // than settle. The walk is bounded by the number of entries: a longer one
      // is impossible in a map this size, and refusing on the bound is the safe
      // direction — an announcement dropped costs a re-draw, a cycle costs the
      // page. Nothing legitimate builds one: every re-proposal mints a token
      // that has never existed before.
      let hop = replacementRef;
      for (let step = 0; step <= replacements.size; step += 1) {
        if (hop === supersededRef) return;
        const next = replacements.get(hop);
        if (next === undefined) break;
        hop = next;
      }
      // FIRST ANNOUNCEMENT WINS. A ref is replaced once; a second word about the
      // same one is a replay of the turn that said it (the driver replays a
      // completed tool result on a durable-log resume) or a later message's
      // announcement arriving about a ref no card is drawn from any more.
      // Letting it overwrite would move a card that has already moved on.
      if (replacements.has(supersededRef)) return;
      replacements.set(supersededRef, replacementRef);
      notify();
    },
  };
}

const LifecycleCardSettleContext = createContext<LifecycleCardSettleBus | null>(null);

/**
 * Declare that this subtree's cards may be told a decision landed. Mounted by
 * the conversation around the transcript, for the same reason the composer
 * binding is: the fact belongs to the pair, not to one card. A surface that
 * declares none keeps the mount-and-focus behaviour it has always had.
 */
export function LifecycleCardSettleProvider({
  bus,
  children,
}: {
  bus: LifecycleCardSettleBus;
  children: ReactNode;
}): ReactElement {
  return (
    <LifecycleCardSettleContext.Provider value={bus}>{children}</LifecycleCardSettleContext.Provider>
  );
}

export function useLifecycleCardSettleBus(): LifecycleCardSettleBus | null {
  return useContext(LifecycleCardSettleContext);
}

const zeroGeneration = (): number => 0;

/**
 * The settle generation for one ref — a number to fold into a reload token.
 *
 * Zero, always, with no provider: a surface that declares no bus keeps exactly
 * the resolve cadence it had before this existed.
 */
export function useLifecycleCardSettleSignal(ref: string): number {
  const bus = useLifecycleCardSettleBus();
  const read = useCallback(() => (bus ? bus.settledAt(ref) : 0), [bus, ref]);
  return useSyncExternalStore(bus?.subscribe ?? noopSubscribe, read, zeroGeneration);
}

const noReplacement = (): string | null => null;

/**
 * The ref that replaced this one within this page session, or `null`.
 *
 * Null, always, with no provider — a surface that declares no bus keeps exactly
 * the behaviour it had before this existed. The value is a STRING the card
 * compares by value, so a re-render that reads the same answer is not a change
 * and cannot loop.
 */
export function useLifecycleCardReplacement(ref: string): string | null {
  const bus = useLifecycleCardSettleBus();
  const read = useCallback(() => (bus ? bus.replacementFor(ref) : null), [bus, ref]);
  return useSyncExternalStore(bus?.subscribe ?? noopSubscribe, read, noReplacement);
}

const NOOP_UNSUBSCRIBE = (): void => {};
const noopSubscribe = (): (() => void) => NOOP_UNSUBSCRIBE;
const emptySnapshot = (): ComposerFocusSnapshot => EMPTY_FOCUS_SNAPSHOT;

/** Subscribe to the focus binding. With no provider this is always empty. */
export function useComposerFocusSnapshot(): ComposerFocusSnapshot {
  const store = useComposerFocusStore();
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    store?.getSnapshot ?? emptySnapshot,
    emptySnapshot,
  );
}

/** The resolved composer binding for this subtree. */
export function useComposerTarget(): ComposerTargetResolution {
  return resolveComposerTarget(useComposerFocusSnapshot());
}

/** What one card knows about its own composer binding. */
export type ComposerFocusBinding = {
  /** There is a composer to bind at all AND this gate may take a comment. */
  available: boolean;
  /**
   * The composer currently routes to THIS gate — whether because the reader
   * chose it or because it is the only one open. This is what the card must
   * SAY, because it is what a typed message will actually do.
   */
  bound: boolean;
  /** The reader chose this card themselves (the pressed state). */
  explicit: boolean;
  /** Several gates are open and none is chosen: nothing routes until one is. */
  ambiguous: boolean;
  /** Take the binding, or give it back if this card already holds it. */
  toggleFocus: () => void;
};

/**
 * Register THIS card's gate as able to take a composer comment for as long as
 * `eligible` holds, and report how the composer is currently bound.
 *
 * The registered closure is a STABLE delegator over a ref-held `comment`, and
 * that is load-bearing rather than tidy. Registering the caller's closure
 * directly would put its identity in the effect's dependencies, so a host whose
 * action is rebuilt each render (any card whose credential or submit prop is an
 * inline object) would re-register on every render — and since registering
 * publishes, and publishing re-renders every subscribed card, that is a render
 * loop, not a bit of churn. Holding the action in a ref also means the composer
 * always calls the CURRENT one rather than the one captured when the gate opened.
 */
export function useComposerFocusBinding(params: {
  ref: string;
  eligible: boolean;
  /**
   * This card's own comment path, where it HAS one.
   *
   * Omitted by every card whose typed road is not a comment (cinatra#2853, the
   * picture leg). Binding is what puts a card's ref in the claim the send
   * carries, and until this parameter was optional only the review card could
   * ever be in it — which is why a typed change to a schedule reached the
   * producer and drew a second card instead of acting on the bound one.
   */
  comment?: ComposerCommentAction;
}): ComposerFocusBinding {
  const { ref, eligible, comment } = params;
  const store = useComposerFocusStore();
  const snapshot = useComposerFocusSnapshot();
  const commentRef = useRef(comment);
  commentRef.current = comment;
  const stableComment = useCallback<ComposerCommentAction>(
    (text) => commentRef.current!(text),
    [],
  );
  // WHETHER there is a comment road, never WHICH one. A card that declares none
  // registers `undefined`, so the lookup keeps answering "not a comment gate"
  // for it rather than handing back a closure that would refuse on call; and
  // depending on the BOOLEAN keeps the effect off the closure identity, which is
  // the render loop the stable delegator above exists to prevent.
  const hasComment = comment !== undefined;
  useEffect(() => {
    if (!store || !eligible) return;
    return store.registerEligible(ref, hasComment ? stableComment : undefined);
  }, [store, eligible, ref, hasComment, stableComment]);
  const target = resolveComposerTarget(snapshot);
  const bound = target.kind === "target" && target.ref === ref;
  // The press is a TOGGLE on the binding as the reader sees it, not on the
  // explicit flag underneath: a card bound because it is the only one open
  // releases on the first press, rather than needing two (one to make the
  // implicit binding explicit, one to drop it) — which would read as a control
  // that did nothing.
  const boundNow = bound;
  const toggleFocus = useCallback(() => {
    if (!store) return;
    if (boundNow) store.clearFocus();
    else store.focus(ref);
  }, [store, ref, boundNow]);
  return {
    available: store !== null && eligible,
    bound,
    explicit: bound && target.kind === "target" && target.explicit,
    ambiguous: target.kind === "ambiguous",
    toggleFocus,
  };
}

/**
 * The host's credential declaration, or `null` on a cookie-session host.
 *
 * Read by every card request that is NOT the resolve — today the review card's
 * ref-bound decision POST (cinatra#2577 / #2575). One declaration serves both,
 * deliberately: a surface that proves itself one way to read and another way to
 * decide is a surface where the two can disagree, and on the widget the
 * disagreement would be an ambient cookie deciding as somebody else.
 */
export function useLifecycleCardAuth(): LifecycleCardAuth | null {
  return useContext(LifecycleCardAuthContext);
}

/** The header the lifecycle routes select their widget branch on. */
const WIDGET_USER_TOKEN_HEADER = "x-cinatra-widget-user-token";

/**
 * The credential ONE lifecycle request is sent with, built when the request
 * is — or `null`: send nothing (#3051). A cookie host declares no auth and keeps
 * the same-origin request. A broker declaration must carry a non-empty widget
 * user token in what its callback returns NOW. The embed reads its tokens from
 * a closure and answers `{}` while it holds none, so this is a request-time
 * check: the declaration itself stays valid while its tokens come and go.
 */
export function lifecycleRequestCredential(
  auth: LifecycleCardAuth | null,
): { headers: Record<string, string>; credentials: RequestCredentials } | null {
  if (auth === null) return { headers: {}, credentials: "same-origin" };
  const headers = auth.headers();
  const token = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === WIDGET_USER_TOKEN_HEADER,
  )?.[1];
  return typeof token === "string" && token.trim() !== ""
    ? { headers, credentials: auth.credentials }
    : null;
}

// ---------------------------------------------------------------------------
// A REFUSAL ACROSS THE HOST'S RENEWAL (cinatra#4217 fold 3).
//
// The site widget's frame renews its credential pair while it stays open. The
// server commits the renewed pair, and keeps the pair it replaced for its grace
// window only, before the renewal's answer reaches the frame. When that answer
// is late, a request the frame sends with the pair it still holds is refused,
// and the refusal says nothing about the reader: the renewed pair is on its way.
// It can also come back in the other order, after the renewed pair was
// installed while the request was out.
//
// So no reader on this surface takes such a refusal as final, and none charges
// it to a budget. A ONE-SHOT read (a card's resolve, the run card's first read,
// a HITL screen read) sends once more with the renewed pair: `sendAcrossRenewal`.
// A WATCH that looks on a cadence (the run-moment watch, the review slot) does
// not count a look that got no answer while it was caught in a renewal, and it
// waits for the renewal to settle before its next look: `lookCaughtInRenewal`
// and `LifecycleCardAuthRenewal.settled`.
//
// THE BOUND IS THE RENEWAL'S OWN. `settled` resolves once no renewal request is
// on its way, and the frame gives a request up at its deadline (the later of
// the held pair's upper end of life and the request's start plus 90 s), so
// nothing here holds a fixed window that a valid renewal could outlast. A host
// that declares no renewal keeps every refusal final, exactly as before.
// ---------------------------------------------------------------------------

/** How many times ONE read is sent again because the host's credential
 *  changed after it was refused. Each needs a changed credential, so a read
 *  cannot loop. */
const RENEWED_SENDS = 2;

/** The two headers that ARE the broker credential pair: the transport token
 *  and the widget user token. Lower case; header names are case-insensitive. */
const CREDENTIAL_KEY_HEADERS = ["authorization", WIDGET_USER_TOKEN_HEADER] as const;

/**
 * The credential a request carries, as one comparable value: the two headers
 * of the credential pair the declaration answers NOW, read by name in any
 * case. Every other header (the assistant and origin selectors) is left out,
 * so a selector that changes, or a header whose name changes case, is not a
 * moved credential. It lives only for one comparison (did the credential change
 * between sending a request and reading its refusal) and is never stored in
 * state, logged or sent. A cookie host has no declaration and one constant key,
 * so its refusals never read as a renewal.
 */
export function lifecycleCredentialKey(auth: LifecycleCardAuth | null | undefined): string {
  if (!auth) return "";
  const pair: Record<string, string> = {};
  for (const [name, value] of Object.entries(auth.headers())) {
    const lower = name.toLowerCase();
    if ((CREDENTIAL_KEY_HEADERS as readonly string[]).includes(lower)) pair[lower] = value;
  }
  return JSON.stringify(CREDENTIAL_KEY_HEADERS.map((name) => pair[name] ?? null));
}

/**
 * Was a look that got NO ANSWER (a refusal, a timeout, a transport failure)
 * caught in the host's renewal? `sentKey` is `lifecycleCredentialKey(auth)` read
 * when the look was sent. True when a renewal request is on its way now, or the
 * credential the host holds now is not the one the look carried. Always false
 * on a cookie host, and on a broker host whose credential did not move.
 */
export function lookCaughtInRenewal(
  auth: LifecycleCardAuth | null | undefined,
  sentKey: string,
): boolean {
  if (!auth) return false;
  if (auth.renewal?.pending() === true) return true;
  return lifecycleCredentialKey(auth) !== sentKey;
}

/** Wait until no renewal is on its way, or until `signal` aborts. A rejected
 *  wait counts as settled: the caller then compares credentials as usual. */
async function renewalSettledOrAborted(
  renewal: LifecycleCardAuthRenewal,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    await renewal.settled().catch(() => undefined);
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    renewal.settled().then(done, done);
  });
}

/**
 * SEND ONE READ ACROSS THE HOST'S RENEWAL. `send` sends the request with the
 * credential the host holds when it is called, or answers `null` to send
 * nothing. A 401 or 403 is the answer as it stands unless the host's credential
 * was renewed: on a host that declares a renewal this first waits until no
 * renewal is on its way (so a refusal that came back BEFORE the renewed pair was
 * installed is not compared too early), then, when the credential held now is
 * not the one the refused request carried and it still holds a widget user
 * token, it sends once more with it, at most `RENEWED_SENDS` times.
 *
 * Fail-closed: any other answer, a cookie host, an unchanged credential, a
 * credential that holds no token any more (the renewal ended the chain) and an
 * abort while waiting all return the refusal as it came, and nothing is sent
 * without a token.
 */
export async function sendAcrossRenewal(
  auth: LifecycleCardAuth | null | undefined,
  send: () => Promise<Response> | null,
  signal?: AbortSignal,
): Promise<Response | null> {
  let sentKey = lifecycleCredentialKey(auth);
  const first = send();
  if (first === null) return null;
  let response = await first;
  for (let resent = 0; resent < RENEWED_SENDS; resent += 1) {
    if (response.status !== 401 && response.status !== 403) return response;
    if (!auth) return response;
    if (auth.renewal) {
      await renewalSettledOrAborted(auth.renewal, signal);
      if (signal?.aborted) return response;
    }
    const nowKey = lifecycleCredentialKey(auth);
    if (nowKey === sentKey) return response;
    if (lifecycleRequestCredential(auth) === null) return response;
    sentKey = nowKey;
    const again = send();
    if (again === null) return response;
    response = await again;
  }
  return response;
}

/**
 * The host's embedding context, or `null` on a first-party host. Read by the
 * review card when it addresses the §III island, so the server can re-derive
 * the ancestor origin the island must admit.
 */
export function useLifecycleCardFrame(): LifecycleCardFrame | null {
  return useContext(LifecycleCardFrameContext);
}

// ---------------------------------------------------------------------------
// THE HOST'S COLOUR SCHEME (cinatra#2931, epic #2926 W4)
// ---------------------------------------------------------------------------
//
// A lifecycle card may frame a nested first-party document (the review card's
// target island). That document is a separate browsing context with its own
// theme state, and until this hook nothing told it which palette the surface
// around it is painting in. On a first-party page it landed on the right answer
// by accident — same origin, same unpartitioned theme store as the app, so it
// read the very choice the app's theme control had written. Inside a third-party
// application the frame's store is partitioned away from the app's and nothing
// ever writes it, so the nested document fell back to the app's DEFAULT palette
// and painted light inside a dark widget.
//
// So the card reads the palette of the document IT is mounted in and names it
// downstream. There is no host branch here and none downstream: every host is a
// document, every document declares its palette the same way, and the widget is
// simply the host where the declaration was never being read.

/** The two palettes the app paints in. `light` is the app's `cinatra` palette. */
export type LifecycleColorScheme = "light" | "dark";

/** The root attribute that carries the resolved mode (cinatra#4727): the
 *  app's theme provider writes `data-mode="light|dark"` on the document root. */
const MODE_ATTRIBUTE = "data-mode";

/** The legacy class each palette is painted with — the `.cinatra` / `.dark`
 *  token blocks in the design package. Kept on the root in step with the mode
 *  until #4728 migrates those blocks; read here as the fallback for a root
 *  that declares a class and no mode. */
const PALETTE_CLASS: Record<LifecycleColorScheme, string> = {
  light: "cinatra",
  dark: "dark",
};

/**
 * The palette a document root is painting: its `data-mode` first, its legacy
 * class list when no mode is declared.
 *
 * Pure, and the ONLY rule this mechanism has. The declaration on the root IS
 * the palette, whoever wrote it — the app's theme provider on every shipped
 * surface, or a host that sets it directly.
 *
 * `null` is not "light": it is "this document declares no palette". A card that
 * reads null names nothing downstream, which leaves every consumer exactly where
 * it stood before this mechanism existed.
 */
export function colorSchemeOfRoot(
  root: { classList: DOMTokenList; getAttribute(name: string): string | null } | null | undefined,
): LifecycleColorScheme | null {
  if (!root) return null;
  const mode = root.getAttribute(MODE_ATTRIBUTE);
  if (mode === "dark" || mode === "light") return mode;
  if (root.classList.contains(PALETTE_CLASS.dark)) return "dark";
  if (root.classList.contains(PALETTE_CLASS.light)) return "light";
  return null;
}

function subscribeToHostPalette(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [MODE_ATTRIBUTE, "class"],
  });
  return () => observer.disconnect();
}

function readHostPalette(): LifecycleColorScheme | null {
  return typeof document === "undefined" ? null : colorSchemeOfRoot(document.documentElement);
}

function noHostPalette(): LifecycleColorScheme | null {
  return null;
}

/**
 * The colour scheme of the document THIS card is mounted in.
 *
 * Read synchronously on the very first client render, so a consumer that turns
 * it into an address composes that address ONCE. That matters: the review card's
 * island URL can carry a single-use credential, and a value that arrived one
 * render late would change the address after the frame had already spent it.
 *
 * It follows a live change (the app's theme control) through the same store, so
 * a surface that repaints does not leave a nested document behind in the old
 * palette. The server snapshot is `null` — a document that has not been rendered
 * yet declares nothing.
 */
export function useLifecycleCardColorScheme(): LifecycleColorScheme | null {
  return useSyncExternalStore(subscribeToHostPalette, readHostPalette, noHostPalette);
}

// ---------------------------------------------------------------------------
// The refetch hook
// ---------------------------------------------------------------------------

/**
 * Resolve the authoritative ANSWER for one lifecycle ref: the state ladder and
 * the body this kind is authorized to carry. Returns `null` until the first
 * resolve completes — the caller renders nothing while it is null.
 *
 * A failed request (offline, 5xx, a body that does not validate) leaves the
 * answer null rather than inventing one: an unresolvable card is silent, never
 * optimistic. A denial is not an error — the server answers `absent` with a
 * 200, so a reader who may not see the item is indistinguishable from one
 * looking at an item that does not exist.
 *
 * THE ENVELOPE IS PARSED, NOT TRUSTED (epic S9, slice S9c). The answer is
 * `{ kind, state, body }`, and it goes through the protocol's one parse seam
 * with the kind THIS card asked for. An answer to another kind, an unknown
 * kind, a body beside `absent`, or a missing body on a kind that must carry one
 * are all refused — and a refused parse leaves the card exactly where it was
 * before the first resolve landed, drawing nothing. That is how the two
 * invariants survive a richer answer: no DOM before an authorized resolve, and
 * an `absent` that says nothing about the target.
 *
 * `reloadToken` (S2) lets a card force a re-resolve without remounting: after a
 * decision lands, or when the reader presses the §IV "no longer open" Refresh,
 * the card bumps the token and the SAME identity is re-resolved through the
 * same monotonic-request guard.
 */
export function useLifecycleCardResolve<K extends LifecycleDataPartViewType>(params: {
  viewType: K;
  ref: string;
  enabled: boolean;
  reloadToken?: number;
}): LifecycleResolveAnswerFor<K> | null {
  const { viewType, ref, enabled, reloadToken = 0 } = params;
  // The host's credential declaration (cinatra#2577). Read here so the resolve
  // callback closes over ONE value; a host that declares none keeps S1's exact
  // same-origin cookie request.
  const auth = useContext(LifecycleCardAuthContext);
  // State is stored WITH the identity it was resolved for, and read back only
  // when that identity still matches. A passive reset effect is not enough: on
  // the render where `ref` changes, the effect has not run yet, so the previous
  // card's authorized state would paint for one frame under the NEW ref.
  // An ACTIVATION generation, bumped on every transition back into `enabled`.
  // Without it, a card that is disabled and then re-enabled produces the identity
  // string it had the first time, so the state resolved under the PREVIOUS
  // activation would be read back and painted before the new resolve answers —
  // a card asserting an authorization it has not re-established. Derived during
  // render (not in an effect) so there is no frame where the stale answer shows.
  // This is React's documented "adjust state when a prop changes" shape. It is
  // not concurrency-pure: a render that is thrown away can still have bumped the
  // generation, costing one extra re-resolve. That is the right side to be wrong
  // on — an extra authorized resolve, never a repaint of an unauthorized one.
  const activationRef = useRef(0);
  const previousEnabledRef = useRef(enabled);
  if (previousEnabledRef.current !== enabled) {
    previousEnabledRef.current = enabled;
    if (enabled) activationRef.current += 1;
  }
  // `reloadToken` is deliberately NOT part of the identity: a forced re-resolve
  // of the SAME identity keeps the last authorized answer on screen until the
  // new one lands (S1's documented refresh posture), so a decision settles the
  // card without a frame of blankness in between.
  const identity = `${viewType}\u0000${ref}\u0000${enabled ? "1" : "0"}\u0000${activationRef.current}`;
  const [resolved, setResolved] = useState<{
    identity: string;
    envelope: LifecycleResolveAnswerFor<K>;
  } | null>(null);
  // Monotonic request id. Mount and focus can overlap, and a slow earlier
  // answer must never overwrite a fresher one — otherwise a card could settle
  // on a state the server has already superseded, which is precisely the stale
  // decision the refetch exists to prevent.
  const latestRequestRef = useRef(0);

  const resolve = useCallback(
    async (signal: AbortSignal): Promise<void> => {
      const requestId = ++latestRequestRef.current;
      // The identity is CLOSURE-CAPTURED, not read at commit time: a response
      // must be stamped with the identity its request was ISSUED for. Reading a
      // ref at commit time would let a slow request for the old ref be filed
      // under the new one during the window before the effect cleanup aborts it.
      const requestIdentity = identity;
      try {
        // cinatra#4217 fold 3 (pre-3 MUST-FIX 2): a resolve refused while the
        // host's renewal was on its way, or after it replaced the credential,
        // is sent once more with the renewed credential instead of leaving the
        // card unresolved until a focus or a reload. See `sendAcrossRenewal`.
        const response = await sendAcrossRenewal(
          auth,
          () => {
            // A resolve that a newer one superseded while it waited for the
            // renewal sends nothing more: its answer would be dropped below.
            if (signal.aborted || requestId !== latestRequestRef.current) return null;
            // A broker declaration with no widget user token now sends nothing.
            const credential = lifecycleRequestCredential(auth);
            if (credential === null) return null;
            return fetch(LIFECYCLE_VIEW_RESOLVE_PATH, {
              method: "POST",
              headers: { "Content-Type": "application/json", ...credential.headers },
              body: JSON.stringify({ viewType, ref }),
              credentials: credential.credentials,
              signal,
            });
          },
          signal,
        );
        if (response === null) return;
        if (signal.aborted || requestId !== latestRequestRef.current) return;
        if (!response.ok) return;
        const payload: unknown = await response.json();
        // Parsed against the kind THIS request asked for. Anything else — an
        // answer to another kind, an unknown kind, a body where `absent` allows
        // none — is refused, and a refused answer never reaches state.
        const envelope = parseLifecycleResolveEnvelope(viewType, payload);
        if (envelope === null) return;
        if (signal.aborted || requestId !== latestRequestRef.current) return;
        setResolved({ identity: requestIdentity, envelope });
      } catch {
        // Aborted or transport-failed — stay silent (see the doc above).
      }
    },
    [viewType, ref, identity, auth],
  );

  // Mount + focus load, mirroring `PendingToolConfirmationCards` — the chat
  // surface's established self-healing refresh shape. A failed REFRESH of the
  // SAME identity deliberately keeps the last authorized answer (the sibling
  // cards' documented posture); a CHANGED identity drops it via the read guard
  // below, with no frame in between.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void resolve(controller.signal);
    // Focus is the cheap stand-in for "the user came back to this tab after
    // deciding elsewhere" — the page-vs-card race the epic cares about.
    const onFocus = () => void resolve(controller.signal);
    window.addEventListener("focus", onFocus);
    return () => {
      controller.abort();
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, resolve, reloadToken]);

  return resolved !== null && resolved.identity === identity ? resolved.envelope : null;
}

// ---------------------------------------------------------------------------
// THE MOMENT THE RUN STANDS AT, AND THE CARD THAT MOMENT OWES (cinatra#3044).
//
// ONE SLOT, TWO READINGS. The drawing gives a run ONE place in the turn it was
// started from: the placeholder while it works, the moment's card when a moment
// opens, then that card's settled reading — nothing above it and nothing
// between. So the conversation has to know WHICH moment a run stands at before
// it decides what to draw in that place, and the only thing that knows is the
// run's own row.
//
// AND THE OPEN PAGE HAS TO HEAR ABOUT IT. The turn that started the run was
// STREAMED into this tab; the platform writes the moment's part into the
// STORED turn afterwards, so this tab's copy of that turn can never carry it.
// A person sitting in the conversation that started the run would therefore
// wait in silence until they navigated or reloaded — which is exactly the
// silent wait the plan forbids. The run's own read is the channel that is
// already live on that page (it is what turns "queued" into "Awaiting input"),
// so the moment reaches the open page on it, and the card mounts with no
// reload.
//
// BOUNDED, LIKE THE REVIEW SLOT BESIDE IT. The cadence backs off and a belt
// ends it: a run that never parks must not leave a conversation polling for
// ever, and a run that has settled is read once and left alone.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// WHAT THE SCHEDULE CARD IS READING, TOLD TO THE TURN AROUND IT (cinatra#3044)
// ---------------------------------------------------------------------------
//
// "Where the sentence and the card could disagree, the card is right." The line
// above a schedule card is the platform's, minted at dispatch and frozen into
// the turn, and the conversation already re-reads it against the RUN'S OWN ROW
// while the run stands at its schedule. After the schedule has been spent the
// row cannot answer any more: it names no schedule at all, and it never said
// whether the schedule was a one-off or a recurring one.
//
// AND THAT DIFFERENCE DECIDES THE SENTENCE. The ratified drawing's section VI
// gives the spent reading its own words -- "It ran at the time you set. A
// one-time schedule is spent once it fires..." -- and rules out saying them of
// anything else: "Only a one-off -- Run right after setup or Schedule for
// later -- reaches this reading. A recurring schedule is never spent by
// firing: its past runs are history and its runs still to come stay
// changeable." A turn that guessed from the row would say "spent" over a
// recurring schedule that is still live, which is the same class of untruth the
// correction exists to remove.
//
// So the CARD reports it. The card is the one thing that resolved the reading
// -- the released stamp and the trigger type are in its own body -- and this is
// the seam it says so through: a sink the enclosing turn provides, written by
// the card and read by the block that renders the turn's prose. It carries a
// READING, never a sentence: what the words are is the run-status leaf's, and
// what is true of this schedule is the card's.
//
// PASSIVE. A turn that provides no sink gets no report and the card behaves
// exactly as it did before this seam existed.

/**
 * The readings a schedule card's own body can settle into, for the questions
 * the turn's sentence turns on.
 *
 * A THIRD VALUE (cinatra#3174 fix leg 3, criterion 4). Section VI gives the
 * fired-recurring reading its own line above the card — "It is still recurring,
 * so the rows below still take a change — it applies to the runs still to
 * come." — and with two values that reading was reported as `other`, the same
 * answer a schedule that has never run gives, so the turn drew the never-fired
 * sentence over a schedule that had fired. The readings the turn has a sentence
 * for are named; everything else is still `other`.
 *
 * AND A FOURTH (cinatra#3174 fix leg 8, criterion 4). Section VI's Cancel
 * schedule "stops the recurring schedule and then leaves the rows no longer
 * editable", and that reading gets its own sentence too — see
 * `RUN_START_SCHEDULE_STOPPED_RECURRING_SENTENCE`. With three values a stopped
 * schedule was still reported as `fired-recurring`, because the firing that
 * elects that reading stays true after the stop, so the turn kept the
 * still-recurring claim standing over a card that had just gone read-only.
 *
 * AND A FIFTH (cinatra#2853 fix leg 2). The readings that have not fired —
 * first shown, configured and expired — are named too: section VI gives them
 * one sentence of their own, see `RUN_START_SCHEDULE_PROPOSAL_SENTENCE`, so a
 * card with a body that is neither stopped nor fired reports `never-fired`, and
 * `other` is left to a card with no reading at all.
 */
export type ScheduleCardReading =
  | "spent-one-off"
  | "fired-recurring"
  | "stopped-recurring"
  | "never-fired"
  | "other";

const ScheduleReadingSinkContext = createContext<
  ((reading: ScheduleCardReading) => void) | null
>(null);

/**
 * The scope a schedule card's reading is reported into — mounted by the turn
 * around the card, never by the card.
 */
export function ScheduleReadingReport({
  onReading,
  children,
}: {
  onReading: (reading: ScheduleCardReading) => void;
  children: ReactNode;
}): ReactElement {
  return (
    <ScheduleReadingSinkContext.Provider value={onReading}>
      {children}
    </ScheduleReadingSinkContext.Provider>
  );
}

/**
 * The card's own side of the report.
 *
 * A CARD THAT LEAVES TAKES ITS ANSWER WITH IT: the cleanup reports the neutral
 * reading, so a turn is never left saying "spent" over a card that has been
 * unmounted or has re-resolved into something else.
 */
export function useReportScheduleReading(reading: ScheduleCardReading): void {
  const sink = useContext(ScheduleReadingSinkContext);
  useEffect(() => {
    if (sink === null) return;
    sink(reading);
    if (reading === "other") return;
    return () => sink("other");
  }, [sink, reading]);
}

/** The run's moment, and the card reference that moment was stated with. */
export type RunMomentCard = {
  /** The run's own status, so a settled run is read once rather than watched. */
  status: string | null;
  /** The lifecycle moment the run stands at, as the row records it. */
  moment: string | null;
  /** The card kind that moment was stated with. */
  kind: string | null;
  /** The server-minted reference that card is addressed by. */
  ref: string | null;
  /**
   * THE RUN'S REVIEW SLOT, off the SAME row (cinatra#3080).
   *
   * The row already carries it — `reviewGate.ref` is what the run panel's own
   * seed is handed and what `parseRunReviewSlot` reads — and a container that
   * decides whether to take the run's panel out of the picture has to know
   * whether that panel is drawing a review. Read here rather than asked for
   * again: this is the same response, parsed once more, so no surface pays a
   * second request for an answer it already has.
   */
  reviewRef?: string | null;
  /**
   * AND WHETHER ONE IS STILL ON ITS WAY (convergence finding, cinatra#3080).
   *
   * The same field of the same row: the route mints the ref only once the gate
   * row exists, and `awaiting` is what "holds the placeholder up between
   * `completed` and the gate row existing". A container's watch ENDS at the
   * terminal status (`RUN_MOMENT_WATCH_ENDS`), so the ref may never be read at
   * all on the async road — the run finishes, the sweeper opens the review a
   * moment later, and nothing asks this row again. Reading the run's OWN
   * "a review is still owed here" off the same answer is what keeps that road
   * from falling back into the defect.
   *
   * Both review fields are optional: a reading built without them (a card
   * from before cinatra#3080, a test's fixed reading) draws no review, read
   * fail-closed by `runMomentCardDrawsAReview`.
   */
  reviewAwaiting?: boolean;
};

export const RUN_MOMENT_UNREAD: RunMomentCard = Object.freeze({
  status: null,
  moment: null,
  kind: null,
  ref: null,
  reviewRef: null,
  reviewAwaiting: false,
});

/**
 * Reads the run with the SURFACE'S OWN credential, and with the caller's abort
 * signal so a look that outlives its deadline is really cancelled. A surface
 * that cannot say who is asking passes `null` and nothing is read — the same
 * fail-closed posture the review slot's reader takes.
 */
export type RunMomentCardReader = (
  signal: AbortSignal,
) => Promise<RunMomentCard | null>;

/** Parse the run route's answer. Shared, so a surface cannot invent a shape the
 *  route does not send. */
export function parseRunMomentCard(data: unknown): RunMomentCard | null {
  if (data === null || typeof data !== "object") return null;
  const row = data as {
    status?: unknown;
    lifecycleMoment?: unknown;
    lifecycleCard?: { kind?: unknown; ref?: unknown } | null;
    reviewGate?: { ref?: unknown; awaiting?: unknown } | null;
  };
  const text = (value: unknown): string | null =>
    typeof value === "string" && value.length > 0 ? value : null;
  // A RUN SAYS WHAT IT IS DOING. Without a status this is not the run's answer
  // — an empty body, a proxy's courtesy page, a shape from another route — and
  // reading it as "this run states no moment" would take a card off a turn that
  // really carries one. No status, no answer: the caller keeps looking and
  // keeps drawing what it was drawing.
  if (text(row.status) === null) return null;
  return {
    status: text(row.status),
    moment: text(row.lifecycleMoment),
    kind: text(row.lifecycleCard?.kind),
    ref: text(row.lifecycleCard?.ref),
    reviewRef: text(row.reviewGate?.ref),
    // Read as the panel's slot reader reads it (`parseRunReviewSlot`): one row,
    // one answer, or a container stands down a panel that still holds its
    // placeholder for the review.
    reviewAwaiting: Boolean(row.reviewGate?.awaiting),
  };
}

/** The DEFAULT reader: the run's own seed route, same-origin. */
export function defaultRunMomentCardReader(runId: string): RunMomentCardReader {
  return async (signal) => {
    const response = await fetch(`/api/agents/runs/${encodeURIComponent(runId)}`, {
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    return parseRunMomentCard(await response.json());
  };
}

/**
 * WHICH MOMENTS A CONVERSATION DRAWS A CARD FOR, and which card each one is.
 *
 * A map rather than a condition, so the transcript's mount and the rule that
 * stands the run's progress reading down cannot drift into two answers about
 * the same moment. It names exactly the kinds a conversation already renders
 * from the run's own reading; a moment that is not in it leaves the run's
 * progress reading exactly as it was.
 */
const CONVERSATION_MOMENT_CARDS: Readonly<Record<string, string>> = Object.freeze({
  schedule: "trigger_schedule_proposal",
});

/** Is this kind one a conversation draws from the run's own moment? */
export function isConversationMomentCardKind(kind: unknown): boolean {
  return (
    typeof kind === "string" &&
    Object.values(CONVERSATION_MOMENT_CARDS).includes(kind)
  );
}

/**
 * Does this reading say the run is standing at a moment whose card the
 * conversation draws? Fails closed: an unread run, a moment with no reference,
 * or a kind that does not match the moment answers `false`, and the run keeps
 * the progress reading it has always had.
 */
export function runMomentCardIsOpen(card: RunMomentCard): boolean {
  if (card.moment === null || card.ref === null) return false;
  return CONVERSATION_MOMENT_CARDS[card.moment] === card.kind;
}

/**
 * IS THIS RUN'S PANEL DRAWING A REVIEW? (cinatra#3080.)
 *
 * The run panel swaps its progress reading for the review screen in the one
 * slot on exactly this reading: the run has FINISHED and its row names a review
 * gate (`agentic-run-panel.tsx`'s `inPlaceReviewRef`, cinatra#2997). This is
 * that same rule, asked of the row a conversation has already read, so the
 * container and the panel cannot come to two answers about one run.
 *
 * WHY A CONTAINER ASKS IT. Inside a conversation the run's panel is the ONLY
 * mount of that run's review — the injected `artifact_review_gate` part is
 * suppressed for a turn that draws the run card
 * (`one-review-card-per-run-per-turn`) — so a container that takes the panel
 * out of the picture takes the decision with it. Fails closed: an unread run
 * answers `false` and the container behaves exactly as it did before.
 *
 * TWO READINGS MORE, BOTH THE PANEL'S OWN (convergence findings, cinatra#3080).
 *
 * THE HOST ANSWERS THE SAME ON EVERY HOST (cinatra#3051): the site widget's
 * run card draws the completed run's review in its own slot under the widget's
 * broker declaration, exactly as a cookie host's does, so the widget is no
 * exception any more. A container that answered `false` there would take a
 * settled turn's panel out of the wrapper while that panel holds the one review
 * the reader owes an answer to. The host stays in the signature because the
 * container asks with the host it is drawn under; it changes nothing here.
 *
 * AND THE STILL-OWED REVIEW, because on the async road the run FINISHES before
 * its gate row exists and this container stops looking at the terminal status
 * (`RUN_MOMENT_WATCH_ENDS`): the ref is null in the last answer this container
 * ever reads, while the panel's own slot reader goes on until it finds it and
 * then draws the review inside a wrapper nothing will ever open again.
 * `awaiting` is the route's own name for that window - "what holds the
 * placeholder up between `completed` and the gate row existing" - off the same
 * response, so this stays one reading rather than two.
 */
export function runMomentCardDrawsAReview(
  card: RunMomentCard,
  ambientHost: LifecycleCardHost | null,
): boolean {
  void ambientHost;
  return (
    card.status === "completed" && ((card.reviewRef ?? null) !== null || card.reviewAwaiting === true)
  );
}

/**
 * Statuses that end the watch: the run has settled and cannot open, close or
 * move a moment again.
 *
 * `armed` IS NOT ONE OF THEM (convergence finding, cinatra#3044). It reads like
 * one — the person has answered the card and cannot answer it again — and the
 * watch used to stop there. But the person is not the only writer of that row:
 * the release job is, and what it writes is exactly the change this watch
 * exists to see. `armed` is the run WAITING FOR THE INSTANT it was given
 * (`SCHEDULE_PARK_STATUSES` in the coordinator states the schedule moment in
 * `pending_trigger` AND `armed`, and the release job clears it when it fires),
 * so a watch that ends there is a page that can never learn its one-off fired:
 * the row goes on naming a schedule for ever, the run's own next reading never
 * comes back, and the spent card never reaches the settled election below.
 * That is the whole delayed one-off road — "Schedule for later" — and it is
 * the road the drawing's own fired example is drawn on.
 *
 * TAKEN FROM THE STATE MACHINE, not written out again. A hand-copied set is how
 * a status that does not exist gets watched for ever while a real terminal one
 * is missed — and the run vocabulary is one module away, typed.
 */
const RUN_MOMENT_WATCH_ENDS: ReadonlySet<AgentRunStatus> = new Set<AgentRunStatus>(
  TERMINAL_RUN_STATUSES,
);

/**
 * Is this run standing at a moment A PERSON is about to act on?
 *
 * The brisk cadence below is bought by that question and not by "a card is on
 * screen". `pending_trigger` is the card as a CONTROL: somebody is looking at
 * the thing they are about to press, and the reading that replaces it is one
 * gesture away. `armed` is the same card as a WAIT — the answer is given, and
 * what changes it is an instant that may be days out. Polling that every two
 * seconds for as long as a tab stays open would buy nothing and cost a request
 * a second per parked run, which is why the wait takes the ordinary backed-off
 * belt instead.
 */
function runMomentAwaitsAPerson(card: RunMomentCard): boolean {
  return runMomentCardIsOpen(card) && card.status !== "armed";
}

/**
 * Is this run DISPATCHED AND ABOUT TO START? (cinatra#3062, fix leg 5.)
 *
 * `queued` is the dispatch waiting for its worker, and the `queued->running`
 * CAS that ends it is the run's start — the one change the skills card beside
 * this watch turns read-only on (§V: "Once the run is running, the selection is
 * fixed and the row is read-only"). A watch that has backed off to its long
 * interval by then left that card editable, with a live Continue, for up to a
 * whole interval after the start. So a queued run is read at the brisk cadence
 * too: the status is transient, and the run panel polls the same route every
 * two seconds for a queued run anyway.
 *
 * AND SO IS A RUN STILL AT ITS SKILLS STEP (`pending_input`, convergence
 * finding). One Continue there can release the run and start it between two
 * looks of a backed-off watch, so `queued` is never read and the card kept its
 * boxes and its Continue for up to a whole long interval after the start. The
 * Skills step is a control a person is about to press — the same reason an open
 * moment is read briskly above.
 */
function runIsAboutToStart(card: RunMomentCard): boolean {
  return card.status === "queued" || card.status === "pending_input";
}

/**
 * HOW FAR APART THE LOOKS ARE, AND WHAT ENDS THEM.
 *
 * THE CADENCE BACKS OFF but does NOT expire, and that is the whole point of
 * this watch: a run reaches its schedule moment when it reaches it — after the
 * setup gate is answered, after the work in front of it is done — and a belt
 * measured in minutes would put the silent wait back for every run slower than
 * the belt. So the tail is a STEADY long interval, and what ends the watch is
 * the run itself settling, which is an answer rather than a timer.
 *
 * It is also cheaper than what the surface already does: the run panel beside
 * this watch polls the same route every two seconds for a working run.
 *
 * TWO BELTS, AND THEY ANSWER DIFFERENT QUESTIONS. `UNANSWERED` is for a
 * transport that never answered at all — a dead endpoint must not be asked for
 * ever, and a watch that has never had an answer has nothing to show for the
 * asking. `MISSES` is for one that answered and then stopped: a credential that
 * expired mid-conversation, or a route that started failing. Without it a
 * brisk watch on an open moment would retry every two seconds for as long as
 * the tab stays open. Both leave the LAST answer on screen; what they end is
 * the asking.
 */
const MOMENT_UNANSWERED_LIMIT = 20;
const MOMENT_MISS_LIMIT = 10;
const MOMENT_READ_TIMEOUT_MS = 8000;
/**
 * A LOOK CAUGHT IN THE HOST'S RENEWAL IS NOT A MISS (cinatra#4217 fold 3). A
 * look that got no answer (a refusal, its read deadline, a transport failure)
 * while the host's renewal was on its way, or after the renewal replaced the
 * credential it carried, says nothing about the run: the watch does not count
 * it, and its next look waits until no renewal is on its way. So the watch's
 * wait is bounded by the renewal request's own deadline and by nothing shorter
 * that a valid renewal could outlast (pre-3 MUST-FIX 1 replaced a fixed 180 s
 * window).
 *
 * At most this many such looks IN A ROW are forgiven. A valid renewal costs
 * one: the look after it carries the renewed pair. The belt is for a host whose
 * `settled()` resolves while its `pending()` keeps reading true; past it, such
 * looks count as misses again, so the watch still ends. It does NOT cover a
 * `settled()` that never resolves: the next look waits for it, so such a host
 * holds the watch for as long as it stays unresolved. The embed's resolves at
 * the latest at the renewal request's own deadline.
 */
const MOMENT_RENEWAL_WAIT_LIMIT = 3;

/**
 * AND IT IS BRISK WHILE THE RUN IS STANDING AT THE MOMENT. That is the one
 * state where the answer is about to change and somebody is looking at it: the
 * card on screen is the control they are about to press, and the reading that
 * replaces it is the run's own. A backed-off watch would leave the slot empty
 * for a whole interval after the press — the card takes itself away on its own
 * re-resolve, and the run's reading would not be back yet.
 *
 * It costs nothing net: the run panel this stands down polls the same route
 * every two seconds for a live run, so while the moment's card owns the slot
 * this watch is that poll rather than a second one.
 */
function momentReadDelay(reads: number, momentAwaitsAPerson: boolean): number {
  if (momentAwaitsAPerson) return 2000;
  if (reads < 5) return 2000;
  if (reads < 15) return 5000;
  return 10_000;
}

/**
 * Keep a run's open moment current, for the surface that draws its slot.
 *
 * The first look is IMMEDIATE — a conversation opened onto a run that is
 * already parked must not draw the progress reading over the moment's card for
 * a tick — and every later one backs off until the belt ends it.
 */
export function useRunMomentCard({
  read,
}: {
  read: RunMomentCardReader | null;
}): { card: RunMomentCard; answered: boolean; gaveUp: boolean } {
  const [card, setCard] = useState<RunMomentCard>(RUN_MOMENT_UNREAD);
  const [probe, setProbe] = useState<{
    answered: boolean;
    reads: number;
    misses: number;
    /** Looks IN A ROW that were caught in the host's renewal (cinatra#4217
     *  fold 3). They count toward neither belt; see MOMENT_RENEWAL_WAIT_LIMIT. */
    renewalWaits: number;
  }>({ answered: false, reads: 0, misses: 0, renewalWaits: 0 });
  // The host's credential declaration, read only to ask whether a look that got
  // no answer was caught in its renewal (cinatra#4217 fold 3). The reader
  // carries the same declaration: both come from this subtree's surface.
  const auth = useContext(LifecycleCardAuthContext);
  // A DIFFERENT READER IS A DIFFERENT SUBJECT — another run, or the same run
  // asked for with another credential — and the previous answer says nothing
  // about it. Adjusted during render (React's documented "adjust state when a
  // prop changes" shape) so no frame paints the previous run's moment.
  //
  // HELD IN A BOX, and that is not decoration: the reader IS a function, and
  // `useState` reads a bare function as a lazy INITIALIZER while a setter reads
  // one as an UPDATER — so storing it directly would call it, on every render,
  // and compare the reader against whatever it returned.
  const [seenRead, setSeenRead] = useState<{ read: RunMomentCardReader | null }>(
    { read },
  );
  if (seenRead.read !== read) {
    setSeenRead({ read });
    setCard(RUN_MOMENT_UNREAD);
    setProbe({ answered: false, reads: 0, misses: 0, renewalWaits: 0 });
  }

  const watchEnded =
    probe.answered &&
    card.status !== null &&
    // The row's status is free text on the wire; the SET is the typed
    // vocabulary, and membership is what decides — an unknown status is simply
    // not a settled one and the watch goes on.
    (RUN_MOMENT_WATCH_ENDS as ReadonlySet<string>).has(card.status);

  useEffect(() => {
    if (read === null) return;
    if (watchEnded) return;
    if (!probe.answered && probe.reads >= MOMENT_UNANSWERED_LIMIT) return;
    if (probe.misses >= MOMENT_MISS_LIMIT) return;
    let cancelled = false;
    // HOISTED OUT OF THE TIMER so the cleanup can really end the look. Scoped
    // inside it, an unmount — or a change of run or of credential — left an
    // authorized request running to its own deadline with nobody to receive it,
    // and a conversation with several run turns leaves several.
    const abort = new AbortController();
    // ONE LOOK AT A TIME. The focus signal below can arrive while a look is
    // still out, and two overlapping looks would share one abort controller and
    // count themselves twice against the backoff.
    let inFlight = false;
    const look = () => {
      if (inFlight) return;
      inFlight = true;
      void (async () => {
        const deadline = window.setTimeout(
          () => abort.abort(),
          MOMENT_READ_TIMEOUT_MS,
        );
        // The credential this look leaves with, for one comparison only
        // (cinatra#4217 fold 3); never stored.
        const sentKey = lifecycleCredentialKey(auth);
        let landed = false;
        try {
          const next = await read(abort.signal);
          if (cancelled) return;
          if (next) {
            setCard(next);
            landed = true;
          }
        } catch {
          // Transport failure or the deadline. The look does not count as an
          // ANSWER, so the surface keeps whatever it was drawing and the loop
          // retries on the backoff.
        } finally {
          window.clearTimeout(deadline);
          inFlight = false;
          if (!cancelled) {
            // A LOOK CAUGHT IN THE HOST'S RENEWAL (cinatra#4217 fold 3) is
            // neither an answer nor a miss, up to MOMENT_RENEWAL_WAIT_LIMIT in
            // a row; the next look waits for the renewal (below).
            const caught = !landed && lookCaughtInRenewal(auth, sentKey);
            setProbe((prev) => {
              if (caught && prev.renewalWaits < MOMENT_RENEWAL_WAIT_LIMIT) {
                return { ...prev, renewalWaits: prev.renewalWaits + 1 };
              }
              return {
                answered: prev.answered || landed,
                reads: prev.reads + 1,
                // CONSECUTIVE misses, reset by any answer: what this ends is a
                // transport that has stopped answering, not one that hiccupped.
                misses: landed ? 0 : prev.misses + 1,
                // Past the belt (LIMIT + 1) a caught look is charged and the
                // next look does not wait; a look that was not caught ends the
                // row.
                renewalWaits: caught ? MOMENT_RENEWAL_WAIT_LIMIT + 1 : 0,
              };
            });
          }
        }
      })();
    };
    // THE PERSON COMING BACK TO THE TAB is the cheap stand-in for "something
    // may have happened while nobody was looking" — the same signal the card
    // resolve beside this uses — and it costs one read rather than a faster
    // interval for every tab that is not being looked at.
    const onFocus = () => {
      if (!cancelled) look();
    };
    let timer: number | undefined;
    let listening = false;
    const start = () => {
      if (cancelled) return;
      timer = window.setTimeout(
        look,
        // Only the very first look is immediate: the look after a renewal wait
        // takes the ordinary cadence too, so a renewal reading that settles at
        // once can never make the watch spin.
        probe.reads === 0 && probe.renewalWaits === 0
          ? 0
          : momentReadDelay(probe.reads, runMomentAwaitsAPerson(card) || runIsAboutToStart(card)),
      );
      window.addEventListener("focus", onFocus);
      listening = true;
    };
    // AFTER A LOOK CAUGHT IN THE RENEWAL, NOTHING LOOKS UNTIL IT SETTLES — not
    // the cadence and not a focus: a look sent now would carry the pair the
    // server has already renewed away from. `settled` is bounded by the renewal
    // request's own deadline. Past the belt nothing waits.
    const renewal = auth?.renewal;
    if (
      renewal &&
      probe.renewalWaits > 0 &&
      probe.renewalWaits <= MOMENT_RENEWAL_WAIT_LIMIT
    ) {
      void renewal.settled().then(start, start);
    } else {
      start();
    }
    return () => {
      cancelled = true;
      abort.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (listening) window.removeEventListener("focus", onFocus);
    };
  }, [read, auth, probe.answered, probe.reads, probe.misses, probe.renewalWaits, watchEnded, card]);

  return {
    card,
    answered: probe.answered,
    // THE WATCH IS OVER AND IT NEVER GOT AN ANSWER — a surface that cannot say
    // who is asking, or a transport that never answered. A caller that is
    // WITHHOLDING something until this read lands has to be able to stop
    // withholding it, or a dead endpoint would empty a turn for ever.
    //
    // AND IT IS EVERY WAY THE WATCH STOPS UNANSWERED (cinatra#4217 fold 3,
    // pre-3 MUST-FIX 4). The effect stops at MOMENT_MISS_LIMIT whether or not
    // it was ever answered, and every look of a watch that was never answered
    // is a miss, so that belt is the one such a watch reaches first. Without it
    // here a first-ever watch stopped with `gaveUp` false, and a caller that
    // withheld the run's own reading behind it withheld it for ever.
    gaveUp:
      !probe.answered &&
      (read === null ||
        probe.reads >= MOMENT_UNANSWERED_LIMIT ||
        probe.misses >= MOMENT_MISS_LIMIT),
  };
}

// ---------------------------------------------------------------------------
// THE RUN'S REVIEW SLOT (cinatra#2997) — one reader for both run panels.
//
// The maintainer's request for changes on pull request 2890, verbatim:
//
//   "The 'Agentic Run Progress' card should basically just be a card (maybe even
//    an empty review screen) with a spinning icon which is a temporary
//    placeholder for the review screen. Once the agent is done and the output
//    generated, that 'Agentic Run Progress' card is being automatically replaced
//    with the 'Review requested' screen. On the run page, the same is true."
//
// AUTOMATICALLY is the load-bearing word: the replacement may not wait for a
// model to mention the review, and it may not wait for the person to ask for it
// in a new turn. So the surface goes and looks — and BOTH run panels do, which
// is why the looking lives here rather than inside either of them.
//
// THE RUN SHAPE THIS IS FOR. The reviewed run does not park: it produces its
// artifact, reaches `completed`, and the shipped sweeper opens the review gate
// on the produced output a moment later. There is therefore a real window in
// which the run is done and its review does not exist yet, and this hook is what
// holds the placeholder across it.
// ---------------------------------------------------------------------------

/** The run's review slot: the server-minted ticket for its review screen,
 *  whether a produced output's review question is still open, and whether the
 *  RUN is parked on that review (cinatra#3046 — the pause belongs to the review,
 *  not to a question somebody has to answer). Optional so a surface that has not
 *  been told reads the same "not parked" this type meant before the field. */
export type RunReviewSlot = {
  ref: string | null;
  awaiting: boolean;
  producedReviewPark?: boolean;
  beforePublishDecision?: boolean;
  /** Stable refresh identity (#3942), never a decision/action reference. */
  reviewTaskId?: string | null;
  /** SSR-only identities actually composed into the run rail (#3942). */
  railReviewTaskIds?: readonly string[];
  /** SSR-only current rail marking; separate from the live slot identity. */
  railCurrentReviewTaskId?: string | null;
};

/**
 * Reads the slot with the surface's OWN credential, and with the caller's abort
 * signal so a look that outlives its deadline is really cancelled rather than
 * merely ignored. A surface that cannot say who is asking answers `null` and
 * nothing is read.
 */
export type RunReviewSlotReader = (
  signal: AbortSignal,
) => Promise<RunReviewSlot | null>;

export const EMPTY_RUN_REVIEW_SLOT: RunReviewSlot = {
  ref: null,
  awaiting: false,
  producedReviewPark: false,
  beforePublishDecision: false,
};

/**
 * How often the slot is re-read while it is waiting for a gate, how many times,
 * and how long one look may take.
 *
 * THE CADENCE BACKS OFF because the two cases have different shapes. The normal
 * one is a sweeper a second or two behind the run, and it wants a brisk look.
 * The pathological one is a sweeper that is not running at all, where a
 * two-second poll for minutes is just load — so the interval widens, and the
 * COUNT is the belt that ends it.
 *
 * TWO BUDGETS, NOT ONE, and they answer different questions. `SLOT_READ_LIMIT`
 * is how long the surface keeps LOOKING; `SLOT_HOLD_LIMIT` is how long it keeps
 * a placeholder up while it has never had an answer at all. They differ because
 * a dead transport must not hold a spinner in front of a finished run for
 * minutes — the surface falls back to the run's own terminal rendering after a
 * few seconds of silence, and the reader goes on looking behind it, so a late
 * answer still swaps the review in.
 *
 * The per-look DEADLINE exists for the same reason as the belt. The count only
 * advances when a look finishes, so a request that never settles would never be
 * counted; the deadline aborts it, which both frees the request and lets the
 * count move.
 */
/** The status a run waits on a gate in — its own review's, or a question's. */
const PARKED_RUN_STATUS = "pending_approval";

const SLOT_READ_LIMIT = 30;
const SLOT_HOLD_LIMIT = 5;
const SLOT_READ_TIMEOUT_MS = 8000;
/** How many looks in a row caught in the host's renewal are not charged
 *  (cinatra#4217 fold 3); see `renewalWaits` on the probe. A valid renewal
 *  costs one: the look after it carries the renewed pair. */
const SLOT_RENEWAL_WAIT_LIMIT = 3;

/**
 * THE PARK'S OWN BUDGETS (cinatra#3007). A park is not the completed settle
 * window and is not belted with it, but it is not unbounded either, and the two
 * ways it can fail to end are different questions.
 *
 * `PARK_READ_LIMIT` is how long the surface keeps looking at a row that keeps
 * saying "parked" while no gate ever appears. That is a real held condition
 * rather than a transport fault - a gate the hold cannot resolve stays held -
 * and a spinner nothing can end is the wrong drawing for it, so the looking is
 * given a generous ceiling (an hour at the widened cadence, against the longest
 * park measured at about half of one) and the surface then falls back to the
 * run's own rendering instead of spinning for the life of the tab.
 *
 * `PARK_READ_FAILURE_LIMIT` is the other question: a transport that is not
 * answering at all. Consecutive failures only - one answer resets it - because
 * a park that lasts an hour will cross a flaky minute and must not be given up
 * for it. When the transport is dead this reader does not know whether the park
 * is still real, so it stops HOLDING the placeholder and falls back to the run's
 * own rendering. It goes on asking behind that drawing at the recovery spacing
 * (fix leg 9), so a transport that comes back brings the card with it.
 *
 * Both are re-keyed by the run LEAVING the status, which resets the probe in
 * render - the event every surface is waiting for anyway.
 */
const PARK_READ_LIMIT = 360;
const PARK_READ_FAILURE_LIMIT = 5;

/**
 * AND THE FAILURE BELT BOUNDS THE DRAWING, NEVER THE READING (cinatra#3007,
 * fix leg 9).
 *
 * Leg 7 made exactly this correction to the CEILING and gave the reason in the
 * effect below: "Stopping the READER as well does not improve the drawing by one
 * pixel, and it costs the only thing that can still put the review on the
 * screen." Every word of it is true of the failure belt too, and the belt was
 * left as it was.
 *
 * What that cost looked like, measured on the eighth graded reading: NO untouched
 * surface of one run swapped its review card in across 315 s, while another
 * run's conversations swapped at 14 s — never-or-late PER RUN rather than per
 * surface, which is the signature of a bound that is spent on the run's own
 * transport rather than on anything the surface did. Five consecutive failed
 * looks inside a park that lasts ten to eighteen minutes ended that run's only
 * reading for the life of every tab watching it, and the one way back is a
 * caller signal one caller cannot always supply and the other supplies not at
 * all.
 *
 * So the belt keeps its whole job — `stillReading` and `mayStillOpen` below
 * still fall the moment it trips, so the surface stops holding a wordless
 * spinner and falls back to the run's own rendering — and the reader goes on
 * asking BEHIND that drawing, at a spacing wide enough that a dead transport
 * costs two looks a minute rather than six. One answer clears the count and the
 * ordinary cadence returns with it, so a transport that comes back brings the
 * card with it in place, with nothing pressed.
 */
const PARK_READ_RECOVERY_SPACING_MS = 30_000;

/**
 * AND THE PARK FLAG IS AS FAIL-SOFT AS THE GATE FIELDS IT IS READ BESIDE
 * (cinatra#3007, fix leg 11).
 *
 * The ninth graded reading measured the arrival LEAVING an untouched page: two
 * palettes of one run opened before the gate was minted and never touched, 0
 * navigations on either, and after the card had landed 256 of 509 polls in one
 * and 237 of 513 in the other carried no lifecycle card of any kind — 80 and 83
 * separate absences, the longest 43.670 s. The two palettes disagreed at the
 * SAME second, so what moved was a page-wide reading each of them takes on its
 * own schedule.
 *
 * That reading is this one. On the transport a conversation really runs — the
 * A2A snapshot, which carries no gate reading at all — the run row's park never
 * rides the caller's tick, so the whole of the surface's park is
 * `slot.producedReviewPark` and nothing else: the panel draws the review at that
 * flag, falls to its own progress arm without it, and that arm draws neither a
 * card nor a placeholder and redraws the question the run already answered.
 *
 * The rule below already protects the two GATE fields from a look that stumbled,
 * and says why: "never take a review off a screen somebody is reading". The park
 * flag was handed the opposite treatment — one look answering `false` was taken
 * as the row's own word, skipped that protection entirely, and was filed whole.
 * The flag is not more authoritative than the fields: the route computes it from
 * the run row it happened to read, and a park that has really ended is followed
 * by the run LEAVING the status, which re-keys this reader in render and empties
 * the slot there.
 *
 * So beside a gate this reader has already delivered, a `false` here is withheld
 * while consecutive drops stay inside this budget, and BELIEVED once it is spent.
 * It is a budget rather than a veto for the reason leg 9's convergence gave when
 * it added the release: a produced review can be released into a SECOND wait
 * under the same `pending_approval`, with no status edge to re-key on, and a
 * decided review's card wedged over that run for the life of the mount would be
 * the worse defect. Three consecutive looks is the whole cost of the release,
 * and the withholding can never become permanent.
 */
const PARK_FLAG_DROP_LIMIT = 3;

function slotReadDelay(reads: number, failures = 0): number {
  if (failures >= PARK_READ_FAILURE_LIMIT) return PARK_READ_RECOVERY_SPACING_MS;
  if (reads < 5) return 2000;
  if (reads < 15) return 5000;
  return 10_000;
}

/**
 * THE FLOOR THE CALLER'S OWN EVIDENCE PUTS UNDER THE CADENCE (cinatra#3007,
 * fix leg 8).
 *
 * The cadence above widens because a sweeper that is not running should not be
 * asked twice a second. It is the wrong bound for the case the seventh graded
 * reading measured: a page that had been open for minutes before its run parked,
 * whose OWN tick was answering the whole time — the recovery arm it drew is
 * produced only by that tick's classifier, so the transport was alive at every
 * shutter — while the one reader that carries the park's third fact delivered
 * nothing across 900 s and 900 polls, on three of four untouched surfaces.
 *
 * So when the surface has just heard back from this run on its own schedule,
 * this reader asks too, at this spacing rather than at the widened cadence. It
 * is not a second poller: the spacing is a FLOOR under a look that is due
 * anyway, the caller's tick is the same 2 to 5 seconds, and nothing bumps this
 * signal on a surface whose transport has stopped answering.
 */
const SLOT_LIVE_LOOK_SPACING_MS = 2000;

/**
 * The position of a review gate in its pause: 1 for the base id, `n` for a
 * `<task>#n` leg (n of 2 or more, written in plain digits), and `null` for any
 * other shape, whose position this surface cannot read.
 */
export function reviewGateLegNumber(reviewTaskId: string): number | null {
  const cut = reviewTaskId.indexOf("#");
  if (cut === -1) return reviewTaskId.length > 0 ? 1 : null;
  const suffix = reviewTaskId.slice(cut + 1);
  if (!/^[1-9][0-9]*$/.test(suffix)) return null;
  const leg = Number(suffix);
  return Number.isSafeInteger(leg) && leg >= 2 ? leg : null;
}

/**
 * THE CARD A MARKED REVIEW GATE DRAWS (cinatra#3035). One pause of a marked
 * review step opens one gate per artifact (`<task>`, `<task>#2`, ...) but
 * announces ONE interrupt, naming the first leg that is not yet resolved when it
 * is sent. Deciding that gate does not resume the run while a later one is open,
 * so no new interrupt arrives and the one on file names a decided gate. The
 * run's review slot is the server's election of the gate the run waits on (the
 * first pending gate in raise order), but it is a second read on its own
 * schedule, so it can also be the older of the two answers: the slot can still
 * hold a gate that was decided since, while a replayed or retried interrupt
 * already names the next leg.
 *
 * ONE RULE: of the gates of one pause, the card shows a gate that is NOT KNOWN
 * TO BE RESOLVED. Between the interrupt's gate and the slot's gate (only when
 * the slot names ANOTHER gate of the SAME pause; any other slot answer leaves
 * the interrupt's gate), a gate is known to be resolved from two readings this
 * surface already holds, and from nothing else:
 *   - `resolvedReviewTaskIds`: the gates the surface's own server-built run rail
 *     marks resolved (a resolved gate never opens again, so this reading cannot
 *     be wrong by being old);
 *   - the other answer's own election: both the interrupt (`nextUnresolvedLeg`
 *     over the planned legs) and the slot (the first pending gate in raise
 *     order) name the FIRST leg that is open at the moment they are made, so an
 *     answer naming leg n says every earlier leg of the pause was already
 *     closed. Of two answers naming different legs, the one naming the earlier
 *     leg is therefore known to be resolved, whichever of them arrived last.
 * Then:
 *   - only the interrupt's gate is known resolved: the slot's gate;
 *   - only the slot's gate is known resolved: the interrupt's gate;
 *   - neither: the interrupt's gate. It is the gate the run itself announced
 *     and the one its gate context (prompt window, composer binding) was issued
 *     for, while the slot answer may be of any age; and both leg readings above
 *     always mark one of two comparable legs, so this arm is reached only by ids
 *     whose position cannot be read, where the interrupt's gate is the reading
 *     from before this rule;
 *   - both: the slot's gate, as before this rule (nothing open is lost: the
 *     pause is about to resume).
 * Both run panels take a marked gate's card here.
 */
export function markedReviewGateCard(input: {
  interruptRef: string | null;
  interruptReviewTaskId: unknown;
  slot: Pick<RunReviewSlot, "ref" | "reviewTaskId">;
  /** Gate ids this surface already reads as resolved (the run rail's). Only a
   *  positive reading counts; an absent id says nothing about its gate. */
  resolvedReviewTaskIds?: ReadonlySet<string> | null;
}): { ref: string | null; reviewTaskId: string | null } {
  const { interruptRef, interruptReviewTaskId, slot, resolvedReviewTaskIds } = input;
  const own = {
    ref: interruptRef,
    reviewTaskId: typeof interruptReviewTaskId === "string" ? interruptReviewTaskId : null,
  };
  if (
    slot.ref === null ||
    slot.ref.length === 0 ||
    typeof slot.reviewTaskId !== "string" ||
    slot.reviewTaskId.length === 0 ||
    own.reviewTaskId === null ||
    own.reviewTaskId.length === 0 ||
    slot.reviewTaskId === own.reviewTaskId ||
    baseReviewTaskId(slot.reviewTaskId) !== baseReviewTaskId(own.reviewTaskId)
  ) {
    return own;
  }
  const slotGate = { ref: slot.ref, reviewTaskId: slot.reviewTaskId };
  const ownLeg = reviewGateLegNumber(own.reviewTaskId);
  const slotLeg = reviewGateLegNumber(slot.reviewTaskId);
  const ownResolved =
    resolvedReviewTaskIds?.has(own.reviewTaskId) === true ||
    (ownLeg !== null && slotLeg !== null && slotLeg > ownLeg);
  const slotResolved =
    resolvedReviewTaskIds?.has(slot.reviewTaskId) === true ||
    (ownLeg !== null && slotLeg !== null && ownLeg > slotLeg);
  if (ownResolved && !slotResolved) return slotGate;
  if (slotResolved && !ownResolved) return own;
  if (!ownResolved && !slotResolved) return own;
  return slotGate;
}

/** Parse the seed route's answer into a slot. Shared by every reader so a
 *  surface cannot invent a shape the route does not send. */
export function parseRunReviewSlot(data: unknown): RunReviewSlot | null {
  const slot = (data as {
    reviewGate?: { ref?: unknown; awaiting?: unknown; reviewTaskId?: unknown; producedReviewPark?: unknown; beforePublishDecision?: unknown };
  })
    ?.reviewGate;
  if (!slot || typeof slot !== "object" || Array.isArray(slot)) return null;
  return {
    ref: typeof slot.ref === "string" && slot.ref.length > 0 ? slot.ref : null,
    awaiting: Boolean(slot.awaiting),
    beforePublishDecision: slot.beforePublishDecision === true,
    producedReviewPark: Boolean(slot.producedReviewPark),
    // Seeds without display identity keep the current parsed slot shape.
    ...("reviewTaskId" in slot ? {
      reviewTaskId:
        typeof slot.reviewTaskId === "string" && slot.reviewTaskId.trim().length > 0
          ? slot.reviewTaskId
          : null,
    } : {}),
  };
}

/**
 * The DEFAULT reader: the run's own seed route, same-origin. Used by every
 * first-party surface (the run page). A surface that asks with something other
 * than a cookie — the embedded widget, which holds a broker credential and must
 * never send an ambient cookie — passes its own reader instead.
 */
export function defaultRunReviewSlotReader(runId: string): RunReviewSlotReader {
  return async (signal) => {
    const response = await fetch(`/api/agents/runs/${encodeURIComponent(runId)}`, {
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    return parseRunReviewSlot(await response.json());
  };
}

/**
 * IS THE GATE THIS TICKET NAMES STILL THE PENDING ONE (cinatra#3007, F2)? Asked
 * of the same resolve route the card asks, with the same credential the card
 * would send, so the reader learns nothing the card could not. Any answer but a
 * pending state — a decided gate or a refusal — withdraws the ticket. A
 * transport failure or an unrecognizable response says nothing about that
 * authorized reading; it is indeterminate rather than a gate decision.
 */
async function reviewTicketStillPending(
  ref: string,
  auth: LifecycleCardAuth | null,
  signal: AbortSignal,
): Promise<"pending" | "withdrawn" | "indeterminate"> {
  try {
    // A broker declaration with no widget user token now is an invalid
    // credential: the answer a 401 gives below, without sending the request.
    const credential = lifecycleRequestCredential(auth);
    if (credential === null) return "withdrawn";
    const sentKey = lifecycleCredentialKey(auth);
    const response = await fetch(LIFECYCLE_VIEW_RESOLVE_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...credential.headers },
      body: JSON.stringify({ viewType: "artifact_review_gate", ref }),
      credentials: credential.credentials,
      signal,
    });
    // Credential invalidation is authoritative even without a protocol body:
    // the resolve route answers 401 { error: "Unauthorized" } for that case.
    // EXCEPT ACROSS THE HOST'S RENEWAL (cinatra#4217 fold 3): a refusal while a
    // renewal is on its way, or after it replaced the credential, says nothing
    // about the gate, so it is indeterminate and the authorized ticket stays on
    // file. The next look asks again with the renewed credential.
    // BUT NOT WHEN THE CHAIN ENDED WHILE THIS PROBE WAS OUT: the declaration
    // then holds no widget user token, its key moved only because the pair was
    // dropped, and no renewed credential will ever ask again. That refusal is
    // read exactly as a probe with no token is read before sending: withdrawn.
    if (response.status === 401 || response.status === 403) {
      if (lifecycleRequestCredential(auth) === null) return "withdrawn";
      return lookCaughtInRenewal(auth, sentKey) ? "indeterminate" : "withdrawn";
    }
    const envelope = parseLifecycleResolveEnvelope(
      "artifact_review_gate",
      await response.json(),
    );
    if (envelope === null) return "indeterminate";
    if (envelope.state?.state !== "pending") return "withdrawn";
    return response.ok ? "pending" : "indeterminate";
  } catch {
    return "indeterminate";
  }
}

/**
 * Keep a run's review slot current, for the surface that draws it.
 *
 * `initial` is the answer the MOUNT was handed (the run screen reads it
 * server-side; the chat card gets it on its seed), so a run that already has a
 * review draws it on the first paint with no tick of placeholder in front. A
 * later `initial` that names ANOTHER gate (the next gate of the same pause) is
 * adopted in the render it arrives; one that names the same gate changes nothing.
 *
 * FRESHNESS IS KEYED TO THE RUN'S STATUS, AND IT IS ADJUSTED DURING RENDER. An
 * answer read while the run was `running` says nothing about the run once it is
 * `completed`, and the caller has to see it go stale IN THE SAME FRAME the
 * status changes — an effect runs after that frame, which is long enough to
 * paint one frame of a completion notice in front of a review that is about to
 * open. So this uses React's own "adjusting state when a prop changes" shape: a
 * comparison against the last status this hook saw, resolved during render.
 *
 * AND THE ANSWER IS DROPPED, not just marked stale. A run can complete, be
 * retried, and complete again; the ticket from the first completion is not the
 * second completion's review, and keeping it would draw the previous review's
 * settled card over a run that is about to open a new one.
 */
export function useRunReviewSlot({
  runId,
  status,
  initial,
  read,
  liveSignal,
  stepOnFile,
}: {
  /** The actual run, not the identity of its replaceable read callback. */
  runId?: string;
  status: string;
  initial?: RunReviewSlot | null;
  read: RunReviewSlotReader;
  /**
   * THE SURFACE'S OWN EVIDENCE THAT THE TRANSPORT ANSWERS (cinatra#3007,
   * fix leg 6). A number the caller bumps every time IT has just heard back
   * from this run on its own schedule — the panel's tick, which reads the run
   * every two to five seconds for the status and the messages it draws.
   *
   * WHY THE READER NEEDS IT. The park's failure belt below is TERMINAL: five
   * consecutive failed looks and this reader stops asking for the life of the
   * mount, because "a reader that cannot read does not know the park is still
   * real". That is the right reading of a transport that has died — and the
   * wrong reading of a transport that hiccuped. It has no way back on its own:
   * the count is cleared by a successful look, and once it has stopped looking
   * there are no more looks to clear it with. Measured on the fifth capture,
   * on ONE of two conversations open on the same run at the same time: the
   * older mount stopped, and 962 s after the gate was minted its card had still
   * not arrived, while the mount opened minutes later swapped within 35 s. Both
   * ran the same code; the difference was which of them had spent its five.
   *
   * A BUMP IS EVIDENCE, NOT A COMMAND. It says only "something on this surface
   * just read this run and got an answer", which is exactly the fact the
   * failure belt is a proxy for, measured on a transport that is actually
   * working rather than inferred from this reader's own silence. So a bump
   * clears the consecutive-failure count and the reader re-arms; it does not
   * touch the park's read CEILING, which answers the other question (a row that
   * keeps saying parked while no gate ever arrives) and stays a real bound.
   *
   * Optional, and absent it nothing changes: a caller that passes none keeps
   * the terminal belt exactly as it was.
   */
  liveSignal?: number;
  /**
   * IS THERE A STEP ON THE RUN'S ROW FOR THE PERSON TO ANSWER (cinatra#3007,
   * fix leg 8)? The caller's raw reading — the interrupt the row carries, never
   * the one this render happens to be drawing.
   *
   * THIS IS THE EDGE THE MEASURED RUN SHAPE HAS AND THE STATUS COLUMN DOES NOT.
   * Leg 7 established that the reader must be keyed to the WAIT rather than to
   * the mount, and moved the ceiling onto the wait's own count. One reading was
   * left on the mount's: the unheard window, which holds the quiet placeholder
   * over the seconds between "the run stopped" and "this surface has heard which
   * pause it is". It is `probe.reads < 1`, and `reads` only ever grows, so a
   * page open since before the park reached the park with that window long spent
   * — and the panel, which reads "parked, no step, and no park on file" as a
   * question, drew the run's own arm instead: the progress heading, the paused
   * sentence, a Review-approval link, "Loading the approval step" and a Re-check,
   * six of which the seventh graded reading counted on both untouched run pages while
   * the run was parked.
   *
   * The run this was measured on is inserted `pending_approval` to ask its setup
   * question and the park is written onto that same already-parked row, so there
   * is no status edge to re-key on. There IS an edge, and this is it: the step
   * the person was answering goes away. So the caller hands it over, and this
   * hook treats it exactly as it treats a status edge — the stale answer is
   * dropped and the next look is immediate — which both restores the window the
   * quiet placeholder is drawn in and puts a look at the very instant the park
   * is written.
   *
   * Optional, and absent it nothing changes: a caller that passes none keeps the
   * mount-keyed reading it had.
   */
  stepOnFile?: boolean;
}): {
  slot: RunReviewSlot;
  answered: boolean;
  mayStillOpen: boolean;
  /** Is this reader still able to look — inside both of the park's budgets, or
   *  inside the completed window's belt? A surface that draws a wordless
   *  placeholder while it waits needs to know when the waiting has a reader
   *  behind it and when it does not. */
  stillReading: boolean;
} {
  const [seenStatus, setSeenStatus] = useState(status);
  const [slot, setSlot] = useState<RunReviewSlot>(initial ?? EMPTY_RUN_REVIEW_SLOT);
  const [probe, setProbe] = useState<{
    answered: boolean;
    reads: number;
    failures: number;
    /**
     * LOOKS SPENT SINCE THE LAST EVIDENCE (cinatra#3007, fix leg 7). The park's
     * CEILING counts this, not `reads`, and the difference is the whole of the
     * measured defect.
     *
     * `reads` is the CADENCE's counter: it only ever grows, so the backoff
     * widens to ten seconds and stays there. Belting the ceiling on the same
     * number made the ceiling a property of THE MOUNT rather than of the wait —
     * and the run shape this was measured on never re-keys a mount at all. It is
     * inserted `pending_approval` to ask its setup question and the park is
     * later written onto that same already-parked row (`run-produced-review-hold.ts`,
     * the `fromStatus === PARKED_STATUS` branch), so there is no status edge and
     * no reset: every look a mount spent WAITING FOR SOMEBODY TO ANSWER A
     * QUESTION was charged to the ceiling of a park that had not begun. Two
     * pages opened minutes apart therefore reached the same park with different
     * budgets, one of them already spent — which is exactly the divergence the
     * fifth reading measured (35 s on one page, never on its twin) and the
     * silence the sixth measured (no card in 600 s, cured only by a reload,
     * because a reload re-seeds this hook).
     *
     * So the ceiling counts CONSECUTIVE looks that told this reader nothing new
     * while nothing else on the surface told it anything either. Any evidence
     * resets it and costs no look: a `liveSignal` bump, or a look whose answer
     * DIFFERS from the last one. What the ceiling still ends is the case it was
     * written for — a row that keeps saying exactly the same thing while nobody
     * is feeding this surface at all — so a spinner nothing can end is still
     * bounded, and a surface that is demonstrably alive keeps its reader.
     */
    parkLooks: number;
    /**
     * LOOKS IN A ROW CAUGHT IN THE HOST'S RENEWAL (cinatra#4217 fold 3, pre-3
     * MUST-FIX 3). A look that got no answer while the host's renewal was on
     * its way, or after the renewal replaced the credential it carried, says
     * nothing about the slot, so it spends none of the three budgets above, and
     * the next look waits until no renewal is on its way. At most
     * SLOT_RENEWAL_WAIT_LIMIT in a row; past it (LIMIT + 1) such looks are
     * charged again, so a host whose `settled()` resolves while its
     * `pending()` keeps reading true still meets every belt. A `settled()`
     * that never resolves holds the next look for as long as it stays
     * unresolved (the embed's resolves at the renewal request's deadline).
     */
    renewalWaits: number;
  }>({
    answered: initial != null,
    reads: 0,
    failures: 0,
    parkLooks: 0,
    renewalWaits: 0,
  });
  const [seenLiveSignal, setSeenLiveSignal] = useState(liveSignal);
  // THE LAST ANSWER THIS READER DELIVERED, held in a ref rather than read off
  // `slot` inside the look (fix leg 7). The look runs inside an effect whose
  // dependency list deliberately does not carry every field of the slot, so a
  // closure reading `slot` could compare a fresh answer against one the surface
  // has already moved past — and the ceiling's re-arm must turn on whether the
  // ROW said something new, never on which render the comparison happened in.
  const lastAnswerRef = useRef<RunReviewSlot>(initial ?? EMPTY_RUN_REVIEW_SLOT);
  // The credential the card itself resolves with, for the one question the
  // reader asks of the resolve route (`reviewTicketStillPending`).
  const auth = useContext(LifecycleCardAuthContext);
  // Only the opaque declaration is compared: no broker token is read or stored
  // in React state. A new run/credential cannot inherit a previous wait's
  // authorized ticket, including an answer still in flight for that wait.
  const [seenRunId, setSeenRunId] = useState(runId);
  const [seenAuth, setSeenAuth] = useState(auth);
  // WHEN THIS READER LAST LOOKED, and which liveness signal it looked against.
  // Held in refs because they are the schedule's own book-keeping and must never
  // themselves re-key the schedule — see the effect's note on the elapsed-time
  // budget (fix leg 8).
  const lastLookAtRef = useRef<number>(0);
  const lastLookSignalRef = useRef<number | undefined>(liveSignal);
  // THE ONE WAIT FOR THE HOST'S RENEWAL (cinatra#4217). The schedule below is
  // rebuilt whenever the caller's liveness signal moves, and a rebuilt schedule
  // that waits for the renewal asks the SAME renewal reading for the same
  // settlement. So the reading is asked once per renewal and the wait shared.
  // A stopped schedule still waits on that one shared promise until it
  // settles, and then returns without looking.
  const renewalWaitRef = useRef<{
    renewal: LifecycleCardAuthRenewal;
    settled: Promise<void>;
  } | null>(null);
  // AND WHICH LOOK OWNS THE ANSWER (cinatra#3007, fix leg 8, convergence).
  //
  // Leg 8 put the caller's liveness signal into the scheduling effect's
  // dependencies, which is what lets a parked page ride the transport its own
  // surface has proved alive. It also meant the effect is REBUILT every time
  // that signal moves - every two to five seconds while a run is parked - and
  // the effect's cleanup used to mark the look ALREADY IN FLIGHT as cancelled.
  // A look slower than the caller's tick was therefore thrown away before it
  // could answer, its read count never moved, and a second request was started
  // on top of it on every bump: the same silence this leg exists to end,
  // reached by a different road, plus overlapping requests on the way.
  //
  // So cancellation is keyed to the WAIT rather than to the effect run. The
  // epoch moves only when this reader is genuinely re-keyed - the status
  // changed, the step went away, the surface unmounted - and a look whose epoch
  // still matches keeps its answer however many times the effect was rebuilt
  // underneath it. `inFlightRef` is the other half: while a current look is
  // open no second one is scheduled, so the reader asks once and waits.
  const lookEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const inFlightEpochRef = useRef(0);
  // HOW MANY CONSECUTIVE LOOKS HAVE DROPPED THE PARK FLAG beside a gate this
  // reader has already delivered (fix leg 11). Held in a ref because it is read
  // and written INSIDE the look, which runs a render behind any state, and
  // because it must never itself re-key the schedule. Cleared by an answer that
  // keeps the flag, and by every re-key below.
  const parkFlagDropsRef = useRef(0);
  // WHICH ADOPTION OF THE SERVER'S GATE A LOOK BEGAN UNDER (cinatra#3035). It
  // moves each time the render below takes a later `initial` as the slot. A
  // look records it when it starts; an answer that comes back under another
  // value was asked before the server named the gate now on the screen, so it
  // is dropped and never overwrites that gate or what the card holds for it.
  const adoptionRef = useRef(0);
  // AND WHETHER THE READER OWES AN IMMEDIATE REREAD (cinatra#3035). A dropped
  // answer is never the end of a read: the server's newest state is read again
  // at once, ahead of the cadence, in both orders of a render and a look. The
  // ask is a count, moved by one when this render takes the server's gate as the
  // slot and by one when a look's answer is dropped for having begun under an
  // older adoption. It is state, because it has to rebuild the schedule below
  // in the frame it moves. `rereadServedRef` is the ask a look began under, so
  // the two differ exactly while a reread is owed, and any number of asks that
  // pile up behind one look are served by the one look that follows.
  const [rereadAsk, setRereadAsk] = useState(0);
  const rereadServedRef = useRef(0);
  // A LOOK THAT NEVER SETTLES MUST NOT BE ABLE TO STOP THE READER either, which
  // is the failure mode of every guard like the one above. The deadline aborts
  // a read at SLOT_READ_TIMEOUT_MS; past that plus a margin the guard lets go
  // and the reader looks again.
  const IN_FLIGHT_GUARD_MS = SLOT_READ_TIMEOUT_MS + 2000;
  useEffect(
    () => () => {
      // Unmount is a re-key: nothing in flight may set state after it.
      lookEpochRef.current += 1;
    },
    [],
  );
  const rekeyed = seenStatus !== status || seenRunId !== runId || seenAuth !== auth;
  if (rekeyed) {
    setSeenStatus(status);
    setSeenRunId(runId);
    setSeenAuth(auth);
    lastAnswerRef.current = EMPTY_RUN_REVIEW_SLOT;
    setSlot(EMPTY_RUN_REVIEW_SLOT);
    setProbe({ answered: false, reads: 0, failures: 0, parkLooks: 0, renewalWaits: 0 });
    parkFlagDropsRef.current = 0;
    // The look in flight was asking about the status this reader has just left,
    // so its answer is not about this wait. Releasing the guard here is what
    // keeps the re-key's own immediate look immediate.
    lookEpochRef.current += 1;
    inFlightRef.current = false;
  }
  // THE SERVER'S ANSWER WINS WHEN ITS GATE CHANGES (cinatra#3035). `initial` is
  // read once, at mount, and a pause can raise more than one review gate: the
  // person decides the first, the run stays in the SAME status, and the server
  // render that follows hands this surface the next gate as a new `initial`.
  // Nothing above sees that edge - the status, the run and the credential did
  // not move - so the slot kept the gate that was just decided and drew its
  // settled card, with no decision bar and no prompt window, until a look of
  // this reader (two to ten seconds on) found the next one. The run rail takes
  // the same server answer by the same shape: it adopts it when it CHANGES.
  //
  // Adjusted during render against the last gate this hook was handed, for the
  // reason the status reset above is: the corrected card has to paint in the
  // frame the answer arrives. It is the GATE that is compared, never the
  // object and never its ticket: every server render mints a fresh ticket for
  // the gate it already drew, and a card handed a new ticket for the same gate
  // would lose what it holds for that gate, a decision in flight included.
  //
  // WHAT IS ADOPTED, AND WHAT IS NOT. Only a gate that has a ticket and a task
  // identity, over a slot that does not already hold that gate: when this
  // reader's own look has delivered the same gate its ticket stands. Never in
  // the render that re-keys the reader, which empties the slot and looks again
  // on its own, and never as a withdrawal: an `initial` that names no gate
  // takes nothing off the screen.
  //
  // THE LOOK IN FLIGHT IS LEFT TO FINISH, BUT ITS ANSWER IS NOT TAKEN. A look
  // that began before the adoption asked about the gate the server has just
  // moved past: were it taken, it would put the decided gate back over the
  // adopted one, and the card would lose the decision it has in flight on the
  // adopted gate for another two to ten seconds, the very window this block
  // exists to close. So each adoption moves `adoptionRef`, every look records
  // it when it starts, and an answer that comes back under another value is
  // dropped (see the look below). The look still counts as a read, so the
  // reader's cadence moves on and its next look finds the row as it stands.
  //
  // AND NO ORDER OF A RENDER AND A LOOK IS ASSUMED (cinatra#3035). The counter
  // alone takes an adopted render to be newer than every look begun before it
  // arrived, and a delayed render is not: the server can raise a third gate
  // after it computed the render and before a look began, and then the look
  // holds the newest answer and the render the older one. So each adoption also
  // asks for one immediate reread of the row, and so does each dropped answer
  // (see `rereadAsk` above): a fresh look, begun under the counter as it stands,
  // ahead of the cadence. Whichever of the two arrived last, the surface shows
  // what the server holds one round trip on.
  const initialGateId =
    initial != null &&
    initial.ref !== null &&
    typeof initial.reviewTaskId === "string" &&
    initial.reviewTaskId.trim().length > 0
      ? initial.reviewTaskId
      : null;
  const [seenInitialGateId, setSeenInitialGateId] = useState(initialGateId);
  const initialBeforePublish = initial?.beforePublishDecision === true;
  const [seenBeforePublish, setSeenBeforePublish] = useState(initialBeforePublish);
  if (seenInitialGateId !== initialGateId || seenBeforePublish !== initialBeforePublish) {
    setSeenBeforePublish(initialBeforePublish);
    setSeenInitialGateId(initialGateId);
    if (
      initial != null &&
      initialGateId !== null &&
      !rekeyed &&
      (slot.reviewTaskId !== initialGateId || Boolean(slot.beforePublishDecision) !== initialBeforePublish)
    ) {
      // A new decision can change the order without changing the review ticket.
      const adopted = slot.reviewTaskId === initialGateId
        ? { ...slot, beforePublishDecision: initialBeforePublish }
        : initial;
      lastAnswerRef.current = adopted;
      setSlot(adopted);
      setProbe((prev) =>
        prev.answered && prev.parkLooks === 0 ? prev : { ...prev, answered: true, parkLooks: 0 },
      );
      parkFlagDropsRef.current = 0;
      adoptionRef.current += 1;
      setRereadAsk((n) => n + 1);
    }
  }
  // AND THE OTHER EDGE, WHICH THE STATUS COLUMN CANNOT SHOW (fix leg 8). See
  // `stepOnFile` above: the measured run shape parks onto a row that is already
  // in the waiting status, so the step going away is the only edge there is. It
  // is taken ONLY in that direction and ONLY under the waiting status — a step
  // ARRIVING is a question this reader has nothing to say about, and re-keying
  // on it would drop a review the surface is already drawing.
  const [seenStepOnFile, setSeenStepOnFile] = useState(stepOnFile);
  if (seenStepOnFile !== stepOnFile) {
    setSeenStepOnFile(stepOnFile);
    //
    // AND NEVER OVER A REVIEW ALREADY ON THE SCREEN (convergence over leg 8).
    // The caller's reading is its RAW interrupt, and that has two sources - the
    // stream's interrupt context while the stream is enabled, the polled context
    // otherwise - so a stream that reconnects can clear it and bring it straight
    // back. The edge this reader wants is the step going away on a run whose
    // park it has NOT heard about yet; once the review is delivered there is no
    // window left to reopen and nothing to look for, and emptying the slot on a
    // flap would take a review off a screen somebody is reading and put it back
    // a moment later. So the reset is for a wait that has nothing to lose.
    if (
      stepOnFile === false &&
      status === PARKED_RUN_STATUS &&
      slot.ref === null &&
      lastAnswerRef.current.ref === null
    ) {
      lastAnswerRef.current = EMPTY_RUN_REVIEW_SLOT;
      setSlot(EMPTY_RUN_REVIEW_SLOT);
      setProbe({ answered: false, reads: 0, failures: 0, parkLooks: 0, renewalWaits: 0 });
      parkFlagDropsRef.current = 0;
      lookEpochRef.current += 1;
      inFlightRef.current = false;
    }
  }
  // THE RE-ARM (cinatra#3007, fix leg 6). Adjusted during render, for the same
  // reason the status reset above is: the surface has to see the reader come
  // back in the frame the evidence arrives, not one frame later.
  //
  // Only the FAILURE count is cleared, and only when there is one to clear.
  // Bumping the signal is not an answer about the park — it says nothing about
  // the row — so it neither marks this reader answered nor spends a look; it
  // withdraws the one conclusion that was drawn from this reader's own silence
  // and is now contradicted by the surface around it.
  if (seenLiveSignal !== liveSignal) {
    setSeenLiveSignal(liveSignal);
    // AND IT CLEARS THE BELT, AND ONLY THE BELT (fix leg 7, convergence). Leg 7
    // first cleared the ceiling's count here too, on the reading that a bump is
    // evidence somebody is still here. Measured against the caller, that reading
    // does not hold: the panel bumps this signal on EVERY successful tick, which
    // is every five seconds while a run is parked, and the slot's own cadence
    // widens to ten — so a bump would land between every pair of looks and the
    // ceiling would never once be reached on the surface that mounts this hook.
    // A row that repeats itself for ever would then hold a wordless spinner for
    // the life of the tab, which is the one condition the ceiling exists to end.
    //
    // So liveness answers the FAILURE belt's question — is there still a
    // transport — and the CEILING's question is answered by the row: a look
    // whose answer moved re-arms it, in the effect below. That is the evidence
    // that the wait itself is going somewhere, which is what the ceiling is a
    // proxy for. Neither reset spends a look, marks this reader answered, or
    // touches the cadence.
    if (probe.failures > 0) {
      setProbe((prev) => (prev.failures > 0 ? { ...prev, failures: 0 } : prev));
    }
  }
  const answered = probe.answered;
  // THE UNHEARD WINDOW, named once because two statuses hold it. It is the span
  // between "the run reports it is waiting" and "this surface has heard back
  // under that status": the budget is the mount's, because a mount that arrived
  // WITH a slot has been told a review is expected here and holds through a few
  // transport failures, while a mount that arrived with nothing holds for its
  // one immediate first look and no longer.
  // AND THE HOLD UNDER `completed` IS LEFT EXACTLY AS IT SHIPPED (cinatra#3007,
  // fix leg 9). It was narrowed here to mounts whose seed actually NAMED a
  // review, on the reading that this five-look hold is what keeps the
  // placeholder's arc turning on a run whose row already reads completed. Two
  // properties this reader is under say otherwise, and both are measured.
  //
  // It is this hold that keeps a page which was ALREADY OPEN when its run parked
  // drawing the quiet box for the few looks it needs to learn the park — the
  // seed of such a page names no review, because there was none when it was
  // served — so narrowing it put the run's own arm back on exactly the standing
  // page the eighth graded reading asked about. It is also what keeps the reader
  // LOOKING through a transport that is failing, which is the one way a late
  // card still arrives at all.
  //
  // THE ARC WAS NEVER THIS READING'S TO STOP. `mayStillOpen` answers whether the
  // box may still be HELD; whether the box still claims to be waiting is
  // answered where the box is DRAWN, from the facts that surface holds in hand.
  // That is where the spinner is corrected — see the `settled` reading at the
  // placeholder's call site — and correcting it there costs neither property
  // above.
  const unheardUnderThisStatus =
    !probe.answered && probe.reads < (initial != null ? SLOT_HOLD_LIMIT : 1);
  // AND THE WAITING STATUS HOLDS ONLY ITS FIRST LOOK, whatever the mount was
  // handed. The budget above asks "was this mount given a slot object", and
  // every first-party mount is given one whether or not it says anything — the
  // run screen builds it for every run it renders and the seed route emits it
  // unconditionally — so under the waiting status that budget would resolve to
  // the five-look hold on every mount there is. Under `completed` that hold is
  // cheap: it delays a completion notice. Under the waiting status it withholds
  // a LIVE QUESTION and every control on it, and it is spent only when the
  // transport is failing, which is not evidence of a park. So the waiting
  // status holds for the one immediate look that decides the matter — the route
  // that reports this status reports the park with it, in the same payload — and
  // a look that never answers gives the question back rather than burying it.
  const unheardOnTheFirstLookOnly = !probe.answered && probe.reads < 1;
  // Is this run held on the review of what it produced? Read off the slot's own
  // answer beside the status, because the two together are what the park is.
  const isProducedReviewPark =
    status === PARKED_RUN_STATUS && slot.producedReviewPark === true;
  // AND THE STATUS ITSELF, NAMED ONCE (cinatra#3007). Two rules below turn on it
  // rather than on the park, for the reason set out at the effect: under this
  // status the slot's answer can change with no status change to key on.
  const parkedStatus = status === PARKED_RUN_STATUS;

  useEffect(() => {
    // WHEN THERE IS SOMETHING TO FIND. After the work is done, as before — and
    // ALSO while the run is parked (cinatra#3046). A run whose output opened a
    // review waits in `pending_approval` for the decision, so its review's ticket
    // arrives under THAT status and never under `completed`; a reader that only
    // looked at a finished run learned about the park's gate exactly never, and
    // the surface it fed drew the question the run had already answered. While
    // the run is still working there is nothing to find and the placeholder is
    // already the right drawing.
    if (status !== "completed" && !parkedStatus) return;
    // AN IMMEDIATE REREAD IS OWED while the ask is ahead of the ask the last
    // look began under (cinatra#3035; see `rereadAsk`). It is owed ONCE per ask,
    // never again for the look that serves it, so it cannot spin the reader: the
    // look that serves it records the ask when it starts, and only a later
    // adoption, or a look dropped for having begun before one, asks again.
    const rereadOwed = rereadAsk !== rereadServedRef.current;
    // Answered under this status, with nothing further owed. A run parked on its
    // PRODUCED OUTPUT'S review always owes another look (cinatra#3046): its gate
    // can be minted or repaired while the run's status does not move at all, and
    // the status is this reader's only other freshness signal — so an answer taken
    // once under such a park would be believed for as long as the park lasted. The
    // belt below still ends it.
    //
    // A run parked on a QUESTION was meant to pay nothing for this: the
    // exception was the PARK's, read off the slot's own answer rather than off
    // the status, so an ordinary approval pause answered once and stopped. That
    // is exactly what the rule below now changes, and why.
    //
    // AND THE PARKED STATUS OWES ANOTHER LOOK WHATEVER IT ANSWERED
    // (cinatra#3007). The exception above is the PARK'S, read off the slot's own
    // answer — so it only ever applied to a run this reader had ALREADY been
    // told was parked. The run shape that was measured never reaches it: a run
    // that asks a setup question is already in this status while it asks, and
    // when its produced output later opens a review the park is written onto
    // that same row with no status edge at all — the park write takes its
    // already-parked branch and records only the withheld terminal write. So the
    // one look this reader spends is spent during the QUESTION, answering "not
    // parked, no gate", which was true then; and this early return ended its
    // looking for ever. From that tick the park is invisible to every surface
    // that asks this reader, which is all of them: the panel drew its own
    // progress badge with a status word and an empty transcript where the quiet
    // placeholder belongs, kept publishing the answered question as a live gate,
    // drew no review card at all, and produced one only after a page reload —
    // which re-seeds this hook from the row. Measured on the fourth capture:
    // 966 s of it, on both surfaces at once.
    //
    // So under THIS status the answer is never final, and the reader keeps
    // looking on its own backing-off cadence. It is not a second poller: the
    // cadence widens to ten seconds, and the surface that mounts this reader is
    // already reading the same run every two to five seconds for its status.
    //
    // A REREAD THAT IS OWED IS NOT THE ANSWER'S TO CANCEL (cinatra#3035). A
    // dropped answer can leave a settled slot behind it, and a settled slot is
    // exactly the one this line would stop for good; the one look that is owed
    // goes out first, and this line stops the reader after it as before.
    if (!rereadOwed && answered && !slot.awaiting && !isProducedReviewPark && !parkedStatus) return;
    // THE BELT IS THE COMPLETED SETTLE WINDOW'S, and only its (cinatra#3007). It
    // exists so a dead transport cannot hold a spinner in front of a FINISHED run
    // for minutes — a window worth about 210 s of looking. A park is not that
    // window: it lasts exactly as long as a person takes to decide, and the three
    // parks the capture measured lasted 966 s, 1789 s and 203 s. Belting the
    // parked status at thirty looks is what stopped the reader dead in the middle
    // of two of them. What ends the looking here is the run LEAVING the status,
    // which is the event every surface is waiting for anyway; the per-look
    // deadline beside it still stops any one look from pinning the loop.
    // The one look that is owed goes out past the belt too (cinatra#3035): it is
    // a single look, and the belt stops the reader after it as before.
    if (!rereadOwed && !parkedStatus && probe.reads >= SLOT_READ_LIMIT) return;
    // AND THE PARK HAS BELTS OF ITS OWN, because "not the completed window's
    // belt" is not the same as "no belt" (cinatra#3007). The ceiling ends a row
    // that keeps saying parked while no gate ever arrives - a held condition the
    // hold itself can reach, and one no read count should be asked to spin
    // through for the life of the tab. The failure belt ends a transport that
    // has stopped answering: a reader that cannot read does not know the park is
    // still real, so it stops asking rather than retrying for ever, and one
    // answer resets it so a flaky minute inside a long park costs nothing.
    // AND THE CEILING BOUNDS THE DRAWING, NEVER THE READING (fix leg 7).
    //
    // It used to return here, and that is the defect both graded readings measured. The
    // worry the ceiling was written for is real and is quoted in its own note: a
    // row that keeps saying parked while no gate ever arrives is a held
    // condition, and "a spinner nothing can end is the wrong drawing for it".
    // Every word of that is about the DRAWING. Stopping the READER as well does
    // not improve the drawing by one pixel, and it costs the only thing that can
    // still put the review on the screen: the look that would find the gate row.
    //
    // What that cost looked like: a mount whose ceiling was spent went silent
    // for the life of the tab, so the gate row minted a minute later was
    // invisible to it, the answered question kept a live Continue on it, and the
    // only cure was a reload — which re-seeds this hook from the row. Two pages
    // opened minutes apart therefore disagreed about the same run at the same
    // instant, which is exactly what the fifth graded reading recorded (35 s on one
    // page, 962 s and never on its twin) and what the sixth measured again on
    // two untouched pages across 600 s and 120 polls.
    //
    // So the ceiling stays, and it is `stillReading` below that carries it: past
    // it the surface stops holding a wordless spinner and falls back to the
    // run's own rendering, which is the whole of what the note asked for. The
    // reader goes on looking at the widened cadence behind that drawing, and
    // when the row finally moves the card arrives in place with nothing pressed.
    //
    // THE COST, STATED: a run parked for a very long time is read every ten
    // seconds until it leaves the status. That is the cadence the surface
    // mounting this reader is already polling the same run on, so it is not a
    // new class of load, and the run LEAVING the status still ends it.
    // AND THE BELT DOES NOT RETURN HERE (fix leg 9). It used to, and that is the
    // defect the eighth graded reading measured as a whole run whose every surface
    // stayed silent. See `PARK_READ_RECOVERY_SPACING_MS`: past the belt the
    // reading continues at the recovery spacing, and the DRAWING still falls
    // back, which is the whole of what the belt was written for.
    // ONE LOOK AT A TIME, AND THE ONE ALREADY ASKING IS THE ONE THAT COUNTS
    // (convergence over fix leg 8). See `inFlightRef` above. This effect is
    // rebuilt on every liveness bump; a rebuild must not schedule a second read
    // on top of the read that is still open, and must not shorten its wait -
    // when that read lands it moves the probe, which brings this effect back to
    // schedule the next one.
    if (
      inFlightRef.current &&
      inFlightEpochRef.current === lookEpochRef.current &&
      Date.now() - lastLookAtRef.current < IN_FLIGHT_GUARD_MS
    ) {
      return;
    }
    // THE DELAY IS AN ELAPSED-TIME BUDGET, NOT A FRESH COUNTDOWN (fix leg 8).
    //
    // This effect re-runs on every one of its dependencies, and on a live parked
    // page several of them move on the surface's own schedule: the failure count
    // toggles as a look fails and the caller's liveness clears it, the slot's own
    // fields move, the status is re-derived from the row on every tick. Each
    // re-run used to CANCEL the pending look and start the full delay again from
    // zero, so a page whose reader was re-keyed more often than its own widened
    // cadence never took another look for the life of the tab — while a freshly
    // opened page, whose first look is at delay 0, always read at once. That is
    // the exact divergence every graded reading has recorded: fresh mounts drew the
    // card immediately in both palettes, and three of four standing pages drew
    // nothing across 900 s.
    //
    // So the schedule is computed from WHEN THE LAST LOOK RAN. A look that is
    // already due fires on the next tick of the event loop however many times
    // this effect has been rebuilt, and a look that is not due yet keeps the
    // remainder of its wait instead of restarting it.
    const now = Date.now();
    const dueAt =
      lastLookAtRef.current +
      // AND THE CALLER'S OWN EVIDENCE PUTS A FLOOR UNDER THE CADENCE. A bump
      // says the surface has just heard back from this run on a transport that
      // is answering; the park's third fact rides that transport's schedule
      // instead of the backed-off one. See `SLOT_LIVE_LOOK_SPACING_MS`.
      (liveSignal !== undefined && liveSignal !== lastLookSignalRef.current
        ? Math.min(
            slotReadDelay(probe.reads, probe.failures),
            SLOT_LIVE_LOOK_SPACING_MS,
          )
        : slotReadDelay(probe.reads, probe.failures));
    let stopped = false;
    const renewal = auth?.renewal;
    const waitForRenewal =
      renewal &&
      probe.renewalWaits > 0 &&
      probe.renewalWaits <= SLOT_RENEWAL_WAIT_LIMIT
        ? renewal
        : null;
    const timer = window.setTimeout(
      () => {
        void (async () => {
          // AFTER A LOOK CAUGHT IN THE RENEWAL, THE NEXT ONE WAITS FOR IT TO
          // SETTLE (cinatra#4217 fold 3): a look sent before would carry the
          // pair the server has already renewed away from. The cadence above
          // runs first, so a renewal reading that settles at once cannot make
          // this reader spin. `settled` is bounded by the renewal request's own
          // deadline; past the belt nothing waits. Only the newest schedule
          // goes on after the wait: a rebuilt effect stops this one. The
          // reading is asked once per renewal; a rebuilt schedule joins the
          // wait already asked for (see renewalWaitRef).
          if (waitForRenewal) {
            let shared = renewalWaitRef.current;
            if (shared === null || shared.renewal !== waitForRenewal) {
              const entry = {
                renewal: waitForRenewal,
                settled: waitForRenewal.settled().then(
                  () => undefined,
                  () => undefined,
                ),
              };
              renewalWaitRef.current = entry;
              void entry.settled.then(() => {
                if (renewalWaitRef.current === entry) renewalWaitRef.current = null;
              });
              shared = entry;
            }
            await shared.settled;
            if (stopped) return;
          }
          // The budget above is spent HERE, when the look actually starts, and
          // the signal it was taken against travels with it: a bump that has
          // already been answered by a look must not shorten the next one.
          const epoch = lookEpochRef.current;
          // The adoption of the server's gate this look begins under
          // (cinatra#3035); an answer under another one is dropped below.
          const adoption = adoptionRef.current;
          // The ask this look serves: every reread asked up to the render this
          // schedule was built in is answered by THIS look, however many piled
          // up. An ask that comes after it is owed again, and is served by the
          // look that follows (cinatra#3035).
          rereadServedRef.current = rereadAsk;
          inFlightRef.current = true;
          inFlightEpochRef.current = epoch;
          lastLookAtRef.current = Date.now();
          lastLookSignalRef.current = liveSignal;
          // The credential this look leaves with, for one comparison only
          // (cinatra#4217 fold 3); never stored.
          const sentKey = lifecycleCredentialKey(auth);
          const abort = new AbortController();
          const deadline = window.setTimeout(() => abort.abort(), SLOT_READ_TIMEOUT_MS);
          let landed = false;
          let changed = false;
          try {
            const next = await read(abort.signal);
            // STALE ONLY IF THIS READER WAS RE-KEYED. A rebuild of the effect
            // is not a re-key and no longer discards this answer.
            if (lookEpochRef.current !== epoch) return;
            // A LOOK ASKED BEFORE THE SERVER NAMED THE GATE ON THE SCREEN
            // SAYS NOTHING ABOUT IT (cinatra#3035). The render that adopted
            // `initial` moved `adoptionRef` after this look began, so its
            // answer may be the gate that was just decided. It is dropped,
            // whole: it neither replaces the adopted gate nor moves the last
            // answer or the park flag count. The transport did answer, so the
            // look counts as a read (and spends one of the ceiling's looks, as
            // an answer that said nothing new does) and the schedule goes on;
            // the next look is asked under the adopted gate.
            //
            // AND A DROPPED ANSWER IS NEVER THE END OF A READ (cinatra#3035).
            // The counter takes the adopted render to be newer than the look,
            // and a delayed render is not: this answer can be the server's
            // newest gate, raised after the render was computed. So the drop
            // asks for one immediate reread, a fresh look under the counter as
            // it stands, instead of leaving the screen to the cadence.
            if (adoptionRef.current !== adoption) {
              landed = next != null;
              setRereadAsk((n) => n + 1);
              return;
            }
            if (next) {
              // DID THIS LOOK SAY ANYTHING NEW? Read against the slot this
              // effect was scheduled with, which is the last answer the surface
              // has. An answer that moved is evidence in its own right — the row
              // is live and this reader is the one watching it — so it re-arms
              // the ceiling below without any caller having to say so.
              const last = lastAnswerRef.current;
              // AND AN EMPTY ANSWER NEVER WITHDRAWS A POSITIVE ONE INSIDE ONE
              // WAIT (cinatra#3007, fix leg 9).
              //
              // The route that answers this reader is FAIL-SOFT by design and
              // says so in its own words: a slot read that throws is served as
              // `{ ref: null, awaiting: false }` beside a row that is still
              // parked, "which is exactly the seed this route served before the
              // field existed". This reader wrote that straight over an answer
              // it had already delivered, so one stumbled read took the review
              // card off a thread nobody had touched and left it off until the
              // next look landed — at the widened cadence, ten to eighteen
              // seconds. The eighth graded reading counted it on pixels: after the
              // card arrived it left and returned 59 times in one palette and 49
              // in the other, over 885 s, on a page with zero navigations.
              //
              // A REGRESSION TO NOTHING IS NOT AN ANSWER ABOUT THE WAIT. Inside
              // one wait it cannot be a true one either: the park is cleared by
              // the release, and the release moves the run's status, which
              // re-keys this reader in render and empties the slot there. So an
              // empty answer over a positive one is counted as a read — the
              // transport answered, the cadence and the belts move — and the
              // answer the surface is drawing is left exactly where it was. The
              // reader's own rule elsewhere is the same one, written for the
              // same reason: never take a review off a screen somebody is
              // reading.
              //
              // AND IT IS READ AS THE ROUTE ACTUALLY SERVES IT (fix leg 9,
              // convergence). The route takes the park off the RUN ROW this
              // response is about and the two GATE facts off a second read
              // that can throw on its own, and it says so in its own words:
              // "a slot read that THREW costs the card the two gate facts
              // and none of this one". So the fail-soft answer beside a
              // still-parked row is not three empties — it is an empty gate
              // beside a park that is still true. A rule that asked for
              // three empties never fired on the answer it was written for,
              // and the card still left the thread. What a stumbled read
              // empties is the GATE, and the gate is what must not be
              // withdrawn from a surface already drawing it.
              const nextGateIsEmpty =
                next.ref === null && next.awaiting !== true;
              const lastGateSaidSomething =
                last.ref !== null || last.awaiting === true;
              // AND THE ROW'S OWN WORD IS ALWAYS TAKEN WHOLE. `producedReviewPark`
              // is the one field a stumbled slot read does not cost, so a row
              // that has STOPPED saying parked has answered the wait — and it
              // is the only answer that can end one without a status change,
              // which is exactly the case the status cannot show: a produced
              // review released into a second wait under the same
              // `pending_approval`. Taking it whole is what stops a delivered
              // card from being held over a question the run has moved on to.
              // AND A LONE `false` ON THE PARK FLAG IS NOT THE ROW'S WORD
              // EITHER (cinatra#3007, fix leg 11). See PARK_FLAG_DROP_LIMIT:
              // this reading is exactly as fail-soft as the two gate fields
              // above, it is the WHOLE of what a conversation knows about the
              // park, and one look that answered it `false` took the review off
              // an untouched thread 80 times in the ninth graded reading. So it
              // is withheld while consecutive drops stay inside the budget, and
              // believed once the budget is spent — which is what still lets a
              // produced review released into a SECOND wait clear its card with
              // no status edge to re-key on.
              const parkFlagDropped =
                last.producedReviewPark === true &&
                next.producedReviewPark !== true;
              parkFlagDropsRef.current = parkFlagDropped
                ? parkFlagDropsRef.current + 1
                : 0;
              // AND THE PARK THAT HAS NO GATE YET IS THE ONE THE WAITING BOX
              // RESTS ON (cinatra#3007, fix leg 11, convergence). The budget was
              // first written to protect a delivered CARD, so it asked for a gate
              // beside the flag. Before any gate is minted, though, the whole of
              // a parked surface IS the flag alone - `ref` null, `awaiting`
              // false, the park true - and that reading is what draws the quiet
              // waiting box. Requiring a gate there left the box with no
              // protection at all, so the first dropped flag took it. WHAT THIS
              // CLOSES IS NARROWER THAN THE MEASUREMENT, and is written down as
              // such: it keeps a box that WAS drawn from leaving a parked
              // surface. It is NOT an answer to the ninth graded reading's other
              // number - a waiting box drawn on 0 of 4 untouched parked surfaces
              // - because that number is about whether the pre-gate window is
              // entered at all, which is not decided here and is not claimed.
              // The drop is the same drop and it is withheld the same way.
              // `parkFlagDropped` already requires that this surface WAS drawing
              // the park, which is the only precondition the withholding needs.
              const withholdTheParkDrop =
                parkFlagDropped && parkFlagDropsRef.current < PARK_FLAG_DROP_LIMIT;
              const rowSaysTheParkIsOver = parkFlagDropped && !withholdTheParkDrop;
              // The park reading this look is allowed to deliver: its own, or —
              // while the drop is withheld — the one the surface is drawing.
              const nextPark = withholdTheParkDrop
                ? last.producedReviewPark
                : next.producedReviewPark;
              if (nextGateIsEmpty && lastGateSaidSomething && !rowSaysTheParkIsOver) {
                if (nextPark !== last.producedReviewPark) {
                  // The ROW moved into the park while its gate row does not
                  // exist yet: that is a fact, and it is taken beside the
                  // gate this surface is already drawing rather than instead
                  // of it.
                  const merged: RunReviewSlot = {
                    ...last,
                    producedReviewPark: nextPark,
                  };
                  changed = true;
                  lastAnswerRef.current = merged;
                  setSlot(merged);
                }
                // The transport answered, so this is a landed look and the
                // failure belt is cleared by it; it said nothing new about
                // the gate, so the ceiling spends one.
                landed = true;
              } else {
                // THE SAME WITHHOLDING TRAVELS DOWN THIS BRANCH. An answer that
                // keeps the gate and moves ONLY the park flag never reaches the
                // rule above, and it is the shape the ninth reading measured:
                // the card left the thread with its own ticket still on file.
                const merged: RunReviewSlot =
                  nextPark === next.producedReviewPark
                    ? next
                    : { ...next, producedReviewPark: nextPark };
                // A NEW TICKET IS NOT A NEW GATE (cinatra#3007, F2). The route
                // seals every ticket under a fresh nonce, so each look of a
                // parked run answers a DIFFERENT string for the SAME gate — and
                // a card handed a new ticket draws nothing until its own resolve
                // answers again. Measured: ninety-three mounts in six minutes,
                // an empty detail between them. So while the run stays parked and
                // the answer differs from the one on file in its ticket ALONE,
                // the ticket on file is kept for as long as its gate is still
                // the pending one. An indeterminate probe keeps that authorized
                // identity too; a refusal, non-pending answer or known new gate
                // gives way to the new ticket and its own authorized resolve.
                // A finished run is read again only for a changed answer of the
                // server, so its ticket for the same gate stays on file without
                // that probe. The order beside the publish decision is no part
                // of the gate: it is taken, and the ticket stays.
                const sameGateNewTicket =
                  last.ref !== null &&
                  merged.ref !== null &&
                  merged.ref !== last.ref &&
                  merged.awaiting === last.awaiting &&
                  merged.producedReviewPark === last.producedReviewPark &&
                  // Display identity grants no authority, but a different gate
                  // must resolve its own ticket even if the old gate is pending.
                  typeof last.reviewTaskId === "string" &&
                  last.reviewTaskId.trim().length > 0 &&
                  merged.reviewTaskId === last.reviewTaskId;
                const keepTheTicketOnFile =
                  sameGateNewTicket &&
                  (!parkedStatus ||
                    (await reviewTicketStillPending(last.ref as string, auth, abort.signal)) !==
                      "withdrawn");
                if (lookEpochRef.current !== epoch) return;
                // The ticket reading above is a second wait: the server's gate
                // can be adopted while it is open (cinatra#3035). The drop asks
                // for the same one immediate reread as the drop above.
                if (adoptionRef.current !== adoption) {
                  landed = true;
                  setRereadAsk((n) => n + 1);
                  return;
                }
                const orderMoved =
                  Boolean(merged.beforePublishDecision) !== Boolean(last.beforePublishDecision);
                if (keepTheTicketOnFile) {
                  if (orderMoved) {
                    const reordered: RunReviewSlot = {
                      ...last,
                      beforePublishDecision: merged.beforePublishDecision,
                    };
                    changed = true;
                    lastAnswerRef.current = reordered;
                    setSlot(reordered);
                  }
                } else {
                  changed =
                    merged.ref !== last.ref ||
                    merged.awaiting !== last.awaiting ||
                    orderMoved ||
                    merged.producedReviewPark !== last.producedReviewPark;
                  lastAnswerRef.current = merged;
                  setSlot(merged);
                }
                landed = true;
              }
            }
          } catch {
            // Transport failure or the deadline: `landed` stays false, so this
            // look does not count as an ANSWER — the loop retries on the backoff
            // and, past the belt, at the recovery spacing, while the surface
            // falls back to the run's own terminal rendering (fix leg 9).
          } finally {
            window.clearTimeout(deadline);
            if (lookEpochRef.current === epoch) {
              inFlightRef.current = false;
              // A LOOK CAUGHT IN THE HOST'S RENEWAL (cinatra#4217 fold 3, pre-3
              // MUST-FIX 3) spends no budget, up to SLOT_RENEWAL_WAIT_LIMIT in a
              // row; the next look waits for the renewal (below).
              const caught = !landed && lookCaughtInRenewal(auth, sentKey);
              setProbe((prev) => {
                if (caught && prev.renewalWaits < SLOT_RENEWAL_WAIT_LIMIT) {
                  return { ...prev, renewalWaits: prev.renewalWaits + 1 };
                }
                return {
                  answered: prev.answered || landed,
                  reads: prev.reads + 1,
                  // CONSECUTIVE, not cumulative: one answer clears the count, so
                  // only a transport that has actually stopped answering reaches
                  // the park's failure belt.
                  failures: landed ? 0 : prev.failures + 1,
                  // AND CONSECUTIVE FOR THE CEILING TOO (fix leg 7): a look that
                  // said something new re-arms it, a look that repeated the last
                  // answer spends one. See the field's own note above.
                  parkLooks: changed ? 0 : prev.parkLooks + 1,
                  renewalWaits: caught ? SLOT_RENEWAL_WAIT_LIMIT + 1 : 0,
                };
              });
            }
          }
        })();
      },
      // The first look under a new status is immediate — the gate is usually
      // already open by the time the run reports done. The look after a
      // renewal wait keeps the cadence (cinatra#4217 fold 3), so a renewal
      // reading that settles at once cannot make this reader spin.
      // A reread that is owed is immediate too (cinatra#3035), and keeps the
      // renewal wait above: it is asked once the renewal has settled.
      rereadOwed || (probe.reads === 0 && probe.renewalWaits === 0) ? 0 : Math.max(0, dueAt - now),
    );
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [
    status,
    parkedStatus,
    slot.awaiting,
    answered,
    probe.reads,
    probe.failures,
    probe.renewalWaits,
    read,
    auth,
    isProducedReviewPark,
    // The ask for an immediate reread (cinatra#3035): moving it rebuilds the
    // schedule so the owed look is scheduled in the frame it is asked.
    rereadAsk,
    // SAFE ONLY BECAUSE THE DELAY IS AN ELAPSED-TIME BUDGET (fix leg 8). The
    // caller bumps this every two to five seconds, so on the previous schedule
    // — a fresh countdown per re-run — adding it here would have guaranteed the
    // starvation it is here to end. With the budget above, a re-run can only
    // bring a look FORWARD, never postpone one.
    liveSignal,
  ]);

  return {
    slot,
    answered,
    // IS THERE STILL A READER BEHIND THE WAIT (cinatra#3007, fix leg 6)? The
    // same two budgets the effect schedules on, read as one answer, because a
    // surface that draws a wordless box while it waits owes the reader the
    // difference between "nobody has answered yet" and "nobody is asking any
    // more". `mayStillOpen` cannot carry it: that reading is about the SLOT
    // (has a review been ruled out), and a pause whose kind this surface has
    // not been told at all has no slot reading to be about.
    //
    // AND IT IS THE EFFECT'S OWN RETURNS, on BOTH branches (fix leg 6,
    // convergence). The completed window stops on its settle condition as well
    // as on its belt - answered, nothing awaited, no park - and a reading that
    // counted only the belt would have told a caller "still reading" about a
    // reader that had settled and gone quiet thirty looks early. No caller is
    // exposed to that today (both require the parked status), which is the
    // reason it is corrected rather than defended: this is a newly published
    // contract, and it should be true before something reads it.
    stillReading: parkedStatus
      ? probe.parkLooks < PARK_READ_LIMIT && probe.failures < PARK_READ_FAILURE_LIMIT
      : status === "completed" &&
        probe.reads < SLOT_READ_LIMIT &&
        !(answered && !slot.awaiting && !isProducedReviewPark),
    // The window between "the run reports done" and "its review exists": the
    // outbox still holds an unanswered review question, or this surface has not
    // heard back yet under the current status.
    //
    // THE UNHEARD WINDOW IS SHORT, AND ITS LENGTH IS WHAT IS KNOWN. Every
    // completed mount holds it for its FIRST look, which is immediate — that is
    // what stops a completion notice being painted in front of a review nobody
    // has asked about yet, and it costs one request. A mount that ALSO arrived
    // with a slot has been told a review is expected here, so it holds through a
    // few transport failures rather than falling back on the first one. Neither
    // holds indefinitely: past the budget the surface draws the run's own
    // terminal rendering and the reader goes on looking behind it, so a late
    // answer still swaps the review in.
    //
    // AND A RUN PARKED ON ITS PRODUCED OUTPUT'S REVIEW HOLDS IT TOO
    // (cinatra#3046) — that IS the window the placeholder is for: the run is held
    // for a review whose gate row does not exist yet. It is not held for ever
    // either, and what ends it is the ROW first of all: a park that resolves is
    // converged by the recurring sweep, which moves the run's status and re-keys
    // this reader. A park that does NOT resolve is a held condition the sweep
    // cannot move, so the park's own ceiling and its failure belt end the hold
    // instead, and until then the surface must not be a spinner nothing can end.
    // AND THE PARK IS HELD FOR ITS FIRST LOOK TOO (cinatra#3007). The park's own
    // reading is the ANSWER to a look, not a fact this reader is handed:
    // `isProducedReviewPark` reads it off `slot`, and `slot` is emptied in the
    // very render the status changes. So between the tick a run enters the
    // parked status and the tick its first look lands, a run parked on its
    // produced output's review answers NO to every question this hook is asked
    // — and the surface above, which reads "not working, and not a review" as "a
    // question", drew the run's own progress badge with a status word on it and
    // an empty transcript under it, where the quiet placeholder belongs. That
    // window is the one moment the placeholder exists for.
    //
    // It is the SAME unheard window a finished run already holds, held on the
    // same belt — but on the SHORTER of the two budgets, its first look only.
    // The first look is immediate and the route that reports this status reports
    // the park in the same payload, so in production the window is milliseconds
    // wide; and a look that fails does not stretch it, because withholding a
    // live question behind a broken transport is a worse reading than the one
    // this window exists to prevent.
    //
    // AND THE PARK'S OWN READING IS NOT ON THIS BELT (cinatra#3007). Every
    // reading in this expression except one is a GUESS that expires — "the gate may still
    // open", "this surface has not heard back yet" — and the read belt is what
    // stops such a guess holding a placeholder for ever. The park is not one of
    // them: it is a fact read off the run's own row, and it stays true until the
    // row says otherwise. Belting it on THIS budget withdrew the placeholder AND
    // the swap from a run the row still said was parked, about 210 s in, which is
    // inside every park the capture measured. It carries the PARK's budgets
    // instead: the placeholder is held while the reader is still able to read and
    // the row has not been saying parked past all reason, and when either of
    // those ends the surface falls back to the run's own rendering rather than
    // holding a spinner nothing can end.
    // AND ON THE WAIT'S COUNT, NOT THE MOUNT'S (cinatra#3007, leg 7 completed).
    // This is the reading both surfaces DRAW the parked window on - the panel
    // holds its wordless box and its card on it, the stepper column draws its
    // park arm on it - so it has to carry the same number `stillReading` above
    // carries, and for the same reason. `reads` is the CADENCE's counter and
    // only ever grows for the life of a mount; the measured shape takes no
    // status edge anywhere, so a page open long enough before its run parked
    // reached the park with that budget already spent and refused to draw a park
    // its own reader had just delivered - the surface fell back to the run's own
    // rendering, which on both hosts is the arm the graded readings photographed.
    // `parkLooks` counts consecutive looks that said nothing new, so it starts at
    // the WAIT, any evidence re-arms it at no cost, and it still ends the case
    // the ceiling was written for: a row repeating itself past all reason.
    mayStillOpen:
      (isProducedReviewPark &&
        probe.parkLooks < PARK_READ_LIMIT &&
        probe.failures < PARK_READ_FAILURE_LIMIT) ||
      (probe.reads < SLOT_READ_LIMIT &&
        ((status === "completed" && (slot.awaiting || unheardUnderThisStatus)) ||
          (parkedStatus && unheardOnTheFirstLookOnly))),
  };
}

/**
 * The review reading is live; the run rail is composed by the server (#3942).
 * Recompose that tree when the existing reader finds a new gate, without a
 * second poller or navigation. Opaque tickets have a fresh nonce on each read,
 * so only the stable task identity can dedupe a gate. It grants no authority;
 * the card still resolves and acts through its opaque server-minted ticket.
 */
export function useRunReviewRailRefresh({
  runId,
  reviewTaskId,
  initialReviewTaskIds,
  railCurrentReviewTaskId,
  refresh,
}: {
  runId: string;
  reviewTaskId: string | null | undefined;
  initialReviewTaskIds: readonly string[] | undefined;
  railCurrentReviewTaskId?: string | null;
  /** Supplied by the actual page owner; this hook needs no router context. */
  refresh: (() => void) | undefined;
}): void {
  const observed = useRef({ runId, tasks: new Set<string>(), refreshed: new Set<string>() });

  useEffect(() => {
    if (observed.current.runId !== runId) {
      observed.current = { runId, tasks: new Set<string>(), refreshed: new Set<string>() };
    }
    const tasks = observed.current.tasks;
    // Seed only gates actually included in the server's rail query. The later
    // slot read can discover a gate opened between those two reads; treating
    // that slot's identity as already painted would lose its rail refresh.
    // This also seeds refreshed/remounted trees without a refresh loop.
    for (const taskId of initialReviewTaskIds ?? []) tasks.add(taskId);
    if (!refresh || !reviewTaskId || observed.current.refreshed.has(reviewTaskId)) return;
    const markingIsStale = railCurrentReviewTaskId != null && railCurrentReviewTaskId !== reviewTaskId;
    if (tasks.has(reviewTaskId) && !markingIsStale) return;
    tasks.add(reviewTaskId);
    observed.current.refreshed.add(reviewTaskId);
    refresh();
  }, [initialReviewTaskIds, railCurrentReviewTaskId, refresh, reviewTaskId, runId]);
}
