import { describe, it, expect } from "vitest";

import { startChoiceFor, startChosenCandidates, withStartChoice } from "../context-start-chosen";

const ref = (id: string) => ({ artifactId: id, representationRevisionId: `${id}-rev` });
const picks = (slot: string, ...ids: string[]) => JSON.stringify({ [slot]: ids.map(ref) });

describe("the choice made at the start in the allocation (cinatra#7756)", () => {
  it("ranks the chosen items ahead of the assigned ones", () => {
    const assigned = new Map([["s", new Map([["x", 0], ["c", 1]])]]);
    expect([...withStartChoice(assigned, picks("s", "c", "d")).get("s")!]).toEqual([
      ["c", 0],
      ["d", 1],
      ["x", 2],
    ]);
  });

  it("changes nothing without a choice or with an unreadable one", () => {
    const assigned = new Map([["s", new Map([["x", 0]])]]);
    expect(withStartChoice(assigned, null)).toEqual(assigned);
    expect(withStartChoice(assigned, "not json")).toEqual(assigned);
  });

  it("finds the chosen items only in the revision that was chosen", () => {
    const offered = [ref("a"), { artifactId: "b", representationRevisionId: "b-newer" }];
    expect(startChosenCandidates(picks("s", "a", "b"), "s", offered)).toEqual([ref("a")]);
  });

  // red-first-expect: startChoiceFor
  it("counts for the slots of the started agent, not for a slot of the same name of an agent inside its flow", () => {
    const run = { contextPicks: picks("s", "a") };
    const own = { run, trustedPackageName: "@example/outer", trustedSlotPackageName: "@example/outer", verifiedSlots: null };
    expect(startChoiceFor(own)).toBe(run.contextPicks);
    expect(startChoiceFor({ ...own, trustedSlotPackageName: "@example/inner" })).toBeNull();
    expect(startChoiceFor({ ...own, verifiedSlots: [] })).toBeNull();
  });
});
