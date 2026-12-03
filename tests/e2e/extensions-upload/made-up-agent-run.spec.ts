/**
 * A MADE-UP AGENT, BUILT FROM SCRATCH, RUN TO ITS END (cinatra#5380, stage 2).
 *
 * The test writes an agent package that core has never heard of, uploads it
 * through the Upload Extension screen with a made-up connector, starts it from
 * the agents page, answers its human gate on the run page and reads the stored
 * output. Each point goes through the product's own road on the started
 * application of this suite, with the job's flow runtime container mounted over
 * the application's agent runtime mount
 * (`<CINATRA_EXTENSION_DATA_ROOT>/.agent-mount`, the mount the production
 * compose file and the mount guard job give the runtime).
 *
 * WHAT THE CHECK READS (the five points of stage 2):
 *   1. Install: the agent and the connector archive go through the screen and
 *      the store's own install panel; the flow runtime's `/.health` counts one
 *      more mounted agent and names no failed mount of it.
 *   2. Start: the agent's Run link on `/agents` starts a run; the start input
 *      the flow file declares is asked for under the label the flow file
 *      gives it, and the run's stored input parameters hold the answer.
 *   3. Schema step: the run pauses at its gate, a step that declares only a
 *      JSON schema (no renderer of its own), and the run page draws the
 *      schema's title, its help text and its property label.
 *   4. Gate: the answer is typed under that label and Continue is pressed; the
 *      run leaves the waiting state.
 *   5. End: the run completes, and its stored step results
 *      (`agent_runs.step_results`, the end node's outputs) hold the start input
 *      and the gate answer.
 *
 * STATED LIMITS:
 *   - The agent has no model step. The scripted test provider serves only an
 *     explicit development runtime, and this suite runs the production build,
 *     so no model is called and no tool is offered to a model. The connector is
 *     installed through the screen, and the agent does not call it.
 *   - The gate answer is read in the stored output as text that contains the
 *     typed answer; the exact wire shape of the resume message is not asserted.
 *   - One flow runtime container on one runner; restart, reload after a
 *     failed mount and a second scope are not covered.
 *
 * THE ONE KNOWN DEFECT (cinatra#5461, RUNTIME_MOUNT_ISSUE below): the flow
 * runtime never mounts an agent installed through the Upload Extension screen.
 * The first test proves the screen half of point 1 and point 2. The second
 * asserts the runtime wiring and the install normally, and then asserts the
 * defect as the product shows it today, by a plain assertion that fails, and
 * names the issue, the day the runtime mounts the agent. The rest of the walk
 * (points 3 to 5) is parked as `test.fixme` and is not run.
 *
 * NEXT STAGE: a model step whose made-up tool is offered to the run and
 * called needs a provider that takes tools on the started application.
 */
import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";

import { waitForHydration } from "../config/hydration";

// ---------------------------------------------------------------------------
// A minimal STORED-method ZIP writer: the upload form reads a real archive.
// ---------------------------------------------------------------------------
const CRC = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function storedZip(files: { name: string; content: string }[]): Buffer {
  const enc = new TextEncoder();
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(enc.encode(file.name));
    const data = Buffer.from(enc.encode(file.content));
    const crc = crc32(data);
    const lh = Buffer.alloc(30 + name.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    name.copy(lh, 30);
    local.push(lh, data);
    const ch = Buffer.alloc(46 + name.length);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    name.copy(ch, 46);
    central.push(ch);
    offset += lh.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, centralBuf, eocd]);
}

// ---------------------------------------------------------------------------
// THE MADE-UP AGENT. Every name below is made up by this test: the scope is the
// border proof's made-up vendor, which occurs nowhere in core, and the slug
// carries a tag of this run so a retry never re-installs over its own row.
// ---------------------------------------------------------------------------
const VENDOR = "quorvane";
const TAG = `${process.env.E2E_UPLOAD_RUN_TAG ?? Date.now().toString(36)}r`;

// Dotted numbers are joined here rather than written out: the flow document
// format the runtime pins, and the version of each made-up package.
const FLOW_FORMAT = ["26", "1", "0"].join(".");
const PACKAGE_VERSION = ["1", "0", "0"].join(".");

