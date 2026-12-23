import { describe, expect, it } from "vitest";
import {
  EMBED_MESSAGE_TYPES,
  EMBED_PROTOCOL_VERSION,
  embedUplinkSchema,
} from "@/lib/embed/bridge-protocol";

// cinatra#4847: the apply signal from the frame to the site page belonged only
// to the removed change-proposal card. The closed uplink list no longer holds
// it, so a frame message of that type is refused like any unknown type.
const CORR = "abcdefghijklmnopqrstuvwxyz012345";
const up = { protocolVersion: EMBED_PROTOCOL_VERSION, correlationId: CORR, seq: 1 };

describe("embed bridge: no apply uplink (cinatra#4847)", () => {
  it("the closed message list carries no apply type", () => {
    expect(Object.values(EMBED_MESSAGE_TYPES)).not.toContain("cinatra.embed.apply_intent");
  });

  it("the uplink union refuses a former apply message with a proposal selector", () => {
    const r = embedUplinkSchema.safeParse({
      type: "cinatra.embed.apply_intent",
      ...up,
      proposalId: "p1",
      viewType: "content_change_proposal",
    });
    expect(r.success).toBe(false);
  });

  it("the uplink union refuses a former apply message with a change-set selector", () => {
    const r = embedUplinkSchema.safeParse({
      type: "cinatra.embed.apply_intent",
      ...up,
      changeSetId: "cs1",
      viewType: "content_change_proposal",
    });
    expect(r.success).toBe(false);
  });

  it("the uplink union still accepts the remaining signal types", () => {
    expect(embedUplinkSchema.safeParse({ type: EMBED_MESSAGE_TYPES.resize, ...up, height: 400 }).success).toBe(true);
    expect(embedUplinkSchema.safeParse({ type: EMBED_MESSAGE_TYPES.focus, ...up, focus: true }).success).toBe(true);
  });
});
