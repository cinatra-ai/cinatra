import type { CORE_RECORD_KINDS } from "@cinatra-ai/objects/claims";
import { GENERATED_CORE_RECORD_TYPES } from "@/lib/generated/agent-bindings";

export type CoreRecordKind = (typeof CORE_RECORD_KINDS)[number];

/** The artifact type whose rows stand for this kind of core record
 *  (cinatra#8061), as the type's own manifest declares it. Undefined when no
 *  package of this build declares it. Read from the generated bindings: a
 *  package installed at runtime does not count here. */
export function artifactTypeOfCoreRecord(kind: CoreRecordKind): string | undefined {
  return GENERATED_CORE_RECORD_TYPES[kind];
}

/** The kind of core record the rows of this artifact type stand for, or null for
 *  a type that declares none (cinatra#8061). The same bindings, read by type. */
export function coreRecordKindOfType(objectType: string | null | undefined): string | null {
  const declared = Object.entries(GENERATED_CORE_RECORD_TYPES).find(([, type]) => type === objectType);
  return declared ? declared[0] : null;
}
