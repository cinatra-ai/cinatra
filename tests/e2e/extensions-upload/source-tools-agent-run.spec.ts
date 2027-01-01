/**
 * AN AGENT WRITTEN WITH THE SOURCE TOOLS, RUN TO ITS END UNDER THE INSTANCE'S
 * OWN NAMESPACE (cinatra#5568).
 *
 * An administrator's assistant writes a new agent on the started application
 * with the source tools, publishes it to the instance's package registry, and
 * the agent is then started and runs to its end on the job's flow runtime. The
 * instance carries a namespace of its own, not the first-party one, so an agent
 * that lands under the wrong name cannot pass: the registry, the flow runtime,
 * the agents page and the run are each read under the instance's name.
 *
 * WHAT RUNS, each through the product's own road:
 *   1. Connect: an MCP client registers itself, the signed-in administrator
 *      consents, and the client gets its token (the OAuth road of `/api/mcp`).
 *   2. Write: `agent_source_write`, `agent_source_write_files`,
 *      `agent_source_validate`, `agent_source_compile`. The package is sent
 *      under the first-party scope, which an assistant often writes; the tool
 *      puts it under the instance's namespace.
 *   3. Publish: `agent_source_publish`, to the registry, with the credential
 *      stored on the instance. The same call installs the agent and has the
 *      flow runtime load it.
 *   4. Start and end: the agent's Run link on `/agents`, its start input,
 *      "Run right after setup", the answer at its review step, and the stored
 *      output of the completed run. An agent package carries no skill of its
 *      own (cinatra#6316), so the run asks no Skills step first.
 *
 * WHAT THIS FILE PREPARES, and does not prove:
 *   - The registry: this repository's registry image with its own policy (only
 *     a signed-in user may publish), without the public npm uplink, in a
 *     container of this run on a free port.
 *   - The instance's identity: the row the setup wizard's name step writes,
 *     with the registry user made by the same function the step calls
 *     (src/app/setup/name/actions.ts). The step itself is not walked: in a
 *     development instance it registers at the fixed address 127.0.0.1:4873,
 *     which two jobs on one machine cannot share.
 *
 * THE HAND-OFF (cinatra#6316): with `E2E_SOURCE_TOOLS_HANDOFF` set, a passing
 * walk leaves its registry running and writes the agent's name, the registry's
 * container and the identity row it used to that file. The CI job then empties
 * the extension data folder, restarts the server and runs
 * source-tools-agent-after-restart.spec.ts against the same agent. The identity
 * row is put back here as always, so the other walks of this suite are
 * unaffected; the job writes the hand-off's row again before the restart.
 *
 * WHAT IT DOES NOT SHOW: an assistant that holds only the token. The tool calls
 * also carry the administrator's browser session, and the role is read there.
 *
 * The agent has no model step, so its run needs no model provider.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { Client } from "pg";

import { createNpmUser } from "../../../packages/registries/src/verdaccio/user-provisioning";
import { encryptSecret } from "../../../src/lib/instance-secrets";
import { REPO_ROOT } from "../config/base";
import {
  agentCardStatus,
  answerItsGate,
  appSchema,
  flowRuntimeHealth,
  GATE_OUTPUT,
  madeUpFlow,
  requireFlowRuntime,
  runRightAfterSetup,
  runUntil,
  START_INPUT,
  startWithItsInput,
  storedEndNodeOutputs,
} from "./agent-run-steps";

// Made up by this test. The slug carries a tag of this run, so a retry never
// meets the agent of an earlier attempt. The tag is in base 4: in base 36 the
// credential check took some names for a secret (cinatra#8214).
const NAMESPACE = "velmarsh";
const FIRST_PARTY = "cinatra-ai";
const SLUG = `tarnwick-${Date.now().toString(4)}w-agent`;
const PACKAGE = `@${NAMESPACE}/${SLUG}`;
const PACKAGE_VERSION = ["1", "0", "0"].join(".");
const INSTANCE_PAGE = "/configuration/environment?tab=instance";

// ---------------------------------------------------------------------------
// The registry of this run.
// ---------------------------------------------------------------------------
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

type Registry = { url: string; name: string; stop: () => void };

async function startRegistry(): Promise<Registry> {
  const image = /^\s+image:\s*(verdaccio\/verdaccio\S+)/m.exec(
    readFileSync(join(REPO_ROOT, "docker-compose.yml"), "utf8"),
  )?.[1];
  expect(image, "docker-compose.yml pins the registry image").toBeTruthy();
  const policy = readFileSync(join(REPO_ROOT, "docker/verdaccio/config.yaml"), "utf8")
    .replace(/^uplinks:\n(?:[ \t]+.*\n|\n)+/m, "")
    .replace(/^\s+proxy: .*\n/gm, "");
  expect(policy, "the registry policy names no other registry").not.toMatch(/^uplinks:|^\s+proxy:/m);
  expect(policy, "only a signed-in user may publish").toContain("publish: $authenticated");

  const dir = mkdtempSync(join(tmpdir(), "source-tools-registry-"));
  const config = join(dir, "config.yaml");
  writeFileSync(config, policy, { mode: 0o644 });
  const name = `source-tools-registry-${randomUUID()}`;
  const stop = () => {
    try {
      docker("rm", "-fv", name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    docker("run", "-d", "--name", name, "-p", "127.0.0.1::4873", "-v", `${config}:/verdaccio/conf/config.yaml:ro`, image!);
    const port = docker("port", name, "4873/tcp").split("\n")[0]!.split(":").pop();
    const url = `http://127.0.0.1:${port}`;
    await expect
      .poll(() => fetch(`${url}/-/ping`).then((r) => r.status, () => 0), {
        timeout: 120_000,
        message: "the registry of this run answers",
      })
      .toBe(200);
    return { url, name, stop };
  } catch (err) {
    stop();
    throw err;
  }
}

/** The versions the registry holds under a package name; empty when none. */
async function registryVersions(registryUrl: string, packageName: string): Promise<string[]> {
  const res = await fetch(`${registryUrl}/${packageName.replaceAll("/", "%2f")}`);
  if (res.status === 404) return [];
  expect(res.status, `the registry's read of ${packageName}`).toBe(200);
  return Object.keys(((await res.json()) as { versions?: Record<string, unknown> }).versions ?? {});
}

