// Per-object-type retention policy registry.
//
// Declarative. Default `indefinite` for PoC. The restore-eligibility logic
// reads this when computing restore eligibility, and the retention gate
// (scripts/audit/retention-policy-gate.mjs) checks that the table and the
// default are well-formed. A type with no entry gets the default; the gate no
// longer asks for an entry per registered type.
//
// Enforcement (cron / batch cleanup) is explicitly out of scope; the
// registry exists so eligibility logic can flag a future operational
// milestone's retention boundary.

import type { RetentionPolicy } from "./types";

// Object type -> policy. Keys are type ids from cinatra.objects.type.
// When a type is not present in this map,
// the default is `indefinite`; a type an extension declares needs no entry
// here and is never named in this table (cinatra#4523). The retention gate
// checks that every entry is a valid policy and that the default stays valid;
// see scripts/audit/retention-policy-gate.mjs.
const RETENTION_POLICIES: Record<string, RetentionPolicy> = {
  // The pinned CMS preview capture (cinatra#2044 S6): the page as it stood when
  // a review gate was opened. Kept INDEFINITELY on purpose — re-opening an old
  // gate must still show its ORIGINAL picture, which is the whole immutability
  // guarantee the capture exists to provide.
  "@cinatra-ai/objects:cms-preview-capture": { kind: "indefinite" },
  // The immutable CMS content snapshot (cinatra#2043 S5 capture / cinatra#2044
  // S6 review). Same reasoning as the preview capture above and the same
  // immutability contract the type declares (snapshotPolicy "none", mutability
  // "record"): the review decision BINDS to these exact fields, so the snapshot
  // a reviewer acted on must remain readable for as long as the decision does.
  "@cinatra-ai/objects:cms-content-snapshot": { kind: "indefinite" },
};

const DEFAULT_POLICY: RetentionPolicy = { kind: "indefinite" };

export function getRetentionPolicy(objectType: string): RetentionPolicy {
  return RETENTION_POLICIES[objectType] ?? DEFAULT_POLICY;
}

export function listRetentionDeclarations(): ReadonlyArray<{
  objectType: string;
  policy: RetentionPolicy;
}> {
  return Object.entries(RETENTION_POLICIES).map(([objectType, policy]) => ({
    objectType,
    policy,
  }));
}

export function hasRetentionDeclaration(objectType: string): boolean {
  return Object.prototype.hasOwnProperty.call(RETENTION_POLICIES, objectType);
}

// The object types this table has an entry for (not every registered type: a
// type with no entry gets the default policy). Nothing in the product calls it;
// it is kept for the barrel export in ./index.
export function listRegisteredObjectTypes(): readonly string[] {
  return Object.keys(RETENTION_POLICIES);
}
