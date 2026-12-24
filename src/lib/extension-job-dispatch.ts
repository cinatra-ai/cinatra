import "server-only";

// cinatra#5075 — extension package jobs. A job named `<package name>/<local
// name>` (the only names containing `/`; no core job name does) is handed to the
// worker that package's current activation registered (`ctx.jobs.registerWorker`)
// AS THE PERSON WHOSE ACTION QUEUED IT (owner decision 1371 A): the HumanUser
// `__actorContext` the host attached at enqueue names the person and the
// organisation; their role and standing are read again here, at dispatch.
//
// Boot-only module: the core job registry's `dispatchRegisteredJob` hands a
// package job name to the `__cinatraExtensionJobDispatch` slot that
// `registerExtensionJobDispatch` fills, so neither `background-jobs.ts` nor the
// registry imports this file and the locked routes' graphs gain no module. The
// outer job dispatch (`background-jobs.ts`) already counts the execution depth
// and opens the stored actor's frame; the worker runs inside the frame of the
// actor rebuilt from current facts, which replaces it.
//
// It reuses the blog jobs' authority class (actor and org from the enqueuer's
// context); that class never mints system authority. Refusals are BullMQ
// `UnrecoverableError`s — classified, never retried; a throw from the worker
// itself is an ordinary job failure that takes the job's own attempts/backoff.
// The worker map (`extension-capabilities-registry.ts`), the per-organisation
// check (`extension-job-access.ts`) and the job-system runtime are read through
// their globalThis slots.

import { AsyncLocalStorage } from "node:async_hooks";
import { UnrecoverableError, type Job } from "bullmq";
import { withActorContext } from "@cinatra-ai/llm/actor-context";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { JobAuthorityMetadata } from "@/lib/background-jobs-registry";

const PACKAGE_JOB_AUTHORITY: JobAuthorityMetadata = {
  authorityKind: "originating-actor",
  actorSource: "enqueuer-actor-context",
  orgExtractor: { source: "actor-context" },
  capabilities: ["content.write"],
};

type PackageJobWorkerSlot = Map<string, { packageName: string; handler: (payload: unknown) => Promise<void> }>;
// The boot-registered check (`extension-job-access.ts`): it reads the person's
// CURRENT membership and role in the job's organisation and answers the actor to
// run as, rebuilt from those current facts, or the reason to refuse.
type PackageJobAccessSlot = (
  packageName: string,
  actor: ActorContext,
) => Promise<{ actor: ActorContext } | { refused: string }>;
type JobSystemRuntimeSlot = {
  runWithJobFrame: <T>(
    frame: { jobName: string; jobId: string; authority: JobAuthorityMetadata; payload: unknown },
    fn: () => T | Promise<T>,
  ) => T | Promise<T>;
};

// cinatra#6459: the agent run a job was queued from, as the jobs port recorded
// it at enqueue (`__agentRun`, host-attached; a package cannot set the key):
// the run, its organisation, and the person's decision of the run's visit that
// was current when the job was queued (null: none). The MCP boundary reads it
// from the worker frame: an outward call of such a job is admitted only on that
// decision (`mcp-boundary.ts`).
export type PackageJobAgentRun = Readonly<{ runId: string; orgId: string; publishDecisionId: string | null }>;
type PackageJobWorkerStore = { jobName: string; agentRun?: PackageJobAgentRun };

// Marks the run of a package job worker. A job queued from inside it is no
// person's action (owner decision 1371 A); the jobs port
// (`extension-host-context.ts`) reads this frame by its key and refuses. One
// instance per process (globalThis), so every module copy reads the same frame.
const PACKAGE_JOB_WORKER_FRAME_KEY = Symbol.for("@cinatra-ai/host:package-job-worker-frame");
function packageJobWorkerFrame(): AsyncLocalStorage<PackageJobWorkerStore> {
  const holder = globalThis as unknown as Record<symbol, AsyncLocalStorage<PackageJobWorkerStore> | undefined>;
  return (holder[PACKAGE_JOB_WORKER_FRAME_KEY] ??= new AsyncLocalStorage<PackageJobWorkerStore>());
}

