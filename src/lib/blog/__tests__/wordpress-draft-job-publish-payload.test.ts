/**
 * cinatra#4862: the older WordPress draft job sends the post as it is stored.
 *
 * Before this change the job asked core's content-convert tool for the text to
 * send. No converter was ever registered, so the tool answered with the input
 * unchanged and `converted: false`, and the job sent the stored title, excerpt
 * and markdown body with `contentIsHtml: false`. The tool is gone; the job
 * sends the same values directly. These cases pin that the published payload
 * did not change, with no blog connector active and with an active connector
 * that has no converter for the instance (what the pinned connector answers).
 */
// red-first-pin: no blog connector is active
// red-first-pin: the active blog connector has no converter for the instance
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  publishSpy: vi.fn(),
  readProjectSpy: vi.fn(),
  readBodySpy: vi.fn(),
  blogSystem: null as null | Record<string, unknown>,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/background-jobs", () => ({
  enqueueBackgroundJob: vi.fn(),
  isBackgroundJobActive: vi.fn(async () => false),
  cancelBackgroundJob: vi.fn(),
  registerBackgroundJobAbortController: vi.fn(),
  unregisterBackgroundJobAbortController: vi.fn(),
  BACKGROUND_JOB_NAMES: { BLOG_POST_WORDPRESS_DRAFT_CREATION: "BLOG_POST_WORDPRESS_DRAFT_CREATION" },
}));
vi.mock("@/lib/notifications", () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock("@/lib/blog-system-provider", () => ({
  resolveBlogSystem: () => h.blogSystem,
  requireBlogSystem: () => {
    throw new Error("not used");
  },
}));
vi.mock("@/lib/blog-post-artifact-materializer", () => ({
  readBlogPostBodyArtifactBytes: h.readBodySpy,
}));
vi.mock("../wordpress", () => ({
  publishBlogPostDraftToWordPress: h.publishSpy,
}));
vi.mock("../store", async () => {
  const actual = await vi.importActual<typeof import("../store")>("../store");
  return {
    ...actual,
    readBlogPostsProjectById: (id: string) => h.readProjectSpy(id),
    updateBlogPostWordPressDraftGenerationState: vi.fn(async () => undefined),
    saveWordPressDraftReference: vi.fn(async () => undefined),
  };
});

import { runWordPressDraftCreationJob } from "../generation";

const BODY = "# Heading\n\nA [link](https://example.test) and *emphasis*.";

const PROJECT = {
  id: "proj-1",
  companyUrl: "https://company.example.test",
  posts: [
    {
      id: "post-1",
      title: "The stored title",
      excerpt: "The stored excerpt",
      postArtifactId: "art-post",
      postRepresentationRevisionId: "rev-post",
      imageArtifactId: "art-img",
      imageRepresentationRevisionId: "rev-img",
      wordpressDrafts: [],
    },
  ],
};

const EXPECTED_PAYLOAD = {
  wordpressInstanceId: "wp-1",
  companyUrl: "https://company.example.test",
  postTitle: "The stored title",
  postExcerpt: "The stored excerpt",
  blogPostContent: BODY,
  contentIsHtml: false,
  imageArtifactId: "art-img",
  imageRepresentationRevisionId: "rev-img",
  causation: "job-1",
};

beforeEach(() => {
  h.publishSpy.mockReset();
  h.publishSpy.mockResolvedValue({
    instance: { id: "wp-1", name: "WP One" },
    createdDraft: { wordpressPostId: 7, adminUrl: "https://wp.example.test/wp-admin", publicUrl: "https://wp.example.test/p" },
  });
  h.readProjectSpy.mockReset();
  h.readProjectSpy.mockReturnValue(PROJECT);
  h.readBodySpy.mockReset();
  h.readBodySpy.mockResolvedValue({ body: BODY });
  h.blogSystem = null;
});

async function publishedPayload() {
  await runWordPressDraftCreationJob({ projectId: "proj-1", postId: "post-1", wordpressInstanceId: "wp-1" }, "job-1");
  expect(h.publishSpy).toHaveBeenCalledTimes(1);
  const { onProgress, ...payload } = h.publishSpy.mock.calls[0]![0] as Record<string, unknown>;
  expect(typeof onProgress).toBe("function");
  return payload;
}

describe("the older WordPress draft job publishes the stored post unchanged (cinatra#4862)", () => {
  it("no blog connector is active", async () => {
    expect(await publishedPayload()).toEqual(EXPECTED_PAYLOAD);
  });

  it("the active blog connector has no converter for the instance", async () => {
    h.blogSystem = {
      buildDraftPayload: vi.fn(),
      materializeBlogImage: vi.fn(),
      getWordPressContentConverter: vi.fn(() => null),
    };
    expect(await publishedPayload()).toEqual(EXPECTED_PAYLOAD);
  });
});
