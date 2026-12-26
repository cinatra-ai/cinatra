import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { request as playwrightRequest } from "@playwright/test";

// ---------------------------------------------------------------------------
// Idempotent seed for the WordPress + Drupal assistant UATs.
//
// Creates one WordPress page + one Drupal node with deterministic content (a
// known title marker) so the assistant action-round-trip scenarios assert
// against fixed values. Idempotent: removes any prior UAT content by marker,
// then creates fresh. Seeded IDs are written to .uat/seed.json for the specs.
//
// Containers: cinatra-wordpress-1 (wp-cli) + cinatra-drupal-1 (drush). If a
// container is unreachable the setup throws with a clear message — the UAT
// suite must NOT silently pass against an unseeded stack.
//
// cinatra#410 / cinatra#2674 — the CMS side still holds a REAL per-site `cnx_`
// connect-site credential (backend-only, server-to-server, never in the browser),
// and at protocol 2 the per-user sign-in belongs entirely to the Cinatra frame.
// This setup ALSO (1) asserts dev-auto-setup pushed a real `cnx_` (not a legacy
// UUID) into the CMS widget config, (2) signs the deterministic dev UAT user in
// and saves a storageState for the Cinatra origin, and (3) warms the protocol-2
// ceremony routes so a cold compile cannot spend the popup's user activation.
// ---------------------------------------------------------------------------

export const WP_CONTAINER = process.env.UAT_WP_CONTAINER ?? "cinatra-wordpress-1";
export const DRUPAL_CONTAINER = process.env.UAT_DRUPAL_CONTAINER ?? "cinatra-drupal-1";
export const WP_TITLE = "Cinatra UAT Page";
export const DRUPAL_TITLE = "Cinatra UAT Article";
export const SEED_FILE = path.join(__dirname, ".uat", "seed.json");
// The folder of the dev boot's two handoff files, resolved against the
// repository root (the working directory the dev server runs in).
const DEV_FIXTURE_ACCOUNT_DIR = path.join(__dirname, "..", "..", "..", "data", "dev-fixture-account");
// dev-auto-setup writes the deterministic dev UAT user's IDENTITY here
// (gitignored). It never carries a password: the dev boot mints one per boot and
// writes it to the 0600 file below, which this suite reads when it was not
// handed the value through the setting. Mirrors
// DEV_FIXTURE_IDENTITY_FILE_RELATIVE in src/lib/dev-fixture-secret.ts.
export const DEV_ACTOR_FILE = path.join(DEV_FIXTURE_ACCOUNT_DIR, "identity.json");
// The setting the instance was started with, carrying the fixture account's
// password. Mirrors DEV_FIXTURE_PASSWORD_ENV in src/lib/dev-fixture-secret.ts.
export const DEV_FIXTURE_PASSWORD_ENV = "CINATRA_DEV_FIXTURE_PASSWORD";
// The 0600 file the dev boot writes that password to and names at startup —
// the boot NEVER prints the value, so this is where a run that was not handed
// one reads it. Mirrors DEV_FIXTURE_PASSWORD_FILE_RELATIVE in
// src/lib/dev-fixture-secret.ts.
export const DEV_FIXTURE_PASSWORD_FILE = path.join(DEV_FIXTURE_ACCOUNT_DIR, "password");
// The floor the dev boot applies to that value. Mirrors
// MIN_DEV_FIXTURE_PASSWORD_LENGTH in src/lib/dev-fixture-secret.ts: a shorter
// value is IGNORED by the boot, which mints its own instead, so a harness that
// accepted one here would type a password the instance never had.
export const MIN_DEV_FIXTURE_PASSWORD_LENGTH = 24;
// Saved Cinatra session for the dev UAT user (used by the hosted-login popup).
export const STORAGE_STATE_FILE = path.join(__dirname, ".auth", "state.json");

const CINATRA_BASE = process.env.E2E_WP_DRUPAL_BASE_URL ?? `http://localhost:${process.env.E2E_WP_DRUPAL_PORT ?? "3000"}`;

export type UatSeed = {
  wordpress: { pageId: string; title: string; editUrl: string; adminConfigUrl: string };
  drupal: { nodeId: string; title: string; viewUrl: string; adminConfigUrl: string };
};

