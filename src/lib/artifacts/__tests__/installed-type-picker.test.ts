import { afterEach, describe, expect, it } from "vitest";

import { matcherManifestRegistry, objectTypeRegistry } from "@cinatra-ai/objects/registry";

import {
  selectMeaningTypesAcceptingMime,
  selectMatcherChannelMeaningTypesAcceptingMime,
  unionMeaningTypesAcceptingMime,
  type RegisteredArtifactMeaningType,
  type MatcherChannelMeaningType,
  type InstalledMeaningType,
  type ClaimBackedMeaningType,
} from "../installed-type-picker";
// The cinatra#3319 exports are reached through the namespace, so this file still
// collects where they are absent and each new case fails on its own.
import * as picker from "../installed-type-picker";

// epic #1883 slice A4, spec design@16efd8d2 §VI.1 — the installed-type picker
// admits only installed, file-accepting types whose `accepts` include the
// DETECTED MIME (a user MEANING assertion, never a re-type).

const types: RegisteredArtifactMeaningType[] = [
  { objectTypeId: "@acme/legal:contract", definer: "@acme/legal", acceptMimes: ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"] },
  { objectTypeId: "@acme/sales:pricing-sheet", definer: "@acme/sales", acceptMimes: ["application/pdf"] },
  { objectTypeId: "@example/paged-file-artifact:pdf", definer: "@example/paged-file-artifact", acceptMimes: ["application/pdf"] },
  { objectTypeId: "@example/picture-artifact:image", definer: "@example/picture-artifact", acceptMimes: ["image/*"] },
  { objectTypeId: "@x/floor:object", definer: "@x/floor", acceptMimes: ["*/*"] },
  { objectTypeId: "@y/no-definer:thing", definer: null, acceptMimes: ["application/pdf"] },
  { objectTypeId: "@z/empty:thing", definer: "@z/empty", acceptMimes: [] },
];

describe("selectMeaningTypesAcceptingMime", () => {
  it("returns every installed file-accepting type whose accepts admit the MIME", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf");
    const ids = got.map((t) => t.objectTypeId);
    // contract + pricing-sheet + the pdf base all accept application/pdf.
    expect(ids).toContain("@acme/legal:contract");
    expect(ids).toContain("@acme/sales:pricing-sheet");
    expect(ids).toContain("@example/paged-file-artifact:pdf");
  });

  it("humanizes the display name (local part) and the defining-extension label", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf");
    const contract = got.find((t) => t.objectTypeId === "@acme/legal:contract");
    expect(contract).toEqual({
      objectTypeId: "@acme/legal:contract",
      extension: "@acme/legal",
      displayName: "Contract",
      extensionLabel: "Legal",
    });
  });

  it("EXCLUDES the universal catch-all floor (`*/*`) — it is not a meaning", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf");
    expect(got.map((t) => t.objectTypeId)).not.toContain("@x/floor:object");
  });

  it("EXCLUDES a type with no defining package (a meaning is keyed on the extension)", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf");
    expect(got.map((t) => t.objectTypeId)).not.toContain("@y/no-definer:thing");
  });

  it("EXCLUDES a caller-supplied excludeTypeId (the artifact's own base type)", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf", {
      excludeTypeId: "@example/paged-file-artifact:pdf",
    });
    expect(got.map((t) => t.objectTypeId)).not.toContain("@example/paged-file-artifact:pdf");
    // the meaning packs still surface
    expect(got.map((t) => t.objectTypeId)).toContain("@acme/legal:contract");
  });

  it("is wildcard-aware on a `type/*` accept (image/* admits image/png)", () => {
    const got = selectMeaningTypesAcceptingMime(types, "image/png");
    expect(got.map((t) => t.objectTypeId)).toEqual(["@example/picture-artifact:image"]);
  });

  it("normalizes MIME parameters before matching (application/pdf; charset=..)", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf; charset=binary");
    expect(got.map((t) => t.objectTypeId)).toContain("@acme/legal:contract");
  });

  it("returns nothing for an empty / whitespace MIME", () => {
    expect(selectMeaningTypesAcceptingMime(types, "")).toEqual([]);
    expect(selectMeaningTypesAcceptingMime(types, "   ")).toEqual([]);
  });

  it("returns nothing when no installed type accepts the MIME", () => {
    // application/acad matches no accept entry (image/* only covers image/*).
    expect(selectMeaningTypesAcceptingMime(types, "application/acad")).toEqual([]);
  });

  it("is alphabetical by display name, then type id, for a stable surface", () => {
    const got = selectMeaningTypesAcceptingMime(types, "application/pdf");
    const names = got.map((t) => t.displayName);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });
});

