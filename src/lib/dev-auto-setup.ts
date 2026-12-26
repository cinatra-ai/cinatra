import "server-only";

// -----------------------------------------------------------------------------
// Dev-only, VENDOR-NEUTRAL provisioning ORCHESTRATION SHELL (cinatra#976, epic
// #978 wave W-D).
//
// Core owns the MECHANISM; the connector owns its vendor provisioning. This
// module no longer contains a single vendor-named block: the vendor-specific
// imperative provisioning that used to live here has
// moved into the OWNING connector repos behind the `cinatra.devSetup` manifest
// hook (the `ExtensionDevSetupModule` SDK contract landed by PR #1026). The
// shell now:
//   1. iterates the MATERIALIZED extensions checkout (`extensions/<vendor>/<slug>`),
//   2. reads `cinatra.devSetup` from each package.json — mirroring the
//      declarative `cinatra.devFixtures` discovery in `dev-fixture-seeder.ts`
//      (deliberately NOT carried through the normalized/generated records),
//   3. dynamically imports each hook module, structurally guards it with
//      `isExtensionDevSetupModule`, and
//   4. invokes `runDevSetup(ctx)` IDEMPOTENTLY, soft-failing per connector so a
//      single docker/credential hiccup never blocks dev boot.
//
// The docker fixtures themselves (the CMS fixtures under `docker/`, the
// entrypoints, the e2e UAT) stay core-for-now as the integration harness
// (epic #978 doctrine (e)) — explicitly OUT OF SCOPE to move here.
//
// Idempotent. Soft-fails (logs + returns a status object) — NEVER throws — so
// app boot is never blocked. Strictly dev-gated: every powerful helper below
// (docker exec, HTTP probes, the `cnx_` mint) refuses outside
// `CINATRA_RUNTIME_MODE==="development"`, restricts docker exec to the cinatra
// compose-project container allowlist, validates probe targets are loopback,
// uses argv-based `spawnSync` (NO shell-string interpolation), and never logs a
// credential — the runtime constraints codex flagged on the #1026 contract.
// -----------------------------------------------------------------------------

import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import {
  isExtensionDevSetupModule,
} from "@cinatra-ai/sdk-extensions";
import type {
  ExtensionDevSetupContext,
  ExtensionDevSetupHelpers,
  ExtensionDevSetupStatus,
} from "@cinatra-ai/sdk-extensions";
import type { AgentAuthPolicy } from "@cinatra-ai/agents/auth-policy";
import { FIRST_PARTY_VENDOR } from "@cinatra-ai/agents/agent-source-dirs";
import { HOST_CONNECTOR_SERVICE_CAPABILITIES } from "@cinatra-ai/sdk-extensions/internal";
import { normalizeConcreteOrigin } from "@cinatra-ai/streams/origin-policy";
import { providersForCaller, resolveCapabilityProviders } from "@/lib/extension-capabilities-registry";
import {
  devReownRefusedFixtureConnection,
  getDevInstallConnectionOwner,
  getExternalMcpServerByIdFresh,
  resolveExternalMcpServerBearer,
  type ExternalMcpServerRecord,
  setDevActorForExternalMcp,
} from "@/lib/external-mcp-registry";
import { getMcpPublicBaseUrl } from "@cinatra-ai/mcp-server/credentials";
import { GENERATED_DEV_SETUP_MODULES } from "@/lib/generated/extensions.server";
import { isDegradedExtensionLoad } from "@/lib/extension-load-guard";
import { listConnectorDescriptors } from "@cinatra-ai/connectors-catalog/descriptors.mjs";
import { setExtensionInstallAccess } from "@cinatra-ai/extensions/install-access-contract";
import {
  installExtensionManifest,
  recordExtensionAccessDeclaration,
} from "@cinatra-ai/extensions/lifecycle-primitive";
import { connectorAccessVisibilityTier } from "@cinatra-ai/sdk-extensions/access-config";
import { readConnectorAccessDeclarationFromStore } from "@/lib/connector-access-config-host";
import { runPostgresQueriesSync } from "@/lib/postgres-sync";
import { getPostgresConnectionString, postgresSchema } from "@/lib/database";
import { randomUUID } from "node:crypto";
import { auth } from "@/lib/auth";
import { ensureBetterAuthMembershipRow } from "@/lib/better-auth-membership-bootstrap";
import { DEV_UAT_FIXTURE_USER_TYPE } from "@/lib/initial-admin-bootstrap-policy";
import {
  devFixtureSeedingAllowed,
  printDevFixtureSecretOnce,
  removeDevFixturePasswordFile,
  resolveDevFixturePassword,
  writeDevFixtureIdentityFile,
  retireDevFixturePassword,
  rotateDevFixturePassword,
  type DevFixtureCredentialStore,
} from "@/lib/dev-fixture-secret";
import { ensureDefaultOrganizationRow } from "@/lib/default-organization-bootstrap";
import { type ConnectClient, upsertConnectSiteAndMintCredential } from "@/lib/connect-provisioning";
import { isPreviewInstance } from "@/lib/install-profile";

type Status =
  | { status: "created"; siteUrl: string; detail?: string }
  | { status: "already-wired"; siteUrl: string; detail?: string }
  | { status: "skipped"; reason: string }
  | { status: "error"; reason: string };

// ---------------------------------------------------------------------------
// Dev gate + host-provided imperative IO helpers (the `ExtensionDevSetupHelpers`
// surface a connector hook receives on its context).
// ---------------------------------------------------------------------------

// Strict dev gate (exact-equality, NOT the default-development getAppRuntimeMode):
// every powerful helper + the `cnx_` mint is refused outside development.
//
// This is the RUNTIME ARM of the shared seeding rule, not a second reading of
// it: `devFixtureSeedingAllowed` given nothing but the runtime is exactly the
// exact-equality gate this has always been, and the fixture-seeding path below
// calls the SAME function with the exposure signals filled in. One rule, one
// place it is written down.
function isStrictDevelopmentRuntime(): boolean {
  return devFixtureSeedingAllowed({
    runtimeMode: process.env.CINATRA_RUNTIME_MODE,
    nodeEnv: process.env.NODE_ENV,
  }).allowed;
}

// Container allowlist — the docker exec / ps helpers only ever touch containers
// that match the docker-compose PROJECT NAMING CONVENTION of the cinatra dev
// stack: `cinatra-<service>-<replicaIndex>` (e.g. `cinatra-<service>-1`,
// `cinatra-<service>-proxy-1`). A vendor-neutral shell names no specific container;
// it constrains the STRUCTURE — the fixed `cinatra-` project prefix, one or
// more lowercase service segments, and a REQUIRED trailing numeric replica
// index — so a connector hook can never drive an arbitrary container (a bare
// `cinatra-<word>` with no replica index is rejected). Anchored, bounded, one
// character class per segment → ReDoS-safe.
function isAllowedDevContainer(name: string): boolean {
  return /^cinatra-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+$/.test(name);
}

/**
 * True ONLY when the URL is an `http:`/`https:` LOOPBACK origin — the gate every
 * dev probe applies before invoking `curl`. Stricter than the contract helper
 * `isLocalhostUrl` (which is loopback-host-only): it also pins the scheme so a
 * `file://localhost/...` (or any other curl-supported loopback scheme) can
 * never reach `curl`.
 */
function isLoopbackHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  } catch {
    return false;
  }
  return isLocalhostUrl(url);
}

/**
 * True when the URL's host is a loopback address. Used to HARD-GATE dev probes
 * to localhost — the dev shell must never reach a non-loopback origin.
 * `new URL("http://[::1]:p").hostname` returns "[::1]" (brackets kept), so
 * strip the brackets before comparing.
 */
function isLocalhostUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    const host = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
    return ["localhost", "127.0.0.1", "::1"].includes(host);
  } catch {
    return false;
  }
}

