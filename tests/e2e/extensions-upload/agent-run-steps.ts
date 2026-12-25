/**
 * The steps of a walk that starts an agent and follows its run to the end,
 * shared by the walks of this suite: an agent uploaded through the screen
 * (./made-up-agent-run.spec.ts) and one written with the source tools
 * (./source-tools-agent-run.spec.ts).
 */
import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";

import { waitForHydration } from "../config/hydration";

/** Where an agent lives: `/agents/<vendor>/<name>` in the application and under
 *  the flow runtime, `@<vendor>/<name>` as a package. */
export type AgentAddress = { vendor: string; name: string };

// The flow document format the runtime pins, joined rather than written out.
const FLOW_FORMAT = ["26", "1", "0"].join(".");

export const START_INPUT = "note";
const START_LABEL = "Your tarnwick note";
export const GATE_OUTPUT = "verdict";
const GATE_TITLE = "Tarnwick verdict";
const GATE_HELP = "Write the verdict the tarnwick run should end with.";
const GATE_LABEL = "Your tarnwick verdict";

const io = (title: string) => ({ title, type: "string" });

/** The flow document of the made-up agent the walks run. It has a human step,
 *  which is also what puts an agent on `/agents`
 *  (packages/agents/src/pages.tsx, `selectHitlRunVisibleTemplates`), and no
 *  model step. `SLUG` makes the ids of its nodes its own. */
export function madeUpFlow(SLUG: string): string {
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
  return JSON.stringify({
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
}

const FLOW_RUNTIME_URL = (process.env.WAYFLOW_BASE_URL ?? "").replace(/\/+$/, "");

type Health = { status?: string; agents?: number };

/** The runtime's own health read: it must answer, call itself up (`ok`, or
 *  `degraded` when one agent failed its mount) and report a count. */
export async function flowRuntimeHealth(): Promise<Health & { agents: number }> {
  const res = await fetch(`${FLOW_RUNTIME_URL}/.health`);
  expect(res.ok, `flow runtime /.health answered ${res.status}`).toBe(true);
  const health = (await res.json()) as Health;
  expect(["ok", "degraded"], `flow runtime status ${String(health.status)}`).toContain(health.status);
  expect(typeof health.agents, "flow runtime reports an agent count").toBe("number");
  return health as Health & { agents: number };
}

/** An agent's own card under the runtime, at the address the run
 *  dispatch and the chat preflight use (`resolveWayflowUrl` +
 *  `.well-known/agent-card.json`). The runtime routes `/agents/<vendor>/<slug>`
 *  only for an agent it has mounted (docker/wayflow/agent_loader.py, the mount
 *  of each agent and the route swap on reload), so an agent it has not mounted
 *  answers 404 and a mounted one answers with its card. `/.health` cannot say
 *  this: it counts agents and lists only the mounts that failed at start. */
export async function agentCardStatus(agent: AgentAddress): Promise<number> {
  const res = await fetch(`${FLOW_RUNTIME_URL}/agents/${agent.vendor}/${agent.name}/.well-known/agent-card.json`);
  return res.status;
}

/** The CI wiring: in CI the job starts the runtime and exports its address, so
 *  a missing address fails; a local run without a runtime skips, saying so. */
export function requireFlowRuntime(): void {
  if (FLOW_RUNTIME_URL) return;
  expect(process.env.CI, "WAYFLOW_BASE_URL is not set in CI").toBeFalsy();
  test.skip(true, "no flow runtime: WAYFLOW_BASE_URL is not set for this local run");
}

export type RunRead = {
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
export async function runUntil(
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

export function appSchema(): string {
  const raw = process.env.SUPABASE_SCHEMA?.trim() || "cinatra";
  return `"${raw.replaceAll('"', '""')}"`;
}

/** The end node's outputs as the run stored them: `agent_runs.step_results`
 *  is a JSON-array text column (packages/agents/src/schema.ts), and a flow
 *  runtime run's terminal entry (`kind: "wayflow_response"`) carries the end
 *  node's declared outputs under `output_data`
 *  (packages/agents/src/execution.ts, the terminal stepResults payload).
 *  Returned as JSON text; empty when the run stored none. */
export async function storedEndNodeOutputs(runId: string): Promise<string> {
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

/** A label or heading that STARTS with `text` (case-sensitive): Playwright
 *  matches names as case-insensitive substrings by default, and the run
 *  page's rail rows carry "<n> <title>" aria-labels. */
export function labelStartingWith(text: string): RegExp {
  return new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`);
}

/** Point 2: the Run link on `/agents`, the start input under its declared
 *  label, and the run's stored input parameters. Returns the run id and the
 *  run page's path. */
export async function startWithItsInput(
  page: Page,
  agent: AgentAddress,
  startAnswer: string,
  ownSkill?: string,
): Promise<{ runId: string; runPath: string }> {
  await page.goto("/agents");
  await waitForHydration(page);
  const runLink = page.locator(`a[href="/agents/${agent.vendor}/${agent.name}/new"]`).first();
  await expect(runLink).toBeVisible({ timeout: 30_000 });
  await runLink.click();
  await page.waitForURL(
    (url) => {
      const parts = url.pathname.split("/");
      return parts[1] === "agents" && parts[3] === agent.name && !!parts[4] && parts[4] !== "new";
    },
    { timeout: 120_000 },
  );
  const runPath = new URL(page.url()).pathname;
  const runId = runPath.split("/")[4]!;
  await waitForHydration(page);
  // An agent that brings a skill of its own asks first which skills the run
  // applies: the Skills step, a checkbox for each skill and one Continue
  // (packages/agents/src/run-recommendation-chip-row.tsx). The start input
  // follows it.
  if (ownSkill) {
    await expect(page.getByRole("checkbox", { name: ownSkill, exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: "Continue", exact: true }).click();
  }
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
export async function runRightAfterSetup(page: Page, runId: string, runPath: string): Promise<void> {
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

/** Points 3 and 4: the gate the run pauses at, drawn from the schema it
 *  declares, and its answer. */
export async function answerItsGate(page: Page, runId: string, runPath: string, gateAnswer: string): Promise<void> {
  // SCHEMA STEP. The run pauses at the gate the flow runtime runs (not the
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

  // GATE. The answer under the drawn label, then the form's Continue; the
  // run leaves the waiting state of that gate.
  await gateField.fill(gateAnswer);
  await gateForm.getByRole("button", { name: "Continue", exact: true }).click();
  await runUntil(
    page,
    runId,
    "leaving its gate",
    (r) => r.status !== "pending_approval" || r.hitlContext?.reviewTaskId !== atGate.hitlContext!.reviewTaskId,
  );
}
