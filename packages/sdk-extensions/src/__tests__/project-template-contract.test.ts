import { describe, it, expect } from "vitest";
import * as contract from "../project-template-contract";

describe("the SDK holds no host-side work-item logic (cinatra#5373)", () => {
  it("exports no materialization or ready-item function", () => {
    for (const name of [
      "composeWorkItemNaturalKey",
      "computeAbsoluteDate",
      "materializeProjectTemplate",
      "itemNotReadyReason",
      "isItemReady",
      "indexItemStatusByKey",
      "readyItems",
    ]) {
      expect(Object.keys(contract)).not.toContain(name);
    }
  });

  it("exports no function at all: the file holds types and constants only", () => {
    const functions = Object.entries(contract)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => name)
      .sort();
    expect(functions).toEqual([]);
  });
});
