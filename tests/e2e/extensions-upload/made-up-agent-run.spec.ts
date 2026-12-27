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

import {
  agentCardStatus,
  answerItsGate,
  flowRuntimeHealth,
  madeUpFlow,
  requireFlowRuntime,
  runRightAfterSetup,
  runUntil,
  startWithItsInput,
  storedEndNodeOutputs,
} from "./agent-run-steps";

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

// A dotted number is joined here rather than written out: the version of each
// made-up package.
const PACKAGE_VERSION = ["1", "0", "0"].join(".");

const agentOf = (slug: string) => ({ vendor: VENDOR, name: `${slug}-agent` });

/** The made-up packages of one test, under that test's own slug. */
function madeUpPackages(SLUG: string): { agentZip: () => Buffer; connectorZip: () => Buffer } {
  const AGENT = `@${VENDOR}/${SLUG}-agent`;
  const CONNECTOR = `@${VENDOR}/${SLUG}-connector`;
  const FLOW = madeUpFlow(SLUG);

  function agentZip(): Buffer {
    const manifest = {
      name: AGENT,
      version: PACKAGE_VERSION,
      license: "MIT",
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
      license: "MIT",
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

test("a made-up agent is installed through the screen and started with its declared start input", async ({ page }) => {
  test.setTimeout(300_000);
  const slug = `tarnwick-${TAG}s`;
  await installThroughScreen(page, slug);
  await startWithItsInput(page, agentOf(slug), `tarnwick note ${TAG}`);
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
  expect(await agentCardStatus(agentOf(slug)), "the made-up agent is not mounted before its upload").toBe(404);
  await installThroughScreen(page, slug);
  await page.goto("/agents");
  await expect(page.locator(`a[href="/agents/${VENDOR}/${slug}-agent/new"]`).first()).toBeVisible({
    timeout: 30_000,
  });

  await expect
    .poll(() => agentCardStatus(agentOf(slug)), {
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
  expect(await agentCardStatus(agentOf(slug)), "the made-up agent is not mounted before its upload").toBe(404);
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
    .poll(() => agentCardStatus(agentOf(slug)), {
      timeout: 60_000,
      message: "the flow runtime serves the made-up agent's own card after the upload",
    })
    .toBe(200);

  // 2. START, then the trigger a person chooses for a run resumed from setup.
  const { runId, runPath } = await startWithItsInput(page, agentOf(slug), startAnswer);
  await runRightAfterSetup(page, runId, runPath);

  // 3. and 4. The schema step at the gate, and its answer.
  await answerItsGate(page, runId, runPath, gateAnswer);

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
