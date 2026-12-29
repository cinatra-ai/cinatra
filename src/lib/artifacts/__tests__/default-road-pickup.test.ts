import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ROAD_LEDGER_OUTPUT_ID_PREFIX,
  defaultRoadLedgerOutputId,
  pickUpDefaultRoadOutputs,
  type DefaultRoadPickupDeps,
} from "../default-road-pickup";
import { DOCUMENT_FLOOR_BYTES } from "../output-detection-ladder";

// ---------------------------------------------------------------------------
// cinatra#3029 acceptance items 1-4 — THE DEFAULT ROAD.
//
// "the pickup runs once per emitted file and once per end-node output at or
//  above the document floor, applies the per-output ladder of section 3 —
//  binding, then the agent's declared kind, then the form's base, then the
//  binary base — writes through the one path with one ledger row per item under
//  a reserved id that cannot collide with a node id, dedupes identical bytes
//  within the run, emits the produced event and enqueues the meaning match"
//  (item 0.17)
//
// THIS SLICE STOPS SHORT OF FILES (item 0.22 is W6, #3030): end-node outputs only.
// ---------------------------------------------------------------------------

const above = (seed: string) => seed.repeat(Math.ceil((DOCUMENT_FLOOR_BYTES + 64) / seed.length));

const MARKDOWN = above("# A heading\n\n- a point\n- another point\n\nSee [the note](https://example.test).\n\n");
const STRUCTURED = { rows: Array.from({ length: 200 }, (_, i) => ({ i, name: `row-${i}` })) };

function deps(over?: Partial<DefaultRoadPickupDeps>): DefaultRoadPickupDeps {
  return {
    resolveTarget: async ({ mime }) => {
      const table: Record<string, string> = {
        "text/markdown": "@example/plain-note-artifact",
        "application/json": "@example/structured-note-artifact",
        "text/plain": "@example/plain-text-artifact",
        "application/octet-stream": "@example/raw-bytes-artifact",
      };
      const extension = table[mime];
      if (!extension) return null;
      return {
        extension,
        objectTypeId: `${extension}:object`,
        acceptedFileMimeTypes: [mime],
      };
    },
    write: vi.fn(async (input) => ({
      ok: true as const,
      artifactId: `artifact-for-${input.outputId}`,
      representationRevisionId: `revision-for-${input.outputId}`,
      deduped: false,
    })),
    resolveOwnership: async () => ({
      ownerLevel: "organization" as const,
      ownerId: "org-1",
      projectId: null,
      visibility: "organization" as const,
    }),
    readRunTitleParts: async () => ({ agentName: "The fixture agent" }),
    ladder: {
      modelRungEnabled: () => false,
      askModel: async () => {
        throw new Error("the pickup called a model");
      },
    },
    ...over,
  };
}

const base = {
  runId: "run-1",
  orgId: "org-1",
  templateId: "tpl-1",
  packageVersion: "1.0.0",
  createdBy: "user-1",
  boundOutputIds: [] as string[],
  declaredKindExtension: null as string | null,
};

