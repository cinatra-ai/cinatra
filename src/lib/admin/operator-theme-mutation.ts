import "server-only";

import { randomUUID } from "node:crypto";
import type { ActorContext } from "@/lib/authz/actor-context";
import { logAuditEventStrict } from "@/lib/authz/audit";
import { checkBrandingAsset, isBrandingAssetField, isBrandingThemeId } from "@/lib/theme/branding-asset";
import { writeBrandingAsset } from "@/lib/theme/branding-asset-store";
import { clearOperatorTheme, writeOperatorTheme } from "@/lib/theme/operator-theme-store";
import type { OperatorThemeSet } from "@/lib/theme/operator-theme";
import { validateOperatorTheme, type Refusal } from "@/lib/theme/validate-overrides";

// ---------------------------------------------------------------------------
// The one chokepoint for writing the operator theme (cinatra#4730).
//
// Mirrors src/lib/admin/default-llm-provider-mutation.ts: platform-admin
// authority on the resolved actor, a STRICT audit event before the write (no
// audit, no write), and the validator as the only road to the store. The
// route handler and any later server action share it.
// ---------------------------------------------------------------------------

export class OperatorThemeAuthzError extends Error {
  constructor() {
    super("Platform administrator required to change the instance appearance.");
    this.name = "OperatorThemeAuthzError";
  }
}

export class OperatorThemeAuditError extends Error {
  constructor() {
    super("Audit write failed; instance appearance not updated.");
    this.name = "OperatorThemeAuditError";
  }
}

/** The validator refused the whole write; `refusals` names every failing token and pair. */
export class OperatorThemeRefusedError extends Error {
  readonly refusals: Refusal[];
  constructor(refusals: Refusal[]) {
    super(`The appearance was refused: ${refusals.length} ${refusals.length === 1 ? "issue" : "issues"}.`);
    this.name = "OperatorThemeRefusedError";
    this.refusals = refusals;
  }
}

export const OPERATOR_THEME_AUDIT_OPERATION = "settings.appearance.update";
export const OPERATOR_THEME_AUDIT_RESOURCE = "instance_appearance";

function assertPlatformAdmin(actor: ActorContext | undefined): ActorContext {
  if (!actor || actor.platformRole !== "platform_admin") {
    throw new OperatorThemeAuthzError();
  }
  return actor;
}

async function audit(actor: ActorContext, requestId: string | undefined, metadata: Record<string, unknown>): Promise<void> {
  try {
    await logAuditEventStrict({
      actorPrincipalId: actor.principalId,
      actorPrincipalType: "human",
      authSource: "route",
      organizationId: actor.organizationId,
      resourceType: "administration",
      resourceId: OPERATOR_THEME_AUDIT_RESOURCE,
      operation: OPERATOR_THEME_AUDIT_OPERATION,
      decision: "allowed",
      policyVersion: actor.policyVersion,
      requestId: requestId ?? randomUUID(),
      metadata,
    });
  } catch {
    throw new OperatorThemeAuditError();
  }
}

/**
 * Validate, authorize, audit, then store one candidate set. Returns the stored
 * set. Throws `OperatorThemeRefusedError` with every refusal when the validator
 * says no (before any audit or write), `OperatorThemeAuthzError` for a
 * non-platform actor, `OperatorThemeAuditError` when the audit insert fails.
 */
export async function updateOperatorTheme(args: {
  actor: ActorContext | undefined;
  candidate: unknown;
  expert?: boolean;
  requestId?: string;
}): Promise<OperatorThemeSet> {
  const actor = assertPlatformAdmin(args.actor);
  const result = validateOperatorTheme(args.candidate, { expert: args.expert === true });
  if (!result.ok) {
    throw new OperatorThemeRefusedError(result.refusals);
  }
  const set = result.value;
  await audit(actor, args.requestId, {
    pack: set.pack,
    tokens: {
      shared: Object.keys(set.overrides.shared),
      light: Object.keys(set.overrides.light),
      dark: Object.keys(set.overrides.dark),
    },
    branding: Object.keys(set.branding),
    expert: args.expert === true,
  });
  writeOperatorTheme(set);
  return set;
}

/** Authorize, audit, then remove the record. */
export async function resetOperatorTheme(args: {
  actor: ActorContext | undefined;
  requestId?: string;
}): Promise<void> {
  const actor = assertPlatformAdmin(args.actor);
  await audit(actor, args.requestId, { reset: true });
  clearOperatorTheme();
}

/** The upload was refused (wrong type, too large, unsafe SVG, unknown field or theme). */
export class BrandingAssetRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrandingAssetRefusedError";
  }
}

export const BRANDING_ASSET_AUDIT_OPERATION = "settings.appearance.asset.upload";

/**
 * Authorize, check, audit, then store one uploaded branding asset (cinatra#6666).
 * Returns the instance path the field is set to. The record itself is not
 * changed here: the screen writes the path into the draft, and the save road
 * stores it through `updateOperatorTheme` and its validator, like a typed URL.
 */
export async function uploadBrandingAsset(args: {
  actor: ActorContext | undefined;
  theme: unknown;
  field: unknown;
  bytes: Uint8Array;
  requestId?: string;
}): Promise<{ url: string }> {
  const actor = assertPlatformAdmin(args.actor);
  if (!isBrandingThemeId(args.theme)) throw new BrandingAssetRefusedError("Unknown theme.");
  if (!isBrandingAssetField(args.field)) throw new BrandingAssetRefusedError("Unknown branding field.");
  const check = checkBrandingAsset(args.field, args.bytes);
  if (!check.ok) throw new BrandingAssetRefusedError(check.message);
  try {
    await logAuditEventStrict({
      actorPrincipalId: actor.principalId,
      actorPrincipalType: "human",
      authSource: "route",
      organizationId: actor.organizationId,
      resourceType: "administration",
      resourceId: OPERATOR_THEME_AUDIT_RESOURCE,
      operation: BRANDING_ASSET_AUDIT_OPERATION,
      decision: "allowed",
      policyVersion: actor.policyVersion,
      requestId: args.requestId ?? randomUUID(),
      metadata: { theme: args.theme, field: args.field, type: check.type, bytes: args.bytes.length },
    });
  } catch {
    throw new OperatorThemeAuditError();
  }
  const { url } = await writeBrandingAsset({ theme: args.theme, field: args.field, type: check.type, bytes: args.bytes });
  return { url };
}
