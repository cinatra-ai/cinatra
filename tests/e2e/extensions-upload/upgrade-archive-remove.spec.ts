/**
 * A MADE-UP EXTENSION IS UPLOADED, UPGRADED, ARCHIVED AND REMOVED (cinatra#5567).
 *
 * One made-up agent, from scratch, through the product's own screens:
 *   1. version 1.0.0 is uploaded;
 *   2. an upload of 1.1.0 that cannot be registered asks whether 1.0.0 is to be
 *      replaced, fails after the question is answered, and leaves 1.0.0 installed
 *      and working: its row, its start question and its card in the flow runtime;
 *   3. a good 1.1.0 asks the same question and replaces 1.0.0 in place, on the
 *      same installation row and with the access it had;
 *   4. the extension's own page archives it, and then removes it for good.
 *
 * The broken 1.1.0 carries a project template that is not JSON. The upload
 * preview reads it as a good agent package; the agent installer refuses it after
 * the store pipeline recorded the new version, the latest point a package alone
 * can fail at, so the put-back of the recorded version is what is measured.
 *
 * A made-up ARTIFACT takes the same road, because the kind of an uploaded
 * extension is known only from its own installation: no registry carries it, and
 * its archive was refused while it was taken for an agent.
 */
import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";

import { createZipBuffer } from "../../../packages/agents/src/zip-helpers";
import { encryptSecret } from "../../../src/lib/instance-secrets";
import { waitForHydration } from "../config/hydration";

const VENDOR = "quorvane";
const SLUG = `fennimore-${process.env.E2E_UPLOAD_RUN_TAG ?? Date.now().toString(36)}u`;
const AGENT = `@${VENDOR}/${SLUG}-agent`;
const ARTIFACT = `@${VENDOR}/${SLUG}-artifact`;
// Dotted numbers are joined here rather than written out, as in the neighbour.
const FLOW_FORMAT = ["26", "1", "0"].join(".");
const OLD = ["1", "0", "0"].join(".");
const NEW = ["1", "1", "0"].join(".");
/** Each version asks for its start input under its own label. */
const LABEL = { [OLD]: "Your first fennimore note", [NEW]: "Your second fennimore note" };

function agentZip(version: string, extra: { name: string; content: string }[] = []): Buffer {
  const io = [{ title: "note", type: "string" }];
  const verdict = [{ title: "verdict", type: "string" }];
  const ref = (local: string) => ({ $component_ref: `${SLUG}-${local}` });
  const control = (from: string, to: string) => ({
    component_type: "ControlFlowEdge",
    id: `${SLUG}-${from}->${to}`,
    name: `${from}->${to}`,
    from_node: ref(from),
    to_node: ref(to),
  });
  // Start -> review -> end. The agents page lists an agent that has a human step.
  const flow = {
    agentspec_version: FLOW_FORMAT,
    component_type: "Flow",
    id: `${SLUG}-flow`,
    name: "Fennimore Agent",
    description: "A made-up agent built from scratch by the upgrade proof.",
    metadata: { cinatra: { type: "leaf", hitlScreens: ["review"] } },
    inputs: io,
    outputs: io,
    start_node: ref("start"),
    nodes: [ref("start"), ref("review"), ref("end")],
    control_flow_connections: [control("start", "review"), control("review", "end")],
    data_flow_connections: [
      {
        component_type: "DataFlowEdge",
        id: `${SLUG}-note`,
        name: "note",
        source_node: ref("start"),
        source_output: "note",
        destination_node: ref("end"),
        destination_input: "note",
      },
    ],
    $referenced_components: {
      [`${SLUG}-start`]: {
        component_type: "StartNode",
        id: `${SLUG}-start`,
        name: "start",
        metadata: { cinatra: { required: ["note"], inputTitles: { note: LABEL[version] } } },
        inputs: io,
        outputs: io,
        branches: ["next"],
      },
      [`${SLUG}-review`]: {
        component_type: "InputMessageNode",
        id: `${SLUG}-review`,
        name: "review",
        outputs: verdict,
        metadata: {
          cinatra: {
            requiresApproval: true,
            inputMessageSchema: {
              type: "object",
              title: "Fennimore verdict",
              properties: { verdict: { type: "string", title: "Your fennimore verdict" } },
              required: ["verdict"],
            },
          },
        },
      },
      [`${SLUG}-end`]: {
        component_type: "EndNode",
        id: `${SLUG}-end`,
        name: "end",
        inputs: io,
        outputs: io,
        branches: [],
        branch_name: "next",
      },
    },
  };
  return createZipBuffer([
    {
      name: "package.json",
      content: JSON.stringify({
        name: AGENT,
        version,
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
      }),
    },
    { name: "cinatra/oas.json", content: JSON.stringify(flow) },
    ...extra,
  ]);
}

