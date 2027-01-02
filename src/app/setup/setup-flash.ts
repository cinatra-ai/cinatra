// -----------------------------------------------------------------------------
// Setup-wizard codes-only flash protocol.
//
// The setup wizard is a shell-bypass route where `useNotify()` is unavailable,
// so wizard server actions report outcomes by redirecting with a stable CODE on
// `?error=<code>`. The <SearchParamToast> island mounted in the setup layout
// maps each code to a STATIC message here — it NEVER toasts URL-derived text
// (a crafted `?error=<spoofed link>` maps to no entry and is ignored). This
// module is the single source of truth so the action emitters and the mount-site
// message map cannot drift.
//
// Field-scoped specifics (namespace shape, display-name length) are surfaced
// inline at the field by the wizard client island + native HTML validation;
// these codes are the server-side backstop, so a single generic code per
// validation family is intentional.
// -----------------------------------------------------------------------------

import type { SearchParamToastConfig } from "@cinatra-ai/sdk-ui/search-param-toast";

import {
  OPENAI_PARTIAL_SAVE_NOTICE_CODE,
  OPENAI_PARTIAL_SAVE_NOTICE_MESSAGE,
} from "@/lib/openai-partial-save-notice";

export const SETUP_ERROR_MESSAGES = {
  // The Secrets step: its provider tried the entered values at the service and stored none of them.
  "connection-service-key-refused":
    "The connection service did not accept this secret key. Nothing was changed. Check the key, then try again.",
  "connection-service-unreachable":
    "The connection service could not be reached. Nothing was changed. Check that it is running and that the server URL is right, then try again.",
  "connection-service-failed":
    "The connection service answered with an error. Nothing was changed. Check the server URL and the logs of the service, then try again.",
  "connection-service-changed-meanwhile":
    "The settings were changed meanwhile. Nothing was saved. Load the page again, then try again.",
  "connection-service-set-by-environment":
    "The environment of this instance sets the secret key or the server URL. Nothing was changed. Leave that field blank, or change the value in the environment.",
  "connection-service-key-required":
    "A new server URL needs the secret key of that service with it. Nothing was changed. Enter both, then try again.",
  // S6 (cinatra#2093) AI step: the provider choice + the readiness saga.
  // The saga's ACTIONABLE detail (and its fix-forward prompt) is rendered
  // inline on the step from the stored failure record — never carried in the
  // query string, per this module's codes-only protocol.
  "setup-provider-invalid":
    "Choose one of the offered AI providers and enter its credentials.",
  // The provider CREDENTIAL save failed (distinct from the readiness run below,
  // which never started). The actionable detail — including which step to
  // complete first — renders inline at the credential form from the stored
  // failure record; this code is the transient flash, and carries no text of
  // its own per the codes-only protocol.
  "setup-provider-save-failed":
    "That provider key could not be saved. The step shows what failed and what to do first.",
  // The switch is ordered so that no partial outcome can read as ready; the
  // step re-renders whatever durable state survived, so the code says "look at
  // the step" rather than asserting what did or did not change.
  "setup-mcp-mode-switch-failed":
    "Could not switch the Anthropic connector to native MCP delivery. The step shows the current state — try again, or see server logs.",
  "setup-readiness-failed":
    "AI setup could not be verified. The step shows what failed and how to fix it.",
  // S3 (cinatra#2388) — the provider-commit state machine's refusals. Codes
  // only, per this module's protocol; neither carries any identifier of the
  // claimant (the read-only step chrome is the full disclosure).
  "setup-provider-claim-pending":
    "Another AI-setup run is currently completing. Wait for it to finish, then try again.",
  "setup-provider-locked":
    "The AI provider is committed for this instance. Change it in Administration → LLM.",
  "operator-email-missing": "Could not determine operator email. Please sign in again.",
  "identity-exists":
    "Instance namespace is already configured. Use Administration → Instance to edit or rename.",
  "encryption-key-missing":
    "CINATRA_ENCRYPTION_KEY is not set. Configure it via /setup/key first.",
  "invalid-display-name": "Instance display name is required (1–120 characters).",
  "invalid-namespace":
    "That instance namespace isn't valid — check the namespace field for the exact requirement.",
  "trader-required":
    "Answer whether you act as a trader to reserve the namespace on the Cinatra Marketplace.",
  "marketplace-env-conflict":
    "Marketplace and pre-provisioned registry credentials are both configured (split-brain). Configure exactly one.",
  "marketplace-register-failed":
    "Could not reserve the namespace on the Cinatra Marketplace. Operator: check MARKETPLACE_INSTANCE_TOKEN and the marketplace endpoint, then see server logs.",
  "registry-token-malformed":
    "Pre-provisioned registry token (CINATRA_AGENT_REGISTRY_TOKEN) looks malformed. Operator: check the instance environment for stray whitespace.",
  "registry-url-missing":
    "Pre-provisioned registry token is set but CINATRA_AGENT_REGISTRY_URL is missing. Operator: set the registry URL in the instance environment.",
  "registry-scope-mismatch":
    "Pre-provisioned registry scope must match the namespace. Operator: set CINATRA_AGENT_REGISTRY_SCOPE to your instance's @namespace in the instance environment.",
  "namespace-taken": "That namespace is already taken.",
  "registry-unexpected-response":
    "Registry returned an unexpected response. Operator: see the Verdaccio preflight notes.",
  "registry-provision-failed":
    "Could not provision registry user. Operator: see server logs.",
  // cinatra#2500 — the 401 class, split out of the opaque
  // "registry-provision-failed" above. The registry already holds a user for
  // this namespace under a DIFFERENT password (typically a stale user that
  // survived `reset --purge-app-data`, which clears the app-side credentials
  // but not the registry's user store). Both remedies are named because either
  // one unblocks a first-run operator; the namespace itself is NOT echoed —
  // this module's protocol is static text only. Says "configured registry",
  // never "local": self-registration also runs against an explicit
  // CINATRA_AGENT_REGISTRY_URL, which may well be remote.
  "registry-user-credential-conflict":
    "That instance name is already registered on the configured registry under different credentials. Choose a different name, or clear that user from the registry (package storage is unaffected) and try again.",
} as const;

