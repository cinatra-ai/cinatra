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
 *      the store's own install panel; the flow runtime then serves the made-up
 *      agent's own card (see `agentCardStatus`).
 *   2. Start: the agent's Run link on `/agents` starts a run; the start input
 *      the flow file declares is asked for under the label the flow file
 *      gives it, and the run's stored input parameters hold the answer. A run
 *      resumed from its setup input waits on `pending_trigger`
 *      (packages/agents/src/execution.ts, the setup-success hand-off); the run
 *      page then draws the scheduling step ("When should this run?"), and the
 *      walk chooses "Run right after setup" and presses that step's Continue,
 *      as a person does.
 *   3. Schema step: the run pauses at its gate, a step that declares only a
 *      JSON schema (no renderer of its own), and the run page draws the
 *      schema's title, its help text and its property label (the schema-field
 *      fallback's form, packages/agents/src/schema-field-renderer.tsx).
 *   4. Gate: the answer is typed under that label and the form's Continue is
 *      pressed; the run leaves the waiting state of that gate.
 *   5. End: the run completes, and its stored step results
 *      (`agent_runs.step_results`, the end node's outputs in `output_data`)
 *      hold the start input and the gate answer.
 *
 * WHAT IT DOES NOT ASSERT:
 *   - The made-up TOOL offered to the run and called (the third point of
 *     cinatra#5380). The agent has no model step: the scripted test provider
 *     offers no tools, and an uploaded connector cannot register a tool
 *     (cinatra#5546, decided to stay so). That point belongs to the signed
 *     road (cinatra#5560). The connector is installed through the screen, and
 *     the agent does not call it.
 *   - A stored OBJECT. The agent declares no output binding; what is stored is
 *     the end node's outputs with the run, and that is what point 5 reads. The
 *     object of a bound output of an uploaded agent is proven in
 *     src/lib/__tests__/made-up-extension-border-proof.test.ts (cinatra#5559).
 *   - The exact wire shape of the resume message: the stored output is read
 *     as text that contains the typed answers.
 *   - One flow runtime container on one runner; restart, reload after a
 *     failed mount and a second scope are not covered.
 *
 * WHAT RUNS: the first test proves the screen half of point 1 and point 2.
 * The second proves the runtime half of point 1 (cinatra#5461). The third
 * walks all five points on one run: install, start, trigger, gate, end.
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

type Health = { status?: string; agents?: number };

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

/** The made-up agent's own card under the runtime, at the address the run
 *  dispatch and the chat preflight use (`resolveWayflowUrl` +
 *  `.well-known/agent-card.json`). The runtime routes `/agents/<vendor>/<slug>`
 *  only for an agent it has mounted (docker/wayflow/agent_loader.py, the mount
 *  of each agent and the route swap on reload), so an agent it has not mounted
 *  answers 404 and a mounted one answers with its card. `/.health` cannot say
 *  this: it counts agents and lists only the mounts that failed at start. */
async function agentCardStatus(slug: string): Promise<number> {
  const res = await fetch(`${FLOW_RUNTIME_URL}/agents/${VENDOR}/${slug}-agent/.well-known/agent-card.json`);
  return res.status;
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
  await expect(page.getByRole("heading", { name: "Upload Extension", exact: true })).toBeVisible();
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

/** The end node's outputs as the run stored them: `agent_runs.step_results`
 *  is a JSON-array text column (packages/agents/src/schema.ts), and a flow
 *  runtime run's terminal entry (`kind: "wayflow_response"`) carries the end
 *  node's declared outputs under `output_data`
 *  (packages/agents/src/execution.ts, the terminal stepResults payload).
 *  Returned as JSON text; empty when the run stored none. */
async function storedEndNodeOutputs(runId: string): Promise<string> {
  const c = new Client({
    connectionString: process.env.SUPABASE_DB_URL,
    connectionTimeoutMillis: 5_000,
  });
  await c.connect();
  let raw: string | null = null;
  try {
    const r = await c.query<{ step_results: string | null }>(
      `SELECT step_results FROM ${appSchema()}.agent_runs WHERE id = $1`,
      [runId],
    );
    raw = r.rows[0]?.step_results ?? null;
  } finally {
    await c.end();
  }
  if (!raw) return "";
  const entries = JSON.parse(raw) as Array<{ kind?: unknown; output_data?: unknown }>;
  const terminal = Array.isArray(entries) ? entries.find((e) => e?.kind === "wayflow_response") : undefined;
  return terminal?.output_data === undefined ? "" : JSON.stringify(terminal.output_data);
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

/** A label or heading that STARTS with `text` (case-sensitive): Playwright
 *  matches names as case-insensitive substrings by default, and the run
 *  page's rail rows carry "<n> <title>" aria-labels. */
function labelStartingWith(text: string): RegExp {
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);
}

/** Point 2: the Run link on `/agents`, the start input under its declared
 *  label, and the run's stored input parameters. Returns the run id and the
 *  run page's path. */
async function startWithItsInput(
  page: Page,
  slug: string,
  startAnswer: string,
): Promise<{ runId: string; runPath: string }> {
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
  const runPath = new URL(page.url()).pathname;
  const runId = runPath.split("/")[4]!;
  await waitForHydration(page);
  // The setup gate asks for one pending field (the per-field branch of
  // packages/agents/src/execution.ts, `fieldName` = the declared input), drawn
  // by the schema-field renderer as a `<label for="field-<input>">` with the
  // field's title and an input `id="field-<input>"`
  // (packages/agents/src/schema-field-renderer.tsx, the string branch). The
  // field is found BY ITS LABEL, so a missing or wrongly associated label fails
  // here, and the field the label names must be the declared input's. The rail
  // draws the same title in each step row's aria-label as "<n> <title>"
  // (packages/agents/src/run-surface-rail.tsx), and Playwright matches a label
  // as a substring by default, so the label is matched from its START: the
  // field's label begins with the title (a required mark may follow it), the
  // rail row's aria-label begins with its step number.
  const startField = page.getByLabel(labelStartingWith(START_LABEL));
  await expect(startField).toBeVisible({ timeout: 60_000 });
  await expect(startField).toHaveAttribute("id", `field-${START_INPUT}`);
  await startField.fill(startAnswer);
  // The Continue of the innermost element that holds both this field and a
  // Continue: the field's own control floor, never a control elsewhere.
  const startContinue = page.getByRole("button", { name: "Continue", exact: true });
  await page
    .locator("div")
    .filter({ has: startField })
    .filter({ has: startContinue })
    .last()
    .getByRole("button", { name: "Continue", exact: true })
    .click();
  await runUntil(page, runId, "its stored start input", (r) => r.inputParams?.[START_INPUT] === startAnswer);
  return { runId, runPath };
}

/** Point 2, its trigger: a run resumed from its setup input with no trigger
 *  row waits on `pending_trigger` (packages/agents/src/execution.ts, the
 *  setup-success hand-off). The run page draws the standard scheduling step
 *  for it (`runDetailPanelKind` answers "trigger",
 *  packages/agents/src/instance-screens.tsx), the SAME form the /trigger route
 *  mounts (packages/agents/src/trigger-screen-client.tsx): a radio group
 *  "When should this run?" whose first row is "Run right after setup", and one
 *  Continue (a submit button). Continue on that row stores an immediate
 *  trigger, which dispatches the run from `pending_trigger`
 *  (packages/agents/src/trigger-service.ts, IMMEDIATE_DISPATCH_FROM_STATUSES).
 *  The steps and texts are those of tests/e2e/agents-run/
 *  trigger-step-after-approval.spec.ts. */
async function runRightAfterSetup(page: Page, runId: string, runPath: string): Promise<void> {
  await runUntil(page, runId, "its trigger step", (r) => r.status === "pending_trigger", 180_000);
  await page.goto(runPath, { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  // The editable scheduling form: the form that holds the radio group AND a
  // Continue. The page can also draw the same form as a read-only reading,
  // which has no Continue (trigger-screen-client.tsx, `readOnly`).
  const scheduleForm = page
    .locator("form")
    .filter({ has: page.getByRole("radiogroup", { name: "When should this run?", exact: true }) })
    .filter({ has: page.getByRole("button", { name: "Continue", exact: true }) });
  const schedule = scheduleForm.getByRole("radiogroup", { name: "When should this run?", exact: true });
  await expect(schedule).toBeVisible({ timeout: 60_000 });
  const rightAfterSetup = schedule.getByRole("radio", { name: "Run right after setup", exact: true });
  await rightAfterSetup.click();
  await expect(rightAfterSetup).toHaveAttribute("aria-checked", "true");
  await scheduleForm.getByRole("button", { name: "Continue", exact: true }).click();
  await runUntil(page, runId, "leaving its trigger step", (r) => r.status !== "pending_trigger");
}

test("a made-up agent is installed through the screen and started with its declared start input", async ({ page }) => {
  test.setTimeout(300_000);
  const slug = `tarnwick-${TAG}s`;
  await installThroughScreen(page, slug);
  await startWithItsInput(page, slug, `tarnwick note ${TAG}`);
});

// POINT 1 AS THE RUNTIME SEES IT (cinatra#5461). Every precondition is
// asserted normally: the runtime is up, the made-up agent's card is not served
// before the upload (its slug is new to this run), both packages install
// through the screen, the agent is on /agents. Then, within 60 s of the upload,
// the runtime serves THIS agent's card (HTTP 200): it has mounted the agent.
test("the flow runtime mounts an agent uploaded through the screen", async ({ page }) => {
  test.setTimeout(300_000);
  requireFlowRuntime();
  const slug = `tarnwick-${TAG}m`;

  await flowRuntimeHealth();
  expect(await agentCardStatus(slug), "the made-up agent is not mounted before its upload").toBe(404);
  await installThroughScreen(page, slug);
  await page.goto("/agents");
  await expect(page.locator(`a[href="/agents/${VENDOR}/${slug}-agent/new"]`).first()).toBeVisible({
    timeout: 30_000,
  });

  await expect
    .poll(() => agentCardStatus(slug), {
      timeout: 60_000,
      message: "the flow runtime serves the made-up agent's own card after the upload",
    })
    .toBe(200);
});

// THE TOAST RECORDER. The host Toaster is sonner (src/lib/cinatra-toast.ts),
// which draws each toast as an element marked `data-sonner-toast` with its
// kind in `data-type`. An init script installs, in every document the page
// loads, a MutationObserver that pushes the kind and text of each toast into a
// window array the moment the toast is inserted. It lives as long as its
// document, has no timeout and no catch: a toast raised in that document is
// recorded even after it disappears. Each upload starts with a full load of the
// upload screen (a new document, so a new, empty record), and the install then
// moves on by a client navigation (packages/agents/src/import-form.tsx,
// `setInstalledDestination`), which keeps the document and its record.
type RecordedToast = { type: string | null; text: string };

async function recordToasts(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __cinatraToasts?: { type: string | null; text: string }[] };
    w.__cinatraToasts = [];
    const seen = new WeakSet<Element>();
    const record = (el: Element) => {
      if (seen.has(el)) return;
      seen.add(el);
      w.__cinatraToasts!.push({ type: el.getAttribute("data-type"), text: el.textContent ?? "" });
    };
    new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of Array.from(m.addedNodes)) {
          if (!(node instanceof Element)) continue;
          if (node.matches("[data-sonner-toast]")) record(node);
          node.querySelectorAll("[data-sonner-toast]").forEach(record);
        }
      }
    }).observe(document, { childList: true, subtree: true });
  });
}

async function recordedToasts(page: Page): Promise<RecordedToast[]> {
  return page.evaluate(
    () => (window as unknown as { __cinatraToasts?: RecordedToast[] }).__cinatraToasts ?? [],
  );
}

// THE WHOLE WALK ON ONE RUN: install, start, trigger, gate, end.
test("a made-up agent is started, answered at its gate and run to its end", async ({ page }) => {
  test.setTimeout(540_000);
  requireFlowRuntime();
  const slug = `tarnwick-${TAG}g`;
  const startAnswer = `tarnwick note ${TAG}g`;
  const gateAnswer = `tarnwick verdict ${TAG}g`;

  // 1. INSTALL, AS THE RUNTIME SEES IT: the runtime does not serve the agent's
  // card before the upload and serves it after. The upload road reloads the
  // runtime inside its install lock; when the runtime has not loaded the agent
  // the install still succeeds and the upload screen shows a warning toast
  // before it moves on (packages/agents/src/supplied-install-actions.ts,
  // `withRuntimeReload`; packages/agents/src/import-form.tsx, `toast.warning`).
  // The toast is transient, so every toast is recorded for the whole document
  // (`recordToasts`), and a warning on the agent's upload fails the walk here
  // with its own words: a runtime that recovers later still shows up as a
  // named failure, never as a pass.
  await recordToasts(page);
  await flowRuntimeHealth();
  expect(await agentCardStatus(slug), "the made-up agent is not mounted before its upload").toBe(404);
  await installThroughScreen(page, slug);
  // The upload screen raises every warning BEFORE its success toast, in one
  // handler (packages/agents/src/import-form.tsx: `toast.warning` for each
  // warning, then `toast.success`). So once the success toast of this upload is
  // recorded, every warning of it is recorded too.
  await expect
    .poll(async () => (await recordedToasts(page)).some((t) => t.type === "success"), {
      timeout: 30_000,
      message: "the upload screen showed its success toast for the agent's upload",
    })
    .toBe(true);
  const warnings = (await recordedToasts(page)).filter((t) => t.type === "warning").map((t) => t.text);
  expect(warnings, "the upload screen showed no warning for the agent's upload").toEqual([]);
  await expect
    .poll(() => agentCardStatus(slug), {
      timeout: 60_000,
      message: "the flow runtime serves the made-up agent's own card after the upload",
    })
    .toBe(200);

  // 2. START, then the trigger a person chooses for a run resumed from setup.
  const { runId, runPath } = await startWithItsInput(page, slug, startAnswer);
  await runRightAfterSetup(page, runId, runPath);

  // 3. SCHEMA STEP. The run pauses at the gate the flow runtime runs (not the
  // setup gate, whose review task id starts with `setup-`), and the run page
  // draws the gate's schema. The gate compiles to the schema-field fallback
  // renderer with the declared schema (packages/agents/src/oas-compiler.ts,
  // the InputMessageNode branch); the step-by-step panel draws a fallback gate
  // that declares fields as a form (packages/agents/src/
  // orchestrator-stepper-panel.tsx, cinatra#4244): the schema's title as its
  // heading and its description under it, each property under its own title
  // as the input's label, and the form's one Continue, held until the
  // required value is typed (packages/agents/src/schema-field-renderer.tsx,
  // `StructuredObjectField`).
  const atGate = await runUntil(
    page,
    runId,
    "its gate",
    (r) => r.status === "pending_approval" && !!r.hitlContext && !r.hitlContext.reviewTaskId.startsWith("setup-"),
    180_000,
  );
  await page.goto(runPath, { waitUntil: "domcontentloaded" });
  await waitForHydration(page);
  // Read inside the gate's own form: the step's description is also drawn on
  // the step rail, and "Tarnwick verdict" is also a part of the field's label.
  const gateForm = page
    .getByTestId(/^object-field-/)
    .filter({ has: page.getByLabel(labelStartingWith(GATE_LABEL)) });
  const gateField = gateForm.getByLabel(labelStartingWith(GATE_LABEL));
  await expect(gateField).toBeVisible({ timeout: 60_000 });
  // The label names the declared property's own input (`id="field-<property>"`,
  // schema-field-renderer.tsx, the string branch drawn for each property).
  await expect(gateField).toHaveAttribute("id", `field-${GATE_OUTPUT}`);
  // The heading may carry a required mark after the title, so it is read as
  // text that STARTS with the title (case-sensitive; the label starts "Your").
  await expect(gateForm.getByText(labelStartingWith(GATE_TITLE)).first()).toBeVisible();
  await expect(gateForm.getByText(GATE_HELP, { exact: true })).toBeVisible();

  // 4. GATE. The answer under the drawn label, then the form's Continue; the
  // run leaves the waiting state of that gate.
  await gateField.fill(gateAnswer);
  await gateForm.getByRole("button", { name: "Continue", exact: true }).click();
  await runUntil(
    page,
    runId,
    "leaving its gate",
    (r) => r.status !== "pending_approval" || r.hitlContext?.reviewTaskId !== atGate.hitlContext!.reviewTaskId,
  );

  // 5. END. The run completes, and the end node's outputs are stored with the
  // run. A single string field's answer is the gate's resume text verbatim
  // (packages/agents/src/hitl-gate-submit.ts, `buildSchemaFieldGatePayload`),
  // so the end node carries the typed verdict, not an approval marker.
  const done = await runUntil(page, runId, "completion", (r) => r.status === "completed", 180_000);
  expect(done.error).toBeNull();
  const stored = await storedEndNodeOutputs(runId);
  expect(stored, "the run's stored end node outputs hold its start input").toContain(startAnswer);
  expect(stored, "the run's stored end node outputs hold the gate answer").toContain(gateAnswer);
});