// The run store's reading of an id (`publish-decision-store.ts` requireText): a
// string with a non-blank character, at most 256 characters long.
const RECORDED_ID_MAX_LENGTH = 256;
function isRecordedId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= RECORDED_ID_MAX_LENGTH;
}

/** The job's recorded agent run, or undefined when it was not queued from a run;
 * refuses a record that is present but not well formed, or not of the person's
 * organisation (fail closed: never read as "not from a run"). */
function readJobAgentRun(name: string, value: unknown, actor: ActorContext): PackageJobAgentRun | undefined {
  if (value === undefined) return undefined;
  const v = value as Record<string, unknown> | null;
  const ok = v !== null && typeof v === "object" && !Array.isArray(v) &&
    isRecordedId(v.runId) &&
    typeof v.orgId === "string" && v.orgId.length > 0 && v.orgId === actor.organizationId &&
    (v.publishDecisionId === null || isRecordedId(v.publishDecisionId));
  if (!ok) refusePackageJob(name, "its record of the agent run it was queued from is not readable.");
  return Object.freeze({ runId: v.runId as string, orgId: v.orgId as string,
    publishDecisionId: v.publishDecisionId as string | null });
}

function refusePackageJob(name: string, reason: string): never {
  throw new UnrecoverableError(`[background-jobs] refusing package job "${name}": ${reason}`);
}

export async function dispatchPackageJob(job: Job, jobId: string): Promise<void> {
  const { __actorContext: actor, __agentRun: agentRunValue, ...payload } = (job.data ?? {}) as {
    __actorContext?: ActorContext;
    __agentRun?: unknown;
  } & Record<string, unknown>;
  if (!actor || actor.principalType !== "HumanUser" || !actor.principalId) {
    refusePackageJob(job.name, "no person queued it (a package job runs only as the person who queued it).");
  }
  const agentRun = readJobAgentRun(job.name, agentRunValue, actor);
  const workers = (globalThis as unknown as Record<symbol, PackageJobWorkerSlot | undefined>)[
    Symbol.for("@cinatra-ai/host:extension-job-workers")
  ];
  const worker = workers?.get(job.name);
  if (!worker || !job.name.startsWith(`${worker.packageName}/`)) {
    refusePackageJob(job.name, "no worker is registered for it by its package's current activation.");
  }
  const access = (globalThis as unknown as { __cinatraExtensionJobAccess?: PackageJobAccessSlot })
    .__cinatraExtensionJobAccess;
  if (!access) refusePackageJob(job.name, "the per-organisation check for package jobs is not registered.");
  // A thrown read (a transient fault) propagates and the job retries; a decided
  // refusal is unrecoverable.
  const decision = await access(worker.packageName, actor);
  if ("refused" in decision) refusePackageJob(job.name, decision.refused);
  const live = decision.actor;
  if (live.principalId !== actor.principalId || live.organizationId !== actor.organizationId) {
    refusePackageJob(job.name, "the current actor does not match the person and organisation that queued it.");
  }
  const rt = (globalThis as unknown as { __cinatraJobSystemRuntime?: JobSystemRuntimeSlot })
    .__cinatraJobSystemRuntime;
  const run = () => worker.handler(payload);
  return withActorContext(live, () =>
    packageJobWorkerFrame().run({ jobName: job.name, ...(agentRun ? { agentRun } : {}) }, () =>
      rt ? rt.runWithJobFrame({ jobName: job.name, jobId, authority: PACKAGE_JOB_AUTHORITY, payload }, run) : run(),
    ),
  );
}

declare global {
  var __cinatraExtensionJobDispatch: ((job: Job, jobId: string) => Promise<void>) | undefined;
}

/** Boot-time registration (the system-loops phase, before the worker starts). */
export function registerExtensionJobDispatch(): void {
  globalThis.__cinatraExtensionJobDispatch = dispatchPackageJob;
}