function artifactZip(version: string): Buffer {
  const artifact = {
    accepts: { file: { mimeTypes: ["text/plain"] } },
    objectTypes: [{ type: `${ARTIFACT}:note`, claim: "dedicated" }],
  };
  return createZipBuffer([
    {
      name: "package.json",
      content: JSON.stringify({ name: ARTIFACT, version, cinatra: { kind: "artifact", artifact } }),
    },
    { name: "cinatra/artifact.json", content: JSON.stringify(artifact) },
  ]);
}

const SCHEMA = `"${(process.env.SUPABASE_SCHEMA?.trim() || "cinatra").replaceAll('"', '""')}"`;
async function query(sql: string, values: unknown[]) {
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL, connectionTimeoutMillis: 5_000 });
  await c.connect();
  try {
    return (await c.query(sql, values)).rows;
  } finally {
    await c.end();
  }
}

/** The installation rows, and the agent's access policy, as they are stored. */
async function stored(
  packageName = AGENT,
): Promise<{ rows: { id: string; status: string; version: string }[]; access: string }> {
  const rows = await query(
    `SELECT id, status, version FROM ${SCHEMA}.installed_extension WHERE package_name = $1`,
    [packageName],
  );
  const access = await query(
    `SELECT to_jsonb(p) - 'updated_at' AS policy FROM ${SCHEMA}.agent_templates t
       JOIN ${SCHEMA}.extension_access_policy p ON p.resource_id = t.id WHERE t.package_name = $1`,
    [packageName],
  );
  return { rows, access: JSON.stringify(access) };
}

// THE INSTANCE HAS A NAME, as every instance has once its setup is done. This
// suite's boot skips the setup, and an extension's own page cannot be opened
// without it. The registry of the name is a closed local port, so a page that
// asks it for titles renders without them, and no test calls a real one. The row
// is written only where there is none, and taken back after the tests.
let named = false;
// The application keeps the row for ten seconds (INSTANCE_IDENTITY_CACHE_TTL_MS).
const cacheIsOver = () => new Promise((done) => setTimeout(done, 11_000));

test.beforeAll(async () => {
  const token = encryptSecret("not-a-token", "vendor.token");
  const password = encryptSecret("not-a-password", "vendor.password");
  const identity = {
    instanceNamespace: VENDOR,
    instanceDisplayName: "Quorvane",
    registryUrl: "http://127.0.0.1:65534",
    tokenCiphertext: token.ciphertext,
    tokenIv: token.iv,
    tokenAlgo: "aes-256-gcm",
    passwordCiphertext: password.ciphertext,
    passwordIv: password.iv,
    createdAt: new Date().toISOString(),
  };
  const written = await query(
    `INSERT INTO ${SCHEMA}.metadata (key, value) VALUES ('instance_identity', $1)
       ON CONFLICT (key) DO NOTHING RETURNING key`,
    [JSON.stringify(identity)],
  );
  named = written.length > 0;
  if (named) await cacheIsOver();
});

test.afterAll(async () => {
  if (!named) return;
  await query(`DELETE FROM ${SCHEMA}.metadata WHERE key = 'instance_identity'`, []);
  await cacheIsOver();
});