describe("the default road — the pickup over end-node outputs", () => {
  it("acceptance item 1: an undeclared end-node output above the floor becomes an artifact of the right base, with the deciding rung on its ledger row", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { report: MARKDOWN, cohort: STRUCTURED } },
      d,
    );
    expect(outcomes).toHaveLength(2);

    const report = outcomes.find((o) => o.outputId === "report")!;
    expect(report.ok).toBe(true);
    expect(report.mime).toBe("text/markdown");
    expect(report.extension).toBe("@example/plain-note-artifact");
    expect(report.rung).toBe("structure");
    expect(report.artifactId).toBe("artifact-for-cinatra:end-node-output:report");

    const cohort = outcomes.find((o) => o.outputId === "cohort")!;
    expect(cohort.ok).toBe(true);
    expect(cohort.mime).toBe("application/json");
    expect(cohort.extension).toBe("@example/structured-note-artifact");
    expect(cohort.rung).toBe("structure");

    // ONE ledger row per item, under a reserved id that cannot collide with a
    // node id, on the ONE write path, carrying the deciding rung.
    const write = d.write as ReturnType<typeof vi.fn>;
    expect(write).toHaveBeenCalledTimes(2);
    for (const [call] of write.mock.calls) {
      expect(call.outputId.startsWith(DEFAULT_ROAD_LEDGER_OUTPUT_ID_PREFIX)).toBe(true);
      expect(call.outputId).toContain(":");
      expect(call.path).toBe("default_road");
      expect(call.detection.rung).toMatch(/^(explicit|signature|structure|name|model|base)$/);
      expect(call.detection.reason.length).toBeGreaterThan(0);
    }
  });

  it("the reserved ledger id cannot collide with a node id or an end-node output name", () => {
    const id = defaultRoadLedgerOutputId("report");
    expect(id).toBe("cinatra:end-node-output:report");
    // An OAS node id / EndNode output name is a bare identifier — it can never
    // carry the reserved prefix's colon.
    expect(id).not.toBe("report");
    expect(id).toContain(":");
  });

  it.each([
    ["The fixture agent", "The fixture agent"],
    [null, "Agent"],
  ])("names untitled outputs by their producing agent (%s) and output name", async (agentName, titlePrefix) => {
    const d = deps({ readRunTitleParts: async () => ({ agentName }) });
    await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { report: MARKDOWN, cohort: STRUCTURED } },
      d,
    );

    expect(d.write).toHaveBeenCalledTimes(2);
    expect(d.write).toHaveBeenNthCalledWith(1, expect.objectContaining({
      outputId: defaultRoadLedgerOutputId("report"),
      title: `${titlePrefix} — report`,
    }));
    expect(d.write).toHaveBeenNthCalledWith(2, expect.objectContaining({
      outputId: defaultRoadLedgerOutputId("cohort"),
      title: `${titlePrefix} — cohort`,
    }));
  });

  it("acceptance item 2: a datum below the floor takes no road", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { tally: 7, note: "short" } },
      d,
    );
    expect(outcomes.every((o) => o.skipped === "below_floor")).toBe(true);
    expect(outcomes.every((o) => o.ok === false)).toBe(true);
    expect(d.write).not.toHaveBeenCalled();
  });

  it("acceptance item 3: response text takes no road — only end-node outputs are read", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: null },
      d,
    );
    expect(outcomes).toEqual([]);
    expect(d.write).not.toHaveBeenCalled();
  });

  it("acceptance item 4: undetectable bytes land under the binary base", async () => {
    const d = deps();
    // The one shape that carries BYTES through a JSON end-node output today: a
    // data URI. No media type on it, no signature in the bytes, no structure,
    // no name — every rung refuses, so the binary base takes it.
    const opaque = Buffer.alloc(DOCUMENT_FLOOR_BYTES + 32);
    for (let i = 0; i < opaque.length; i += 1) opaque[i] = i % 256;
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { blob: `data:;base64,${opaque.toString("base64")}` } },
      d,
    );
    const blob = outcomes.find((o) => o.outputId === "blob")!;
    expect(blob.ok).toBe(true);
    expect(blob.mime).toBe("application/octet-stream");
    expect(blob.extension).toBe("@example/raw-bytes-artifact");
    expect(blob.rung).toBe("base");
  });


  it("a data URI that names its own media type takes the explicit rung", async () => {
    const d = deps();
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(DOCUMENT_FLOOR_BYTES),
    ]);
    const resolveTarget = async () => ({
      extension: "@example/picture-artifact",
      objectTypeId: "@example/picture-artifact:object",
      acceptedFileMimeTypes: ["image/png"],
    });
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { shot: `data:image/png;base64,${png.toString("base64")}` } },
      deps({ resolveTarget, write: d.write }),
    );
    expect(outcomes[0].mime).toBe("image/png");
    expect(outcomes[0].rung).toBe("explicit");
    expect(outcomes[0].extension).toBe("@example/picture-artifact");
  });

  it("an output a binding names takes the binding rung, not the default road", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, boundOutputIds: ["report"], endNodeOutputs: { report: MARKDOWN } },
      d,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].skipped).toBe("bound");
    expect(d.write).not.toHaveBeenCalled();
  });

  it("the agent's declared kind wins when it accepts the form; the form's base wins when it does not", async () => {
    const resolveTarget = vi.fn(async ({ mime, declaredKindExtension }) => {
      if (declaredKindExtension === "@vendor/post-artifact" && mime === "text/markdown") {
        return {
          extension: "@vendor/post-artifact",
          objectTypeId: "@vendor/post-artifact:body",
          acceptedFileMimeTypes: ["text/markdown"],
        };
      }
      if (declaredKindExtension) return null;
      return {
        extension: "@example/plain-note-artifact",
        objectTypeId: "@example/plain-note-artifact:object",
        acceptedFileMimeTypes: ["text/markdown"],
      };
    });
    const accepting = await pickUpDefaultRoadOutputs(
      {
        ...base,
        declaredKindExtension: "@vendor/post-artifact",
        endNodeOutputs: { report: MARKDOWN },
      },
      deps({ resolveTarget }),
    );
    expect(accepting[0].extension).toBe("@vendor/post-artifact");

    const refusing = await pickUpDefaultRoadOutputs(
      {
        ...base,
        declaredKindExtension: "@vendor/spreadsheet-artifact",
        endNodeOutputs: { report: MARKDOWN },
      },
      deps({ resolveTarget }),
    );
    expect(refusing[0].extension).toBe("@example/plain-note-artifact");
  });

  it("dedupes identical bytes within the run — one road per distinct output", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { first: MARKDOWN, second: MARKDOWN } },
      d,
    );
    expect(outcomes).toHaveLength(2);
    expect(outcomes.filter((o) => o.ok).length).toBe(1);
    const duplicate = outcomes.find((o) => o.skipped === "duplicate_bytes")!;
    expect(duplicate).toBeDefined();
    expect(d.write).toHaveBeenCalledTimes(1);
  });

  it("never throws: a refused write is a visible per-output outcome, not a run failure", async () => {
    const d = deps({
      write: vi.fn(async () => ({ ok: false as const, error: "the writer refused" })),
    });
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { report: MARKDOWN } },
      d,
    );
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].error).toContain("the writer refused");
  });

  it("never throws: a throwing write path is a visible per-output outcome", async () => {
    const d = deps({
      write: vi.fn(async () => {
        throw new Error("the store is unreachable");
      }),
    });
    const outcomes = await pickUpDefaultRoadOutputs(
      { ...base, endNodeOutputs: { report: MARKDOWN } },
      d,
    );
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].error).toContain("the store is unreachable");
  });
});


