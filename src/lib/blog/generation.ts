import "server-only";

import {
  deleteWordPressDraftReference,
  getDefaultBlogPostImageGenerationState,
  updateBlogPostDraftGenerationState,
  updateBlogPostIdeaGenerationState,
  updateBlogPostLinkedInDraftGenerationState,
  updateWordPressDraftReference,
  getDefaultBlogPostDraftGenerationState,
  getDefaultBlogPostIdeaGenerationState,
  getDefaultBlogPostLinkedInDraftState,
  getDefaultBlogPostWordPressDraftState,
  readBlogPostsProjectById,
} from "./store";
// The WordPress client is CONNECTOR-owned since cinatra#975 Wave 3 — the
// draft status/delete flows resolve the relocated client lazily and FAIL LOUD
// (descriptive error through the existing failure paths) when the owning
// connector is absent.
import {
  requireWordPressContentClient,
  requireWordPressInstanceAdmin,
} from "@/lib/connector-client-providers";
import { cancelBackgroundJob } from "@/lib/background-jobs";

// RETIRED. Text job 1 (`BLOG_POST_IDEA_GENERATION`) is replaced by
// `blog-idea-generator-agent` via `blog-pipeline-agent` `idea_flow`. The
// BullMQ constant and worker case are deleted; this stub remains so legacy
// callers (`route-handlers.ts`, `blog-content-adapters.ts`) still compile.
export async function startBlogPostIdeaGeneration(_input: {
  name: string;
  companyUrl: string;
  ideasPerTranscript: number;
  transcriptIds: string[];
}): Promise<never> {
  throw new Error(
    "Retired. Use the blog pipeline agent's " +
      "idea_flow instead. " +
      "`packages/asset-blog` keeps this stub for legacy callers.",
  );
}

// RETIRED. `runBlogPostIdeaGenerationJob` was removed; no caller remains after
// the BullMQ `BLOG_POST_IDEA_GENERATION` worker case was deleted. The
// `blog-idea-generator-agent` flow replaces this code path.

// RETIRED. Text job 2 (`BLOG_POST_DRAFT_GENERATION`) is replaced by
// `blog-draft-writer-agent` (`draft_flow`). Stub remains so legacy callers
// compile.
export async function startBlogPostDraftGeneration(_input: {
  projectId: string;
  ideaId: string;
}): Promise<never> {
  throw new Error(
    "Retired. Use the blog pipeline agent's " +
      "draft_flow instead. " +
      "`packages/asset-blog` keeps this stub for legacy callers.",
  );
}

export async function readBlogPostsProjectGenerationState(projectId: string) {
  const project = await readBlogPostsProjectById(projectId);
  return {
    ideaGeneration: project?.ideaGeneration ?? getDefaultBlogPostIdeaGenerationState(),
    postGeneration: project?.postGeneration ?? getDefaultBlogPostDraftGenerationState(),
    imageGeneration: project?.imageGeneration ?? getDefaultBlogPostImageGenerationState(),
    wordpressDraftGeneration: project?.wordpressDraftGeneration ?? getDefaultBlogPostWordPressDraftState(),
    linkedinDraftGeneration: project?.linkedinDraftGeneration ?? getDefaultBlogPostLinkedInDraftState(),
  };
}

// RETIRED. Text job 5 (`BLOG_POST_LINKEDIN_DRAFT_CREATION`) is replaced by
// `blog-linkedin-writer-agent` (`linkedin_flow`). The BullMQ constant, worker
// case, and `generateLinkedInPostDraftWithOpenAI` callsite are deleted; the
// stub remains so `blog-content-adapters.ts` and `route-handlers.ts` callers
// compile.
export async function startLinkedInDraftCreation(_input: {
  projectId: string;
  postId: string;
  linkedinAccountId: string;
  linkedinAccountName: string;
  linkedinUserId?: string;
  destinationType: "member" | "organization";
  destinationId: string;
  destinationName: string;
  blogPostUrl: string;
}): Promise<never> {
  throw new Error(
    "Retired. Use the blog pipeline agent's " +
      "linkedin_flow instead. " +
      "`packages/asset-blog` keeps this stub for legacy callers.",
  );
}

