/**
 * cinatra#2597 — REAL-DATABASE proof that a scoped approve resolves the
 * published agent_template even when the author's proposed package scope does
 * NOT match the instance vendor namespace.
 *
 * This is the regression the live UAT on PR #2602 caught (https://github.com/cinatra-ai/cinatra/blob/ec30b7513c6541ec01af7dbef1d0a1979dc074f0/evidence/2597, check
 * 4): `agent_source_write_files` rewrites `package.json#name` UNCONDITIONALLY
 * to `@<instance-vendor>/<packageSlug>`, `agent_source_publish` reads the
 * canonical name back off that same package.json, and the agent_templates row
 * therefore lands under the INSTANCE-VENDOR name. Keying the post-publish
 * lookup on the AUTHOR's proposed `packageName` missed for every proposal whose
 * scope differed — so a valid approval published the agent and then silently
 * dropped the reviewer's access scope.
 *
 * WHAT IS REAL HERE: the database, `agent_templates` (created through the real
 * `createAgentTemplate`), `readAgentTemplateByPackageName` (a real exact-match
 * query, no alias resolution), the real `agent_creation_request` row and its
 * real CAS transition, and the real `handleAgentCreationRequestDecide` —
 * including the resolution under test.
 *
 * cinatra#6332: the proposal is built in a private temporary folder and
 * published by the REAL publisher to the registry stand-in below; nothing is
 * installed until the approval.
 *
 * WHAT IS SUBSTITUTED, AND WHY: in the first group, the install pipeline's
 * entry (the approval's install creates the real agent_templates row under the
 * canonical name, as the pipeline's agent handler does) and the source tools the
 * approval writes the approved source with. That side needs the extension source
 * tree and a full install, and it is NOT the seam under test.
 *
 * THE INSTANCE is what setup leaves behind (cinatra#6177): an identity row with
 * the credential and the address it was issued for, and that address in the
 * environment. The registry at the address is an in-process stand-in. The later
 * groups take the REAL install pipeline and `agent_source_*` handlers.
 *
 * Skips without a real DB, like every other *.integration.test.ts here.
 */
import { describe, it, expect, afterAll, afterEach, beforeAll, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";

const dbUrl = process.env.SUPABASE_DB_URL;
const hasDb =
  typeof dbUrl === "string"
  && dbUrl.length > 0
  && !isPlaceholderDbUrl(dbUrl);

// The instance's operator-vendor segment for this proof. The author proposes
// under `@uat2597`, which deliberately does NOT match it — the default case.
const INSTANCE_VENDOR = "uat2597-instance";
const PROPOSED_SCOPE = "@uat2597";

// cinatra#6302 — an approval reads the request's review report; these
// requests are created with a report that holds no blocker.
const CLEAN_REVIEW_REPORT = { ok: true, blockers: [], warnings: [], suggestions: [], findings: [], ranAdvisoryAgents: [] };

const ORG_ID = `org-2597-${randomUUID().slice(0, 8)}`;
const TEAM_ID = `team-2597-${randomUUID().slice(0, 8)}`;
const ADMIN_ID = `admin-2597-${randomUUID().slice(0, 8)}`;
const AUTHOR_ID = `author-2597-${randomUUID().slice(0, 8)}`;

/** Rows the mocked publish created, so the assertions can compare against the
 *  identity the DB actually holds rather than a guess. */
const publishedTemplateIdBySlug = new Map<string, string>();
/** The proposed package name for the approve currently in flight, so the
 *  `write_files` substitute can report `nameNormalized` exactly as the real one
 *  does — it emits the field ONLY when it actually changed the name. The
 *  post-normalization collision gate reads that field, so a fixture that always
 *  omits it would silently skip the gate. */
const proposedNameBySlug = new Map<string, string>();

/** `handlers`: the real `agent_source_*` handlers, or null for the substitute.
 *  `sources`: the directory the real ones write an agent's files to. */
const road = vi.hoisted(() => ({
  handlers: null as Record<string, unknown> | null,
  sources: "",
  /** cinatra#6317: `<name>@<version>` whose activation fails, or null. */
  failActivationOf: null as string | null,
}));
vi.mock("../agent-runtime-mount", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agent-runtime-mount")>()),
  resolveDevExtensionSourceRoot: () => road.sources,
}));
// cinatra#6317: the agent's activation in the install pipeline fails for the
// named version (a new version that does not activate); every other call is the real one.
vi.mock("../install-from-package", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../install-from-package")>();
  return {
    ...actual,
    installAgentFromPackage: async (...args: Parameters<typeof actual.installAgentFromPackage>) => {
      if (road.failActivationOf === `${args[0].packageName}@${args[0].packageVersion}`) {
        throw new Error(`the agent ${road.failActivationOf} did not activate`);
      }
      return actual.installAgentFromPackage(...args);
    },
  };
});
// The reviewer's browser session: the real publish reads the organization from
// it, and the Extensions screen's actions require it (cinatra#6317).
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const session = {
    user: { id: ADMIN_ID, role: "admin" },
    session: { activeOrganizationId: ORG_ID },
  };
  return {
    ...(await importOriginal<typeof import("@/lib/auth-session")>()),
    getAuthSession: async () => session,
    requireAdminSession: async () => session,
  };
});
// The Extensions screen's actions end in a redirect on success (cinatra#6317).
const redirects = vi.hoisted(() => [] as string[]);
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  redirect: (to: string) => {
    redirects.push(to);
  },
}));
// The package's alias puts a stub without an identity here; take the real one.
vi.mock("@/lib/verdaccio-config", () => vi.importActual("../../../../src/lib/verdaccio-config"));

// The source tools the approval writes the approved source with.
vi.mock("../mcp/handlers", () => ({
  createAgentBuilderPrimitiveHandlers: () => road.handlers ?? ({
    agent_source_write: async () => ({ written: true }),
    agent_source_write_files: async () => ({ written: true }),
  }),
}));
// With the substitute, the approval's install CREATES the template row, as the
// pipeline's agent handler does. Use the REAL store so the row, and its
// package_name key, are genuine. With the real handlers, the real pipeline runs.
vi.mock("@/lib/extension-install-batch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/extension-install-batch")>();
  return {
    ...actual,
    installExtensionWithDependencies: async (input: Parameters<typeof actual.installExtensionWithDependencies>[0]) => {
      if (road.handlers) return actual.installExtensionWithDependencies(input);
      const slug = input.packageName.split("/")[1]!;
      const { createAgentTemplate } = await import("../store");
      const id = `t_${randomUUID()}`;
      await createAgentTemplate({
        id,
        name: slug,
        sourceNl: "cinatra#2597 integration fixture",
        compiledPlan: [],
        inputSchema: {},
        approvalPolicy: { steps: [] },
        packageName: input.packageName,
        orgId: ORG_ID,
      });
      publishedTemplateIdBySlug.set(slug, id);
      return {} as Awaited<ReturnType<typeof actual.installExtensionWithDependencies>>;
    },
  };
});

