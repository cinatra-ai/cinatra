// Unit tests for the cinatra-side WP/Drupal assistant contract module.
//
// The canonical contract (schemas + golden fixtures + conformance tests) lives
// in the cinatra-ai/wordpress-assistant-connector repo under
// contracts/wp-drupal-assistant/. Core keeps only the token-exchange validator
// (its one caller is POST /api/agents/{slug}/token); the auth-init validator
// of the deleted legacy widget-stream relay is gone (cinatra#4520).
import { describe, expect, it } from "vitest";

import {
  CURRENT_CONTRACT_VERSION,
  SUPPORTED_CONTRACT_VERSIONS,
  isSupportedContractVersion,
  validateContractVersion,
} from "@/lib/wp-drupal-contract";

import authInitSchema from "../wp-drupal-auth-init.schema.json";

describe("wp-drupal contract — module surface", () => {
  it("the v1 schema copy the wp-drupal-uat workflow compares pins const v1", () => {
    expect(
      (authInitSchema as { properties: { contractVersion: { const: string } } })
        .properties.contractVersion.const,
    ).toBe("v1");
  });

  it("exports only what the token-exchange route and its version checks use", async () => {
    const mod = await import("@/lib/wp-drupal-contract");
    expect(Object.keys(mod).sort()).toEqual([
      "CURRENT_CONTRACT_VERSION",
      "SUPPORTED_CONTRACT_VERSIONS",
      "isSupportedContractVersion",
      "validateContractVersion",
      "validateTokenExchangeRequest",
    ]);
  });

  it("CURRENT_CONTRACT_VERSION is v2 and is a supported version", () => {
    expect(CURRENT_CONTRACT_VERSION).toBe("v2");
    expect(SUPPORTED_CONTRACT_VERSIONS).toContain(CURRENT_CONTRACT_VERSION);
    expect(SUPPORTED_CONTRACT_VERSIONS).toEqual(["v1", "v2"]);
  });
});

describe("wp-drupal contract — runtime validator", () => {
  it("isSupportedContractVersion accepts v1 + v2, rejects others", () => {
    expect(isSupportedContractVersion("v1")).toBe(true);
    expect(isSupportedContractVersion("v2")).toBe(true);
    expect(isSupportedContractVersion("v3")).toBe(false);
    expect(isSupportedContractVersion(1)).toBe(false);
    expect(isSupportedContractVersion(undefined)).toBe(false);
  });

  it("validateContractVersion: supported version is ok and not legacy", () => {
    const r = validateContractVersion("v1");
    expect(r.ok).toBe(true);
    expect(r.ok && r.legacy).toBe(false);
  });

  it("validateContractVersion: absent version is ok and legacy", () => {
    const r = validateContractVersion(undefined);
    expect(r.ok).toBe(true);
    expect(r.ok && r.legacy).toBe(true);
  });

  it("validateContractVersion: explicit null is treated as absent (legacy), per the documented contract", () => {
    // Pins the deliberate `undefined || null -> legacy` behaviour in
    // validateContractVersion so a tightening of it is a visible test change.
    const r = validateContractVersion(null);
    expect(r.ok).toBe(true);
    expect(r.ok && r.legacy).toBe(true);
  });

  it("validateContractVersion: v2 is ok and not legacy", () => {
    const r = validateContractVersion("v2");
    expect(r.ok).toBe(true);
    expect(r.ok && r.legacy).toBe(false);
  });

  it("validateContractVersion: unknown version is a structured admin-visible error", () => {
    const r = validateContractVersion("v9");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("unsupported_contract_version");
      expect(r.error.supportedVersions).toEqual([...SUPPORTED_CONTRACT_VERSIONS]);
      expect(r.error.received).toBe("v9");
      expect(r.error.message).toContain("v1");
    }
  });
});