const START_INPUT = "note";
const START_LABEL = "Your tarnwick note";
const GATE_OUTPUT = "verdict";
const GATE_TITLE = "Tarnwick verdict";
const GATE_HELP = "Write the verdict the tarnwick run should end with.";
const GATE_LABEL = "Your tarnwick verdict";

const io = (title: string) => ({ title, type: "string" });

/** The made-up packages of one test, under that test's own slug. */
function madeUpPackages(SLUG: string): { agentZip: () => Buffer; connectorZip: () => Buffer } {
  const AGENT = `@${VENDOR}/${SLUG}-agent`;
  const CONNECTOR = `@${VENDOR}/${SLUG}-connector`;
  const ref = (local: string) => ({ $component_ref: `${SLUG}-${local}` });
  const control = (from: string, to: string) => ({
    component_type: "ControlFlowEdge",
    id: `${SLUG}-${from}->${to}`,
    name: `${from}->${to}`,
    from_node: ref(from),
    to_node: ref(to),
  });
  const data = (from: string, output: string, to: string) => ({
    component_type: "DataFlowEdge",
    id: `${SLUG}-${output}:${from}->${to}`,
    name: `${output}:${from}->${to}`,
    source_node: ref(from),
    source_output: output,
    destination_node: ref(to),
    destination_input: output,
  });

  // Start -> gate -> end. The start node declares one required input with its
  // own label; the gate is an InputMessageNode that declares only a JSON schema
  // (title, help text, one labelled property) and no renderer; the end node
  // carries the start input and the gate answer out as the run's output.
  const FLOW = JSON.stringify({
    agentspec_version: FLOW_FORMAT,
    component_type: "Flow",
    id: `${SLUG}-flow`,
    name: "Tarnwick Agent",
    description: "A made-up agent built from scratch by the run proof.",
    metadata: { cinatra: { type: "leaf", hitlScreens: ["review"] } },
    inputs: [io(START_INPUT)],
    outputs: [io(START_INPUT), io(GATE_OUTPUT)],
    start_node: ref("start"),
    nodes: [ref("start"), ref("review"), ref("end")],
    control_flow_connections: [control("start", "review"), control("review", "end")],
    data_flow_connections: [data("start", START_INPUT, "end"), data("review", GATE_OUTPUT, "end")],
    $referenced_components: {
      [`${SLUG}-start`]: {
        component_type: "StartNode",
        id: `${SLUG}-start`,
        name: "start",
        metadata: { cinatra: { required: [START_INPUT], inputTitles: { [START_INPUT]: START_LABEL } } },
        inputs: [io(START_INPUT)],
        outputs: [io(START_INPUT)],
        branches: ["next"],
      },
      [`${SLUG}-review`]: {
        component_type: "InputMessageNode",
        id: `${SLUG}-review`,
        name: "review",
        outputs: [io(GATE_OUTPUT)],
        metadata: {
          cinatra: {
            requiresApproval: true,
            description: GATE_HELP,
            inputMessageSchema: {
              type: "object",
              title: GATE_TITLE,
              description: GATE_HELP,
              properties: { [GATE_OUTPUT]: { type: "string", title: GATE_LABEL } },
              required: [GATE_OUTPUT],
            },
          },
        },
      },
      [`${SLUG}-end`]: {
        component_type: "EndNode",
        id: `${SLUG}-end`,
        name: "end",
        inputs: [io(START_INPUT), io(GATE_OUTPUT)],
        outputs: [io(START_INPUT), io(GATE_OUTPUT)],
        branches: [],
        branch_name: "next",
      },
    },
  });

  function agentZip(): Buffer {
    const manifest = {
      name: AGENT,
      version: PACKAGE_VERSION,
      cinatra: {
        kind: "agent",
        packageType: "agent",
        manifestVersion: 1,
        sourceTemplateId: `${SLUG}-template`,
        sourceVersionId: `${SLUG}-version`,
        sourceVersionNumber: 1,
        riskLevel: "low",
        hasApprovalGates: true,
        toolAccess: [],
        ownerOrgId: null,
      },
    };
    return storedZip([
      { name: "package.json", content: JSON.stringify(manifest) },
      { name: "cinatra/oas.json", content: FLOW },
    ]);
  }

  function connectorZip(): Buffer {
    const manifest = {
      name: CONNECTOR,
      version: PACKAGE_VERSION,
      cinatra: {
        kind: "connector",
        serverEntry: "dist/server.js",
        uiSurface: "schema-config",
        configSchema: {
          title: "Tarnwick connector",
          description: "A made-up connector.",
          fields: [{ kind: "text", key: "endpoint", label: "Endpoint" }],
        },
      },
    };
    return storedZip([
      { name: "package.json", content: JSON.stringify(manifest) },
      { name: "dist/server.js", content: "export function register() {}" },
      {
        name: "cinatra/config.json",
        content: JSON.stringify({ formatVersion: 1, access: { scope: { default: "admin" } } }),
      },
    ]);
  }

  return { agentZip, connectorZip };
}

