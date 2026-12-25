/**
 * AN AGENT APPROVED FROM THE SOURCE TOOLS RUNS TO ITS END AFTER A RESTART ON AN
 * EMPTIED DATA FOLDER (cinatra#6316).
 *
 * source-tools-agent-run.spec.ts writes, publishes and runs an agent, and hands
 * its name and its registry to this walk (`E2E_SOURCE_TOOLS_HANDOFF`). Then the
 * CI job, by the same steps it uses to start the server:
 *   - stops the production server;
 *   - empties the extension data folder: the package store and the agent
 *     runtime mount (the mount's folder itself stays, because the flow runtime
 *     has it mounted), and removes the agent's source working copy;
 *   - writes the time it did so (`E2E_SOURCE_TOOLS_WIPE`);
 *   - starts the server again, which runs the real boot rebuild: the store is
 *     fetched again from the registry, which kept running, and the agent is
 *     projected onto the runtime mount.
 *
 * This walk then proves the agent came back through that boot, not that it was
 * never gone: the agent's folder on the runtime mount must have been made AFTER
 * the recorded wipe, and its source working copy must still be absent. Then the
 * agent is started and runs to its end, and its stored output is read.
 *
 * It runs only in that step (`E2E_SOURCE_TOOLS_AFTER_RESTART=1`); in the suite's
 * first run it is skipped.
 *
 * The agent has no model step, so its run needs no model provider.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "@playwright/test";

import { REPO_ROOT } from "../config/base";
import {
  agentCardStatus,
  answerItsGate,
  flowRuntimeHealth,
  GATE_OUTPUT,
  requireFlowRuntime,
  runRightAfterSetup,
  runUntil,
  START_INPUT,
  startWithItsInput,
  storedEndNodeOutputs,
} from "./agent-run-steps";

type Handoff = { namespace: string; slug: string; packageName: string };

test.describe("an agent written with the source tools, after a restart on an emptied data folder", () => {
  test.skip(
    process.env.E2E_SOURCE_TOOLS_AFTER_RESTART !== "1",
    "runs in the CI step that restarts the server on an emptied data folder",
  );

  test("comes back through the boot rebuild and runs to its end", async ({ page }) => {
    test.setTimeout(420_000);
    requireFlowRuntime();
    const handoff = JSON.parse(readFileSync(process.env.E2E_SOURCE_TOOLS_HANDOFF!, "utf8")) as Handoff;
    const { wipedAt } = JSON.parse(readFileSync(process.env.E2E_SOURCE_TOOLS_WIPE!, "utf8")) as { wipedAt: number };
    const agent = { vendor: handoff.namespace, name: handoff.slug };

    // The boot rebuilt it: its folder on the runtime mount is newer than the wipe,
    // and nothing else put it back (the source working copy is still gone).
    const mounted = join(process.env.CINATRA_EXTENSION_DATA_ROOT!, ".agent-mount", handoff.namespace, handoff.slug);
    expect(existsSync(mounted), `${handoff.packageName} is on the runtime mount after the restart`).toBe(true);
    expect(statSync(mounted).mtimeMs, "its runtime-mount folder was made after the wipe").toBeGreaterThan(wipedAt);
    expect(
      existsSync(join(mounted, "cinatra", "oas.json")),
      "the rebuilt runtime-mount folder holds the agent's flow file",
    ).toBe(true);
    expect(
      existsSync(join(REPO_ROOT, ".next", "standalone", "extensions", handoff.namespace, handoff.slug)),
      "its source working copy is still gone",
    ).toBe(false);

    await flowRuntimeHealth();
    await expect
      .poll(() => agentCardStatus(agent), { timeout: 120_000, message: "the flow runtime serves the agent again" })
      .toBe(200);

    const startAnswer = `tarnwick note after the restart for ${handoff.slug}`;
    const gateAnswer = `tarnwick verdict after the restart for ${handoff.slug}`;
    const { runId, runPath } = await startWithItsInput(page, agent, startAnswer);
    await runRightAfterSetup(page, runId, runPath);
    await answerItsGate(page, runId, runPath, gateAnswer);
    const done = await runUntil(page, runId, "completion", (r) => r.status === "completed", 180_000);
    expect(done.error).toBeNull();
    expect(JSON.parse(await storedEndNodeOutputs(runId)), "the run's stored output").toEqual({
      [START_INPUT]: startAnswer,
      [GATE_OUTPUT]: gateAnswer,
    });
  });
});