export async function refreshWordPressDraftStatus(input: {
  projectId: string;
  postId: string;
  draftId: string;
}) {
  const project = await readBlogPostsProjectById(input.projectId);
  if (!project) {
    throw new Error("Blog posts project not found.");
  }

  const post = project.posts.find((entry) => entry.id === input.postId);
  const draft = post?.wordpressDrafts?.find((entry) => entry.id === input.draftId);
  if (!post || !draft) {
    throw new Error("WordPress draft reference not found.");
  }

  const instance = requireWordPressInstanceAdmin().readInstanceById(draft.wordpressInstanceId);
  if (!instance) {
    throw new Error("Connected WordPress website not found.");
  }

  const status = await requireWordPressContentClient().readPostStatus({
    instance,
    wordpressPostId: draft.wordpressPostId,
  });

  await updateWordPressDraftReference({
    projectId: input.projectId,
    postId: input.postId,
    draftId: draft.id,
    status: status.status,
    publicUrl: status.publicUrl,
    adminUrl: status.adminUrl,
  });

  return status;
}

export async function deleteWordPressDraft(input: {
  projectId: string;
  postId: string;
  draftId: string;
  deleteInWordPress?: boolean;
}) {
  const project = await readBlogPostsProjectById(input.projectId);
  if (!project) {
    throw new Error("Blog posts project not found.");
  }

  const post = project.posts.find((entry) => entry.id === input.postId);
  const draft = post?.wordpressDrafts?.find((entry) => entry.id === input.draftId);
  if (!post || !draft) {
    throw new Error("WordPress draft reference not found.");
  }

  if (input.deleteInWordPress) {
    const instance = requireWordPressInstanceAdmin().readInstanceById(draft.wordpressInstanceId);
    if (!instance) {
      throw new Error("Connected WordPress website not found.");
    }
    await requireWordPressContentClient().deletePost({
      instance,
      wordpressPostId: draft.wordpressPostId,
    });
  }

  await deleteWordPressDraftReference({
    projectId: input.projectId,
    postId: input.postId,
    draftId: input.draftId,
  });
}

export async function stopBlogPostIdeaGeneration(projectId: string) {
  const project = await readBlogPostsProjectById(projectId);
  if (!project) {
    throw new Error("Blog posts project not found.");
  }
  if (project.ideaGeneration.jobId) {
    await cancelBackgroundJob(project.ideaGeneration.jobId);
  }
  await updateBlogPostIdeaGenerationState(project.id, {
    ...project.ideaGeneration,
    status: "stopped",
    message: "Blog post idea generation stopped.",
    updatedAt: new Date().toISOString(),
  });
  return await readBlogPostsProjectById(projectId);
}

export async function stopBlogPostDraftGeneration(projectId: string) {
  const project = await readBlogPostsProjectById(projectId);
  if (!project) {
    throw new Error("Blog posts project not found.");
  }
  if (project.postGeneration.jobId) {
    await cancelBackgroundJob(project.postGeneration.jobId);
  }
  await updateBlogPostDraftGenerationState(project.id, {
    ...project.postGeneration,
    status: "stopped",
    message: "Blog post generation stopped.",
    updatedAt: new Date().toISOString(),
  });
  return await readBlogPostsProjectById(projectId);
}

export async function stopLinkedInDraftGeneration(projectId: string) {
  const project = await readBlogPostsProjectById(projectId);
  if (!project) {
    throw new Error("Blog posts project not found.");
  }
  // Terminal-state guard. Without it, this clobbers a succeeded/failed/stopped
  // status with `stopped`, erasing the outcome of an already-finished job
  // (e.g. losing the `linkedinPostUrl` of a successful publish) and making the
  // blog-linkedin-publish-agent reject path destroy real state when called
  // after `_publish` already succeeded.
  const currentStatus = project.linkedinDraftGeneration.status;
  if (
    currentStatus === "succeeded" ||
    currentStatus === "failed" ||
    currentStatus === "stopped"
  ) {
    return project;
  }
  if (project.linkedinDraftGeneration.jobId) {
    await cancelBackgroundJob(project.linkedinDraftGeneration.jobId);
  }
  await updateBlogPostLinkedInDraftGenerationState(project.id, {
    ...project.linkedinDraftGeneration,
    status: "stopped",
    message:
      project.linkedinDraftGeneration.operation === "publish"
        ? "LinkedIn publishing stopped."
        : "LinkedIn draft creation stopped.",
    updatedAt: new Date().toISOString(),
  });
  return await readBlogPostsProjectById(projectId);
}