// ---------------------------------------------------------------------------
// The instance's identity row.
// ---------------------------------------------------------------------------
async function query<T extends Record<string, unknown>>(sql: string, values: unknown[]): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SUPABASE_DB_URL, connectionTimeoutMillis: 5_000 });
  await c.connect();
  try {
    return (await c.query<T>(sql, values)).rows;
  } finally {
    await c.end();
  }
}

async function readIdentityRow(): Promise<string | null> {
  const rows = await query<{ value: string }>(`SELECT value FROM ${appSchema()}.metadata WHERE key = $1`, [
    "instance_identity",
  ]);
  return rows[0]?.value ?? null;
}

async function writeIdentityRow(value: string | null): Promise<void> {
  if (value === null) {
    await query(`DELETE FROM ${appSchema()}.metadata WHERE key = $1`, ["instance_identity"]);
    return;
  }
  await query(
    `INSERT INTO ${appSchema()}.metadata (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    ["instance_identity", value],
  );
}

/** What the setup wizard's name step does: a registry user named like the
 *  namespace, and the identity row with that user's credential, encrypted. */
async function nameTheInstance(registryUrl: string): Promise<void> {
  const password = randomBytes(32).toString("base64url");
  const { token } = await createNpmUser({
    instanceNamespace: NAMESPACE,
    password,
    email: "source-tools-uat@local.test",
    registryUrl,
  });
  const tokenEnc = encryptSecret(token, "vendor.token");
  const passwordEnc = encryptSecret(password, "vendor.password");
  await writeIdentityRow(
    JSON.stringify({
      instanceNamespace: NAMESPACE,
      instanceDisplayName: "Velmarsh",
      instanceId: randomUUID(),
      tokenCiphertext: tokenEnc.ciphertext,
      tokenIv: tokenEnc.iv,
      tokenAlgo: "aes-256-gcm",
      passwordCiphertext: passwordEnc.ciphertext,
      passwordIv: passwordEnc.iv,
      registryUrl,
      firstPublishedAt: null,
      createdAt: new Date().toISOString(),
    }),
  );
}

// ---------------------------------------------------------------------------
// The assistant: an MCP client of the signed-in administrator.
// ---------------------------------------------------------------------------
type ToolCall = (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Register a client, have the signed-in administrator consent, and exchange
 *  the code: the OAuth road an assistant takes to `/api/mcp`. The source tools
 *  read the administrator role from the browser session, not from the token
 *  (packages/agents/src/mcp/registry.ts, `buildActorFromMcpContext`), so the
 *  calls are made in the session that gave the consent. */
async function connectAssistant(page: Page, baseURL: string): Promise<ToolCall> {
  const redirectUri = "http://127.0.0.1/source-tools-callback";
  const resource = `${baseURL}/api/mcp`;
  const oauth = `${baseURL}/api/auth/oauth2`;
  const headers = { Origin: baseURL };

  const registered = await page.request.post(`${oauth}/register`, {
    headers,
    data: {
      client_name: "Tarnwick assistant",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "openid mcp:connect",
    },
  });
  expect(registered.ok(), `client registration answered ${registered.status()}`).toBe(true);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = randomBytes(32).toString("base64url");
  const authorize = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: "openid mcp:connect",
    state: randomUUID(),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource,
  });
  await page.route(`${redirectUri}**`, (route) => route.fulfill({ status: 200, body: "connected" }));
  await page.goto(`/api/auth/oauth2/authorize?${authorize}`);
  await page.getByRole("button", { name: "Authorize access", exact: true }).click();
  await page.waitForURL((url) => url.href.startsWith(redirectUri));
  const code = new URL(page.url()).searchParams.get("code");
  expect(code, "the consent hands out a code").toBeTruthy();

  const exchanged = await page.request.post(`${oauth}/token`, {
    headers,
    form: {
      grant_type: "authorization_code",
      client_id: clientId,
      code: code!,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource,
    },
  });
  expect(exchanged.ok(), `the token exchange answered ${exchanged.status()}`).toBe(true);
  const { access_token: token } = (await exchanged.json()) as { access_token: string };

  let id = 0;
  return async (name, input) => {
    const res = await page.request.post(resource, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: input } },
      timeout: 180_000,
    });
    expect(res.status(), `${name} answered`).toBe(200);
    const { result, error } = (await res.json()) as {
      result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: unknown };
      error?: unknown;
    };
    expect(error, `${name}: protocol error`).toBeUndefined();
    expect(result?.isError ?? false, `${name}: ${JSON.stringify(result?.content)}`).toBe(false);
    const answer = result?.structuredContent ?? {};
    expect(answer.error, `${name}: refused`).toBeUndefined();
    return answer;
  };
}

// ---------------------------------------------------------------------------
test.describe("an agent written with the source tools", () => {
  let registry: Registry | null = null;
  let identityBefore: string | null = null;
  let identityReplaced = false;
  /** What the passing walk hands to the run after the restart (cinatra#6316). */
  let handoff: Record<string, unknown> | null = null;

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    requireFlowRuntime();
    registry = await startRegistry();
    identityBefore = await readIdentityRow();
    identityReplaced = true;
    await nameTheInstance(registry.url);
  });

  // The other walks of this suite meet the instance as they would without this
  // one, also after a failure or on a retry.
  test.afterAll(async () => {
    try {
      if (handoff) writeFileSync(process.env.E2E_SOURCE_TOOLS_HANDOFF!, JSON.stringify(handoff));
      if (identityReplaced) await writeIdentityRow(identityBefore);
    } finally {
      // A hand-off keeps the registry: the restart's boot rebuild fetches the agent from it.
      if (!handoff) registry?.stop();
    }
  });

  test("is published, started and run to its end under the instance's namespace", async ({ page, baseURL }) => {
    test.setTimeout(540_000);
    const agent = { vendor: NAMESPACE, name: SLUG };
    const underFirstParty = { vendor: FIRST_PARTY, name: SLUG };
    const registryUrl = registry!.url;
    const startAnswer = `tarnwick note for ${SLUG}`;
    const gateAnswer = `tarnwick verdict for ${SLUG}`;

    // The server keeps the identity it read for up to ten seconds
    // (src/lib/instance-identity-cache.ts), so the walk starts when the
    // instance's own page shows the namespace.
    await expect
      .poll(async () => (await (await page.request.get(INSTANCE_PAGE)).text()).includes(NAMESPACE), {
        timeout: 60_000,
        message: "the instance shows its namespace",
      })
      .toBe(true);
    await flowRuntimeHealth();
    expect(await agentCardStatus(agent), "the agent is not mounted before it is published").toBe(404);

    // 1. CONNECT.
    const call = await connectAssistant(page, baseURL!);

    // 2. WRITE.
    const written = await call("agent_source_write", { packageSlug: SLUG, content: madeUpFlow(SLUG) });
    expect(written.path).toBe(`extensions/${NAMESPACE}/${SLUG}/cinatra/oas.json`);
    const files = await call("agent_source_write_files", {
      packageSlug: SLUG,
      packageJson: JSON.stringify({
        name: `@${FIRST_PARTY}/${SLUG}`,
        version: PACKAGE_VERSION,
        description: "A made-up agent that carries a note and a verdict.",
        license: "Apache-2.0",
      }),
    });
    expect(files.nameNormalized).toEqual({ from: `@${FIRST_PARTY}/${SLUG}`, to: PACKAGE });
    // An agent package carries no SKILL.md (cinatra#6316): only package.json is written.
    expect(files.paths).toEqual({ packageJson: `extensions/${NAMESPACE}/${SLUG}/package.json` });
    const validated = await call("agent_source_validate", { packageSlug: SLUG });
    expect(validated).toMatchObject({ valid: true, errors: [] });
    await call("agent_source_compile", { packageSlug: SLUG });

    // 3. PUBLISH. The answer carries a warning when the flow runtime did not
    // load the agent, so none may be there.
    const published = await call("agent_source_publish", { packageSlug: SLUG });
    expect(published).toMatchObject({
      packageName: PACKAGE,
      packageVersion: PACKAGE_VERSION,
      registryUrl,
      published: true,
      alreadyPublished: false,
      detailPath: `/agents/${NAMESPACE}/${SLUG}/new`,
      wayflowReload: { ok: true },
    });
    expect(published.warnings, "the flow runtime loaded the agent").toBeUndefined();
    expect(await registryVersions(registryUrl, PACKAGE)).toEqual([PACKAGE_VERSION]);
    expect(await registryVersions(registryUrl, `@${FIRST_PARTY}/${SLUG}`)).toEqual([]);
    expect(await agentCardStatus(agent), "the flow runtime serves the agent under the namespace").toBe(200);
    expect(await agentCardStatus(underFirstParty), "and not under the first-party name").toBe(404);

    // 4. START AND END.
    const { runId, runPath } = await startWithItsInput(page, agent, startAnswer);
    expect(runPath).toBe(`/agents/${NAMESPACE}/${SLUG}/${runId}`);
    await runRightAfterSetup(page, runId, runPath);
    await answerItsGate(page, runId, runPath, gateAnswer);
    const done = await runUntil(page, runId, "completion", (r) => r.status === "completed", 180_000);
    expect(done.error).toBeNull();
    expect(JSON.parse(await storedEndNodeOutputs(runId)), "the run's stored output").toEqual({
      [START_INPUT]: startAnswer,
      [GATE_OUTPUT]: gateAnswer,
    });
    const ran = await query<{ package_name: string }>(
      `SELECT t.package_name FROM ${appSchema()}.agent_runs r
         JOIN ${appSchema()}.agent_templates t ON t.id = r.template_id
        WHERE r.id = $1`,
      [runId],
    );
    expect(ran).toEqual([{ package_name: PACKAGE }]);

    if (process.env.E2E_SOURCE_TOOLS_HANDOFF) {
      handoff = {
        namespace: NAMESPACE,
        slug: SLUG,
        packageName: PACKAGE,
        registryUrl,
        registryContainer: registry!.name,
        identity: await readIdentityRow(),
      };
    }
  });
});