// NOTHING IN THIS SETUP MAY BLOCK THE EVENT LOOP. It runs in the Playwright
// runner process, which is also the only reader of the dev server's output pipe
// (`webServer.stdout: "pipe"`). While the runner blocks, nobody empties that
// pipe; once it is full (about 150 log lines) the dev server stops inside its
// next log write, and with it the dev-auto-setup hooks this setup waits for.
// So every command and every wait here is awaited, never a `*Sync` call.
const execFileAsync = promisify(execFile);

async function sleepSeconds(seconds: number): Promise<void> {
  await delay(seconds * 1000);
}

async function dockerExec(container: string, argv: string[], retries = 5): Promise<string> {
  // The CMS entrypoints bootstrap in the background; a freshly-started container
  // may not have wp-cli/drush ready yet. Retry transient failures so the seed
  // doesn't race the bootstrap (CI also gates on readiness before this runs).
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const run = execFileAsync("docker", ["exec", container, ...argv], { encoding: "utf8" });
      run.child.stdin?.end();
      return (await run).stdout.trim();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleepSeconds(3);
    }
  }
  throw lastErr;
}

async function seedWordPress(): Promise<UatSeed["wordpress"]> {
  const wp = (args: string[]) => dockerExec(WP_CONTAINER, ["wp", ...args, "--allow-root"]);
  // Idempotent: delete any prior UAT page(s) by title, then create one.
  const existing = await wp(["post", "list", "--post_type=page", `--title=${WP_TITLE}`, "--field=ID", "--format=ids"]);
  for (const id of existing.split(/\s+/).filter(Boolean)) {
    await wp(["post", "delete", id, "--force"]);
  }
  const pageId = await wp([
    "post", "create",
    "--post_type=page",
    `--post_title=${WP_TITLE}`,
    "--post_content=Seeded deterministic content for the Cinatra UAT.",
    "--post_status=publish",
    "--porcelain",
  ]);
  return {
    pageId,
    title: WP_TITLE,
    editUrl: `/wp-admin/post.php?post=${pageId}&action=edit`,
    adminConfigUrl: "/wp-admin/options-general.php?page=cinatra",
  };
}

async function seedDrupal(): Promise<UatSeed["drupal"]> {
  const root = process.env.UAT_DRUPAL_ROOT ?? "/drupal/web";
  const drush = (args: string[]) => dockerExec(DRUPAL_CONTAINER, ["drush", `--root=${root}`, ...args]);

  // Disable Drupal JS/CSS AGGREGATION for the UAT (cinatra#2031). The Drupal
  // module attaches the widget bundle as a LOCAL library (`cinatra/bundle` →
  // `js/cinatra-widget.js`), so with aggregation ON — Drupal's install default in
  // a production-like container — core folds it into a hashed aggregate served
  // from `/sites/*/files/js/js_<hash>.js`, whose URL no longer contains
  // `cinatra-widget.js`. The drupal-fallback positive control aborts the bundle by
  // matching `/cinatra-widget\.js/`; under aggregation that glob never matches, so
  // the abort never fires (widgetBundleAborts == 0) even though the fallback
  // feature is correct — the exact CI-only anomaly the local (aggregation-OFF dev)
  // Drupal never reproduced. Serving the raw per-file asset makes the interception
  // deterministic across environments. Idempotent (config:set) + a cache rebuild so
  // no previously-aggregated markup/URL is served to the test.
  await drush(["config:set", "system.performance", "js.preprocess", "0", "-y"]);
  await drush(["config:set", "system.performance", "css.preprocess", "0", "-y"]);
  await drush(["cache:rebuild"]);

  // Idempotent: delete prior UAT node(s) by title, then create one via the
  // entity API (drush ev returns the new nid).
  const php = `
    $storage = \\Drupal::entityTypeManager()->getStorage('node');
    $ids = $storage->getQuery()->condition('title', '${DRUPAL_TITLE}')->accessCheck(FALSE)->execute();
    if ($ids) { $storage->delete($storage->loadMultiple($ids)); }
    $node = $storage->create([
      'type' => 'article',
      'title' => '${DRUPAL_TITLE}',
      'body' => ['value' => 'Seeded deterministic content for the Cinatra UAT.', 'format' => 'basic_html'],
      'status' => 1,
    ]);
    $node->save();
    print $node->id();
  `.replace(/\s+/g, " ").trim();
  const nodeId = await drush(["ev", php]);
  return {
    nodeId,
    title: DRUPAL_TITLE,
    viewUrl: `/node/${nodeId}`,
    adminConfigUrl: "/admin/config/services/cinatra",
  };
}