// ---------------------------------------------------------------------------
// cinatra#3476 — A LIST OF ARTIFACTS IS NOT AN ARTIFACT.
//
// The measured shape of a completed Blog Idea Generator run: the end-node output
// `ideas` carries five members, the fan-out binding filed ONE ARTIFACT PER MEMBER
// and reported `ideas[0]`…`ideas[4]`, and the BARE key `ideas` is in no binding's
// id list. Read literally that bare key looks unclaimed, so the road stringified
// the whole list and filed it as a SIXTH artifact beside the five the members
// already are. The members are the artifacts; the list of them is not one.
// ---------------------------------------------------------------------------

const IDEA = (n: number) =>
  above(
    `Idea ${n}: a title line about release trust\n\n` +
      "A paragraph of the idea's own body, long enough to stand as a document on its own.\n\n",
  );
const IDEAS = [IDEA(1), IDEA(2), IDEA(3), IDEA(4), IDEA(5)];
const FAN_OUT_MEMBER_IDS = ["ideas[0]", "ideas[1]", "ideas[2]", "ideas[3]", "ideas[4]"];

describe("cinatra#3476 — an output whose members were filed as artifacts takes no road", () => {
  it("the real shape: five members filed through the fan-out binding, and the bare list is NOT filed", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      {
        ...base,
        // Exactly what the materializer reports for a fan-out outcome: the
        // members' ids, never the bare key.
        boundOutputIds: FAN_OUT_MEMBER_IDS,
        endNodeOutputs: { ideas: IDEAS },
      },
      d,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outputId).toBe("ideas");
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].skipped).toBe("bound");
    // Nothing is written: no artifact for the list, so no row in the library and
    // no page of its own.
    expect(d.write).not.toHaveBeenCalled();
  });

  it("the rule reads the id SHAPE, never a key name — the same holds for any list whose members were filed", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      {
        ...base,
        boundOutputIds: ["chapters[0]", "chapters[1]"],
        endNodeOutputs: { chapters: [IDEA(6), IDEA(7)] },
      },
      d,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outputId).toBe("chapters");
    expect(outcomes[0].skipped).toBe("bound");
    expect(d.write).not.toHaveBeenCalled();
  });

  it("a bound id that only LOOKS like a member never suppresses an unrelated output of that name", async () => {
    // The rule speaks about a LIST whose members were filed. An output literally
    // named `report[0]` is not a member of anything, and the separate `report`
    // output beside it is a document of its own — it keeps its road.
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      {
        ...base,
        boundOutputIds: ["report[0]"],
        endNodeOutputs: { report: MARKDOWN },
      },
      d,
    );
    const report = outcomes.find((o) => o.outputId === "report")!;
    expect(report.ok).toBe(true);
    const write = d.write as ReturnType<typeof vi.fn>;
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].outputId).toBe(defaultRoadLedgerOutputId("report"));
  });

  it("only the list is removed: an output no binding claimed still takes the road beside it", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      {
        ...base,
        boundOutputIds: FAN_OUT_MEMBER_IDS,
        endNodeOutputs: { ideas: IDEAS, report: MARKDOWN },
      },
      d,
    );
    const ideas = outcomes.find((o) => o.outputId === "ideas")!;
    expect(ideas.ok).toBe(false);
    expect(ideas.skipped).toBe("bound");
    const report = outcomes.find((o) => o.outputId === "report")!;
    expect(report.ok).toBe(true);
    const write = d.write as ReturnType<typeof vi.fn>;
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].outputId).toBe(defaultRoadLedgerOutputId("report"));
  });
});

