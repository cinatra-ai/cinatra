import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * THE HOLD OF THE PINNED PIPELINE'S IDEA STEP IS CORE'S (cinatra#3035,
 * cinatra-ai/blog-pipeline-agent#97). The pipeline no longer ships a chooser that holds
 * its own Continue: its flow declares the idea step as a choice that Cinatra draws, with
 * one pick at least. The declaration is read from the pinned flow, so a flow that stopped
 * asking for one pick fails here.
 */
describe("the pinned pipeline's idea step is held by its choice declaration (cinatra#3035)", () => {
  it("the pinned flow declares one pick, at least one, for core's one Continue to hold", () => {
    const pack = join(__dirname, "..", "..", "..", "..", "extensions", "cinatra-ai", "blog-pipeline-agent");
    const oas = JSON.parse(readFileSync(join(pack, "cinatra", "oas.json"), "utf8")) as {
      $referenced_components?: Record<string, { metadata?: { cinatra?: { choice?: { selection?: string; minSelected?: number } } } }>;
    };
    const declaration = oas.$referenced_components?.idea_selection_gate?.metadata?.cinatra?.choice;
    expect(declaration?.selection).toBe("one");
    expect(declaration?.minSelected).toBe(1);
  });
});