async function readWpOption(key: string): Promise<string> {
  try {
    return await dockerExec(WP_CONTAINER, ["wp", "option", "get", key, "--allow-root"], 0);
  } catch {
    return "";
  }
}

async function readDrupalSetting(key: string): Promise<string> {
  const root = process.env.UAT_DRUPAL_ROOT ?? "/drupal/web";
  try {
    return await dockerExec(
      DRUPAL_CONTAINER,
      ["drush", `--root=${root}`, "config:get", "cinatra.settings", key, "--format=string"],
      0,
    );
  } catch {
    return "";
  }
}

/**
 * Assert the CMS widget config was actually wired by `dev-auto-setup` (detached
 * on the webServer boot, so this POLLS). Asserts the EXACT browser-reachable
 * `cinatra_url` (not just non-empty — a container-only host.docker.internal
 * would let the bug pass) plus non-empty api_key + instance_id on both CMSs.
 * Fail-loud: the UAT must not run scenarios against an unwired widget.
 */
async function assertWidgetWired(): Promise<void> {
  const expectedUrl = `http://localhost:${process.env.E2E_WP_DRUPAL_PORT ?? "3000"}`;
  const maxAttempts = 30; // ~90s — dev-auto-setup is detached on boot.
  let last = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const wpUrl = await readWpOption("cinatra_url");
    const wpKey = await readWpOption("cinatra_api_key");
    const wpInstance = await readWpOption("cinatra_instance_id");
    const drUrl = await readDrupalSetting("cinatra_url");
    const drKey = await readDrupalSetting("api_key");
    const drInstance = await readDrupalSetting("instance_id");
    // cinatra#410 — the pushed key MUST be a real `cnx_` connect-site credential
    // (the legacy widget UUID 401s the shipped broker). Fail loud on a UUID so a
    // regression in dev-auto-setup's `cnx_` mint surfaces here, not as a silent
    // "Thinking…"/401 timeout deep in a spec.
    const wpKeyIsCnx = wpKey.startsWith("cnx_");
    const drKeyIsCnx = drKey.startsWith("cnx_");
    if (
      wpUrl === expectedUrl && wpKeyIsCnx && wpInstance !== "" &&
      drUrl === expectedUrl && drKeyIsCnx && drInstance !== ""
    ) {
      console.log(`[wp-drupal-uat] widget config wired (cinatra_url=${expectedUrl}; cnx_ keys+instance present on WP+Drupal)`);
      return;
    }
    last =
      `expected cinatra_url=${expectedUrl}; api_key must be a cnx_ connect-site credential\n` +
      `  WP:     url=${JSON.stringify(wpUrl)} key=${wpKey ? (wpKeyIsCnx ? "cnx_" : "set-NOT-cnx_") : "EMPTY"} instance=${wpInstance ? "set" : "EMPTY"}\n` +
      `  Drupal: url=${JSON.stringify(drUrl)} key=${drKey ? (drKeyIsCnx ? "cnx_" : "set-NOT-cnx_") : "EMPTY"} instance=${drInstance ? "set" : "EMPTY"}`;
    if (attempt < maxAttempts) await sleepSeconds(3);
  }
  throw new Error(
    `[wp-drupal-uat] widget config not wired after ${maxAttempts} attempts.\n  ${last}\n` +
      `  dev-auto-setup (src/lib/dev-auto-setup.ts) pushes cinatra_url/api_key/instance_id on each dev-server boot; ` +
      `the api_key MUST be a cnx_ connect-site credential (cinatra#410 dev mint).`,
  );
}

export type DevActor = { userId: string; orgId: string; email: string };

/**
 * The fixture account's password for this run. The dev boot mints one per boot,
 * writes it to a 0600 file beside the instance and names that file at startup —
 * it never prints the value. A run that was handed a USABLE value in the
 * environment uses exactly it (the boot uses it too); anything the boot would
 * itself have refused falls through to the file the running instance wrote.
 */
/** The password the running instance wrote beside itself, or null. */
function readDevFixturePasswordFile(): string | null {
  try {
    const value = readFileSync(DEV_FIXTURE_PASSWORD_FILE, "utf8").trim();
    return value === "" ? null : value;
  } catch {
    return null;
  }
}