// ---------------------------------------------------------------------------
// cinatra#3732 — the member-field fan-out beside the default road. "An output
// whose members were filed through a fan-out binding is BOUND, so the bare key
// takes no road" holds for object members exactly as for text members, and an
// empty feed — "an empty list is a normal result for a feed and must not fail
// the materialization" — reports no member id and files nothing here either.
// ---------------------------------------------------------------------------

const EPISODE = (n: number) => ({
  title: `Episode ${n}: a feed entry`,
  audioUrl: `https://example.test/feed/${n}.mp3`,
  notes: "Show notes long enough to stand as a document of their own. ".repeat(40),
});

describe("cinatra#3732 — object members filed through a fan-out take no second road", () => {
  it("a list whose object members were filed (episodes[0], episodes[1]) is not filed again as one more artifact", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      {
        ...base,
        boundOutputIds: ["episodes[0]", "episodes[1]"],
        endNodeOutputs: { episodes: [EPISODE(1), EPISODE(2)] },
      },
      d,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outputId).toBe("episodes");
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].skipped).toBe("bound");
    expect(d.write).not.toHaveBeenCalled();
  });

  it("an empty list with no member ids is not filed by the default road", async () => {
    const d = deps();
    const outcomes = await pickUpDefaultRoadOutputs(
      {
        ...base,
        boundOutputIds: [],
        endNodeOutputs: { episodes: [] },
      },
      d,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].outputId).toBe("episodes");
    expect(outcomes[0].ok).toBe(false);
    expect(outcomes[0].skipped).toBe("below_floor");
    expect(d.write).not.toHaveBeenCalled();
  });
});