async function pg<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows as T[];
  } finally {
    await c.end();
  }
}

// ---------------------------------------------------------------------------
// The registry: the part of the npm protocol that a publish and the install
// after it use. Like the shipped one, it lets everybody read and only a known
// credential write.
// ---------------------------------------------------------------------------
const REGISTRY_CREDENTIAL = `registry-${randomUUID()}`;
type Packument = {
  versions: Record<string, { dist: { tarball: string } }>;
  "dist-tags": Record<string, string>;
  _attachments: Record<string, { data: string }>;
};
const registry = {
  server: null as Server | null,
  url: "",
  packages: new Map<string, Packument>(),
  writes: [] as Array<{ name: string; authorization: string | undefined }>,
  /** Answer the next writes with this status instead of taking them. */
  failWritesWith: null as number | null,
};

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function startRegistry(): Promise<void> {
  const server = createServer(async (req, res) => {
    const answer = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const pathname = decodeURIComponent(new URL(req.url ?? "/", registry.url).pathname.slice(1));
    // The dist-tag write (cinatra#6332: the approval moves `latest`).
    const tagWrite = /^-\/package\/(.+)\/dist-tags\/([^/]+)$/.exec(pathname);
    if (tagWrite && req.method === "PUT") {
      const tagged = registry.packages.get(tagWrite[1]);
      if (!tagged) return answer(404, { error: "no such package" });
      tagged["dist-tags"][tagWrite[2]] = JSON.parse(await bodyOf(req)) as string;
      return answer(201, { ok: true });
    }
    const [name = "", tarball] = pathname.split("/-/");
    if (req.method === "PUT") {
      const body = await bodyOf(req);
      registry.writes.push({ name, authorization: req.headers.authorization });
      if (registry.failWritesWith) return answer(registry.failWritesWith, {});
      if (req.headers.authorization !== `Bearer ${REGISTRY_CREDENTIAL}`) {
        return answer(401, { error: `authorization required to publish package ${name}` });
      }
      // Like the shipped registry: a publish adds its version and merges the
      // dist-tags it names; a version is never replaced.
      const sent = JSON.parse(body) as Packument;
      const packument = registry.packages.get(name) ?? { versions: {}, "dist-tags": {}, _attachments: {} };
      for (const [version, manifest] of Object.entries(sent.versions)) {
        if (packument.versions[version]) return answer(409, { error: "this version is already present" });
        manifest.dist.tarball = `${registry.url}/${name}/-/${version}.tgz`;
        packument.versions[version] = manifest;
        packument._attachments[version] = Object.values(sent._attachments)[0]!;
      }
      Object.assign(packument["dist-tags"], sent["dist-tags"]);
      registry.packages.set(name, packument);
      return answer(201, { ok: true });
    }
    const packument = registry.packages.get(name);
    if (!packument) return answer(404, { error: "no such package available" });
    if (!tarball) {
      const distTags = { ...packument["dist-tags"] };
      if (!distTags.latest) distTags.latest = Object.keys(packument.versions).sort().at(-1)!;
      return answer(200, { ...packument, "dist-tags": distTags });
    }
    const attachment = packument._attachments[tarball.replace(/\.tgz$/, "")];
    if (!attachment) return answer(404, { error: "no such tarball" });
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(Buffer.from(attachment.data, "base64"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  registry.server = server;
  registry.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// ---------------------------------------------------------------------------
// The instance, as setup leaves it. The environment and the identity row are
// put back at the end: the suites of this tier share one database.
// ---------------------------------------------------------------------------
const CHANGED_ENV = [
  "CINATRA_AGENT_REGISTRY_URL",
  "CINATRA_AGENT_REGISTRY_TOKEN",
  "CINATRA_AGENT_REGISTRY_SCOPE",
  "CINATRA_ENCRYPTION_KEY",
  "CINATRA_EXTENSION_DATA_ROOT",
  "HOME",
] as const;
const priorEnv = Object.fromEntries(CHANGED_ENV.map((key) => [key, process.env[key]]));
const IDENTITY_ROW = `cinatra.metadata WHERE key = 'instance_identity'`;
let priorIdentity: Array<{ value: unknown }> = [];
let workDir = "";

async function setUpInstance(): Promise<void> {
  workDir = await mkdtemp(path.join(tmpdir(), "approval-scope-"));
  road.sources = path.join(workDir, "sources");
  await startRegistry();

  process.env.CINATRA_AGENT_REGISTRY_URL = registry.url;
  delete process.env.CINATRA_AGENT_REGISTRY_TOKEN;
  // Not the instance's namespace: it must not become the name of an agent.
  process.env.CINATRA_AGENT_REGISTRY_SCOPE = "@uat2597-environment";
  process.env.CINATRA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.CINATRA_EXTENSION_DATA_ROOT = path.join(workDir, "data");
  process.env.HOME = workDir; // no ~/.npmrc with a credential of its own

  priorIdentity = await pg<{ value: unknown }>(`SELECT value FROM ${IDENTITY_ROW}`);
  await pg(`DELETE FROM ${IDENTITY_ROW}`);
  const { encryptSecret } = await import("@/lib/instance-secrets");
  const { writeInstanceIdentity } = await import("@/lib/instance-identity-store");
  const credential = encryptSecret(REGISTRY_CREDENTIAL, "vendor.token");
  writeInstanceIdentity({
    instanceNamespace: INSTANCE_VENDOR,
    instanceDisplayName: "UAT2597 Instance",
    tokenCiphertext: credential.ciphertext,
    tokenIv: credential.iv,
    tokenAlgo: "aes-256-gcm",
    registryUrl: registry.url,
    firstPublishedAt: null,
    createdAt: new Date().toISOString(),
  });
}

afterAll(async () => {
  if (!hasDb || !workDir) return;
  await pg(`DELETE FROM ${IDENTITY_ROW}`);
  for (const { value } of priorIdentity) {
    await pg(`INSERT INTO cinatra.metadata (key, value) VALUES ('instance_identity', $1)`, [
      typeof value === "string" ? value : JSON.stringify(value),
    ]);
  }
  for (const key of CHANGED_ENV) {
    if (priorEnv[key] === undefined) delete process.env[key];
    else process.env[key] = priorEnv[key];
  }
  registry.server?.closeAllConnections();
  registry.server?.close();
  await rm(workDir, { recursive: true, force: true });
});

beforeAll(async () => {
  if (!hasDb) return;
  await setUpInstance();
  await pg(
    `INSERT INTO public."organization" (id,name,slug,"createdAt") VALUES ($1,$2,$3,now())
     ON CONFLICT (id) DO NOTHING`,
    [ORG_ID, "UAT2597 Org", ORG_ID],
  );
  for (const [id, email, role] of [
    [ADMIN_ID, `${ADMIN_ID}@local.test`, "admin"],
    [AUTHOR_ID, `${AUTHOR_ID}@local.test`, "user"],
  ] as const) {
    await pg(
      `INSERT INTO public."user" (id,name,email,"emailVerified","createdAt","updatedAt",role)
       VALUES ($1,$2,$3,true,now(),now(),$4) ON CONFLICT (id) DO NOTHING`,
      [id, id, email, role],
    );
    await pg(
      `INSERT INTO public."member" (id,"userId","organizationId",role,"createdAt")
       VALUES ($1,$2,$3,$4,now()) ON CONFLICT (id) DO NOTHING`,
      [`mem-${id}`, id, ORG_ID, id === ADMIN_ID ? "owner" : "member"],
    );
  }
  await pg(
    `INSERT INTO public."team" (id,name,slug,"organizationId","createdAt")
     VALUES ($1,$2,$3,$4,now()) ON CONFLICT (id) DO NOTHING`,
    [TEAM_ID, "UAT2597 Reviewers", TEAM_ID, ORG_ID],
  );
  await pg(
    `INSERT INTO public."teamMember" (id,"teamId","userId","createdAt")
     VALUES ($1,$2,$3,now()) ON CONFLICT (id) DO NOTHING`,
    [`tm-${TEAM_ID}`, TEAM_ID, ADMIN_ID],
  );
});

/** An agent that only starts and ends: enough for the real compiler. */
function smallestAgent(slug: string): Record<string, unknown> {
  return {
    agentspec_version: "26.1.0",
    component_type: "Flow",
    id: slug,
    name: slug,
    description: slug,
    metadata: { cinatra: { type: "flow" } },
    inputs: [],
    outputs: [],
    start_node: { $component_ref: "start" },
    nodes: [{ $component_ref: "start" }, { $component_ref: "end" }],
    control_flow_connections: [
      {
        component_type: "ControlFlowEdge",
        name: "e0",
        from_node: { $component_ref: "start" },
        to_node: { $component_ref: "end" },
      },
    ],
    data_flow_connections: [],
    $referenced_components: {
      start: {
        component_type: "StartNode",
        id: "start",
        name: "start",
        inputs: [],
        metadata: { cinatra: { required: [] } },
      },
      end: { component_type: "EndNode", id: "end", name: "end", outputs: [] },
    },
  };
}

/** Propose through the REAL request store, then approve through the REAL
 *  decide primitive with a team access scope. Returns the decide envelope. */
async function proposeThenApprove(proposedScope: string) {
  const slug = `uat2597-${randomUUID().slice(0, 8)}`;
  const packageName = `${proposedScope}/${slug}`;
  proposedNameBySlug.set(slug, packageName);
  const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
  const row = createAgentCreationRequest({
    orgId: ORG_ID,
    authorId: AUTHOR_ID,
    packageSlug: slug,
    packageName,
    packageVersion: "0.1.0",
    proposalSnapshot: {
      packageSlug: slug,
      packageName,
      packageVersion: "0.1.0",
      oas: smallestAgent(slug),
      packageJson: { name: packageName, version: "0.1.0", license: "MIT", description: slug },
      // cinatra#6316: an agent package carries no SKILL.md.
      skillMd: null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    reviewReport: CLEAN_REVIEW_REPORT,
  });

  const { handleAgentCreationRequestDecide } = await import(
    "../mcp/agent-creation-request-handlers"
  );
  const out = (await handleAgentCreationRequestDecide({
    primitiveName: "agent_creation_request_decide",
    input: {
      id: row.id,
      decision: "approve",
      expectedSnapshotHash: row.snapshotHash,
      accessTarget: { level: "team", id: TEAM_ID },
    },
    actor: {
      actorType: "human",
      source: "ui",
      userId: ADMIN_ID,
      organizationId: ORG_ID,
      platformRole: "platform_admin",
    },
    mode: "deterministic",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any)) as {
    error?: string;
    code?: string;
    request?: { status?: string };
    structuredContent?: { agentTemplateId?: string | null };
  };
  return { slug, packageName, out, requestId: row.id };
}

describe.skipIf(!hasDb)("cinatra#2597 — approve resolves the PUBLISHED template (real DB)", () => {
  it("a NON-matching proposed namespace still resolves the published template id", async () => {
    const { slug, packageName, out } = await proposeThenApprove(PROPOSED_SCOPE);
    expect(out.error).toBeUndefined();

    const canonical = `@${INSTANCE_VENDOR}/${slug}`;
    // Sanity: the proposal and the published identity really do differ. Without
    // this the test could pass for the wrong reason.
    expect(packageName).not.toBe(canonical);

    // The row the DB actually holds, read back through the REAL exact-match query.
    const { readAgentTemplateByPackageName } = await import("../store");
    const underCanonical = await readAgentTemplateByPackageName(canonical);
    const underProposed = await readAgentTemplateByPackageName(packageName);
    expect(underCanonical?.id).toBe(publishedTemplateIdBySlug.get(slug));
    // The heart of the defect: nothing is keyed under the proposed name.
    expect(underProposed).toBeNull();

    // …and the approve envelope nonetheless carries the right id.
    expect(out.structuredContent?.agentTemplateId).toBe(underCanonical?.id);
  });

  it("a MATCHING proposed namespace resolves too (the arm that passed by coincidence)", async () => {
    const { slug, out } = await proposeThenApprove(`@${INSTANCE_VENDOR}`);
    expect(out.error).toBeUndefined();
    expect(out.structuredContent?.agentTemplateId).toBe(publishedTemplateIdBySlug.get(slug));
  });

  // cinatra#6427
  const storedAccess = (requestId: string) =>
    pg<{ value: string }>(`SELECT value FROM cinatra.metadata WHERE key = $1`, [
      `agent_creation_approved_access:${JSON.stringify([ORG_ID, requestId])}`,
    ]);
  const decideFor = async (requestId: string, snapshotHash: string, accessTarget: { level: string; id: string }) => {
    const { handleAgentCreationRequestDecide } = await import("../mcp/agent-creation-request-handlers");
    return (await handleAgentCreationRequestDecide({
      primitiveName: "agent_creation_request_decide",
      input: { id: requestId, decision: "approve", expectedSnapshotHash: snapshotHash, accessTarget },
      actor: { actorType: "human", source: "ui", userId: ADMIN_ID, organizationId: ORG_ID, platformRole: "platform_admin" },
      mode: "deterministic",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)) as { error?: string };
  };

  it("a second approval of a decided request leaves the access of the first one as it is", async () => {
    const { out, requestId } = await proposeThenApprove(PROPOSED_SCOPE);
    expect(out.error).toBeUndefined();
    const stored = await storedAccess(requestId);
    expect(stored.map((r) => JSON.parse(r.value))).toEqual([{ level: "team", id: TEAM_ID }]);

    const { readAgentCreationRequestById } = await import("@/lib/agent-creation-requests-store");
    const hash = readAgentCreationRequestById(requestId, ORG_ID)!.snapshotHash;
    expect((await decideFor(requestId, hash, { level: "organization", id: ORG_ID })).error).toBeDefined();
    expect(await storedAccess(requestId)).toEqual(stored);
  });

  it("an approval of a rejected request stores no access", async () => {
    const { createAgentCreationRequest, decideAgentCreationRequestCas } = await import("@/lib/agent-creation-requests-store");
    const slug = `uat2597-${randomUUID().slice(0, 8)}`;
    const row = createAgentCreationRequest({
      orgId: ORG_ID, authorId: AUTHOR_ID, packageSlug: slug, packageName: `${PROPOSED_SCOPE}/${slug}`, packageVersion: "0.1.0",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      proposalSnapshot: { oas: smallestAgent(slug), packageJson: { name: `${PROPOSED_SCOPE}/${slug}`, version: "0.1.0" }, skillMd: null } as any,
      reviewReport: CLEAN_REVIEW_REPORT,
    });
    decideAgentCreationRequestCas({
      id: row.id, orgId: ORG_ID, decidedBy: ADMIN_ID, decision: "reject", reason: "needs work", expectedSnapshotHash: row.snapshotHash,
    });
    expect((await decideFor(row.id, row.snapshotHash, { level: "team", id: TEAM_ID })).error).toMatch(/rejected/);
    expect(await storedAccess(row.id)).toEqual([]);
  });

  it("counts the review runs of a request older than the author's newest 200", async () => {
    const author = `author-${randomUUID()}`;
    await pg(
      `INSERT INTO cinatra.agent_creation_request
         (id, org_id, author_id, package_slug, package_name, package_version, status, proposal_snapshot, review_report, snapshot_hash, created_at, updated_at)
       SELECT gen_random_uuid()::text, $1, $2, 'many-' || n, '@many/a' || n, '0.1.0', 'rejected', '{}'::jsonb,
              jsonb_build_object('reviewRuns', CASE WHEN n = 0 THEN $3::jsonb ELSE '[]'::jsonb END), 'h', now() - CASE WHEN n = 0 THEN interval '2 days' ELSE interval '1 day' END, now()
       FROM generate_series(0, 200) AS n`,
      [ORG_ID, author, JSON.stringify(Array.from({ length: 10 }, (_, i) => new Date(Date.now() - (i + 1) * 1_000).toISOString()))],
    );
    const { handleAgentCreationRequestPropose } = await import("../mcp/agent-creation-request-handlers");
    const slug = `uat2597-${randomUUID().slice(0, 8)}`;
    const out = await handleAgentCreationRequestPropose({
      primitiveName: "agent_creation_request_propose",
      input: {
        packageSlug: slug, packageName: `${PROPOSED_SCOPE}/${slug}`, packageVersion: "0.1.0", oas: smallestAgent(slug),
        packageJson: { name: `${PROPOSED_SCOPE}/${slug}`, version: "0.1.0", license: "MIT", description: slug },
      },
      actor: { actorType: "human", source: "ui", userId: author, organizationId: ORG_ID, platformRole: "member" },
      mode: "deterministic",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    expect(out).toMatchObject({ code: "agent_creation_limit_reached", limit: "maxReviewsPerAuthorPerWindow" });
  });

  it("an author with 200,000 runs in the window is refused, with the time at which a place is free", async () => {
    const author = `author-${randomUUID()}`;
    const DAY = 24 * 60 * 60_000;
    const base = Date.now() - 60 * 60_000;
    // 100 requests of 2,000 runs each, one run every 10 ms; and what is no run time beside them.
    await pg(
      `INSERT INTO cinatra.agent_creation_request
         (id, org_id, author_id, package_slug, package_name, package_version, status, proposal_snapshot, review_report, snapshot_hash, created_at, updated_at)
       SELECT gen_random_uuid()::text, $1, $2, 'many-' || n, '@many/a' || n, '0.1.0', 'rejected', '{}'::jsonb,
              jsonb_build_object('reviewRuns', (
                SELECT jsonb_agg(to_char(to_timestamp(($3::bigint + (n * 2000 + i) * 10) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                FROM generate_series(0, 1999) AS i) || $4::jsonb), 'h', now(), now()
       FROM generate_series(0, 99) AS n`,
      [
        ORG_ID, author, base,
        // The last three have the form of a time and are none; each would sort before every run.
        JSON.stringify(["not a time", 7, null, "9999-99-99T99:99:99.000Z", "9999-02-30T00:00:00.000Z", "9999-12-31T23:59:60.000Z"]),
      ],
    );
    // A request without a list of runs counts once, at its creation: the newest of all.
    await pg(
      `INSERT INTO cinatra.agent_creation_request
         (id, org_id, author_id, package_slug, package_name, package_version, status, proposal_snapshot, review_report, snapshot_hash, created_at, updated_at)
       VALUES (gen_random_uuid()::text, $1, $2, 'many-x', '@many/x', '0.1.0', 'rejected', '{}'::jsonb, NULL, 'h', now(), now())`,
      [ORG_ID, author],
    );
    const { handleAgentCreationRequestPropose } = await import("../mcp/agent-creation-request-handlers");
    const slug = `uat2597-${randomUUID().slice(0, 8)}`;
    const out = await handleAgentCreationRequestPropose({
      primitiveName: "agent_creation_request_propose",
      input: {
        packageSlug: slug, packageName: `${PROPOSED_SCOPE}/${slug}`, packageVersion: "0.1.0", oas: smallestAgent(slug),
        packageJson: { name: `${PROPOSED_SCOPE}/${slug}`, version: "0.1.0", license: "MIT", description: slug },
      },
      actor: { actorType: "human", source: "ui", userId: author, organizationId: ORG_ID, platformRole: "member" },
      mode: "deterministic",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    // The limit is 10: the created one and the nine newest runs of the lists.
    expect(out).toMatchObject({
      code: "agent_creation_limit_reached",
      limit: "maxReviewsPerAuthorPerWindow",
      retryAfter: new Date(base + (200_000 - 9) * 10 + DAY).toISOString(),
    });
  });

  it("REFUSES to publish when the canonical name is already owned by another org", async () => {
    // `agent_templates.package_name` carries a UNIQUE index, so a foreign row
    // under the canonical name would be ADOPTED by publish (upsert by package
    // name) and its id handed back — applying this reviewer's scope to another
    // organization's agent. The collision gate must reject before publishing.
    //
    // The gate must also not depend on paging: it used to call
    // `readAgentTemplates()` with a default limit of 50, so this is asserted
    // against a REAL table (35 seeded templates plus everything these tests
    // added) using a real UNIQUE-indexed row.
    const foreignOrgId = `org-2597-foreign-${randomUUID().slice(0, 8)}`;
    await pg(
      `INSERT INTO public."organization" (id,name,slug,"createdAt") VALUES ($1,$2,$3,now())
       ON CONFLICT (id) DO NOTHING`,
      [foreignOrgId, "UAT2597 Foreign Org", foreignOrgId],
    );
    const squattedSlug = `uat2597-squat-${randomUUID().slice(0, 8)}`;
    const canonical = `@${INSTANCE_VENDOR}/${squattedSlug}`;
    const { createAgentTemplate } = await import("../store");
    const foreignId = `t_${randomUUID()}`;
    await createAgentTemplate({
      id: foreignId,
      name: squattedSlug,
      sourceNl: "cinatra#2597 foreign-owner fixture",
      compiledPlan: [],
      inputSchema: {},
      approvalPolicy: { steps: [] },
      packageName: canonical,
      orgId: foreignOrgId,
    });

    // Now propose the SAME slug in OUR org, under a non-matching namespace, so
    // the rewrite lands on the canonical name the foreign org already owns.
    proposedNameBySlug.set(squattedSlug, `${PROPOSED_SCOPE}/${squattedSlug}`);
    const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
    const row = createAgentCreationRequest({
      orgId: ORG_ID,
      authorId: AUTHOR_ID,
      packageSlug: squattedSlug,
      packageName: `${PROPOSED_SCOPE}/${squattedSlug}`,
      packageVersion: "0.1.0",
      proposalSnapshot: {
        packageSlug: squattedSlug,
        packageName: `${PROPOSED_SCOPE}/${squattedSlug}`,
        packageVersion: "0.1.0",
        oas: { agentspec_version: "26.1.0", component_type: "Flow", name: squattedSlug },
        packageJson: { name: `${PROPOSED_SCOPE}/${squattedSlug}`, version: "0.1.0" },
        skillMd: null,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      reviewReport: CLEAN_REVIEW_REPORT,
    });

    const { handleAgentCreationRequestDecide } = await import(
      "../mcp/agent-creation-request-handlers"
    );
    const out = (await handleAgentCreationRequestDecide({
      primitiveName: "agent_creation_request_decide",
      input: {
        id: row.id,
        decision: "approve",
        expectedSnapshotHash: row.snapshotHash,
        accessTarget: { level: "team", id: TEAM_ID },
      },
      actor: {
        actorType: "human",
        source: "ui",
        userId: ADMIN_ID,
        organizationId: ORG_ID,
        platformRole: "platform_admin",
      },
      mode: "deterministic",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)) as { error?: string; structuredContent?: { agentTemplateId?: string | null } };

    expect(out.error).toMatch(/package-name collision/i);
    // Critically: the foreign row's id is never handed back for scoping.
    expect(out.structuredContent?.agentTemplateId ?? null).not.toBe(foreignId);

    // The foreign row is untouched and still owned by the foreign org.
    const [after] = await pg<{ org_id: string }>(
      `SELECT org_id FROM cinatra.agent_templates WHERE id = $1`,
      [foreignId],
    );
    expect(after.org_id).toBe(foreignOrgId);
  });
});

describe.skipIf(!hasDb)("cinatra#6177 — an approval goes through to the registry (real publish)", () => {
  beforeAll(async () => {
    const real = await vi.importActual<typeof import("../mcp/handlers")>("../mcp/handlers");
    road.handlers = real.createAgentBuilderPrimitiveHandlers() as Record<string, unknown>;
  });
  afterEach(() => {
    registry.failWritesWith = null;
    registry.writes = [];
    process.env.CINATRA_AGENT_REGISTRY_URL = registry.url;
  });
  afterAll(async () => {
    road.handlers = null;
    // The install keeps the skill text of each agent in the local skill store.
    const skillStore = path.join(process.cwd(), "data", "skill-store", "workspace", "~agents");
    await rm(path.join(skillStore, INSTANCE_VENDOR), { recursive: true, force: true });
  });

  const statusOf = async (requestId: string) =>
    (
      await pg<{ status: string }>(
        `SELECT status FROM cinatra.agent_creation_request WHERE id = $1`,
        [requestId],
      )
    )[0]?.status;

  /** Published with the stored credential, under the instance's own name, and
   *  recorded in the database with that name as its origin. */
  async function expectPublished(slug: string): Promise<string | undefined> {
    const name = `@${INSTANCE_VENDOR}/${slug}`;
    expect(Object.keys(registry.packages.get(name)?.versions ?? {})).toEqual(["0.1.0"]);
    // Published under `proposed`; the approval moved `latest` (cinatra#6332).
    expect(registry.packages.get(name)?.["dist-tags"]).toEqual({ proposed: "0.1.0", latest: "0.1.0" });
    expect(registry.writes.at(-1)).toEqual({
      name,
      authorization: `Bearer ${REGISTRY_CREDENTIAL}`,
    });
    const { readAgentTemplateByPackageName, readAgentTemplateOrigin } = await import("../store");
    const template = await readAgentTemplateByPackageName(name);
    expect(template?.orgId).toBe(ORG_ID);
    expect(await readAgentTemplateOrigin(name)).toMatchObject({
      scope: `@${INSTANCE_VENDOR}`,
      visibility: "private",
      registryUrl: registry.url,
    });
    return template?.id;
  }

  it("approve publishes with the stored credential, under the instance's own name", async () => {
    const { slug, out, requestId } = await proposeThenApprove(PROPOSED_SCOPE);
    expect(out.error).toBeUndefined();
    expect(await statusOf(requestId)).toBe("published");
    expect(out.structuredContent?.agentTemplateId).toBe(await expectPublished(slug));
  }, 120_000);

  it("a publish that fails records no approval, and the next approval publishes and installs", async () => {
    registry.failWritesWith = 503;
    const { slug, out, requestId } = await proposeThenApprove(PROPOSED_SCOPE);
    // cinatra#6332 — the publish comes before the approval is recorded.
    expect(out.error).toMatch(/^The registry did not take the package\. \(/);
    expect(out.request).toBeUndefined();
    expect(await statusOf(requestId)).toBe("proposed");
    expect(registry.packages.has(`@${INSTANCE_VENDOR}/${slug}`)).toBe(false);

    registry.failWritesWith = null;
    const [{ snapshot_hash: snapshotHash }] = await pg<{ snapshot_hash: string }>(
      `SELECT snapshot_hash FROM cinatra.agent_creation_request WHERE id = $1`,
      [requestId],
    );
    const { handleAgentCreationRequestDecide } = await import(
      "../mcp/agent-creation-request-handlers"
    );
    const retried = (await handleAgentCreationRequestDecide({
      primitiveName: "agent_creation_request_decide",
      input: { id: requestId, decision: "approve", expectedSnapshotHash: snapshotHash, accessTarget: { level: "team", id: TEAM_ID } },
      actor: {
        actorType: "human",
        source: "ui",
        userId: ADMIN_ID,
        organizationId: ORG_ID,
        platformRole: "platform_admin",
      },
      mode: "deterministic",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)) as { error?: string };
    expect(retried.error).toBeUndefined();
    expect(await statusOf(requestId)).toBe("published");
    expect(await expectPublished(slug)).toBeTruthy();
  }, 120_000);

  it("records no approval, and sends nothing, when the stored credential is for another address", async () => {
    process.env.CINATRA_AGENT_REGISTRY_URL = `${registry.url}/another`;
    const { out, requestId } = await proposeThenApprove(PROPOSED_SCOPE);
    expect(out.code).toBe("publish_credential_missing");
    expect(out.request).toBeUndefined();
    expect(await statusOf(requestId)).toBe("proposed");
    expect(registry.writes).toEqual([]);
  });
});

// cinatra#6316 — an agent a reviewer approved from the chat is installed for
// good: when the container restarts on a NEW data volume (the extension data
// root with its store and runtime mount gone) and without the working-directory
// copy the approval wrote its source to, the boot rebuild brings it back.
//
// The boot rebuild is the two steps the boot runs, in its order: the store
// rematerialize sweep (inside the extension-activation phase) and then the
// agent runtime-mount projection phase. Both select what they rebuild from the
// CANONICAL install rows, so an install that leaves no such row does not come
// back. The web server, the worker and the flow runtime's reload all read an
// agent from the same two places: its template row in the database (which the
// new volume does not touch) and its folder on the runtime mount.
describe.skipIf(!hasDb)("cinatra#6316 — an approved agent survives a new data volume", () => {
  beforeAll(async () => {
    const real = await vi.importActual<typeof import("../mcp/handlers")>("../mcp/handlers");
    road.handlers = real.createAgentBuilderPrimitiveHandlers() as Record<string, unknown>;
  });
  afterAll(async () => {
    road.handlers = null;
    const skillStore = path.join(process.cwd(), "data", "skill-store", "workspace", "~agents");
    await rm(path.join(skillStore, INSTANCE_VENDOR), { recursive: true, force: true });
  });

  it("approve, lose the volume and the working-directory copy, boot: the agent is back", async () => {
    const { slug, out } = await proposeThenApprove(PROPOSED_SCOPE);
    expect(out.error).toBeUndefined();
    const packageName = `@${INSTANCE_VENDOR}/${slug}`;

    const { resolveAgentRuntimeMountDir } = await import("../agent-runtime-mount");
    const mountedOas = path.join(resolveAgentRuntimeMountDir(), INSTANCE_VENDOR, slug, "cinatra", "oas.json");
    // Before the restart the approval placed it on the runtime mount, as a
    // package that carries no skill (the install pipeline's skill check).
    expect(existsSync(mountedOas)).toBe(true);
    expect(existsSync(path.join(path.dirname(path.dirname(mountedOas)), "skills"))).toBe(false);

    // The new data volume and the new container: the extension data root (store
    // and runtime mount) and the working-directory source copy are gone.
    await rm(process.env.CINATRA_EXTENSION_DATA_ROOT!, { recursive: true, force: true });
    await rm(path.join(road.sources, INSTANCE_VENDOR, slug), { recursive: true, force: true });
    expect(existsSync(mountedOas)).toBe(false);

    // The boot rebuild, in boot order.
    const { rematerializeMissingInstalls } = await import("@/lib/extension-store-rematerialize");
    await rematerializeMissingInstalls();
    const { agentMountProjectionPhases } = await import("@/lib/boot/phases/agent-mount-projection");
    for (const phase of agentMountProjectionPhases()) await phase.run();

    // Every process finds it again: the runtime mount holds the agent …
    expect(existsSync(mountedOas), `${packageName} is not on the runtime mount after the boot rebuild`).toBe(true);
    // … its template row is the one the approval created …
    const { readAgentTemplateByPackageName } = await import("../store");
    expect(out.structuredContent?.agentTemplateId).toBeTruthy();
    expect((await readAgentTemplateByPackageName(packageName))?.id).toBe(out.structuredContent?.agentTemplateId);
    // … and it stands on the shared install road: one live agent install row.
    const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
    const rows = (await listInstalledExtensions({})).filter((r) => r.packageName === packageName);
    expect(rows.map((r) => ({ kind: r.kind, status: r.status }))).toEqual([{ kind: "agent", status: "active" }]);
  }, 120_000);

  it("a second publish at a new version updates the installed agent (review r1, finding 1)", async () => {
    const { slug, out } = await proposeThenApprove(PROPOSED_SCOPE);
    expect(out.error).toBeUndefined();
    const packageName = `@${INSTANCE_VENDOR}/${slug}`;

    // The admin edits the agent and publishes it again, at a new version.
    const manifestPath = path.join(road.sources, INSTANCE_VENDOR, slug, "package.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version: string };
    await writeFile(manifestPath, JSON.stringify({ ...manifest, version: "0.2.0" }, null, 2));
    const handlers = road.handlers as Record<string, (r: unknown) => Promise<unknown>>;
    const published = (await handlers.agent_source_publish({
      primitiveName: "agent_source_publish",
      input: { packageSlug: slug, destination: "private" },
      actor: {
        actorType: "human",
        source: "ui",
        userId: ADMIN_ID,
        organizationId: ORG_ID,
        platformRole: "platform_admin",
      },
      mode: "deterministic",
    })) as { error?: string; published?: boolean };
    expect(published.error).toBeUndefined();
    expect(published.published).toBe(true);

    // The install record, the template and the runtime mount all carry 0.2.0.
    const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
    const rows = (await listInstalledExtensions({})).filter((r) => r.packageName === packageName);
    expect(rows.map((r) => ({ status: r.status, version: (r.source as { version?: string }).version }))).toEqual([
      { status: "active", version: "0.2.0" },
    ]);
    const { readAgentTemplateByPackageName } = await import("../store");
    expect((await readAgentTemplateByPackageName(packageName))?.packageVersion).toBe("0.2.0");
    const { resolveAgentRuntimeMountDir } = await import("../agent-runtime-mount");
    const mounted = JSON.parse(
      await readFile(path.join(resolveAgentRuntimeMountDir(), INSTANCE_VENDOR, slug, "package.json"), "utf8"),
    ) as { version?: string };
    expect(mounted.version).toBe("0.2.0");

    // The install was admitted unsigned because this instance recorded publishing
    // exactly these bytes (review r1, note a): the record holds the integrity the
    // registry serves (the stand-in keeps the last publish's packument).
    const packument = registry.packages.get(packageName) as unknown as {
      versions: Record<string, { dist: { integrity?: string } }>;
    };
    const { readInstanceLocalPublishIntegrity } = await import("@/lib/extension-trust-config");
    const served = packument.versions["0.2.0"]?.dist.integrity;
    expect(served).toMatch(/^sha512-/);
    expect(await readInstanceLocalPublishIntegrity(packageName, "0.2.0")).toBe(served);
    expect(await readInstanceLocalPublishIntegrity(packageName, "0.1.0")).toMatch(/^sha512-/);
  }, 120_000);
});

// cinatra#6317 — an agent made in the chat takes a new version from the chat,
// keeps its installed version when that update fails, and is archived and
// removed through the same actions as every installed agent (the Extensions
// screen's archive and uninstall). The proposals are filed as the store row the
// chat proposal writes (its permission rule is in
// agent-creation-update-6317.test.ts); the approval, the publish, the install
// pipeline, the archive and the removal are the real ones.
describe.skipIf(!hasDb)("cinatra#6317 — a chat-created agent is updated, archived and removed on the shared roads", () => {
  beforeAll(async () => {
    const real = await vi.importActual<typeof import("../mcp/handlers")>("../mcp/handlers");
    road.handlers = real.createAgentBuilderPrimitiveHandlers() as Record<string, unknown>;
  });
  afterEach(() => {
    road.failActivationOf = null;
  });
  afterAll(async () => {
    road.handlers = null;
    const skillStore = path.join(process.cwd(), "data", "skill-store", "workspace", "~agents");
    await rm(path.join(skillStore, INSTANCE_VENDOR), { recursive: true, force: true });
  });

  const ADMIN = { actorType: "human", source: "ui", userId: ADMIN_ID, organizationId: ORG_ID, platformRole: "platform_admin" };
  // An administrator of the organization (agent.update), not a platform administrator.
  const EDITOR_ID = `editor-6317-${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    await pg(
      `INSERT INTO public."user" (id,name,email,"emailVerified","createdAt","updatedAt",role)
       VALUES ($1,$1,$2,true,now(),now(),'user') ON CONFLICT (id) DO NOTHING`,
      [EDITOR_ID, `${EDITOR_ID}@local.test`],
    );
    await pg(
      `INSERT INTO public."member" (id,"userId","organizationId",role,"createdAt")
       VALUES ($1,$2,$3,'admin',now()) ON CONFLICT (id) DO NOTHING`,
      [`mem-${EDITOR_ID}`, EDITOR_ID, ORG_ID],
    );
  });

  type Filed = { slug: string; version: string; description: string; author?: string; updateOf?: Record<string, string> };

  /** File one version of the agent as the chat proposal does: the store row,
   *  with the installed agent it is a new version of when it is one. */
  async function file(input: Filed) {
    const { slug, version, description } = input;
    const packageName = `@${INSTANCE_VENDOR}/${slug}`;
    const { createAgentCreationRequest } = await import("@/lib/agent-creation-requests-store");
    return createAgentCreationRequest({
      orgId: ORG_ID,
      authorId: input.author ?? AUTHOR_ID,
      packageSlug: slug,
      packageName,
      packageVersion: version,
      proposalSnapshot: {
        packageSlug: slug,
        packageName,
        packageVersion: version,
        oas: { ...smallestAgent(slug), description },
        packageJson: { name: packageName, version, license: "MIT", description },
        skillMd: null,
        ...(input.updateOf ? { updateOf: input.updateOf } : {}),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      reviewReport: CLEAN_REVIEW_REPORT,
    });
  }

  async function approve(row: { id: string; snapshotHash: string }) {
    const { handleAgentCreationRequestDecide } = await import("../mcp/agent-creation-request-handlers");
    const out = (await handleAgentCreationRequestDecide({
      primitiveName: "agent_creation_request_decide",
      input: { id: row.id, decision: "approve", expectedSnapshotHash: row.snapshotHash, accessTarget: { level: "team", id: TEAM_ID } },
      actor: ADMIN,
      mode: "deterministic",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any)) as {
      error?: string;
      request?: { status?: string };
      structuredContent?: { agentTemplateId?: string | null; request?: { status?: string } };
    };
    return out;
  }

  async function fileAndApprove(input: Filed) {
    const row = await file(input);
    return { packageName: `@${INSTANCE_VENDOR}/${input.slug}`, out: await approve(row), requestId: row.id };
  }

  /** The access scope the approval applies in the app layer (decision-helpers):
   *  the whole organization. */
  async function applyApprovalAccess(templateId: string | null | undefined) {
    const { setExtensionInstallAccess } = await import("@cinatra-ai/extensions/install-access-contract");
    const { agentApprovalAccessPolicy } = await import("../auth-policy-types");
    await setExtensionInstallAccess({
      kind: "agent_template",
      resourceId: String(templateId),
      policy: agentApprovalAccessPolicy({ level: "organization", id: ORG_ID }),
      installedByUserId: ADMIN_ID,
    });
  }

  /** The new version an editor files for the installed first version. */
  const newVersionOf = (slug: string, templateId: string | null | undefined, description = "second version"): Filed => ({
    slug,
    version: "0.2.0",
    description,
    author: EDITOR_ID,
    updateOf: { packageName: `@${INSTANCE_VENDOR}/${slug}`, templateId: String(templateId), installedVersion: "0.1.0" },
  });

  /** What every process runs: the install record, the template row, the runtime mount. */
  async function installedState(packageName: string, slug: string) {
    const { listInstalledExtensions } = await import("@cinatra-ai/extensions/canonical-store");
    const rows = (await listInstalledExtensions({})).filter((r) => r.packageName === packageName);
    const { readAgentTemplateByPackageName } = await import("../store");
    const template = await readAgentTemplateByPackageName(packageName);
    const { resolveAgentRuntimeMountDir } = await import("../agent-runtime-mount");
    const dir = path.join(resolveAgentRuntimeMountDir(), INSTANCE_VENDOR, slug);
    const mounted = existsSync(dir)
      ? {
          version: (JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")) as { version?: string }).version,
          description: (JSON.parse(await readFile(path.join(dir, "cinatra", "oas.json"), "utf8")) as { description?: string }).description,
        }
      : null;
    return {
      rows: rows.map((r) => ({ status: r.status, version: (r.source as { version?: string }).version })),
      template: template ? { id: template.id, version: template.packageVersion } : null,
      mounted,
    };
  }

  it("a new version proposed for an installed chat-created agent is approved and runs as that version", async () => {
    const slug = `uat6317-${randomUUID().slice(0, 8)}`;
    const first = await fileAndApprove({ slug, version: "0.1.0", description: "first version" });
    expect(first.out.error).toBeUndefined();
    const templateId = first.out.structuredContent?.agentTemplateId;
    expect(templateId).toBeTruthy();
    await applyApprovalAccess(templateId);

    const second = await fileAndApprove(newVersionOf(slug, templateId));
    expect(second.out.error).toBeUndefined();
    expect(second.out.structuredContent?.request?.status).toBe("published");
    // The same agent, updated: one live install at 0.2.0, the same template at
    // 0.2.0, and the runtime mount holds the new flow.
    expect(second.out.structuredContent?.agentTemplateId).toBe(templateId);
    expect(await installedState(first.packageName, slug)).toEqual({
      rows: [{ status: "active", version: "0.2.0" }],
      template: { id: templateId, version: "0.2.0" },
      mounted: { version: "0.2.0", description: "second version" },
    });
    expect(registry.packages.get(first.packageName)?.["dist-tags"].latest).toBe("0.2.0");
  }, 180_000);

  it("a failing update leaves the installed version running", async () => {
    const slug = `uat6317-${randomUUID().slice(0, 8)}`;
    const first = await fileAndApprove({ slug, version: "0.1.0", description: "first version" });
    expect(first.out.error).toBeUndefined();
    await applyApprovalAccess(first.out.structuredContent?.agentTemplateId);
    const before = await installedState(first.packageName, slug);
    expect(before.rows).toEqual([{ status: "active", version: "0.1.0" }]);

    road.failActivationOf = `${first.packageName}@0.2.0`;
    const second = await fileAndApprove(newVersionOf(slug, first.out.structuredContent?.agentTemplateId));
    expect(second.out.error?.startsWith(`${first.packageName}@0.2.0 could not be installed: `)).toBe(true);
    expect(second.out.request?.status).toBe("approved");
    // The installed version is the one that runs: install record, template and runtime mount.
    expect(await installedState(first.packageName, slug)).toEqual(before);
    expect(before.mounted).toEqual({ version: "0.1.0", description: "first version" });
    expect(registry.packages.get(first.packageName)?.["dist-tags"].latest).toBe("0.1.0");
  }, 180_000);

  it("an admin archives and removes a chat-created agent with the actions every installed agent uses", async () => {
    const slug = `uat6317-${randomUUID().slice(0, 8)}`;
    const first = await fileAndApprove({ slug, version: "0.1.0", description: "first version" });
    expect(first.out.error).toBeUndefined();
    // The Extensions settings screen's Archive, then Delete on the archived extension.
    const { archiveExtensionPackageFormAction, forceDeleteExtensionPackageFormAction } = await import(
      "@cinatra-ai/extensions/actions"
    );
    redirects.length = 0;
    expect(await archiveExtensionPackageFormAction({ packageName: first.packageName, packageVersion: "0.1.0" })).toBeUndefined();
    expect(redirects).toEqual(["/configuration/extensions"]);
    expect((await installedState(first.packageName, slug)).rows).toEqual([{ status: "archived", version: "0.1.0" }]);

    await forceDeleteExtensionPackageFormAction({
      packageName: first.packageName,
      packageVersion: "0.1.0",
      reason: "made-up agent removed by the test",
      confirmDestructive: true,
    });
    expect(redirects).toEqual(["/configuration/extensions", "/configuration/extensions?tab=archived"]);
    // Nothing of it is left to run: no install record, no template row, nothing on the runtime mount.
    expect(await installedState(first.packageName, slug)).toEqual({ rows: [], template: null, mounted: null });
  }, 180_000);

  it("a proposal filed while the name was free is not installed over the agent another person installed since", async () => {
    const slug = `uat6317-${randomUUID().slice(0, 8)}`;
    // B files a higher version while the name is free; then A's agent is installed under it.
    const later = await file({ slug, version: "0.2.0", description: "filed while free" });
    const first = await fileAndApprove({ slug, version: "0.1.0", description: "first version" });
    expect(first.out.error).toBeUndefined();
    const before = await installedState(first.packageName, slug);

    const out = await approve(later);
    expect(out.error).toMatch(/package-name collision/i);
    expect(out.request).toBeUndefined();
    expect(await installedState(first.packageName, slug)).toEqual(before);
  }, 180_000);
});