export function readDevActorPassword(): string {
  // The setting first, but only when the BOOT would have used it too: a value
  // below the length floor is ignored by the server, which mints one and writes
  // it to the file instead, so preferring the setting there would sign in with
  // a password no account carries. Anything unusable falls through to the file.
  const supplied = process.env[DEV_FIXTURE_PASSWORD_ENV];
  const usable =
    typeof supplied === "string" && supplied.length >= MIN_DEV_FIXTURE_PASSWORD_LENGTH
      ? supplied
      : undefined;
  const value = usable ?? readDevFixturePasswordFile() ?? undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(
      `[wp-drupal-uat] the dev UAT account's password is not available. Set ${DEV_FIXTURE_PASSWORD_ENV} to ` +
        `the value the dev server was started with, or run this beside the instance that wrote ` +
        `${DEV_FIXTURE_PASSWORD_FILE}. The boot mints one per boot and writes it there; setting the ` +
        `variable before the boot chooses it instead. It is deliberately absent from ${DEV_ACTOR_FILE}.`,
    );
  }
  if (value.length < MIN_DEV_FIXTURE_PASSWORD_LENGTH) {
    throw new Error(
      `[wp-drupal-uat] ${DEV_FIXTURE_PASSWORD_ENV} is shorter than ${MIN_DEV_FIXTURE_PASSWORD_LENGTH} ` +
        `characters, so the dev server ignored it and minted its own password for this boot. Supply a value ` +
        `at least ${MIN_DEV_FIXTURE_PASSWORD_LENGTH} characters long to both the dev server and this suite.`,
    );
  }
  return value;
}

function readDevActor(): DevActor {
  let raw: string;
  try {
    raw = readFileSync(DEV_ACTOR_FILE, "utf8");
  } catch {
    throw new Error(
      `[wp-drupal-uat] dev UAT actor not found at ${DEV_ACTOR_FILE}. ` +
        `dev-auto-setup (ensureDevConnectActor) seeds it on the dev-server boot — ` +
        `ensure CINATRA_RUNTIME_MODE=development and the dev server booted before global-setup.`,
    );
  }
  return JSON.parse(raw) as DevActor;
}

/**
 * Sign the deterministic dev UAT user IN against the cinatra dev server and save
 * a storageState. The user + org are seeded server-side by dev-auto-setup; here
 * we only sign in (never sign up).
 *
 * WHAT THE SAVED SESSION IS FOR AT PROTOCOL 2. Its cookies are scoped to the
 * CINATRA instance origin — where the FRAME's sign-in popup opens — never to the
 * CMS admin origin the specs navigate to. So a popup opened by the frame may
 * land already authenticated and return itself without presenting a form. The
 * drive (`helpers.finishFrameSignIn`) handles BOTH outcomes and types the same
 * actor's identity from `DEV_ACTOR_FILE` — and this boot's password from
 * the environment — when the form does appear, so
 * neither path is assumed and the ceremony is real either way. The state is also
 * what lets the render-parity leg's same-site seam fetch read a thread it seeded
 * as this user.
 */
async function establishCinatraSession(actor: DevActor): Promise<void> {
  const password = readDevActorPassword();
  const ctx = await playwrightRequest.newContext({ baseURL: CINATRA_BASE });
  try {
    // The dev server is still churning through first-compile + background
    // extension registration when global-setup starts (a first GET can take
    // >40s on a CI runner), and a request landing in that window can die with
    // a socket-level ECONNRESET before any HTTP status exists (ci#61 — both
    // on-demand nightly proofs failed exactly here). Retry TRANSPORT errors
    // with a backoff; an HTTP response (any status) ends the retry loop and
    // is judged by the existing status check below.
    const maxAttempts = 10;
    let signIn: Awaited<ReturnType<typeof ctx.post>> | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        signIn = await ctx.post("/api/auth/sign-in/email", {
          data: { email: actor.email, password },
          headers: { Origin: CINATRA_BASE },
          failOnStatusCode: false,
        });
        break;
      } catch (err) {
        if (attempt === maxAttempts) throw err;
        console.log(
          `[wp-drupal-uat] sign-in POST transport error (attempt ${attempt}/${maxAttempts}): ${String(err)} — retrying in 6s`,
        );
        await sleepSeconds(6);
      }
    }
    if (!signIn) throw new Error("[wp-drupal-uat] sign-in POST never produced a response (unreachable)");
    if (!signIn.ok()) {
      throw new Error(
        `[wp-drupal-uat] dev UAT user sign-in failed (HTTP ${signIn.status()}). ` +
          `The user is seeded by dev-auto-setup (ensureDevConnectActor) — verify the dev server is on CINATRA_RUNTIME_MODE=development.`,
      );
    }
    // Pin the active org so the hosted page resolves membership against it.
    await ctx.post("/api/auth/organization/set-active", {
      data: { organizationId: actor.orgId },
      headers: { Origin: CINATRA_BASE },
      failOnStatusCode: false,
    });
    mkdirSync(path.dirname(STORAGE_STATE_FILE), { recursive: true });
    await ctx.storageState({ path: STORAGE_STATE_FILE });
    console.log(`[wp-drupal-uat] Cinatra session established for ${actor.email} (org ${actor.orgId}); storageState saved`);
  } finally {
    await ctx.dispose();
  }
}

