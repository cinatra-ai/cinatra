import "server-only";

import { Validator } from "@cfworker/json-schema";

import tokenExchangeRequestSchemaV2 from "./wp-drupal-token-exchange-request.v2.schema.json";

// ---------------------------------------------------------------------------
// Versioned plugin↔core contract for the WordPress plugin / Drupal module
// assistant. The canonical contract (JSON Schemas + golden fixtures) lives in
// the cinatra-ai/wordpress-assistant-connector repo under
// contracts/wp-drupal-assistant/v1/ (shared with the Drupal assistant
// connector); this module is the cinatra-side runtime validator that pins the
// wire contract so a plugin built against one version fails loud
// (admin-visible) rather than silently when the contract later changes.
//
// The only caller is the token-exchange route (POST /api/agents/{slug}/token).
// The auth-init validator of the legacy widget-stream relay was deleted with
// its last caller (the relay wire went in cinatra#1991; cinatra#4520). The
// co-located wp-drupal-auth-init.schema.json (v1) is no longer read by any
// code: it stays only because the wp-drupal-uat workflow still compares it
// with the canonical schema, and it goes with that workflow step.
// ---------------------------------------------------------------------------

export const CURRENT_CONTRACT_VERSION = "v2" as const;

// v2 (cinatra#220 / wp#4 Option A) adds the apiKey-free local-widget flow:
// the browser holds NO secret and streams with a short-lived `cit_` token
// obtained from the same-origin token broker. v1 callers (legacy long-lived
// flow) remain ACCEPTED — adding a version never breaks the prior one.
export const SUPPORTED_CONTRACT_VERSIONS = ["v1", "v2"] as const;

export type ContractVersion = (typeof SUPPORTED_CONTRACT_VERSIONS)[number];

export type ContractErrorCode =
  | "unsupported_contract_version"
  | "invalid_request_shape";

/**
 * Structured, admin-visible contract error. Serialised as the JSON body of a
 * 400 response (never a 500) so the CMS admin sees an actionable message in the
 * widget panel rather than an opaque server error.
 */
export type ContractError = {
  code: ContractErrorCode;
  message: string;
  supportedVersions: string[];
  received?: unknown;
};

export type ContractCheckResult =
  | { ok: true; legacy: boolean }
  | { ok: false; error: ContractError };

export function isSupportedContractVersion(
  value: unknown,
): value is ContractVersion {
  return (
    typeof value === "string" &&
    (SUPPORTED_CONTRACT_VERSIONS as readonly string[]).includes(value)
  );
}

/**
 * Validate the `contractVersion` field of an incoming plugin/module request.
 *
 * - present + supported  → ok (legacy: false)
 * - present + unsupported → structured error (admin-visible)
 * - absent               → ok (legacy: true) — pre-contract callers are not
 *                          hard-broken at v0.1.0; callers may log a warning.
 *
 * Only an explicitly-present, unrecognised version is rejected — matching the
 * milestone requirement to "reject unknown contractVersion values".
 */
export function validateContractVersion(received: unknown): ContractCheckResult {
  if (received === undefined || received === null) {
    return { ok: true, legacy: true };
  }
  if (isSupportedContractVersion(received)) {
    return { ok: true, legacy: false };
  }
  return {
    ok: false,
    error: {
      code: "unsupported_contract_version",
      message:
        `This Cinatra instance does not support assistant contract version ` +
        `${JSON.stringify(received)}. Supported: ` +
        `${SUPPORTED_CONTRACT_VERSIONS.join(", ")}. Update the Cinatra plugin/` +
        `module on your CMS, or update this Cinatra instance.`,
      supportedVersions: [...SUPPORTED_CONTRACT_VERSIONS],
      received,
    },
  };
}

const tokenExchangeRequestValidator = new Validator(
  tokenExchangeRequestSchemaV2 as unknown as Record<string, unknown>,
  "2020-12",
);

/**
 * Validate a token-exchange request body (POST /api/agents/{slug}/token).
 *
 * Version is checked first (so the admin-visible message is precise), then the
 * body is validated against the v2 token-exchange-request schema. Unlike
 * auth-init, the token-exchange endpoint is a v2-only surface: there is no
 * legacy unversioned token-exchange caller, so a missing/unknown version is an
 * error (the endpoint maps a malformed body to a structured 400, never a 500).
 */
export function validateTokenExchangeRequest(body: unknown): ContractCheckResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return {
      ok: false,
      error: {
        code: "invalid_request_shape",
        message: "Token-exchange request body must be a JSON object.",
        supportedVersions: [...SUPPORTED_CONTRACT_VERSIONS],
        received: body,
      },
    };
  }

  const received = (body as { contractVersion?: unknown }).contractVersion;
  const versionCheck = validateContractVersion(received);
  if (!versionCheck.ok) {
    return versionCheck;
  }

  const result = tokenExchangeRequestValidator.validate(body);
  if (!result.valid) {
    const detail = result.errors
      .map((e) => `${e.instanceLocation || "/"}: ${e.error}`)
      .slice(0, 5)
      .join("; ");
    return {
      ok: false,
      error: {
        code: "invalid_request_shape",
        message: `Token-exchange request does not conform to the v2 contract: ${detail}`,
        supportedVersions: [...SUPPORTED_CONTRACT_VERSIONS],
        received,
      },
    };
  }

  return versionCheck;
}