export type SetupErrorCode = keyof typeof SETUP_ERROR_MESSAGES;

/**
 * PARTIAL-SUCCESS codes, on their own `?notice=` param (cinatra#2094 F9).
 *
 * The `?error=` channel above is for outcomes where nothing usable was stored. A
 * partial success is neither that nor a clean success: the OpenAI key IS saved and
 * usable, but the connection-service copy did not complete, and the step's own
 * "OpenAI connection saved" alert — which reads off DB readiness, now genuinely
 * true — would otherwise be the only thing the operator sees. Same codes-only
 * protocol: a code maps to a STATIC message here, never to URL-derived text.
 */
/**
 * cinatra#2502 item E — the PROVIDER-AGNOSTIC degraded-save notice.
 *
 * Folding the key save into the single Continue means a successful-but-degraded
 * save (the key validated and stored; the connection-service copy did not
 * complete) is followed immediately by a redirect, so the warning toast the
 * retired Save button used to raise has nowhere to live. It rides this code on
 * the SUCCESS redirect instead — the same codes-only protocol, one static
 * message, and no assumption about which provider was being set up (the
 * OpenAI-specific code above belongs to the connector's own redirecting admin
 * path and names OpenAI in its copy).
 */
export const SETUP_CONNECTION_DEGRADED_NOTICE_CODE = "setup-connection-service-not-synced";

export const SETUP_NOTICE_MESSAGES = {
  [OPENAI_PARTIAL_SAVE_NOTICE_CODE]: OPENAI_PARTIAL_SAVE_NOTICE_MESSAGE,
  [SETUP_CONNECTION_DEGRADED_NOTICE_CODE]:
    "The key was validated and saved, and setup continued — but it was not copied to the " +
    "connection service. Finish the Secrets step (or fix the connection service), then save " +
    "the key again in Administration.",
} as const;

// One <SearchParamToast> config entry per code: the `error` param renders an
// error-variant toast, the `notice` param a warning-variant one, each with the
// STATIC message above. Passed to the island mounted in src/app/setup/layout.tsx.
export const SETUP_FLASH_TOASTS: SearchParamToastConfig[] = [
  ...Object.entries(SETUP_ERROR_MESSAGES).map(([code, message]) => ({
    param: "error",
    value: code,
    message,
    variant: "error" as const,
  })),
  ...Object.entries(SETUP_NOTICE_MESSAGES).map(([code, message]) => ({
    param: "notice",
    value: code,
    message,
    variant: "warning" as const,
  })),
];