// ---------------------------------------------------------------------------
// The roads the walk reads.
// ---------------------------------------------------------------------------
const FLOW_RUNTIME_URL = (process.env.WAYFLOW_BASE_URL ?? "").replace(/\/+$/, "");

type Health = { status?: string; agents?: number; failed_agents?: unknown[] };

/** The runtime's own health read: it must answer, call itself up (`ok`, or
 *  `degraded` when one agent failed its mount) and report a count. */
async function flowRuntimeHealth(): Promise<Health & { agents: number }> {
  const res = await fetch(`${FLOW_RUNTIME_URL}/.health`);
  expect(res.ok, `flow runtime /.health answered ${res.status}`).toBe(true);
  const health = (await res.json()) as Health;
  expect(["ok", "degraded"], `flow runtime status ${String(health.status)}`).toContain(health.status);
  expect(typeof health.agents, "flow runtime reports an agent count").toBe("number");
  return health as Health & { agents: number };
}

/** The CI wiring: in CI the job starts the runtime and exports its address, so
 *  a missing address fails; a local run without a runtime skips, saying so. */
function requireFlowRuntime(): void {
  if (FLOW_RUNTIME_URL) return;
  expect(process.env.CI, "WAYFLOW_BASE_URL is not set in CI").toBeFalsy();
  test.skip(true, "no flow runtime: WAYFLOW_BASE_URL is not set for this local run");
}

async function install(page: Page, zip: Buffer, kind: "Agent" | "Connector", landing: (url: URL) => boolean) {
  await page.goto("/configuration/extensions/upload");
  await expect(page.getByRole("heading", { name: "Upload Extension" })).toBeVisible();
  await page.locator('input[type="file"]').setInputFiles({
    name: `${kind.toLowerCase()}.zip`,
    mimeType: "application/zip",
    buffer: zip,
  });
  await expect(page.getByTestId("upload-resolved-kind")).toHaveText(kind);
  await expect(page.getByTestId("extension-install-panel-picker")).toBeVisible();
  await page.getByTestId("extension-install-panel-submit").click();
  await page.waitForURL(landing, { timeout: 90_000 });
}

type RunRead = {
  status: string;
  error: string | null;
  inputParams: Record<string, unknown>;
  hitlContext: { reviewTaskId: string } | null;
};

async function readRun(page: Page, runId: string): Promise<RunRead | null> {
  const res = await page.request.get(`/api/agents/runs/${encodeURIComponent(runId)}`);
  return res.ok() ? ((await res.json()) as RunRead) : null;
}

/** Poll the run's own read until `accept` holds; a terminal status that is not
 *  accepted fails at once with the run's error. */