/**
 * Warm every dev-server route the widget's ceremony + turn touch BEFORE the
 * specs run, so Next.js dev-mode first-compile latency is absorbed here instead
 * of inside a spec's assertion window — or, at protocol 2, inside the browser's
 * transient user activation (see the frame-route block below, which is the one
 * warm here that a spec cannot compensate for).
 *
 * Why this exists (observed on the 2026-07-11 dispatch run): under dev
 * cold-compile the first `POST /api/agents/{slug}/token` took 10.0s — at/over
 * the WP plugin broker's 10s server-to-server HTTP timeout — so the broker
 * returned its generic 502 and the widget surfaced "Could not obtain a Cinatra
 * session token (Could not reach the Cinatra instance…)" (spec 4, attempt 1).
 * On the retry the token minted fine but the FIRST CORS preflight
 * `OPTIONS /api/agents/{slug}/stream` took 26.9s (route first-compile), pushing
 * the sentinel render just past the 30s expect window (spec 4, retry). Both are
 * dev-compile artifacts, not plugin/product defects — production runs a built
 * server where these routes respond in well under a second, so the fix belongs
 * in the harness, not in the shipped plugin's timeout.
 *
 * Every warm request is side-effect-free: OPTIONS is a bare CORS preflight, the
 * POSTs carry no/invalid credentials so they terminate at auth (4xx) AFTER the
 * route module has compiled, and the GETs are read-only. Statuses are logged
 * but never asserted — compile warmth is the only goal; real behavior stays
 * proven by the specs.
 */