/** The agent's card in the flow runtime; null where no runtime is wired (a local run). */
async function cardStatus(): Promise<number | null> {
  const base = (process.env.WAYFLOW_BASE_URL ?? "").replace(/\/+$/, "");
  if (!base) {
    expect(process.env.CI, "WAYFLOW_BASE_URL is not set in CI").toBeFalsy();
    return null;
  }
  return (await fetch(`${base}/agents/${VENDOR}/${SLUG}-agent/.well-known/agent-card.json`)).status;
}
const served = () =>
  expect.poll(cardStatus, { timeout: 60_000, message: "the flow runtime serves the agent" }).not.toBe(404);

async function upload(page: Page, zip: Buffer, kind = "Agent"): Promise<void> {
  await page.goto("/configuration/extensions/upload");
  await waitForHydration(page);
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "package.zip", mimeType: "application/zip", buffer: zip });
  await expect(page.getByTestId("upload-resolved-kind")).toHaveText(kind);
  await page.getByTestId("extension-install-panel-submit").click();
}

async function answerReplace(page: Page): Promise<void> {
  const dialog = page.getByRole("alertdialog", { name: `Replace version ${OLD} with ${NEW}?`, exact: true });
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole("button", { name: "Replace", exact: true }).click();
}

/** The installed version works: its Run link starts a run that asks its own question. */
async function asksForItsInput(page: Page, version: string): Promise<void> {
  await page.goto("/agents");
  await waitForHydration(page);
  await page.locator(`a[href="/agents/${VENDOR}/${SLUG}-agent/new"]`).first().click();
  await expect(page.getByLabel(new RegExp(`^${LABEL[version]}(?![\\w])`))).toBeVisible({ timeout: 120_000 });
}

const settings = (kind: string) =>
  `/configuration/extensions/settings/${kind}/${encodeURIComponent(`@${VENDOR}`)}/${SLUG}-${kind}`;
/** The list of the installed extensions in its first view, and the one with the archived ones. */
const INSTALLED_LIST = "/configuration/extensions/installations";
const onInstalledList = (url: URL) => url.pathname.replace(/\/$/, "") + url.search === INSTALLED_LIST;
const onArchivedList = (url: URL) => url.pathname.replace(/\/$/, "") + url.search === `${INSTALLED_LIST}?tab=archived`;
const onAgentsList = (url: URL) => /^\/agents\/?$/.test(url.pathname);

async function archive(page: Page, kind: string): Promise<void> {
  await page.goto(settings(kind));
  await waitForHydration(page);
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.waitForURL(onInstalledList, { timeout: 60_000 });
}

async function remove(page: Page, kind: string): Promise<void> {
  await page.goto(settings(kind));
  await waitForHydration(page);
  await page.getByRole("button", { name: "Force-delete…", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/^Reason/).fill("The made-up extension of a test.");
  await dialog.getByRole("button", { name: "Force-delete", exact: true }).click();
  await page.waitForURL(onArchivedList, { timeout: 60_000 });
}

test("a made-up extension is uploaded, upgraded, archived and removed", async ({ page }) => {
  test.setTimeout(540_000);

  // 1. UPLOAD.
  await upload(page, agentZip(OLD));
  await page.waitForURL(onAgentsList, { timeout: 90_000 });
  const first = await stored();
  expect(first.rows).toEqual([{ id: expect.any(String), status: "active", version: OLD }]);
  expect(first.access, "the upload stored who may use the agent").not.toBe("[]");
  await served();

  // 2. A FAILED UPGRADE KEEPS THE OLD VERSION, installed and working.
  await upload(page, agentZip(NEW, [{ name: "cinatra/project-template.json", content: "{" }]));
  await answerReplace(page);
  await expect(page.getByText(`so version ${OLD} stays installed`).first()).toBeVisible({ timeout: 120_000 });
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.getByTestId("extension-install-panel-picker")).toBeVisible();
  expect(await stored()).toEqual(first);
  await served();
  await asksForItsInput(page, OLD);

  // 3. THE UPGRADE: the same installation, the same access, the new version.
  await upload(page, agentZip(NEW));
  await answerReplace(page);
  await page.waitForURL(onAgentsList, { timeout: 120_000 });
  expect(await stored()).toEqual({ rows: [{ ...first.rows[0], version: NEW }], access: first.access });
  await served();
  await asksForItsInput(page, NEW);

  // 4. ARCHIVE, on the extension's own page. It leaves the agents page.
  await archive(page, "agent");
  expect((await stored()).rows).toEqual([{ ...first.rows[0], version: NEW, status: "archived" }]);
  await page.goto("/agents");
  await waitForHydration(page);
  await expect(page.locator(`a[href="/agents/${VENDOR}/${SLUG}-agent/new"]`)).toHaveCount(0);

  // 5. REMOVE, from the same page: nothing of it stays installed.
  await remove(page, "agent");
  expect(await stored()).toEqual({ rows: [], access: "[]" });
  if ((await cardStatus()) !== null) {
    await expect
      .poll(cardStatus, { timeout: 60_000, message: "the flow runtime no longer serves the agent" })
      .toBe(404);
  }
});

