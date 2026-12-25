/**
 * cinatra#5630: the run record module carries the package manifest the loader mounted beside the source, and binds the
 * checked artifact declaration into the run's own record.
 *
 * Red at main: `selectWayflowRunStepToolPolicy` returns no `mountedManifest`, and `bindRunStepToolPolicy` drops
 * `artifactBindings` from the bound steps.
 */
import { createHash } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";

// The module also holds DB readers, so the client is stubbed; the org-write seam hands the bind a recording tx.
vi.mock("../db", () => ({ db: {} }));
const seam = vi.hoisted(() => ({ tx: undefined as unknown }));
vi.mock("../org-write-run-seam", () => ({
  guardedRunWrite: async (_authority: unknown, _scope: unknown, body: (tx: unknown) => Promise<unknown>) => body(seam.tx),
}));

import {
  bindRunStepToolPolicy,
  createRunStepToolPolicy,
  selectWayflowRunStepToolPolicy,
} from "../agent-run-serde";
import { agentRuns } from "../schema";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const graph = JSON.stringify({ flow: { id: "step" } });
const file = JSON.stringify({ flow: { id: "mounted" } });
const manifest = JSON.stringify({
  name: "@example-org/made-up-agent",
  cinatra: { produces: [{ extension: "@example-org/made-up-artifact" }] },
});
const binding = {
  sourceSha256: sha(file),
  executedSourceSha256: "b".repeat(64),
  declarationSourceSha256: sha(graph),
  declarationSource: graph,
};

describe("the loader's mounted manifest, read before dispatch (cinatra#5630)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const select = (selectedSourceBinding: Record<string, unknown>) => {
    vi.stubEnv("WAYFLOW_BASE_URL", "http://wayflow.test:3010");
    vi.stubEnv("CINATRA_BRIDGE_TOKEN", "bridge-test-value");
    const fetchImpl = async () => new Response(JSON.stringify({ selectedSourceBinding }), { status: 200 });
    return selectWayflowRunStepToolPolicy(
      { agentUrl: "http://wayflow.test:3010/agents/v/s", contextId: "ctx-5630" },
      fetchImpl as unknown as typeof fetch,
    );
  };

  it("returns the manifest text with the mounted source, and none when the loader sent none", async () => {
    const withManifest = await select({ ...binding, mountedSource: file, mountedManifest: manifest });
    expect(withManifest.mountedSource).toBe(file);
    expect(withManifest.mountedManifest).toBe(manifest);
    const without = await select({ ...binding, mountedSource: file });
    expect(without.mountedManifest).toBeUndefined();
  });

  it("refuses a manifest that is empty, not text, or sent without a mounted source", async () => {
    for (const bad of [
      { ...binding, mountedSource: file, mountedManifest: "" },
      { ...binding, mountedSource: file, mountedManifest: { produces: [] } },
      { ...binding, mountedManifest: manifest },
    ]) {
      await expect(select(bad)).rejects.toThrow("step_tool_loader_binding_invalid");
    }
  });
});

describe("the steps bound with the run's source (cinatra#5630)", () => {
  const policy = createRunStepToolPolicy({ contextId: "ctx-5630", rawSource: graph });
  const declaration = JSON.stringify({ bindings: [{ extension: "@example-org/made-up-artifact" }], producesRefs: [] });

  async function bind(pauseSteps: Parameters<typeof bindRunStepToolPolicy>[0]["pauseSteps"]) {
    let inserted: { policy: Record<string, unknown>; executionAttemptId: string; orgId: string } | undefined;
    const run = { status: "running", executionAttemptId: "attempt-1", a2aContextId: "ctx-5630" };
    seam.tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({ for: async () => (table === agentRuns ? [run] : inserted ? [inserted] : []) }),
        }),
      }),
      insert: () => ({
        values: (v: typeof inserted) => ({
          onConflictDoNothing: async () => {
            inserted = v;
          },
        }),
      }),
    };
    await bindRunStepToolPolicy({
      orgId: "org-5630",
      runId: "run-5630",
      executionAttemptId: "attempt-1",
      policy,
      authority: {} as never,
      pauseSteps,
    });
    return inserted?.policy.pauseSteps;
  }

  it("stores the checked declaration beside the steps", async () => {
    expect(await bind({ approvalPolicy: {}, hasArtifactBindings: true, artifactBindings: declaration })).toEqual({
      version: 1,
      approvalPolicy: {},
      hasArtifactBindings: true,
      artifactBindings: declaration,
    });
  });

  it("stores none when the compile kept none or kept it empty", async () => {
    expect(await bind({ approvalPolicy: {}, hasArtifactBindings: true })).toEqual({
      version: 1,
      approvalPolicy: {},
      hasArtifactBindings: true,
    });
    expect(await bind({ approvalPolicy: {}, artifactBindings: "" })).toEqual({ version: 1, approvalPolicy: {} });
  });
});