// ---------------------------------------------------------------------------
// A4-seam (cinatra#1892, over A3 cinatra#1891): the matcher-manifest channel is
// a SECOND candidate source — package-keyed meaning surfaces the picker unions
// in so a post-#1785 meaning pack (which mints no own-namespace object type) is
// selectable. `brand-voice` declares fileMimeTypes [markdown, plain, pdf].
// ---------------------------------------------------------------------------

const channel: MatcherChannelMeaningType[] = [
  {
    packageName: "@cinatra-ai/brand-voice",
    fileMimeTypes: ["text/markdown", "text/plain", "application/pdf"],
  },
  { packageName: "@acme/gtm", fileMimeTypes: ["text/plain"] },
  { packageName: "@x/catch-all", fileMimeTypes: ["*/*"] },
  { packageName: "@y/empty", fileMimeTypes: [] },
  // A pack ALSO present in the object-type channel (hybrid) — same extension.
  { packageName: "@acme/legal", fileMimeTypes: ["application/pdf"] },
];

describe("selectMatcherChannelMeaningTypesAcceptingMime", () => {
  it("selects channel packs whose fileMimeTypes admit the MIME, keyed by PACKAGE NAME with a null objectTypeId", () => {
    const got = selectMatcherChannelMeaningTypesAcceptingMime(channel, "application/pdf");
    const bv = got.find((t) => t.extension === "@cinatra-ai/brand-voice");
    expect(bv).toEqual({
      objectTypeId: null,
      extension: "@cinatra-ai/brand-voice",
      displayName: "Brand Voice",
      extensionLabel: "Brand Voice",
    });
  });

  it("EXCLUDES an any/any catch-all channel pack — it is not a specific meaning", () => {
    const got = selectMatcherChannelMeaningTypesAcceptingMime(channel, "application/pdf");
    expect(got.map((t) => t.extension)).not.toContain("@x/catch-all");
  });

  it("EXCLUDES a channel pack with no fileMimeTypes, and one whose MIME does not match", () => {
    const got = selectMatcherChannelMeaningTypesAcceptingMime(channel, "application/pdf");
    expect(got.map((t) => t.extension)).not.toContain("@y/empty");
    // @acme/gtm only classifies text/plain
    expect(got.map((t) => t.extension)).not.toContain("@acme/gtm");
  });

  it("EXCLUDES a caller-supplied excludeExtension (the artifact's own base-type definer)", () => {
    const got = selectMatcherChannelMeaningTypesAcceptingMime(channel, "application/pdf", {
      excludeExtension: "@cinatra-ai/brand-voice",
    });
    expect(got.map((t) => t.extension)).not.toContain("@cinatra-ai/brand-voice");
  });

  it("returns nothing for an empty MIME", () => {
    expect(selectMatcherChannelMeaningTypesAcceptingMime(channel, "")).toEqual([]);
  });
});