test("a made-up artifact is uploaded, upgraded, archived and removed", async ({ page }) => {
  test.setTimeout(300_000);
  await upload(page, artifactZip(OLD), "Artifact");
  await page.waitForURL(onInstalledList, { timeout: 90_000 });
  const { rows } = await stored(ARTIFACT);
  expect(rows).toEqual([{ id: expect.any(String), status: "active", version: OLD }]);

  await upload(page, artifactZip(NEW), "Artifact");
  await answerReplace(page);
  await page.waitForURL(onInstalledList, { timeout: 120_000 });
  expect((await stored(ARTIFACT)).rows).toEqual([{ ...rows[0], version: NEW }]);

  await archive(page, "artifact");
  expect((await stored(ARTIFACT)).rows).toEqual([{ ...rows[0], version: NEW, status: "archived" }]);
  await remove(page, "artifact");
  expect((await stored(ARTIFACT)).rows).toEqual([]);
});

test("the upload screen fits a 360 px wide window", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await page.goto("/configuration/extensions/upload");
  await waitForHydration(page);
  const right = (selector: string) =>
    page.locator(selector).evaluate((node) => node.getBoundingClientRect().right);
  // The tab strip ends at the page gutter; the header action ends within it.
  const gutter = await right('[data-conformance-id="upload-extension-screen"] [role="tabpanel"]:not([hidden])');
  expect(await right('[data-conformance-id="back-to-marketplace"]')).toBeLessThanOrEqual(gutter + 0.5);

  // The placeholder of the second field of the GitHub tab is read whole.
  await page.getByRole("tab", { name: "GitHub" }).click();
  const spare = await page.locator("#github-ref").evaluate((node) => {
    const field = node as HTMLInputElement;
    const { fontWeight, fontSize, fontFamily } = getComputedStyle(field, "::placeholder");
    const { paddingLeft, paddingRight } = getComputedStyle(field);
    const pen = document.createElement("canvas").getContext("2d")!;
    pen.font = `${fontWeight} ${fontSize} ${fontFamily}`;
    const room = field.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    return room - pen.measureText(field.placeholder).width;
  });
  expect(spare).toBeGreaterThanOrEqual(0);
  await page.getByRole("tab", { name: "File" }).click();

  // The whole name of a chosen package is read.
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "package.zip", mimeType: "application/zip", buffer: artifactZip(OLD) });
  const name = page.getByTestId("upload-resolved-name");
  await expect(name).toHaveText(ARTIFACT);
  expect(await name.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);

  // A resolved repository package, on the page that draws one without a download.
  await page.goto("/design-fixtures/conformance/upload");
  await waitForHydration(page);
  const panel = page.locator('[data-surface-id="upload-resolved-install-panel"]');
  for (const reading of ["upload-resolved-name", "upload-pinned-sha", "upload-resolved-source"]) {
    const line = panel.getByTestId(reading);
    await expect(line).toBeVisible();
    expect(await line.evaluate((node) => node.scrollWidth <= node.clientWidth), reading).toBe(true);
  }
});