async function runUntil(
  page: Page,
  runId: string,
  what: string,
  accept: (run: RunRead) => boolean,
  timeoutMs = 120_000,
): Promise<RunRead> {
  const deadline = Date.now() + timeoutMs;
  let last: RunRead | null = null;
  while (Date.now() < deadline) {
    last = await readRun(page, runId);
    if (last && accept(last)) return last;
    if (last && ["completed", "failed", "stopped"].includes(last.status)) {
      throw new Error(`run ${runId} ended "${last.status}" before ${what}: ${last.error ?? "<no error>"}`);
    }
    await page.waitForTimeout(2_000);
  }
  throw new Error(`run ${runId} did not reach ${what} in ${timeoutMs} ms (last status ${last?.status ?? "<none>"})`);
}

function appSchema(): string {
  const raw = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
  return `"${raw.replaceAll('"', '""')}"`;
}

async function storedStepResults(runId: string): Promise<string> {
  const c = new Client({
    connectionString: process.env.SUPABASE_DB_URL,
    connectionTimeoutMillis: 5_000,
  });
  await c.connect();
  try {
    const r = await c.query<{ step_results: string | null }>(
      `SELECT step_results FROM ${appSchema()}.agent_runs WHERE id = $1`,
      [runId],
    );
    return r.rows[0]?.step_results ?? "";
  } finally {
    await c.end();
  }
}

/** Point 1 on the screen: the connector and the agent through the Upload
 *  Extension screen and the store's own install panel, each landing where its
 *  kind is shown. */
async function installThroughScreen(page: Page, slug: string): Promise<void> {
  const { agentZip, connectorZip } = madeUpPackages(slug);
  await install(page, connectorZip(), "Connector", (url) =>
    url.pathname.replace(/\/$/, "") === `/connectors/${VENDOR}/${slug}-connector/setup`,
  );
  await install(page, agentZip(), "Agent", (url) => /^\/agents\/?$/.test(url.pathname));
}

/** Point 2: the Run link on `/agents`, the start input under its declared
 *  label, and the run's stored input parameters. Returns the run id. */
async function startWithItsInput(page: Page, slug: string, startAnswer: string): Promise<string> {
  await page.goto("/agents");
  await waitForHydration(page);
  const runLink = page.locator(`a[href="/agents/${VENDOR}/${slug}-agent/new"]`).first();
  await expect(runLink).toBeVisible({ timeout: 30_000 });
  await runLink.click();
  await page.waitForURL(
    (url) => {
      const parts = url.pathname.split("/");
      return parts[1] === "agents" && parts[3] === `${slug}-agent` && !!parts[4] && parts[4] !== "new";
    },
    { timeout: 120_000 },
  );
  const runId = new URL(page.url()).pathname.split("/")[4]!;
  await waitForHydration(page);
  await expect(page.getByText(START_LABEL).first()).toBeVisible({ timeout: 60_000 });
  const startField = page.locator(`[id="field-${START_INPUT}"]`).first();
  await expect(startField).toBeVisible({ timeout: 30_000 });
  await startField.fill(startAnswer);
  await page.getByRole("button", { name: /^(Continue|Submit)$/ }).first().click();
  await runUntil(page, runId, "its stored start input", (r) => r.inputParams?.[START_INPUT] === startAnswer);
  return runId;
}

// THE ISSUE THE RUN WAITS ON. The Upload Extension screen installs a supplied
// agent root-only (packages/agents/src/extension-handler.ts) and leaves the
// runtime reload to the batch saga, which this road does not run: no reload
// reaches the flow runtime, and it never mounts the uploaded agent. First seen
// in the first CI run of this spec: no POST /.internal/reload-agents in the
// runtime's log, `/.health` agents stayed 0. Points 3 to 5 wait on it.
const RUNTIME_MOUNT_ISSUE = "cinatra#5461";

test("a made-up agent is installed through the screen and started with its declared start input", async ({ page }) => {
  test.setTimeout(300_000);
  const slug = `tarnwick-${TAG}s`;
  await installThroughScreen(page, slug);
  await startWithItsInput(page, slug, `tarnwick note ${TAG}`);
});