async function warmDevRoutes(): Promise<void> {
  const ctx = await playwrightRequest.newContext({ baseURL: CINATRA_BASE });
  try {
    const targets: Array<{ label: string; run: () => Promise<{ status(): number }> }> = [];
    // PROTOCOL-2 CEREMONY SURFACE (cinatra#2674) — the FRAME's own routes, the
    // hosted authorize page, and the sign-in page its popup lands on.
    //
    // THIS WARM IS LOAD-BEARING, NOT A TIMING NICETY. `runFrameSignIn` awaits
    // `POST /api/widget-auth/frame/init` and THEN calls `window.open`. A browser
    // grants transient user activation for a couple of seconds after the click,
    // so a cold first compile of that route SPENDS the activation and the popup
    // is BLOCKED outright — the frame reports `popup_blocked`, drops back to its
    // signed-out card, and the ceremony fails with no HTTP error anywhere to
    // explain it. Measured on the host2 lane: a cold
    // `/api/widget-auth/frame/token` took 22.4s. Warming these here moves that
    // compile out of the activation window.
    //
    // The RETIRED pair (`/api/widget-auth/{init,token}`) is deliberately NOT
    // warmed: it answers 410 Gone, nothing in the suite may call it, and warming
    // a route the drive must never touch would only make a regression that DID
    // touch it faster rather than louder.
    targets.push(
      { label: "POST /api/widget-auth/frame/init", run: () => ctx.post("/api/widget-auth/frame/init", { data: {}, failOnStatusCode: false, timeout: 120_000 }) },
      { label: "POST /api/widget-auth/frame/token", run: () => ctx.post("/api/widget-auth/frame/token", { data: {}, failOnStatusCode: false, timeout: 120_000 }) },
      { label: "GET /widget-auth", run: () => ctx.get("/widget-auth?txn=warmup", { failOnStatusCode: false, timeout: 120_000 }) },
      { label: "GET /sign-in", run: () => ctx.get("/sign-in", { failOnStatusCode: false, timeout: 120_000 }) },
    );
    // S5 unified assistant-broker surface (cinatra#1221/#1998/#2029) — the routes
    // the cutover widget actually drives. Warm the client-side negotiate GET, the
    // turn POST + its CORS preflight (broker-auth branch), and the /embed/assistant
    // page the widget frames (also the fallback's reachability-probe target). These
    // are single compiled modules (not per-[agentSlug]), so warm them ONCE. The
    // legacy per-agent /capabilities + /stream warms are dropped: those routes were
    // deleted (cinatra#1991).
    const uatWpOrigin = process.env.UAT_WP_BASE_URL ?? "http://localhost:8080";
    targets.push(
      { label: "GET /api/assistants/chat/capabilities", run: () => ctx.get("/api/assistants/chat/capabilities", { failOnStatusCode: false, timeout: 120_000 }) },
      {
        label: "OPTIONS /api/assistants/chat",
        run: () =>
          ctx.fetch("/api/assistants/chat", {
            method: "OPTIONS",
            headers: {
              Origin: uatWpOrigin,
              "Access-Control-Request-Method": "POST",
              "Access-Control-Request-Headers": "authorization,content-type,x-cinatra-widget-user-token",
            },
            failOnStatusCode: false,
            timeout: 120_000,
          }),
      },
      {
        label: "POST /api/assistants/chat",
        run: () =>
          ctx.post("/api/assistants/chat", {
            headers: {
              Authorization: "Bearer cit_warmup-invalid",
              "X-Cinatra-Widget-User-Token": "cwu_warmup-invalid",
              Origin: uatWpOrigin,
            },
            data: { threadId: "warmup", messages: [{ role: "user", content: "warm" }], assistant: "wordpress" },
            failOnStatusCode: false,
            timeout: 120_000,
          }),
      },
      { label: "GET /embed/assistant", run: () => ctx.get("/embed/assistant?assistant=wordpress&instanceId=warmup", { failOnStatusCode: false, timeout: 120_000 }) },
    );
    // Per-agent surface. Only the short-lived cit_ MINT survives on the per-agent
    // route family (POST /api/agents/{slug}/token — unchanged by the S5 cutover,
    // cinatra#1221). The dynamic [agentSlug] segments share one compiled module,
    // but warm both slugs anyway: first-hit per-agent work (extension service
    // registration) also shows up as multi-second latency in run logs.
    for (const slug of ["wordpress-content-editor", "drupal-content-editor"] as const) {
      targets.push(
        {
          label: `POST /api/agents/${slug}/token`,
          run: () =>
            ctx.post(`/api/agents/${slug}/token`, {
              headers: { Authorization: "Bearer warmup-invalid", Origin: CINATRA_BASE },
              data: { contractVersion: "v1" },
              failOnStatusCode: false,
              timeout: 120_000,
            }),
        },
      );
    }
    for (const target of targets) {
      const startedAt = Date.now();
      try {
        const res = await target.run();
        console.log(`[wp-drupal-uat] warm ${target.label} -> HTTP ${res.status()} in ${Date.now() - startedAt}ms`);
      } catch (err) {
        // A transport failure here must not fail the suite setup — the specs
        // will surface any real breakage. Log it: a warm miss explains a later
        // cold-compile latency spike.
        console.log(`[wp-drupal-uat] warm ${target.label} FAILED after ${Date.now() - startedAt}ms: ${String(err)}`);
      }
    }
  } finally {
    await ctx.dispose();
  }
}

export default async function globalSetup(): Promise<void> {
  const seed: UatSeed = {
    wordpress: await seedWordPress(),
    drupal: await seedDrupal(),
  };
  mkdirSync(path.dirname(SEED_FILE), { recursive: true });
  writeFileSync(SEED_FILE, JSON.stringify(seed, null, 2));
  console.log(`[wp-drupal-uat] seeded WP page #${seed.wordpress.pageId} + Drupal node #${seed.drupal.nodeId}`);
  await assertWidgetWired();
  // The hosted-login popup needs a logged-in Cinatra session (member of the
  // connect-site's org). Sign the dev UAT user in + save the storageState.
  await establishCinatraSession(readDevActor());
  // Absorb dev-server first-compile latency BEFORE any spec's timing window.
  await warmDevRoutes();
}
