/**
 * ENABLER 0.15 — THE SUGGESTION PROJECTOR, DECLARED BY THE KIND
 * (`PLAN: Agents Lifecycle (C)` §4.1, cinatra#3028 / epic #3023 — the projector
 * half of cinatra#2950).
 *
 * An artifact type may declare a projector, and the host resolves it by the
 * type. The automatic check of a waived review reads the registry
 * (`packages/agents/src/review-waiver-store.ts`); no review gate is given a
 * suggestion (cinatra#7512). The second half pins what the reader of a stored
 * multi-target payload accepts and refuses.
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  GATE_SUGGESTION_SNAPSHOT_SCHEMA_VERSION,
  GATE_SUGGESTION_SNAPSHOT_SCHEMA_VERSION_MULTI_TARGET,
  buildGateSuggestions,
  gateSuggestionSnapshotHash,
  snapshotSuggestions,
  verifyGateSuggestionSnapshotPayload,
  type GateSuggestionSnapshotPayloadV2,
} from "@/lib/lifecycle/lifecycle-suggestion-producer";
import * as producer from "@/lib/lifecycle/lifecycle-suggestion-producer";
import {
  __clearSuggestionProjectorsForTest,
  listRegisteredSuggestionProjectorKinds,
  registerSuggestionProjector,
  resolveSuggestionProjectorForKind,
} from "@/lib/lifecycle/suggestion-projector-registry";

const DRAFT_KIND = "@example/field-note-artifact:post";
const IMAGE_KIND = "@example/cover-picture-artifact:image";

/** A stored multi-target payload, one entry per (artifact, lead). Each lead needs
 *  canonicalizing, so R1 fires on it. */
function stored(...entries: [artifactId: string, lead: string][]): GateSuggestionSnapshotPayloadV2 {
  const targets = entries.map(([artifactId, lead]) => {
    const target = { artifactId, representationRevisionId: `rev-${artifactId}` };
    const { suggestions, provenance } = buildGateSuggestions({
      target,
      projection: { includedFields: { lead }, excludedFields: ["artifact.content"] },
      authzDecision: "authorized",
    });
    return { target, kind: DRAFT_KIND, projectorId: "p", provenance, suggestions };
  });
  const unhashed = {
    schemaVersion: GATE_SUGGESTION_SNAPSHOT_SCHEMA_VERSION_MULTI_TARGET,
    laneId: targets[0]!.provenance.laneId,
    targets,
    truncated: false,
  };
  return { ...unhashed, snapshotHash: gateSuggestionSnapshotHash(unhashed) };
}

afterEach(() => __clearSuggestionProjectorsForTest());

describe("0.15 — the host resolves the projector BY KIND", () => {
  it("resolves the projector an extension declared for its type", () => {
    registerSuggestionProjector({
      typeId: DRAFT_KIND,
      projectorId: "@example/field-note-artifact#draft",
      create: () => () => ({
        projection: { includedFields: { title: "x " }, excludedFields: [] },
        authzDecision: "authorized",
      }),
    });
    expect(resolveSuggestionProjectorForKind(DRAFT_KIND)?.projectorId).toBe(
      "@example/field-note-artifact#draft",
    );
    expect(listRegisteredSuggestionProjectorKinds()).toEqual([DRAFT_KIND]);
  });

  it("a kind that declares none resolves to null — an answer, not a failure", () => {
    expect(resolveSuggestionProjectorForKind(IMAGE_KIND)).toBeNull();
  });

  it("a second declaration for one kind REPLACES the first — one live projector per kind", () => {
    const make = (id: string) => ({
      typeId: DRAFT_KIND,
      projectorId: id,
      create: () => () => ({
        projection: { includedFields: {}, excludedFields: [] },
        authzDecision: "authorized" as const,
      }),
    });
    registerSuggestionProjector(make("a"));
    registerSuggestionProjector(make("b"));
    expect(resolveSuggestionProjectorForKind(DRAFT_KIND)?.projectorId).toBe("b");
    expect(listRegisteredSuggestionProjectorKinds()).toEqual([DRAFT_KIND]);
  });
});

