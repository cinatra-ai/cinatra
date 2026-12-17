/**
 * cinatra#4529: the publish job of the older blog road, as an old queued row
 * still runs it.
 *
 * The function that queued this job also wrote a second copy of the draft
 * through a connector. No tool called it, so it is gone. A row that an older
 * version put in the queue must still run the same way: the stored copy goes
 * out once, to the stored account and destination, and the post is recorded.
 */
// red-first-pin: a queued row publishes the stored copy once and records the post
// red-first-pin: a queued row whose draft is gone publishes nothing
import { existsSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  enqueueSpy: vi.fn(),
  publishSpy: vi.fn(),
  readProjectSpy: vi.fn(),
  saveReferenceSpy: vi.fn(),
  saveStateSpy: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: h.enqueueSpy,
  isBackgroundJobActive: vi.fn(async () => false),
  cancelBackgroundJob: vi.fn(),
  registerBackgroundJobAbortController: vi.fn(),
  unregisterBackgroundJobAbortController: vi.fn(),
  BACKGROUND_JOB_NAMES: {},
}));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock("@/lib/social-media-system-provider", () => ({
  requireSocialMediaSystem: () => ({ publishPost: h.publishSpy }),
}));
vi.mock("@/lib/blog-post-artifact-materializer", () => ({
  readBlogPostBodyArtifactBytes: vi.fn(async () => ({ body: "The stored copy" })),
}));
vi.mock("../wordpress", () => ({ publishBlogPostDraftToWordPress: vi.fn() }));
vi.mock("../store", async () => {
  const actual = await vi.importActual<typeof import("../store")>("../store");
  return {
    ...actual,
    readBlogPostsProjectById: h.readProjectSpy,
    updateBlogPostLinkedInDraftGenerationState: h.saveStateSpy,
    updateLinkedInDraftReference: h.saveReferenceSpy,
  };
});

import * as generation from "../generation";

const ROW = { projectId: "proj-1", postId: "post-1", draftId: "draft-1" };
const DRAFT = {
  id: "draft-1",
  contentArtifactId: "art-1",
  contentRepresentationRevisionId: "rev-1",
  linkedinAccountId: "acc-1",
  linkedinAccountName: "Account One",
  linkedinUserId: "user-1",
  destinationType: "member",
  destinationId: "dest-1",
  destinationName: "Destination One",
};

beforeEach(() => {
  vi.clearAllMocks();
  h.readProjectSpy.mockResolvedValue({
    id: "proj-1",
    posts: [{ id: "post-1", title: "The stored title", linkedinDrafts: [DRAFT] }],
  });
  h.publishSpy.mockResolvedValue({
    providerPostId: "remote-1",
    providerPostUrl: "https://network.example.test/p/1",
    publishedAt: "2026-01-01T00:00:00.000Z",
  });
});

describe("the older publish job (cinatra#4529)", () => {
  it("nothing can queue a new publish job: the function that did is gone", () => {
    // red-first-expect: to be false
    expect("publishLinkedInDraft" in generation).toBe(false);
  });

  it("the second copy's writer is gone: neither of its two modules exists", () => {
    // red-first-expect: to deeply equal
    const modules = ["lib/blog/member-post-draft-projection", "lib/member-post-draft-writer-provider"];
    const src = path.resolve(__dirname, "../../..");
    expect(modules.filter((name) => existsSync(path.join(src, `${name}.ts`)))).toEqual([]);
  });

  it("a queued row publishes the stored copy once and records the post", async () => {
    await generation.runLinkedInDraftPublishJob(ROW, "job-1");
    expect(h.publishSpy.mock.calls).toEqual([
      [
        { accountId: "acc-1", destinationType: "member", destinationId: "dest-1", content: "The stored copy" },
        { userId: "user-1" },
      ],
    ]);
    expect(h.saveReferenceSpy).toHaveBeenCalledWith({
      ...ROW,
      status: "published",
      linkedinPostUrn: "remote-1",
      linkedinPostUrl: "https://network.example.test/p/1",
      publishedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(h.saveStateSpy.mock.calls.at(-1)![1]).toMatchObject({ status: "succeeded", jobId: "job-1" });
    expect(h.enqueueSpy).not.toHaveBeenCalled();
  });

  it("a queued row whose draft is gone publishes nothing", async () => {
    await expect(generation.runLinkedInDraftPublishJob({ ...ROW, draftId: "gone" }, "job-2")).rejects.toThrow();
    expect(h.publishSpy).not.toHaveBeenCalled();
    expect(h.saveReferenceSpy).not.toHaveBeenCalled();
  });
});