// THE DEFECT, ASSERTED AS THE PRODUCT SHOWS IT TODAY. A plain assertion and no
// `test.fail`: `test.fail` would accept ANY failure of the test, a missing CI
// wiring, a failed install or a crashed runtime included. Here every
// precondition is asserted normally and fails the job, and the one expectation
// that stands for the defect passes only while the runtime is up, healthy and
// still counting no more agents than before the install.
test(`the flow runtime does not yet mount an agent uploaded through the screen (${RUNTIME_MOUNT_ISSUE})`, async ({ page }) => {
  test.setTimeout(300_000);
  requireFlowRuntime();
  const slug = `tarnwick-${TAG}m`;

  // Preconditions, asserted normally: the runtime is up and counts, both
  // packages install through the screen, the agent is on /agents.
  const before = await flowRuntimeHealth();
  await installThroughScreen(page, slug);
  await page.goto("/agents");
  await expect(page.locator(`a[href="/agents/${VENDOR}/${slug}-agent/new"]`).first()).toBeVisible({
    timeout: 30_000,
  });

  // The defect: through the whole window, every read answers healthy and the
  // count never rises; the last read is taken at the end of the window, so a
  // runtime that crashed during it fails here as a crash, not as the defect.
  let highest = before.agents;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(5_000);
    highest = Math.max(highest, (await flowRuntimeHealth()).agents);
  }
  expect(
    highest,
    `${RUNTIME_MOUNT_ISSUE} looks fixed: the flow runtime now mounts an agent uploaded through the screen ` +
      `(agents ${before.agents} -> ${highest}). Remove this test and enable the parked run-to-its-end test below.`,
  ).toBeLessThanOrEqual(before.agents);
});

// PARKED UNTIL cinatra#5461 IS FIXED: points 3 to 5 need the runtime to mount
// the uploaded agent. `test.fixme` does not run the body, and the report lists
// the test as skipped, so none of it counts as proven.
test.fixme(`a made-up agent is answered at its gate and run to its end (waits on ${RUNTIME_MOUNT_ISSUE})`, async ({ page }) => {
  test.setTimeout(420_000);
  requireFlowRuntime();
  const slug = `tarnwick-${TAG}g`;
  const startAnswer = `tarnwick note ${TAG}g`;
  const gateAnswer = `tarnwick verdict ${TAG}g`;

  // 1. INSTALL, AS THE RUNTIME SEES IT: one more mounted agent, no failed mount.
  const before = await flowRuntimeHealth();
  await installThroughScreen(page, slug);
  await expect
    .poll(async () => (await flowRuntimeHealth()).agents, { timeout: 60_000 })
    .toBeGreaterThan(before.agents);
  const failed = JSON.stringify((await flowRuntimeHealth()).failed_agents ?? []);
  expect(failed, "the flow runtime names no failed mount of the made-up agent").not.toContain(slug);

  // 2. START.
  const runId = await startWithItsInput(page, slug, startAnswer);

  // 3. SCHEMA STEP. The run pauses at the gate the flow runtime runs (not the
  // setup gate), and the run page draws the gate's schema.
  const atGate = await runUntil(
    page,
    runId,
    "its gate",
    (r) => r.status === "pending_approval" && !!r.hitlContext && !r.hitlContext.reviewTaskId.startsWith("setup-"),
    180_000,
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  await expect(page.getByText(GATE_TITLE).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(GATE_HELP).first()).toBeVisible();
  const gateField = page.getByLabel(GATE_LABEL).first();
  await expect(gateField).toBeVisible();

  // 4. GATE. The answer under the drawn label, then Continue; the run leaves
  // the waiting state of that gate.
  await gateField.fill(gateAnswer);
  await page.getByRole("button", { name: /^(Continue|Submit)$/ }).first().click();
  await runUntil(
    page,
    runId,
    "leaving its gate",
    (r) => r.status !== "pending_approval" || r.hitlContext?.reviewTaskId !== atGate.hitlContext!.reviewTaskId,
  );

  // 5. END. The run completes and its output is stored.
  const done = await runUntil(page, runId, "completion", (r) => r.status === "completed", 180_000);
  expect(done.error).toBeNull();
  const stored = await storedStepResults(runId);
  expect(stored, "the run's stored output holds its start input").toContain(startAnswer);
  expect(stored, "the run's stored output holds the gate answer").toContain(gateAnswer);
});