describe("0.15 — both payload shapes are read through one accessor", () => {
  it("the single-target payload still verifies, unchanged", () => {
    const built = buildGateSuggestions({
      target: { artifactId: "art-a", representationRevisionId: "rev-a" },
      projection: { includedFields: { lead: "  x  " }, excludedFields: [] },
      authzDecision: "authorized",
    });
    expect(built.payload.schemaVersion).toBe(GATE_SUGGESTION_SNAPSHOT_SCHEMA_VERSION);
    expect(verifyGateSuggestionSnapshotPayload(built.payload)).toEqual(built.payload);
    expect(snapshotSuggestions(built.payload)).toEqual(built.suggestions);
  });

  it("the rules build the single-target payload only", () => {
    expect(Object.keys(producer).filter((name) => name.startsWith("build"))).toEqual(["buildGateSuggestions"]);
  });

  it("flattens a multi-target payload in the payload's own order", () => {
    const payload = stored(["art-a", " a "], ["art-b", " b "]);
    expect(verifyGateSuggestionSnapshotPayload(payload)).toEqual(payload);
    expect(snapshotSuggestions(payload)).toEqual([
      ...payload.targets[0]!.suggestions,
      ...payload.targets[1]!.suggestions,
    ]);
  });
});

describe("0.15 — the reader refuses an inconsistent multi-target payload", () => {
  function rehash(payload: Record<string, unknown>): Record<string, unknown> {
    const { snapshotHash, ...rest } = payload;
    void snapshotHash;
    return { ...rest, snapshotHash: gateSuggestionSnapshotHash(rest as never) };
  }

  it("refuses an unknown schema version rather than guessing", () => {
    const payload = stored(["art-a", "  a lead  "]);
    expect(
      verifyGateSuggestionSnapshotPayload(rehash({ ...payload, schemaVersion: 3 })),
    ).toBeNull();
  });

  it("refuses a payload with NO targets", () => {
    const payload = stored(["art-a", "  a lead  "]);
    expect(verifyGateSuggestionSnapshotPayload(rehash({ ...payload, targets: [] }))).toBeNull();
  });

  it("refuses two entries for one pinned target", () => {
    const payload = stored(["art-a", "  a lead  "]);
    const [entry] = payload.targets;
    // The second entry has ids of its own, so only the repeated target is wrong.
    const doubled = rehash({
      ...payload,
      targets: [entry, { ...entry, suggestions: entry!.suggestions.map((x) => ({ ...x, id: `${x.id}-second` })) }],
    });
    expect(verifyGateSuggestionSnapshotPayload(doubled)).toBeNull();
  });

  it("refuses a null projector that nonetheless carries suggestions", () => {
    const payload = stored(["art-a", "  a lead  "]);
    const lying = rehash({
      ...payload,
      targets: [{ ...payload.targets[0], projectorId: null }],
    });
    expect(verifyGateSuggestionSnapshotPayload(lying)).toBeNull();
  });

  it("refuses a target whose provenance names another revision", () => {
    const payload = stored(["art-a", "  a lead  "]);
    const skewed = rehash({
      ...payload,
      targets: [
        {
          ...payload.targets[0],
          provenance: { ...payload.targets[0]!.provenance, targetRevisionId: "rev-other" },
        },
      ],
    });
    expect(verifyGateSuggestionSnapshotPayload(skewed)).toBeNull();
  });

  it("refuses a moved payload — the hash still binds the bytes", () => {
    const payload = stored(["art-a", "  a lead  "]);
    const tampered = {
      ...payload,
      targets: [
        {
          ...payload.targets[0],
          suggestions: [
            { ...payload.targets[0]!.suggestions[0], value: "smuggled" },
          ],
        },
      ],
    };
    expect(verifyGateSuggestionSnapshotPayload(tampered)).toBeNull();
  });
});