/**
 * Strip trailing slashes via a LINEAR char-index trim. The anchored greedy
 * `/\/+$/` is polynomial-ReDoS on input with many trailing slashes (CodeQL
 * `js/polynomial-redos`, high) — the codebase has standardised on this linear
 * form. Never use `/\/+$/`.
 */
export function trimTrailingSlashes(input: string): string {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 47) end--; // 47 = "/"
  return input.slice(0, end);
}

/** Resolve after `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `curl`-based liveness probe that succeeds ONLY on a 2xx (a `curl -f`-style
 * hard probe). argv-based `spawnSync` (NO shell string) so a URL never passes
 * through shell interpolation, and loopback-gated so the dev shell never probes
 * a non-localhost origin. All inputs are controlled (`http://localhost:<port>/`).
 */
function probeHttp(url: string, timeoutSeconds = 3): boolean {
  if (!isLoopbackHttpUrl(url)) return false;
  const r = spawnSync(
    "curl",
    ["-fsS", "-o", "/dev/null", "--max-time", String(timeoutSeconds), url],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return r.status === 0;
}

/**
 * Liveness probe that succeeds when the HTTP server ANSWERS — including a
 * redirect / 403 / 5xx — not only on a 2xx. A freshly installed fixture serves
 * a non-2xx for a window after install (and right after a container restart)
 * even though the server is genuinely up. We therefore treat ANY HTTP response
 * as reachable and only count a connection refusal / timeout / DNS failure as
 * unreachable. Loopback-gated + argv-based (no shell interpolation).
 *
 * `curl -sS -o /dev/null -w %{http_code}` exits 0 on any received response;
 * it prints "000" when no HTTP response was received at all → treat as
 * unreachable.
 */
export function probeHttpAnswered(url: string, timeoutSeconds = 3): boolean {
  if (!isLoopbackHttpUrl(url)) return false;
  const r = spawnSync(
    "curl",
    ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", String(timeoutSeconds), url],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) return false;
  const code = (r.stdout ?? "").trim();
  return code !== "" && code !== "000";
}

/**
 * Resilient reachability probe with bounded linear backoff. A container can be
 * ready internally while its external HTTP endpoint is still settling; a
 * one-shot probe that fires at boot too early would skip wiring permanently for
 * that boot. Polls `probeHttpAnswered` up to `attempts` times, sleeping
 * `delayMs` between tries, and returns true as soon as the server answers.
 * Dev-only timing helper; idempotent; secret-safe (probes a controlled
 * localhost URL, never logs credentials).
 */
export async function probeHttpReachableWithRetry(
  url: string,
  { attempts = 12, delayMs = 2500, timeoutSeconds = 3 }: { attempts?: number; delayMs?: number; timeoutSeconds?: number } = {},
): Promise<boolean> {
  const total = Math.max(1, attempts);
  for (let i = 0; i < total; i++) {
    if (probeHttpAnswered(url, timeoutSeconds)) return true;
    if (i < total - 1) await sleep(delayMs);
  }
  return false;
}

/** True when a docker container with EXACTLY this name is running. Container
 * name is allowlist-validated (cinatra compose project) and passed argv-based —
 * never a shell string. */
function probeDockerContainer(name: string): boolean {
  if (!isAllowedDevContainer(name)) return false;
  const r = spawnSync(
    "docker",
    ["ps", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (r.status !== 0) return false;
  return (r.stdout ?? "").trim() === name;
}

/**
 * `docker exec <container> <argv...>` in capture mode (combined stdout+stderr).
 * The powerful hook helper — HARD-GATED:
 *   - dev-mode only (refuses outside `CINATRA_RUNTIME_MODE==="development"`),
 *   - container name allowlist (cinatra compose project only),
 *   - argv-based `spawnSync` — credential material in `argv` NEVER passes
 *     through shell interpolation,
 *   - returns the exit code + combined output; never throws; never LOGS the
 *     argv/output (a CMS command line can embed a credential).
 * A gate miss returns a fixed non-zero code so the hook soft-skips.
 */
function dockerExecCapture(container: string, argv: string[]): { code: number; out: string } {
  if (!isStrictDevelopmentRuntime()) return { code: -1, out: "" };
  if (!isAllowedDevContainer(container)) return { code: -1, out: "" };
  if (!Array.isArray(argv) || argv.some((a) => typeof a !== "string")) return { code: -1, out: "" };
  const r = spawnSync("docker", ["exec", container, ...argv], {
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { code: r.status ?? -1, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

/**
 * Browser-reachable Cinatra origin for the CMS widget config.
 *
 * The widget bundle + SSE stream are loaded by the admin's BROWSER (on the
 * host), so the configured `cinatra_url` must resolve from the host —
 * `http://localhost:${PORT}`, NOT a container-only `host.docker.internal`.
 * `scripts/dev-server.mjs` lifts `.env.local` PORT into process.env, so this
 * tracks the actual dev-server port.
 */
function cinatraBrowserBaseUrl(): string {
  return `http://localhost:${process.env.PORT ?? "3000"}`;
}

// The host-owned helper bundle every devSetup hook receives on its context.
const DEV_SETUP_HELPERS: ExtensionDevSetupHelpers = {
  dockerExecCapture,
  probeDockerContainer,
  probeHttp,
  probeHttpReachableWithRetry,
  isLocalhostUrl,
  trimTrailingSlashes,
  reownRefusedFixtureConnection: handOverRefusedFixtureConnection,
};

// ---------------------------------------------------------------------------
// devSetup hook discovery + orchestration.
// ---------------------------------------------------------------------------

const tag = "[dev-auto-setup]";

type DeclaringDevSetupExtension = {
  packageName: string;
  /** Package-relative `cinatra.devSetup` path (e.g. `./src/dev-setup`), or
   * null when the connector was named by the generated loader map. */
  devSetupPath: string | null;
};

/**
 * Discover dev-checkout extensions that declare `cinatra.devSetup`. Mirrors
 * `dev-fixture-seeder.discoverDeclaringExtensions`: reads each materialized
 * `extensions/<vendor>/<slug>/package.json`, keeps the ones declaring a
 * string `cinatra.devSetup`. A malformed / absent package.json is skipped
 * (dev boot stays unblocked).
 *
 * cinatra#4098: an IMAGE has no `extensions/` checkout — its extensions are
 * compiled in — so when that folder does not exist the connectors are the
 * keys of the generated loader map, which names exactly the connectors that
 * declare `cinatra.devSetup`. Only a boot the auto-setup gate admits (strict
 * development or a preview instance) reaches this reading; a production
 * deployment returns before it. Any other read failure of the folder still
 * yields [].
 */
async function discoverDevSetupExtensions(): Promise<DeclaringDevSetupExtension[]> {
  const root = path.join(process.cwd(), "extensions");
  const out: DeclaringDevSetupExtension[] = [];
  let vendors: string[];
  try {
    vendors = await readdir(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") return out;
    return Object.keys(GENERATED_DEV_SETUP_MODULES).map((packageName) => ({
      packageName,
      devSetupPath: null,
    }));
  }
  for (const vendor of vendors) {
    let slugs: string[];
    try {
      slugs = await readdir(path.join(root, vendor));
    } catch {
      continue;
    }
    for (const slug of slugs) {
      const pkgPath = path.join(root, vendor, slug, "package.json");
      let pkg: Record<string, unknown>;
      try {
        pkg = JSON.parse(await readFile(pkgPath, "utf8")) as Record<string, unknown>;
      } catch {
        continue;
      }
      const name = typeof pkg.name === "string" ? pkg.name : null;
      const cinatra = (pkg.cinatra ?? null) as Record<string, unknown> | null;
      const devSetupPath =
        cinatra && typeof cinatra.devSetup === "string" ? cinatra.devSetup : null;
      if (!name || !devSetupPath) continue;
      out.push({ packageName: name, devSetupPath });
    }
  }
  return out;
}

/** The id of the workspace server a hook may read: one per full package name. */
function devWorkspaceServerId(packageName: string): string {
  const prefix = `@${FIRST_PARTY_VENDOR}/`;
  const suffix = "-connector";
  const name = packageName.startsWith(prefix) && packageName.endsWith(suffix)
    ? packageName.slice(prefix.length, -suffix.length)
    : packageName;
  return `${name}-workspace`;
}

/**
 * Build the dev-only `ExtensionDevSetupContext` the host shell hands to a
 * connector's `runDevSetup`. `capabilities` wraps the host's real per-process
 * capability registry (so a hook resolves `@cinatra-ai/host:*` services + the
 * connector-authored `nango-system` surface); `helpers` is the host-owned IO
 * bundle; `mintDevConnectCredential` + `browserBaseUrl` carry the host-seeded
 * dev-actor affordances the CMS hooks need.
 */
function buildDevSetupContext(packageName: string, isRunning: () => boolean): ExtensionDevSetupContext {
  const logPrefix = `[dev-auto-setup:${packageName}]`;
  // A boot is nobody's call. Only this hook's own service names the owner
  // of the connections the boot makes, and only while the hook runs.
  const owner = getDevInstallConnectionOwner();
  const serverId = devWorkspaceServerId(packageName);
  const refusal = "Development setup can only use its own workspace server.";
  return {
    capabilities: {
      // cinatra#5317: a hook changes connections only under a key its connector owns.
      resolveProviders: (capability: string) => {
        const providers = providersForCaller(capability, resolveCapabilityProviders(capability), packageName);
        if (!owner || capability !== HOST_CONNECTOR_SERVICE_CAPABILITIES.externalMcpRegistry) return providers;
        return providers.map((provider) => ({
          ...provider,
          impl: {
            ...(provider.impl as object),
            async resolveBearer(row: ExternalMcpServerRecord) {
              if (!isRunning()) throw new Error("Development setup hook has ended.");
              // The boot owner applies only to this connector's workspace server.
              // The stored row determines its scope and connection.
              if (row.id !== serverId) throw new Error(refusal);
              const stored = getExternalMcpServerByIdFresh(serverId);
              if (stored?.scope !== "workspace") throw new Error(refusal);
              return resolveExternalMcpServerBearer(stored, { ...owner, authSource: "worker" });
            },
          },
        }));
      },
    },
    helpers: DEV_SETUP_HELPERS,
    log: (message: string) => console.log(`${logPrefix} ${message}`),
    // Host-gated `cnx_` mint (strictly dev + loopback; see the impl below).
    // `client` is opaque to the shell — the connector names its own CMS client.
    mintDevConnectCredential: (client: string, widgetOrigin: string) =>
      mintDevConnectCredential(cachedDevActor, client, widgetOrigin),
    browserBaseUrl: cinatraBrowserBaseUrl(),
  };
}

type DevSetupHookResult = { packageName: string; status: ExtensionDevSetupStatus };

/**
 * Discover + invoke every connector `cinatra.devSetup` hook idempotently.
 * Soft-fail per connector: a missing generated loader, an import failure, a
 * missing/malformed hook, or a throwing `runDevSetup` is captured as an
 * `error`/`skipped` status and never blocks the other hooks or dev boot.
 *
 * The hook module is resolved from the generated `GENERATED_DEV_SETUP_MODULES`
 * map — one LITERAL `import("<pkg>/src/dev-setup")` per declaring connector,
 * emitted by scripts/extensions/generate-extension-manifest.mjs. This is the
 * ONLY Turbopack-analyzable shape: a runtime-COMPUTED specifier throws "Cannot
 * find module … as expression is too dynamic" under Turbopack (the default
 * `pnpm dev` path), which silently skipped EVERY hook + fixture before this fix
 * (cinatra#976/#1029). On-disk discovery still drives WHICH connectors run (so
 * prod, with no `extensions/` checkout, stays a clean no-op).
 *
 * EVERY failure branch logs LOUDLY (console.error, names the connector) so a
 * future regression can never fail silently again.
 */
async function runDevSetupHooks(): Promise<DevSetupHookResult[]> {
  const declaring = await discoverDevSetupExtensions();
  const results: DevSetupHookResult[] = [];
  for (const ext of declaring) {
    const entry = GENERATED_DEV_SETUP_MODULES[ext.packageName];
    if (!entry) {
      // A connector declares `cinatra.devSetup` on disk but the generated map
      // has no loader for it — a stale/out-of-date generated tree. LOUD: this
      // is exactly the silent-skip class the static map was built to kill.
      // Regenerate: node scripts/extensions/generate-extension-manifest.mjs
      const reason = `no generated devSetup loader for ${ext.packageName} — GENERATED_DEV_SETUP_MODULES is stale; regenerate the extension manifest`;
      console.error(`[dev-auto-setup:${ext.packageName}] ✗ ${reason}`);
      const status: ExtensionDevSetupStatus = { status: "error", reason };
      results.push({ packageName: ext.packageName, status });
      logDevSetupStatus(ext.packageName, status);
      continue;
    }
    let mod: unknown;
    try {
      mod = await entry.load();
    } catch (err) {
      const reason = `devSetup import failed (${ext.packageName}): ${err instanceof Error ? err.message : String(err)}`;
      console.error(`[dev-auto-setup:${ext.packageName}] ✗ ${reason}`);
      const status: ExtensionDevSetupStatus = { status: "error", reason };
      results.push({ packageName: ext.packageName, status });
      logDevSetupStatus(ext.packageName, status);
      continue;
    }
    if (isDegradedExtensionLoad(mod)) {
      // The guardedOptional loader resolved the standardized degraded result —
      // the connector's devSetup module is absent post-build. For an on-disk
      // dev connector this is an integrity mismatch, NOT an expected no-op:
      // record an error + log loudly (never silently skip the fixture).
      const reason = `devSetup module absent for on-disk connector ${ext.packageName} (${mod.reason})`;
      console.error(`[dev-auto-setup:${ext.packageName}] ✗ ${reason}`);
      const status: ExtensionDevSetupStatus = { status: "error", reason };
      results.push({ packageName: ext.packageName, status });
      logDevSetupStatus(ext.packageName, status);
      continue;
    }
    if (!isExtensionDevSetupModule(mod)) {
      const reason = `devSetup module has no runDevSetup entry (${ext.packageName})`;
      console.error(`[dev-auto-setup:${ext.packageName}] ✗ ${reason}`);
      const status: ExtensionDevSetupStatus = { status: "skipped", reason };
      results.push({ packageName: ext.packageName, status });
      logDevSetupStatus(ext.packageName, status);
      continue;
    }
    let status: ExtensionDevSetupStatus;
    let running = true;
    try {
      status = await mod.runDevSetup(buildDevSetupContext(ext.packageName, () => running));
    } catch (err) {
      // A hook is contract-bound never to throw (it soft-fails by returning a
      // status). A throw is a contract violation — and its message can carry
      // lower-layer docker/provider text that may embed a credential, so we
      // surface only a FIXED host-owned reason (SECRET BOUNDARY), never the raw
      // message. The stack is written to console.error (dev terminal) at a
      // debug level for the connector author, tagged, never as the returned
      // reason.
      console.error(`[dev-auto-setup:${ext.packageName}] devSetup hook threw (contract violation):`, err instanceof Error ? err.name : "unknown");
      status = { status: "error", reason: "devSetup hook threw (contract violation; hooks must soft-fail)" };
    } finally {
      running = false;
    }
    results.push({ packageName: ext.packageName, status });
    logDevSetupStatus(ext.packageName, status);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Connector access dev fixture seed (CANONICAL, vendor-NEUTRAL — kept in core).
//
// On first user registration (or first runDevAutoSetup invocation in dev
// mode), find the earliest-created user, look up their primary org, and seed
// the UNIFORM polymorphic access rows per connector descriptor: one org-owned
// `installed_extension` (kind='connector') + one `extension_access_policy`.
// The seed policy derives from each connector's OWN materialized
// `cinatra/config.json`, read through the SAME host reader + SDK validator the
// prod install pipeline uses. This iterates the connector DESCRIPTORS
// generically — it names no vendor — so it stays core.
// ---------------------------------------------------------------------------

function policyForVisibility(visibility: "admin" | "workspace"): AgentAuthPolicy {
  // Multi-scope W1: visibility fields are non-empty token arrays.
  return {
    runListVisibility: [visibility],
    runDataVisibility: [visibility],
    runExecuteVisibility: [visibility],
    allowRunSharing: false,
  };
}

// The earliest-created user of any kind: the connector access seed's owner.
const EARLIEST_USER_SQL = `SELECT id FROM public."user" ORDER BY "createdAt" ASC LIMIT 1`;

// The instance's FIRST ADMINISTRATOR (cinatra#4112): the earliest-created REAL
// PERSON holding the platform `admin` role — the account the product's
// first-user bootstrap promoted. A machine account (the fixture account, the
// built-in assistant) is never it, whatever its age, and neither is a
// demo-dataset account (`usr-…` ids; the same reading as the demo seed's
// "human admin exists"). The fixture account is ALSO excluded by its fixed
// address ($1 = `DEV_UAT_USER.email`): an older boot seeded it as a human and
// the first-user bootstrap could promote it (cinatra#1135), and a reachable
// instance refuses it before the boot that would re-mark it runs.
const FIRST_ADMINISTRATOR_SQL = `SELECT id FROM public."user"
  WHERE EXISTS (
    SELECT 1 FROM regexp_split_to_table(COALESCE(role, ''), '\\s*,\\s*') r WHERE r = 'admin'
  )
  AND id NOT LIKE 'usr-%'
  AND COALESCE("userType", 'human') = 'human'
  AND lower(email) <> lower($1)
  ORDER BY "createdAt" ASC
  LIMIT 1`;

/**
 * The owner pair a development boot binds its install-made rows to: a user
 * and that user's FIRST organisation membership. `earliest-user` is the
 * connector access seed's reading; `first-administrator` is the owner of the
 * install-made connections when the fixture account is not available
 * (cinatra#4112). One reader, so both name the same organisation.
 */
function readOwnerPair(
  who: "earliest-user" | "first-administrator",
): { userId: string | null; organizationId: string | null } {
  const connectionString = getPostgresConnectionString();
  const userRows = runPostgresQueriesSync({
    connectionString,
    queries: [
      who === "first-administrator"
        ? { text: FIRST_ADMINISTRATOR_SQL, values: [DEV_UAT_USER.email] }
        : { text: EARLIEST_USER_SQL },
    ],
  })[0]?.rows as { id: string }[] | undefined;
  const userId = userRows?.[0]?.id ?? null;
  if (!userId) return { userId: null, organizationId: null };

  const orgRows = runPostgresQueriesSync({
    connectionString,
    queries: [
      {
        text: `SELECT m."organizationId" AS id
               FROM public."member" m
               WHERE m."userId" = $1
               ORDER BY m."createdAt" ASC
               LIMIT 1`,
        values: [userId],
      },
    ],
  })[0]?.rows as { id: string }[] | undefined;
  return { userId, organizationId: orgRows?.[0]?.id ?? null };
}

async function autoSeedConnectorPolicyFixture(): Promise<Status> {
  const { userId: ownerUserId, organizationId: orgId } = readOwnerPair("earliest-user");
  if (!ownerUserId) {
    return { status: "skipped", reason: "no users registered yet" };
  }
  if (!orgId) {
    return { status: "skipped", reason: `no org membership for user ${ownerUserId}` };
  }

  const connString = getPostgresConnectionString();
  const schemaQ = postgresSchema.replaceAll('"', '""');
  const descriptors = listConnectorDescriptors();
  let created = 0;

  const resolveConnectorId = (packageId: string): string | undefined =>
    (
      runPostgresQueriesSync({
        connectionString: connString,
        queries: [
          {
            text: `SELECT id FROM "${schemaQ}"."installed_extension"
                   WHERE organization_id = $2 AND owner_level = 'organization'
                     AND owner_id = $2 AND package_name = $1 AND kind = 'connector'
                   LIMIT 1`,
            values: [packageId, orgId],
          },
        ],
      })[0]?.rows as { id: string }[] | undefined
    )?.[0]?.id;

  let failed = 0;
  for (const d of descriptors) {
    // FIRST (cinatra#955, fail-closed ordering): resolve the connector's
    // access declaration from its materialized dev package dir through the
    // prod host reader (`readConnectorAccessDeclarationFromStore` — the single
    // SDK validator; absence/corruption THROWS). A connector whose declaration
    // cannot be read is skipped BEFORE any row is created.
    const vendor = d.packageId.startsWith("@")
      ? d.packageId.slice(1).split("/")[0]
      : d.packageId.split("/")[0];
    const storeDir = path.join(process.cwd(), "extensions", vendor, d.slug);
    let declaration;
    try {
      declaration = await readConnectorAccessDeclarationFromStore(storeDir);
    } catch (err) {
      failed += 1;
      console.error(
        `${tag} connector fixture seed SKIPPED for ${d.packageId} — ` +
          `could not resolve cinatra/config.json from ${storeDir}:`,
        err instanceof Error ? err.message : err,
      );
      continue;
    }
    if (!declaration) {
      failed += 1;
      console.error(
        `${tag} connector fixture seed SKIPPED for ${d.packageId} — ` +
          `${storeDir} does not materialize a kind:"connector" package`,
      );
      continue;
    }

    // Ensure the org-owned connector installed_extension row. Route the WRITE
    // through the canonical lifecycle primitive (installExtensionManifest) — NOT
    // raw SQL — so the canonical-gate-reach invariant holds and the manifest
    // stays the single write authority. Idempotent: only install when absent;
    // a concurrent insert (rare on a single boot) is caught + re-resolved.
    let installedExtensionId = resolveConnectorId(d.packageId);
    if (!installedExtensionId) {
      try {
        const installed = await installExtensionManifest(
          {
            id: randomUUID(),
            packageName: d.packageId,
            ownerLevel: "organization",
            ownerId: orgId,
            organizationId: orgId,
            kind: "connector",
            source: {
              type: "local",
              path: `connector:${d.packageId}`,
              resolvedCommitOrTreeHash: "dev-fixture",
            },
            requiredInProd: false,
            dependencies: [],
            manifestHash: null,
          },
          { actor: { source: "scheduler" }, reason: "dev connector fixture seed" },
        );
        installedExtensionId = installed.id;
        created += 1;
      } catch {
        // Concurrent insert (or transient) — re-resolve; skip if still absent.
        installedExtensionId = resolveConnectorId(d.packageId);
      }
    }
    if (!installedExtensionId) continue;

    // Cache the declaration on the seeded row: the org-owned row SHADOWS the
    // static registration row in the connection use-gate's declaration
    // resolution, so a null cache here would erase the `only` ceiling in dev.
    // Declarations are not user-edited — an idempotent rewrite is safe (and
    // re-run every dev boot, so a transient failure self-heals). On failure,
    // FAIL CLOSED for this connector: skip the policy seed too — the card then
    // gates on the shipped catalog default until the next boot recaches.
    try {
      await recordExtensionAccessDeclaration(installedExtensionId, declaration, {
        actor: { source: "scheduler" },
        reason: "dev connector fixture seed — cache cinatra/config.json declaration (cinatra#955)",
      });
    } catch (err) {
      failed += 1;
      console.error(
        `${tag} could not cache the access declaration for ${d.packageId} — ` +
          "skipping its policy seed (fail-closed):",
        err instanceof Error ? err.message : err,
      );
      continue;
    }

    // The declared connection fields of the connector (cinatra#5317, step 1),
    // stamped on the same row as its access declaration. Best-effort: a failure
    // is logged and the seed goes on (no reader uses the column yet); the next
    // dev boot stamps again.
    try {
      const { readConnectorConnectionDeclarationFromStore } = await import(
        "@/lib/extension-install-canonical-row-deps"
      );
      const connection = await readConnectorConnectionDeclarationFromStore(storeDir);
      if (connection !== undefined) {
        const { recordExtensionConnectorConnectionDeclaration } = await import(
          "@cinatra-ai/extensions/lifecycle-primitive"
        );
        await recordExtensionConnectorConnectionDeclaration(installedExtensionId, connection, {
          actor: { source: "scheduler" },
          reason: "dev connector fixture seed — declared connection fields (cinatra#5317)",
        });
      }
    } catch (err) {
      console.error(
        `${tag} could not stamp the declared connection fields of ${d.packageId}:`,
        err instanceof Error ? err.message : err,
      );
    }

    // Only seed when NO access policy exists yet — never clobber a policy edited
    // in the UI after the first seed (setExtensionInstallAccess is ON CONFLICT
    // DO UPDATE, so an unconditional call would overwrite manual edits).
    const existingPolicy = runPostgresQueriesSync({
      connectionString: connString,
      queries: [
        {
          text: `SELECT 1 FROM "${schemaQ}"."extension_access_policy"
                 WHERE resource_kind = 'connector' AND resource_id = $1 LIMIT 1`,
          values: [installedExtensionId],
        },
      ],
    })[0]?.rows as unknown[] | undefined;
    if ((existingPolicy?.length ?? 0) > 0) continue;

    await setExtensionInstallAccess({
      kind: "connector",
      resourceId: installedExtensionId,
      policy: policyForVisibility(connectorAccessVisibilityTier(declaration)),
      installedByUserId: ownerUserId,
    });
  }

  if (failed > 0) {
    // Fail-closed status: a skipped connector means its cinatra/config.json
    // could not be resolved — surface it as an error so the dev boot log is
    // loud (the skipped connector got NO fresh row and NO policy row).
    return {
      status: "error",
      reason:
        `${failed}/${descriptors.length} connector fixture seeds SKIPPED on unreadable ` +
        `cinatra/config.json (${created} new rows created before/among the failures)`,
    };
  }
  return {
    status: created > 0 ? "created" : "already-wired",
    siteUrl: `org:${orgId}`,
    detail: `${created} new / ${descriptors.length} connectors (canonical)`,
  };
}

// ---------------------------------------------------------------------------
// cinatra#410 — deterministic dev Cinatra user+org + per-site `cnx_`
// connect-site credentials for the CMS assistant UAT (host-seeded; the
// connector CMS hooks call `ctx.mintDevConnectCredential`).
//
// The shipped Option-A widget streams behind a REAL per-site `cnx_` connect-site
// credential AND a per-user hosted-PKCE `cwu_` login. Driving the genuine auth
// path (NOT a `requireUserToken:false` bypass) needs: (1) a deterministic
// Cinatra end-user who is a member of the org that owns the connect-site, so the
// hosted `/widget-auth` consent + the stream's live org-membership re-check both
// pass; (2) a `cnx_` per site whose `widget_origin` === the CMS browser origin
// and whose org === that user's org. This block provides both, STRICTLY gated to
// `CINATRA_RUNTIME_MODE==='development'` + loopback origins — it never runs in
// production and never touches the prod auth-route guard or manifest.
// ---------------------------------------------------------------------------

// Deterministic dev UAT end-user. Its IDENTITY is fixed; its PASSWORD is not —
// that is minted fresh on every boot by `@/lib/dev-fixture-secret`, which writes
// it to ONE 0600 file under the local runtime data directory and NEVER prints
// it. The boot names that file; a harness reads it from there, or is handed the
// value through the setting the instance was started with.
const DEV_UAT_USER = {
  // Dot-domain literal: better-auth's (zod) email schema rejects no-dot
  // domains like `@localhost`, which would make this seed fail on every
  // fresh DB. RFC 2606 reserves example.com; no mail is ever sent to it.
  email: "cinatra-uat@example.com",
  name: "Cinatra UAT",
} as const;

type DevConnectActor = { userId: string; orgId: string; email: string };

let cachedDevActor: DevConnectActor | null = null;

// The fixture account THIS boot refused (cinatra#4112): set only on the refusal
// branch (`retireStaleDevFixtureAccount`), when an earlier boot left the
// account behind. It is the one owner whose connections this boot may hand to
// the first administrator.
let refusedFixtureUserId: string | null = null;

// The first administrator THIS boot adopted as the owner of the install-made
// connections (cinatra#4112), or null when the fixture account is the owner or
// there is no administrator yet. A connector's devSetup hook may ask for a
// connection of the refused fixture account to be handed to this owner
// (cinatra#4137, `handOverRefusedFixtureConnection`).
let adoptedConnectionOwner: InstallConnectionOwner | null = null;

/**
 * The three sign-in-store operations a fixture-password rotation needs, taken
 * from the app's own auth stack so the rotation hashes exactly the way a real
 * sign-up does. The plain password never leaves this process: only its hash is
 * written, and only onto the fixture's own credential account.
 */
async function devFixtureCredentialStore(): Promise<DevFixtureCredentialStore> {
  const ctx = await auth.$context;
  return {
    hasCredentialAccount: async (userId) =>
      (await ctx.internalAdapter.findAccounts(userId)).some(
        (account: { providerId?: string | null }) => account.providerId === "credential",
      ),
    hashPassword: (plain) => ctx.password.hash(plain),
    updateCredentialPassword: (userId, passwordHash) =>
      ctx.internalAdapter.updatePassword(userId, passwordHash),
  };
}

/**
 * The public base URL this instance is configured to be reachable at — the
 * value the operator sets for the instance, which the instance stores about
 * itself and the sign-in stack reads back as a trusted origin. It is the second
 * exposure signal the seeding rule is given.
 *
 * Null when there is none: an instance with no database yet has nothing
 * configured, and that reader already answers "none" for an unreachable boot
 * database, so a fresh install still boots. A read that throws is something
 * else — the reader fails loud only when the database IS reachable and the
 * query itself failed — and that is reported as UNREADABLE, not as "none": the
 * rule fails closed on a signal it could not obtain rather than seeding on an
 * instance it cannot show to be private.
 *
 * The read is the same one the rest of the app uses, so there is one answer to
 * "what is this instance reachable at".
 */
function configuredPublicBaseUrl(): { publicBaseUrl: string | null; unreadable: boolean } {
  try {
    return { publicBaseUrl: getMcpPublicBaseUrl().publicBaseUrl, unreadable: false };
  } catch (err) {
    console.log(
      `${tag}:connect could not read the public base URL this instance is configured at ` +
        `(${err instanceof Error ? err.message : "unknown"})`,
    );
    return { publicBaseUrl: null, unreadable: true };
  }
}

/**
 * Take an earlier boot's password away from a fixture account this boot will
 * NOT be using. Called where seeding is refused: the refusal stops a NEW
 * account appearing, and this stops an OLD one still answering to a password
 * somebody may have written down. Best-effort and silent on absence — an
 * instance with no fixture row, or no database to ask, has nothing to retire.
 */
async function retireStaleDevFixtureAccount(): Promise<void> {
  try {
    const userId = (
      runPostgresQueriesSync({
        connectionString: getPostgresConnectionString(),
        queries: [
          { text: `SELECT id FROM public."user" WHERE email = $1 LIMIT 1`, values: [DEV_UAT_USER.email] },
        ],
      })[0]?.rows as { id: string }[] | undefined
    )?.[0]?.id;
    if (!userId) return;
    refusedFixtureUserId = userId;
    const retired = await retireDevFixturePassword(userId, await devFixtureCredentialStore());
    console.log(
      retired
        ? `${tag}:connect an earlier boot left the fixture account ${DEV_UAT_USER.email} behind — its password has been retired, so nothing can sign in as it`
        : `${tag}:connect the fixture account ${DEV_UAT_USER.email} from an earlier boot still exists and its password could NOT be retired — remove that account by hand`,
    );
  } catch (err) {
    console.log(
      `${tag}:connect could not check for a fixture account left by an earlier boot ` +
        `(${err instanceof Error ? err.message : "unknown"}) — if one exists, remove it by hand`,
    );
  }
}

/**
 * The fixture account an earlier development boot left in this instance's
 * database, READ ONLY (cinatra#4098). A preview instance shares that database
 * with the development boots of the same install, and their next boot rotates
 * the fixture's password itself, so a preview never seeds, rotates or retires
 * the account; it only names it, so that a connection the account owns is
 * handed to the first administrator. Null when there is none or the read
 * fails. Never throws.
 */
function readLeftFixtureAccountId(): string | null {
  try {
    return (
      (
        runPostgresQueriesSync({
          connectionString: getPostgresConnectionString(),
          queries: [
            { text: `SELECT id FROM public."user" WHERE email = $1 LIMIT 1`, values: [DEV_UAT_USER.email] },
          ],
        })[0]?.rows as { id: string }[] | undefined
      )?.[0]?.id ?? null
    );
  } catch {
    return null;
  }
}

/**
 * Idempotently ensure the deterministic dev UAT user + Default org membership,
 * reusing an existing user if present. The fixture is a MACHINE account
 * (`userType='uat-fixture'`) with a plain 'member' membership of the Default
 * org — everything the UAT harness needs (a sign-in-able user whose hosted
 * /widget-auth consent + stream org-membership re-checks pass) and nothing
 * more. It must NEVER route through `ensureInitialAdminBootstrap`: seeding it
 * as the "first user" consumed the one-shot platform-admin bootstrap on every
 * fresh dev install, so the first real registrant stayed role=user and the
 * setup wizard 403'd (cinatra#1135). Writes a gitignored handoff file carrying
 * the fixture's IDENTITY for the Playwright suite — never its password.
 *
 * Refuses outright, with a printed sentence, on an instance configured to be
 * served anywhere but a loopback, private-network or otherwise local-only
 * origin, and rotates an
 * account an earlier boot left behind onto this boot's secret so an older
 * password stops working. Returns null (soft) if seeding is unavailable or
 * refused.
 */
export async function ensureDevConnectActor(): Promise<DevConnectActor | null> {
  if (!isStrictDevelopmentRuntime()) return null;

  // An instance anyone can reach never carries the fixture account: a password
  // printed on one operator's screen must never be typeable at somebody else's
  // sign-in page. Decided BEFORE a single row is read or written, by the shared
  // rule — the same function this module's strict-development gate is written
  // in terms of, and the same one the tests drive.
  //
  // BOTH exposure signals are handed to it. The authentication base URL is the
  // origin the sign-in stack is built on; the public base URL is the one the
  // operator configured and the instance stored about itself, which also enters
  // the origins the sign-in stack trusts. An instance is reachable from outside
  // if EITHER of them says so.
  const publicSignal = configuredPublicBaseUrl();
  const decision = devFixtureSeedingAllowed({
    runtimeMode: process.env.CINATRA_RUNTIME_MODE,
    nodeEnv: process.env.NODE_ENV,
    env: process.env,
    // Mirrors `authBaseUrl` in `@/lib/auth`, default included: that is the
    // origin better-auth is actually built on when the setting is absent.
    authBaseUrl: process.env.BETTER_AUTH_URL ?? "http://localhost:3000",
    publicBaseUrl: publicSignal.publicBaseUrl,
    publicBaseUrlUnreadable: publicSignal.unreadable,
  });
  if (!decision.allowed) {
    // An actor an earlier, private boot cached is no owner on a boot that
    // refuses the fixture (cinatra#4112): drop it, so the shell adopts the
    // first administrator instead.
    cachedDevActor = null;
    console.log(`${tag}:connect ${decision.refusal}`);
    // Nothing on this instance may hold a fixture password it refuses to use.
    removeDevFixturePasswordFile();
    // Refusing to seed is not enough on an instance that used to be private:
    // an account an earlier boot created is still sitting there answering to
    // that boot's password. Take the password away before returning.
    await retireStaleDevFixtureAccount();
    return null;
  }

  if (cachedDevActor) {
    // The owner holder is process-wide (cinatra#4112): another module instance
    // or an earlier boot may have cleared or replaced it since this actor was
    // cached, so a cached actor that this boot still allows is pushed again
    // before the hooks run.
    setDevActorForExternalMcp({ userId: cachedDevActor.userId, organizationId: cachedDevActor.orgId });
    return cachedDevActor;
  }

  const { password: fixturePassword, source: fixturePasswordSource } = resolveDevFixturePassword();

  const connectionString = getPostgresConnectionString();

  // Reuse an existing user with this email if present; else sign one up (creates
  // the account row with a hashed password so the Playwright popup can log in).
  let userId: string | undefined = (
    runPostgresQueriesSync({
      connectionString,
      queries: [
        { text: `SELECT id FROM public."user" WHERE email = $1 LIMIT 1`, values: [DEV_UAT_USER.email] },
      ],
    })[0]?.rows as { id: string }[] | undefined
  )?.[0]?.id;

  let seededThisBoot = false;
  if (!userId) {
    try {
      const signedUp = await auth.api.signUpEmail({
        body: { email: DEV_UAT_USER.email, password: fixturePassword, name: DEV_UAT_USER.name },
      });
      userId = signedUp?.user?.id;
      seededThisBoot = Boolean(userId);
    } catch (err) {
      // A concurrent boot may have created it between the SELECT and signUp.
      userId = (
        runPostgresQueriesSync({
          connectionString,
          queries: [
            { text: `SELECT id FROM public."user" WHERE email = $1 LIMIT 1`, values: [DEV_UAT_USER.email] },
          ],
        })[0]?.rows as { id: string }[] | undefined
      )?.[0]?.id;
      if (!userId) {
        console.log(
          `${tag}:connect could not seed the dev UAT user (${err instanceof Error ? err.message : "unknown"})`,
        );
        return null;
      }
    }
  }

  // An account from an earlier boot still carries THAT boot's password, which
  // may have been written down anywhere in the meantime. Put this boot's secret
  // on it before anything else uses it. FAIL CLOSED: an account whose password
  // this boot cannot replace is not wired at all, so a password can never
  // outlive the boot that minted it.
  if (!seededThisBoot) {
    let rotated = false;
    try {
      const store = await devFixtureCredentialStore();
      rotated = await rotateDevFixturePassword(userId, fixturePassword, store);
    } catch (err) {
      console.log(
        `${tag}:connect could not replace the fixture account's password (${err instanceof Error ? err.message : "unknown"}) — ` +
          `not wiring the actor; an account whose password this boot does not know must not be used. ` +
          `${DEV_UAT_USER.email} MAY STILL ANSWER TO AN EARLIER BOOT'S PASSWORD — remove that account by hand.`,
      );
      return null;
    }
    if (!rotated) {
      console.log(
        `${tag}:connect the fixture account has no password to replace — not wiring the actor`,
      );
      return null;
    }
  }

  // The account now carries THIS boot's secret, so the operator is shown it
  // here — before the org wiring below, any step of which can return early. A
  // live account whose password nobody was ever told is no use to anybody.
  printDevFixtureSecretOnce(DEV_UAT_USER.email, fixturePassword, fixturePasswordSource);

  // Mark the fixture row as a MACHINE account before any org wiring: better-
  // auth's signup default is userType='human' (the field is input:false, so it
  // cannot be set at signup time), and a 'human'-typed fixture is counted by
  // the first-human one-shots in auth.ts — on every fresh dev install it
  // consumed the initial-admin bootstrap before any real person registered
  // (cinatra#1135). Idempotent, and it also HEALS a fixture row an earlier
  // boot seeded as 'human', so an existing dev DB with a single real user
  // regains the pending bootstrap on that user's next session. FAIL CLOSED:
  // if the marking cannot be confirmed, do not wire the actor — an unmarked
  // fixture must never sit in the DB claiming the first-human slot.
  try {
    const markResults = runPostgresQueriesSync({
      connectionString,
      queries: [
        {
          text: `UPDATE public."user" SET "userType" = $2 WHERE id = $1 AND "userType" IS DISTINCT FROM $2`,
          values: [userId, DEV_UAT_FIXTURE_USER_TYPE],
        },
        {
          text: `SELECT 1 FROM public."user" WHERE id = $1 AND "userType" = $2`,
          values: [userId, DEV_UAT_FIXTURE_USER_TYPE],
        },
      ],
    });
    const marked = (markResults[1]?.rows as unknown[] | undefined)?.length;
    if (!marked) throw new Error("fixture userType marking did not persist");
  } catch (err) {
    console.log(
      `${tag}:connect could not mark the dev UAT user as a machine fixture (${err instanceof Error ? err.message : "unknown"}) — ` +
        "not wiring the actor; it must never count as the first human (cinatra#1135)",
    );
    // The account is not being wired, so nothing may hold its password.
    removeDevFixturePasswordFile();
    return null;
  }

  // Resolve the org: this user's first membership, else the Default org row +
  // a plain 'member' membership. DELIBERATELY not ensureInitialAdminBootstrap
  // (cinatra#1135): the one-shot first-human admin slot belongs to the first
  // real registrant. The UAT harness needs exactly a sign-in-able user that is
  // a MEMBER of the org owning the `cnx_` connect-sites (the hosted
  // /widget-auth consent and the stream's live org-membership re-check are
  // membership checks) — not platform admin, not org owner.
  let orgId: string | undefined = (
    runPostgresQueriesSync({
      connectionString,
      queries: [
        {
          text: `SELECT m."organizationId" AS id FROM public."member" m
                 WHERE m."userId" = $1 ORDER BY m."createdAt" ASC LIMIT 1`,
          values: [userId],
        },
      ],
    })[0]?.rows as { id: string }[] | undefined
  )?.[0]?.id;
  if (!orgId) {
    try {
      orgId = await ensureDefaultOrganizationRow();
      // Race-safe + promote-only writer; promoteToOwner=false — the fixture
      // has no authority to own the Default org.
      await ensureBetterAuthMembershipRow(userId, orgId, "member", false);
    } catch {
      orgId = undefined;
    }
  }
  if (!orgId) {
    console.log(`${tag}:connect dev UAT user has no resolvable org membership yet`);
    // Same rule as above: an actor this boot did not wire leaves no password
    // file behind for a harness to sign in with.
    removeDevFixturePasswordFile();
    return null;
  }

  const actor: DevConnectActor = { userId, orgId, email: DEV_UAT_USER.email };
  // The handoff a harness reads (gitignored, never in the image): the
  // fixture's IDENTITY only, never its password. A refused write is non-fatal:
  // the mint still works; the suite just won't find the handoff.
  writeDevFixtureIdentityFile({ userId, orgId, email: DEV_UAT_USER.email });
  cachedDevActor = actor;
  // Push the seeded owner into the external-MCP registry's dev-actor holder so
  // the connector hooks' dev-attach writer can seed the connection identity WITHOUT that
  // registry importing this wide dev-boot graph (cinatra#1238 — keeps the
  // production route-graph pressure flat). Seeded here, BEFORE the connector
  // devSetup hooks run in `runDevAutoSetup`.
  setDevActorForExternalMcp({ userId: actor.userId, organizationId: actor.orgId });
  return actor;
}

/**
 * Mint (or rotate) a per-site `cnx_` connect-site credential for the given CMS
 * client + browser origin, bound to the dev actor's org. The upsert is keyed by
 * (org_id, client, widget_origin), so a re-boot rotates the same row's version
 * in place (one row per site). Returns the plaintext `cnx_` for the caller to
 * push into the CMS widget config in the SAME step (returned exactly once), or
 * null when unavailable (no dev actor / non-dev / non-loopback origin / mint
 * failed). Host-gated: strictly dev + loopback only.
 *
 * SECRET BOUNDARY: the returned `cnx_` is handled by the connector hook exactly
 * like the widget api_key — this helper never logs the credential.
 */
function mintDevConnectCredential(
  actor: DevConnectActor | null,
  client: string,
  widgetOrigin: string,
): string | null {
  if (!isStrictDevelopmentRuntime()) return null;
  if (!actor) return null;
  const origin = normalizeOriginStrictLocal(widgetOrigin);
  // Loopback-only: never mint a connect-site for a non-localhost origin in dev.
  if (!origin || !isLocalhostUrl(origin)) return null;
  // The connect-provisioning store constrains `client` to its known CMS clients;
  // an unknown value throws inside and is soft-caught below (no vendor literal
  // is hardcoded in this shell).
  try {
    const { credential } = upsertConnectSiteAndMintCredential({
      client: client as ConnectClient,
      widgetOrigin: origin,
      callbackOrigin: null,
      webhookSecretHash: null,
      adminUserId: actor.userId,
      orgId: actor.orgId,
    });
    return credential;
  } catch {
    return null;
  }
}

/**
 * `scheme://host[:port]` only (no path/query/hash); "" if invalid.
 *
 * The THIRD copy of this reading, kept local only so this dev shell stays
 * import-light. It is now the shared resolver too — a dev-seeded origin is held
 * to the same standard as a registered one, so dev cannot mint a site shape
 * that production would refuse.
 */
function normalizeOriginStrictLocal(value: string): string {
  return normalizeConcreteOrigin(value);
}

// ---------------------------------------------------------------------------
// cinatra#4112 — the owner of the install-made connections when the fixture
// account is not available.
//
// The connections an install makes at boot (a connector hook's attach through
// the host's dev-attach writer) are owned by the actor pushed through
// `setDevActorForExternalMcp`. On a private development boot that is the
// fixture account. An instance that can be reached from outside refuses the
// fixture account (`ensureDevConnectActor`, unchanged), and a closed
// registration refuses its sign-up — then no fixture actor is pushed and the
// attach alone would return "not resolved". The owner's rule: these
// connections are part of the development and the preview installation and are
// made automatically. When the fixture account is not available, they belong
// to the instance's FIRST ADMINISTRATOR and that administrator's organisation,
// through the same sanctioned save the connector's setup page uses — no row is
// written here.
//
// A production deployment never gets this: the owner is pushed only on a
// strict development runtime or a preview instance (the `preview` install
// profile on a production runtime, cinatra#4098).
// ---------------------------------------------------------------------------

type InstallConnectionOwner = { userId: string; organizationId: string };

/**
 * May this boot make the install's connections for the first administrator?
 * Strict development (the same rule the whole shell asks) or a preview
 * instance: exact equality on both settings, as cinatra#4098 reads it. A
 * production deployment — any other combination — never.
 */
function installConnectionOwnerRuntime(): boolean {
  if (isStrictDevelopmentRuntime()) return true;
  return (
    process.env.CINATRA_RUNTIME_MODE === "production" &&
    process.env.CINATRA_INSTALL_PROFILE === "preview"
  );
}

/**
 * Push the first administrator and their organisation as the owner of the
 * install-made connections, for a boot on which the fixture account is not
 * available. Returns the owner, or null — with one log line saying why — when
 * there is none yet: then the connection stays unattached until a boot that
 * finds one. Never throws.
 */
export function adoptFirstAdministratorAsConnectionOwner(): InstallConnectionOwner | null {
  if (!installConnectionOwnerRuntime()) return null;
  let owner: { userId: string | null; organizationId: string | null };
  try {
    owner = readOwnerPair("first-administrator");
  } catch (err) {
    console.log(
      `${tag}:connect could not read the first administrator ` +
        `(${err instanceof Error ? err.message : "unknown"}) — install-made connections ` +
        "stay unattached on this boot",
    );
    setDevActorForExternalMcp(null);
    return null;
  }
  if (!owner.userId) {
    console.log(
      `${tag}:connect no first administrator on this instance yet — install-made connections ` +
        "stay unattached; the first boot after the first administrator exists attaches them",
    );
    setDevActorForExternalMcp(null);
    return null;
  }
  if (!owner.organizationId) {
    console.log(
      `${tag}:connect the first administrator ${owner.userId} has no organisation yet — ` +
        "install-made connections stay unattached on this boot",
    );
    setDevActorForExternalMcp(null);
    return null;
  }
  const adopted: InstallConnectionOwner = { userId: owner.userId, organizationId: owner.organizationId };
  setDevActorForExternalMcp(adopted);
  console.log(
    `${tag}:connect the fixture account is not available on this boot — install-made connections ` +
      `are made for the first administrator ${adopted.userId} in organisation ${adopted.organizationId}`,
  );
  return adopted;
}

/**
 * The hand-over a connector's devSetup hook asks for through its context
 * (`helpers.reownRefusedFixtureConnection`, cinatra#4112 and cinatra#4137):
 * the install-made connection of the external-MCP server row the hook names,
 * owned by the fixture account THIS boot refused, goes to the first
 * administrator THIS boot adopted. The host resolves both accounts itself; the
 * hook names only its row and answers the key check for its own service, so
 * this shell names no connector. A boot that refused no fixture account, or
 * adopted no administrator, hands nothing over ("no-owner") and reads nothing.
 * Never throws; the hook logs the outcome in its own words.
 */
async function handOverRefusedFixtureConnection(input: {
  serverId: string;
  checkKey: (input: { apiKey: string; serverUrl: string }) => Promise<"ok" | "unauthorized" | "unreachable">;
}): Promise<"no-owner" | "no-connection" | "not-fixture-owned" | "deferred" | "reowned" | "cleared" | "failed"> {
  const fixtureUserId = refusedFixtureUserId;
  if (!adoptedConnectionOwner || !fixtureUserId) return "no-owner";
  if (!input || typeof input.serverId !== "string" || !input.serverId || typeof input.checkKey !== "function") {
    return "failed";
  }
  return devReownRefusedFixtureConnection({
    serverId: input.serverId,
    refusedFixtureUserId: fixtureUserId,
    checkKey: input.checkKey,
  });
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

/**
 * Run the dev-mode auto-setup: seed the deterministic dev actor, invoke every
 * connector-owned `cinatra.devSetup` hook idempotently, then seed the canonical
 * connector access policies. Idempotent. Soft-fails (logs only; never throws).
 * Safe to call at app boot AND from the CLI.
 */
export async function runDevAutoSetup(): Promise<{
  hooks: DevSetupHookResult[];
  connectorPolicies: Status;
}> {
  // Defense-in-depth top-level gate: the boot caller is dev-only, but a CLI /
  // direct import must never run the docker/credential provisioning + fixture
  // seeding outside strict development. A no-op skipped result off dev.
  if (!isStrictDevelopmentRuntime()) {
    // cinatra#4098: a preview instance (the `preview` install profile on a
    // production runtime) is not a production deployment, so it runs the
    // connector-owned devSetup hooks. Nothing else of the development setup
    // runs there: no fixture account (`ensureDevConnectActor` and the `cnx_`
    // mint keep their strict-development gate) and no connector-policy fixture.
    if (isPreviewInstance(process.env)) {
      // cinatra#4112 on a preview: the fixture account is never seeded here,
      // so the install-made connections belong to the first administrator,
      // pushed BEFORE the hooks run. A connection an earlier development boot
      // made for the fixture account is handed over by the hook that made it,
      // first (cinatra#4137, `handOverRefusedFixtureConnection`).
      refusedFixtureUserId = readLeftFixtureAccountId();
      adoptedConnectionOwner = adoptFirstAdministratorAsConnectionOwner();
      const hooks = await runDevSetupHooks();
      const connectorPolicies: Status = {
        status: "skipped",
        reason: "preview instance: connector hooks only, no development fixtures",
      };
      logResult("connector-policy", connectorPolicies);
      return { hooks, connectorPolicies };
    }
    return { hooks: [], connectorPolicies: { status: "skipped", reason: "not development" } };
  }

  // cinatra#410 — seed the deterministic dev user+org FIRST so the connector CMS
  // hooks below can mint per-site `cnx_` credentials bound to it via
  // `ctx.mintDevConnectCredential` (strictly dev-gated; soft no-op outside dev).
  let fixtureActor: DevConnectActor | null = null;
  refusedFixtureUserId = null;
  adoptedConnectionOwner = null;
  try {
    fixtureActor = await ensureDevConnectActor();
  } catch (err) {
    console.log(
      `${tag}:connect dev actor seed skipped (${err instanceof Error ? err.message : "unknown"})`,
    );
  }

  // cinatra#4112 — no fixture account on this boot (refused on a reachable
  // instance, or its sign-up refused by a closed registration): the
  // install-made connections belong to the first administrator instead. Pushed
  // BEFORE the connector hooks below run, like the fixture actor above; a
  // connection the refused fixture account owns is handed over by the hook
  // that made it, first (cinatra#4137, `handOverRefusedFixtureConnection`).
  if (!fixtureActor) {
    adoptedConnectionOwner = adoptFirstAdministratorAsConnectionOwner();
  }

  // Discover + run the connector-owned devSetup hooks (vendor-neutral: the shell
  // names no connector; each hook wires its own local docker fixture).
  const hooks = await runDevSetupHooks();

  let connectorPolicies: Status;
  try {
    connectorPolicies = await autoSeedConnectorPolicyFixture();
  } catch (err) {
    connectorPolicies = {
      status: "error",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  logResult("connector-policy", connectorPolicies);

  return { hooks, connectorPolicies };
}

function logDevSetupStatus(packageName: string, result: ExtensionDevSetupStatus): void {
  const prefix = `[dev-auto-setup:${packageName}]`;
  switch (result.status) {
    case "created":
      console.log(`${prefix} ✓ wired ${result.siteUrl}${result.detail ? ` (${result.detail})` : ""}`);
      break;
    case "already-wired":
      console.log(`${prefix} ✓ already wired ${result.siteUrl}${result.detail ? ` (${result.detail})` : ""}`);
      break;
    case "skipped":
      console.log(`${prefix} skipped: ${result.reason}`);
      break;
    case "error":
      console.warn(`${prefix} ⚠ ${result.reason}`);
      break;
  }
}

function logResult(name: string, result: Status): void {
  const prefix = `[dev-auto-setup:${name}]`;
  switch (result.status) {
    case "created":
      console.log(`${prefix} ✓ wired ${result.siteUrl}${result.detail ? ` (${result.detail})` : ""}`);
      break;
    case "already-wired":
      console.log(`${prefix} ✓ already wired ${result.siteUrl}${result.detail ? ` (${result.detail})` : ""}`);
      break;
    case "skipped":
      console.log(`${prefix} skipped: ${result.reason}`);
      break;
    case "error":
      console.warn(`${prefix} ⚠ ${result.reason}`);
      break;
  }
}