describe("unionMeaningTypesAcceptingMime", () => {
  const objectTypeCandidates: InstalledMeaningType[] = [
    {
      objectTypeId: "@acme/legal:contract",
      extension: "@acme/legal",
      displayName: "Contract",
      extensionLabel: "Legal",
    },
  ];
  const matcherCandidates = selectMatcherChannelMeaningTypesAcceptingMime(
    channel,
    "application/pdf",
  );

  it("PRESENTS a matcher-only pack (brand-voice) that has no object type", () => {
    const got = unionMeaningTypesAcceptingMime(objectTypeCandidates, matcherCandidates);
    expect(got.map((t) => t.extension)).toContain("@cinatra-ai/brand-voice");
  });

  it("DEDUPES by extension, preferring the concrete object-type candidate for a hybrid pack", () => {
    const got = unionMeaningTypesAcceptingMime(objectTypeCandidates, matcherCandidates);
    const legal = got.filter((t) => t.extension === "@acme/legal");
    expect(legal).toHaveLength(1);
    // the object-type candidate (concrete id + specific label) wins the dedup.
    expect(legal[0]).toMatchObject({
      objectTypeId: "@acme/legal:contract",
      displayName: "Contract",
    });
  });

  it("is alphabetical by display name for a stable surface across both channels", () => {
    const got = unionMeaningTypesAcceptingMime(objectTypeCandidates, matcherCandidates);
    const names = got.map((t) => t.displayName);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("excludeExtension drops EVERY candidate for the base's defining extension across BOTH channels (a MIME-compatible sibling type too)", () => {
    // The base is @acme/legal:contract (definer @acme/legal). @acme/legal also
    // defines a SIBLING type :nda accepting the MIME — asserting it would assert
    // the SAME extension as the base's namespace owner (a no-op).
    const withSibling: InstalledMeaningType[] = [
      ...objectTypeCandidates,
      {
        objectTypeId: "@acme/legal:nda",
        extension: "@acme/legal",
        displayName: "Nda",
        extensionLabel: "Legal",
      },
    ];
    const got = unionMeaningTypesAcceptingMime(withSibling, matcherCandidates, {
      excludeExtension: "@acme/legal",
    });
    expect(got.map((t) => t.extension)).not.toContain("@acme/legal");
    // an unrelated matcher pack still surfaces
    expect(got.map((t) => t.extension)).toContain("@cinatra-ai/brand-voice");
  });
});

// ---------------------------------------------------------------------------
// cinatra#3319: the CLAIM-BACKED channel — a host-registered type the org's
// claim arbitration admits for a pack that mints no own type and declares no
// matchers (the LinkedIn post draft), keyed by the CLAIMING extension.
// ---------------------------------------------------------------------------

const POST_DRAFT = "@cinatra-ai/linkedin:post-draft";
const LINKEDIN = "@cinatra-ai/linkedin-artifacts";
/** The winning claim's identity each entry carries (cinatra#3319). */
const WINNER = { extensionVersion: "1.0.0", installId: "inst-linkedin-1", scope: "org:org-1" };
const claimBacked: ClaimBackedMeaningType[] = [
  {
    objectTypeId: POST_DRAFT,
    extension: LINKEDIN,
    acceptMimes: ["text/markdown", "text/plain"],
    ...WINNER,
  },
];

describe("selectClaimBackedMeaningTypesAcceptingMime (cinatra#3319)", () => {
  it("3319 T1 offers the post draft for a markdown upload, named by its type and its pack's declared label", () => {
    expect(picker.selectClaimBackedMeaningTypesAcceptingMime(claimBacked, "text/markdown")).toEqual([
      {
        objectTypeId: POST_DRAFT,
        extension: LINKEDIN,
        displayName: "Post draft",
        extensionLabel: "LinkedIn post",
      },
    ]);
  });

  it("3319 T1 drops the artifact's own base type (excludeTypeId) and a universal `*/*` entry", () => {
    expect(
      picker.selectClaimBackedMeaningTypesAcceptingMime(claimBacked, "text/markdown", {
        excludeTypeId: POST_DRAFT,
      }),
    ).toEqual([]);
    const catchAll: ClaimBackedMeaningType[] = [
      { objectTypeId: "@x/floor:object", extension: "@x/floor-artifacts", acceptMimes: ["*/*"], ...WINNER },
    ];
    expect(picker.selectClaimBackedMeaningTypesAcceptingMime(catchAll, "text/markdown")).toEqual([]);
  });
});

describe("unionMeaningTypesAcceptingMime — claim-backed candidates (cinatra#3319)", () => {
  const matcherX: InstalledMeaningType = {
    objectTypeId: null,
    extension: "@acme/gtm",
    displayName: "Gtm",
    extensionLabel: "Gtm",
  };
  const claimX: InstalledMeaningType = {
    objectTypeId: "@acme/gtm:note",
    extension: "@acme/gtm",
    displayName: "Note",
    extensionLabel: "Gtm",
  };
  const claimY: InstalledMeaningType = {
    objectTypeId: POST_DRAFT,
    extension: LINKEDIN,
    displayName: "Post draft",
    extensionLabel: "LinkedIn post",
  };

  it("3319 T2 adds claim-backed candidates LAST: X keeps its matcher candidate, Y is added", () => {
    const got = unionMeaningTypesAcceptingMime([], [matcherX], {
      claimBackedCandidates: [claimX, claimY],
    });
    expect(got).toEqual([matcherX, claimY]);
  });

  it("3319 T2 excludeExtension drops a claim-backed candidate too", () => {
    const got = unionMeaningTypesAcceptingMime([], [matcherX], {
      excludeExtension: "@acme/gtm",
      claimBackedCandidates: [claimX, claimY],
    });
    expect(got).toEqual([claimY]);
  });
});

describe("listInstalledMeaningTypesAcceptingMime — a matcher entry under a claim-backed pack's name (cinatra#3319)", () => {
  afterEach(() => matcherManifestRegistry._clearForTests());

  it("3319 T16: the claim-backed candidate stands and the matcher entry under the same package name is no candidate", () => {
    // Another version of the pack, installed elsewhere, registered matchers in
    // the process-global registry, which is keyed by package only.
    matcherManifestRegistry.register({
      packageName: LINKEDIN,
      matcherSkillIds: [`${LINKEDIN}:match`],
      matcherConfidenceThreshold: 0.5,
      fileMimeTypes: ["text/markdown"],
    });
    const got = picker.listInstalledMeaningTypesAcceptingMime("text/markdown", { claimBacked });
    expect(got.filter((t) => t.extension === LINKEDIN)).toEqual([
      {
        objectTypeId: POST_DRAFT,
        extension: LINKEDIN,
        displayName: "Post draft",
        extensionLabel: "LinkedIn post",
      },
    ]);
    // Without a claim-backed entry the matcher entry is a candidate, as before.
    const plain = picker.listInstalledMeaningTypesAcceptingMime("text/markdown");
    expect(plain.filter((t) => t.extension === LINKEDIN).map((t) => t.objectTypeId)).toEqual([null]);
  });

  it("3319 T25 (picker): a claim-backed pack that registers a type without isArtifact has no object-type candidate, so its one candidate is the claim-backed entry", () => {
    // The pack's own registration carries no `isArtifact`, so the object-type
    // channel (which lists only artifact types) holds no candidate of it.
    objectTypeRegistry.register(
      { type: "@cinatra-ai/linkedin-artifacts:settings", category: "data" } as never,
      LINKEDIN,
    );
    try {
      expect(objectTypeRegistry.getTypesForPackage(LINKEDIN)).toEqual([
        "@cinatra-ai/linkedin-artifacts:settings",
      ]);
      const got = picker.listInstalledMeaningTypesAcceptingMime("text/markdown", { claimBacked });
      expect(got.filter((t) => t.extension === LINKEDIN)).toEqual([
        {
          objectTypeId: POST_DRAFT,
          extension: LINKEDIN,
          displayName: "Post draft",
          extensionLabel: "LinkedIn post",
        },
      ]);
    } finally {
      objectTypeRegistry.removeByPackage(LINKEDIN);
    }
  });
});

// cinatra#3319 T40: the claim-backed channel's remaining branches.
describe("claim-backed candidates — the remaining selection branches (cinatra#3319 T40)", () => {
  afterEach(() => {
    matcherManifestRegistry._clearForTests();
    objectTypeRegistry.removeByPackage(LINKEDIN);
  });

  it("3319 T40 (a) a blank MIME, an empty or malformed accepts and a MIME the accepts do not admit offer nothing", () => {
    expect(picker.selectClaimBackedMeaningTypesAcceptingMime(claimBacked, "  ")).toEqual([]);
    expect(picker.selectClaimBackedMeaningTypesAcceptingMime(claimBacked, "image/png")).toEqual([]);
    for (const acceptMimes of [[], "text/markdown", null]) {
      const entries = [{ ...claimBacked[0], acceptMimes } as unknown as ClaimBackedMeaningType];
      expect(picker.selectClaimBackedMeaningTypesAcceptingMime(entries, "text/markdown")).toEqual([]);
    }
  });

  it("3319 T40 (b) claim-backed candidates are ordered by display name, then extension", () => {
    const entries: ClaimBackedMeaningType[] = [
      { objectTypeId: "@acme/zeta:zulu-note", extension: "@acme/zeta-artifacts", acceptMimes: ["text/markdown"], ...WINNER },
      { objectTypeId: "@acme/alpha:alpha-note", extension: "@acme/alpha-artifacts", acceptMimes: ["text/markdown"], ...WINNER },
    ];
    expect(
      picker.selectClaimBackedMeaningTypesAcceptingMime(entries, "text/markdown").map((t) => t.extension),
    ).toEqual(["@acme/alpha-artifacts", "@acme/zeta-artifacts"]);
  });

  it("3319 T40 (c) a pack with a registered artifact type and a claim-backed entry is listed once, as its object-type candidate", () => {
    objectTypeRegistry.register(
      {
        type: "@cinatra-ai/linkedin-artifacts:brief",
        category: "data",
        isArtifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
      } as never,
      LINKEDIN,
    );
    const got = picker.listInstalledMeaningTypesAcceptingMime("text/markdown", { claimBacked });
    expect(got.filter((t) => t.extension === LINKEDIN).map((t) => t.objectTypeId)).toEqual([
      "@cinatra-ai/linkedin-artifacts:brief",
    ]);
  });

  it("3319 T40 (d) a row typed with the claim-backed type drops every candidate of its claimant, the claimant's own registered type too", () => {
    objectTypeRegistry.register(
      {
        type: "@cinatra-ai/linkedin-artifacts:brief",
        category: "data",
        isArtifact: { accepts: { file: { mimeTypes: ["text/markdown"] } } },
      } as never,
      LINKEDIN,
    );
    const typed = picker.listInstalledMeaningTypesAcceptingMime("text/markdown", {
      excludeTypeId: POST_DRAFT,
      claimBacked,
    });
    expect(typed.filter((t) => t.extension === LINKEDIN)).toEqual([]);
    const untyped = picker.listInstalledMeaningTypesAcceptingMime("text/markdown", { claimBacked });
    expect(untyped.filter((t) => t.extension === LINKEDIN)).toHaveLength(1);
  });
});
