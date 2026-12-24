/**
 * TriggerEmailSendUseCases adapter tests.
 *
 * These tests inject mocked deps into createTriggerEmailSendUseCases() so the
 * heavy @cinatra-ai/gmail-connector and @/lib/database modules are never loaded.
 *
 * Note: this file lives under src/lib/__tests__/ rather than src/lib/ to be
 * picked up by vitest.config.ts's include glob (src/**\/__tests__/**\/*.test.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { createTriggerEmailSendUseCases } from "../trigger-email-send-use-cases";
import type { PrimitiveActorContext } from "@cinatra-ai/mcp-client";

type Campaign = {
  id: string;
  name: string;
  senderName: string;
  senderEmail: string;
  draftIds: string[];
};

type Draft = {
  id: string;
  subject: string;
  body: string;
};

const actor: PrimitiveActorContext = {
  actorType: "human",
  source: "route",
  userId: "user-1",
  sessionId: "sess-1",
};

function makeDeps(overrides: {
  campaign?: Campaign | null;
  drafts?: Draft[];
  sendEmail?: ReturnType<typeof vi.fn>;
}) {
  const campaign = overrides.campaign === undefined
    ? ({
        id: "c1",
        name: "Camp",
        senderName: "Sender",
        senderEmail: "sender@cinatra.ai",
        draftIds: overrides.drafts?.map((d) => d.id) ?? [],
      } as Campaign)
    : overrides.campaign;
  const drafts = overrides.drafts ?? [];
  const sendEmail = overrides.sendEmail ?? vi.fn().mockResolvedValue({
    providerId: "gmail",
    providerMessageId: "m1",
    sentAt: new Date().toISOString(),
  });
  return {
    deps: {
      getCampaign: vi.fn().mockResolvedValue(campaign),
      getDraftsByIds: vi.fn().mockResolvedValue(drafts),
      sendEmail: sendEmail as never,
    },
    sendEmail,
  };
}

describe("createTriggerEmailSendUseCases — initial-send + worker methods", () => {
  const { deps } = makeDeps({});
  const uc = createTriggerEmailSendUseCases(deps);

  it("offers no test send: the test delivery agent sends through the email connector (cinatra#4513)", () => {
    expect(Object.keys(uc)).not.toContain("sendTestEmail");
  });

  it("startInitialSend fails synchronously when the required refs are absent", async () => {
    // The initial-send loop now runs inline. Without an approvedDraftBundleRef
    // and confirmedRecipientsRef it returns a `failed` envelope rather than
    // throwing.
    const result = await uc.startInitialSend({ serviceId: "s", campaignId: "c" }, actor);
    expect(result).toMatchObject({
      operationId: "c",
      kind: "initial_send",
      status: "failed",
      sentCount: 0,
    });
  });
  it("getInitialSendStatus returns the in-process send state envelope", async () => {
    const result = await uc.getInitialSendStatus({ campaignId: "c" }, actor);
    expect(result).toMatchObject({ operationId: "c", kind: "initial_send" });
  });
  it("cancelInitialSend returns a cancelled envelope", async () => {
    const result = await uc.cancelInitialSend({ campaignId: "c" }, actor);
    expect(result).toMatchObject({
      operationId: "c",
      kind: "initial_send",
      status: "cancelled",
    });
  });
  it("runInitialSendWorker returns a typed not_supported result (retired, does not throw)", async () => {
    await expect(
      uc.runInitialSendWorker({ serviceId: "s", campaignId: "c", jobId: "j" }, actor),
    ).resolves.toEqual({
      ok: false,
      status: "not_supported",
      reason: "The initial-send worker is retired under the synchronous send path.",
    });
  });
  it("processDueFollowUps returns a typed not_supported result (retired, does not throw)", async () => {
    await expect(uc.processDueFollowUps({ campaignId: "c" }, actor)).resolves.toEqual({
      ok: false,
      status: "not_supported",
      reason: "Due follow-up processing is not implemented under the synchronous send path.",
    });
  });
});
