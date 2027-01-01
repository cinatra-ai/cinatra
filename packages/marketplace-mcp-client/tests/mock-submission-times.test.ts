import { describe, expect, it } from "vitest";

import { createMockMarketplaceMcpClient } from "../src/client";

// The marketplace writes each time of a submission as `YYYY-MM-DD HH:MM:SS` in UTC.
const MARKETPLACE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

describe("the in-memory marketplace", () => {
  it("writes the times of a submission as the marketplace does, and lists its refused attempts", async () => {
    const client = createMockMarketplaceMcpClient();
    const input = {
      namespace: "@acme",
      extension_name: "widget",
      version: "1.0.0",
      artifact_digest_sha256: "a".repeat(64),
      artifact_size_bytes: 4,
      tarball_base64: "ZmFrZQ==",
    };
    const { submission_id } = await client.extensionSubmitForReview(input);
    await client.extensionSubmissionWithdraw({ submission_id });
    const list = await client.extensionSubmissionListSelf();
    expect(list.submissions[0].submitted_at).toMatch(MARKETPLACE_TIME);
    expect(list.submissions[0].decided_at).toMatch(MARKETPLACE_TIME);
    expect(list.attempts).toEqual([]);
  });
});
