/**
 * THE FILES OF A MESSAGE, ON A REAL POSTGRES.
 *
 * A turn of the assistant opens the files that its messages name with the
 * rights of the person of the turn. The runtime, the walk over the files of a
 * message, their opener, the decision who may read an artifact, the cache of
 * provider files and the store are the product's own. Only the AI provider and
 * the skills and tools around the turn are substituted.
 *
 * A refusal counts only when the turn went to its end, nothing on the way
 * failed, and the product's own decision refused the file. `send` asks for all
 * three, so a turn that breaks is never taken for a refusal.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { AttachmentResolverPorts, LlmAttachmentRef } from "@cinatra-ai/llm";
import { AttachmentRefusal } from "@cinatra-ai/llm/attachment-capability";
import { resolveStreamMessageAttachments } from "../../../../packages/llm/src/attachments/entry-resolve";
import type { ActorContext } from "@/lib/authz/actor-context";
import type { WidgetPrincipal } from "../widget-principal";
import { isPlaceholderDbUrl } from "@/lib/test-support/placeholder-db-url";
import { replayStoreSchema } from "@/lib/test-support/store-schema-replay";

/** This file makes and drops a schema of its own. Set before the product code reads it. */
const SCHEMA = vi.hoisted(() => {
  const own = `cinatra_message_file_rights_${process.pid}_${Date.now()}`;
  process.env.SUPABASE_SCHEMA = own;
  return own;
});

/** What the product decided on the way to a file, in its order, and what a test breaks there on purpose. */
const way = vi.hoisted(() => ({ refusals: [] as string[], broken: "", reads: 0 }));
vi.mock("@/lib/artifacts/artifact-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/artifacts/artifact-read")>();
  return {
    ...real,
    readArtifactRowForActor: (input: Parameters<typeof real.readArtifactRowForActor>[0]) => {
      if (way.broken === "decision") throw new Error("the decision is broken");
      const row = real.readArtifactRowForActor(input);
      if (!row) way.refusals.push("may not read it");
      return row;
    },
    readArtifactRowsForActor: (input: Parameters<typeof real.readArtifactRowsForActor>[0]) => {
      way.reads += 1;
      return real.readArtifactRowsForActor(input);
    },
    resolveArtifactVersionForServe: (input: Parameters<typeof real.resolveArtifactVersionForServe>[0]) => {
      const version = real.resolveArtifactVersionForServe(input);
      if (!version) way.refusals.push("not a revision of it");
      return version;
    },
  };
});
vi.mock("@/lib/auth-session", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/auth-session")>();
  return {
    ...real,
    personOfTurn: async (actor: ActorContext) => {
      const ask = await real.personOfTurn(actor);
      return async () => {
        const person = await ask();
        if (!person) way.refusals.push("no person of the organization");
        return person;
      };
    },
  };
});
vi.mock("@/lib/artifacts/provider-file-cache", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/artifacts/provider-file-cache")>();
  return {
    ...real,
    getCachedProviderFile: (input: Parameters<typeof real.getCachedProviderFile>[0]) => {
      if (way.broken === "cache") throw new Error("the cache is broken");
      return real.getCachedProviderFile(input);
    },
  };
});

const SYSTEM_BODY = "SYSTEM_PROMPT_BODY";
/** The files the provider was sent, as text. */
const sent: string[] = [];
let streamBehaviour: (input: Record<string, unknown>) => Promise<void> = async () => {};

vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/app/api/chat/chat-user-context", () => ({
  buildChatUserContextSections: vi.fn(async () => []),
}));
vi.mock("@/app/api/chat/extension-confirmation", () => ({
  buildExtensionImplementationConfirmationPolicy: () => "",
}));
vi.mock("@cinatra-ai/skills/mcp-client", () => ({
  createDeterministicSkillsClient: () => ({
    installed: { get: async () => ({ body: SYSTEM_BODY }) },
  }),
}));
vi.mock("@cinatra-ai/skills", () => ({
  ensureInstalledSkillsRegistered: vi.fn(async () => undefined),
  resolveInstalledSkillSourcePath: vi.fn(async () => null),
  retireSupersededChatSkillsOnce: vi.fn(async () => undefined),
}));
vi.mock("@/lib/wizard-staging-store", () => ({ getAllStagedByType: () => [] }));
vi.mock("@/lib/wizard-manifest-registry", () => ({
  getAllManifests: vi.fn(async () => []),
}));
/** Which branch of the runtime a turn took: each one issues a token of its own kind for its person. */
const tokens = vi.hoisted(() => ({ chat: vi.fn(), website: vi.fn() }));
vi.mock("@/lib/chat-mcp-actor-token", () => ({
  issueChatMcpActorToken: tokens.chat,
}));
vi.mock("@/lib/widget-mcp-actor-token", () => ({
  issueWidgetMcpActorToken: tokens.website,
}));
vi.mock("@/lib/instance-identity-store", () => ({
  readInstanceIdentity: () => null,
}));
vi.mock("@cinatra-ai/llm", () => ({
  hasConfiguredLlmRuntime: vi.fn(async () => true),
  checkPublicMcpReachability: vi.fn(async () => ({
    status: "reachable",
    url: "https://mcp.example.test/api/mcp",
  })),
  resolveDefaultAdapter: vi.fn(async () => ({
    provider: "openai",
    defaultModel: "test-model",
  })),
  resolveBoundDefaultAdapter: vi.fn(async () => ({
    provider: "openai",
    defaultModel: "test-model",
  })),
  BoundDefaultProviderUnavailableError: class BoundDefaultProviderUnavailableError extends Error {},
  selectSkillDeliveryAdapter: vi.fn(() => ({
    provider: "openai",
    deliver: vi.fn(async () => ({
      tools: [{ type: "function", name: "skill_file_read" }],
      systemContext: "",
      exposure: [],
    })),
  })),
  deliverInjectedSkillsInline: vi.fn(async () => ({
    systemContext: "",
    exposure: [],
    dropped: [],
  })),
  resolveChatExternalMcpTools: vi.fn(async () => []),
  buildLlmMcpServerToolForChat: vi.fn(async () => ({
    type: "mcp",
    name: "cinatra",
    serverLabel: "cinatra",
  })),
  buildLlmMcpServerToolForWidget: vi.fn(async () => ({
    type: "mcp",
    name: "cinatra",
    serverLabel: "cinatra",
  })),
  uploadFile: async (i: { content: Buffer }) => {
    if (way.broken === "upload") throw new Error("the upload is broken");
    sent.push(i.content.toString("utf8"));
    return { id: `prov-${sent.length}` };
  },
  stream: vi.fn(async (input: Record<string, unknown>) => {
    await streamBehaviour(input);
  }),
}));


const DB_URL = process.env.SUPABASE_DB_URL ?? "";
const HAS_DB = DB_URL !== "" && !isPlaceholderDbUrl(DB_URL);
if (process.env.CINATRA_EXTENSION_TABLES_REALDB === "1" && !HAS_DB) {
  throw new Error("the rights on the files of a message are proven on a live Postgres: set SUPABASE_DB_URL");
}
const describeDb = HAS_DB ? describe : describe.skip;

const S = `"${SCHEMA}"`;
const PACK = "@example/message-file-artifact";
const TYPE = `${PACK}:file`;
const ORG = `org-${randomUUID()}`;
const PERSON = `usr-${randomUUID()}`;
const COLLEAGUE = `usr-${randomUUID()}`;
/** Someone who is no member of the organization, while the session still names it. */
const OUTSIDER = `usr-${randomUUID()}`;

let admin: Client;
let dataRoot: string;
let schemaMade = false;
/** The tables of the user directory that this file made. The product names them in `public`. */
const madePublic: string[] = [];

async function seedVersion(artifactId: string, revision: number, content: string | Buffer, mime: string) {
  const revisionId = `${artifactId}-rev-${revision}`;
  const bytes = Buffer.from(content as string);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const blobId = `blob-${revisionId}`;
  const storageKey = `orgs/${ORG}/artifacts/${artifactId}/versions/${revisionId}/${blobId}.bin`;
  const file = join(dataRoot, storageKey);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  await admin.query(
    `INSERT INTO ${S}."artifact_blobs" (id, org_id, storage_backend, storage_key, sha256, size_bytes, mime_detected, created_by)
     VALUES ($1,$2,'local-disk',$3,$4,$5,$6,$7)`,
    [blobId, ORG, storageKey, sha, bytes.length, mime, PERSON],
  );
  await admin.query(
    `INSERT INTO ${S}."resource" (id, org_id, kind, substance_key, mime, size_bytes, metadata, created_by)
     VALUES ($1,$2,'blob',$3,$4,$5,$6::jsonb,$7)`,
    [`res-${revisionId}`, ORG, `${sha}:${revisionId}`, mime, bytes.length, JSON.stringify({ blobId, storageKey }), PERSON],
  );
  await admin.query(
    `INSERT INTO ${S}."representation" (id, org_id, artifact_id, resource_id, revision, form, created_by)
     VALUES ($1,$2,$3,$4,$5,'file',$6)`,
    [revisionId, ORG, artifactId, `res-${revisionId}`, revision, PERSON],
  );
  return { revisionId, file };
}


type Owner = { level: "user" | "team" | "organization"; id: string };

/** A stored file and the reference that a message names it by. */
async function file(content: string, owner: Owner = { level: "user", id: PERSON }): Promise<LlmAttachmentRef> {
  const artifactId = `file-${randomUUID()}`;
  const { revisionId } = await seedVersion(artifactId, 1, content, "text/markdown");
  await admin.query(
    `INSERT INTO ${S}."objects" (id, type, data, org_id, created_by, owner_level, owner_id, visibility, source)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,'test')`,
    [
      artifactId,
      TYPE,
      JSON.stringify({ title: "A file", mime: "text/markdown", latestRepresentationRevisionId: revisionId }),
      ORG,
      PERSON,
      owner.level,
      owner.id,
      owner.level === "user" ? "private" : owner.level,
    ],
  );
  return {
    artifactId,
    representationRevisionId: revisionId,
    digest: createHash("sha256").update(content).digest("hex"),
    mime: "text/markdown",
    originKind: "upload",
  };
}

/** A person as the chat sees one. */
const inTheChat = (userId: string, teamIds: string[] = []): ActorContext =>
  ({
    principalType: "HumanUser",
    principalId: userId,
    organizationId: ORG,
    teamIds,
    projectGrants: [],
    projectIds: [],
    platformRole: "member",
    orgRole: "member",
    authSource: "ui",
  }) as unknown as ActorContext;
/** The same person as the route of the chat window on a website hands one over: no teams, no grants, and the principal. */
const onAWebsite = (userId: string): ActorContext => ({ ...inTheChat(userId), authSource: "a2a" }) as ActorContext;
const websitePrincipal = (userId: string): WidgetPrincipal => ({
  kind: "public_site_widget",
  userId,
  orgId: ORG,
  parentTokenJti: randomUUID(),
  instanceId: "site-1",
  verifiedOrigin: "https://site.example",
  assistantHandle: "wordpress",
  instancesConfigKey: "wordpress",
  lifecycleRead: false,
  platformRole: "member",
});

/** The system text of the model at the end of the last turn. It names each file that did not open. */
let told = "";
/** The system text that the turn itself gave the model. */
let given = "";

/** What the provider takes: every text, whatever the model. */
const TAKES_TEXT = {
  rules: [{ modelPrefixes: ["test-model"], mimeTypes: ["text/markdown"], nativeKind: "file", maxBytes: 1_000_000, cacheTtlMs: 60_000 }],
};

/** Send one message with its files, and say of each what became of it: `new` (sent to the provider now), `stored`
 *  (the provider has it already), or why the product refused it. Anything else that happens is an error of the test.
 *  The product walks over the whole list; the test only sees each step go by. `meanwhile` happens at the moment the
 *  first file is done, so a turn that asks for the rights of all its files at the start opens the later ones too. */
async function send(
  actor: ActorContext,
  refs: LlmAttachmentRef | LlmAttachmentRef[],
  meanwhile?: () => Promise<unknown>,
  /** Happens when the turn has begun, before its first file. */
  beforeFiles?: () => Promise<unknown>,
) {
  sent.length = 0;
  told = "";
  way.refusals.length = 0;
  tokens.chat.mockClear();
  tokens.website.mockClear();
  const website = actor.authSource === "a2a";
  const files = [refs].flat();
  const became: string[] = [];
  const events: string[] = [];
  streamBehaviour = async (input) => {
    given = String(input.system);
    // The turn already asked which files it can name; here the files are opened.
    way.refusals.length = 0;
    await beforeFiles?.();
    const ports = input.attachmentResolverPorts as AttachmentResolverPorts;
    let cacheFailed: unknown;
    const reasons: string[] = [];
    const ids: string[] = [];
    const done = async (what: string) => {
      became.push(what);
      way.refusals.length = 0;
      if (became.length === 1) await meanwhile?.();
    };
    const { messages, system } = await resolveStreamMessageAttachments({
      messages: input.messages as Parameters<typeof resolveStreamMessageAttachments>[0]["messages"],
      provider: "openai",
      model: "test-model",
      system: "",
      declaredAttachmentInput: TAKES_TEXT,
      ports: {
        cacheGet: async (...asked) => {
          let hit;
          // The walk goes on after a cache that failed; the test does not.
          try { hit = await ports.cacheGet(...asked); } catch (error) {
            if (error instanceof AttachmentRefusal) {
              reasons.push(error.message);
              await done(`no refusal: ${error.message}`);
            } else cacheFailed = error;
            throw error;
          }
          if (hit) {
            ids.push(hit.providerFileId);
            await done("stored");
          }
          return hit;
        },
        providerUpload: async (ref, ...asked) => {
          const before = sent.length;
          try { return await ports.providerUpload(ref, ...asked); } catch (error) {
            const reason = (error as Error).message;
            reasons.push(reason);
            if (reason !== `artifact version not resolvable for upload: ${ref.artifactId}/${ref.representationRevisionId} (orgId scope)`) {
              await done(`no refusal: ${reason}`);
              throw error;
            }
            // Refused: once before the cache and once before the upload, both times by the same decision.
            expect(way.refusals).toHaveLength(2);
            expect(way.refusals[1]).toBe(way.refusals[0]);
            expect(sent).toHaveLength(before);
            await done(way.refusals[0]!);
            throw error;
          }
        },
        // The last step of a file that is new to the provider.
        cachePut: async (ref, provider, value) => {
          await ports.cachePut(ref, provider, value);
          ids.push(value.providerFileId);
          await done("new");
        },
      },
    });
    told = system;
    if (cacheFailed) throw cacheFailed;
    const broken = became.find((what) => what.startsWith("no refusal: "));
    if (broken) throw new Error(broken);
    // What the model gets is what the steps gave: each opened file, and a reason for each other one.
    expect(messages.flatMap((message) => message.resolvedAttachments ?? []).map((part) => part.providerFileId)).toEqual(ids);
    expect(system.split("\n").filter((line) => line.startsWith("- ")).map((line) => line.replace(/^.* — (?:provider upload failed: )?/, ""))).toEqual(reasons);
  };
  const [{ runAssistantTurn }, { buildCinatraAssistantRuntimeConfig }] = await Promise.all([
    import("../runtime"),
    import("../cinatra-assistant-config"),
  ]);
  let failed: unknown;
  const behaviour = streamBehaviour;
  streamBehaviour = (input) => behaviour(input).catch((error) => { failed = error; throw error; });
  await runAssistantTurn(buildCinatraAssistantRuntimeConfig(), {
    messages: [{ role: "user", content: "Read the file.", attachments: files }],
    actorContext: actor,
    userId: actor.principalId,
    platformRole: "member",
    sessionOrgId: ORG,
    send: (event: string) => void events.push(event),
    turnIdentity: { turnId: randomUUID(), runId: randomUUID() },
    ...(website ? { widgetPrincipal: websitePrincipal(actor.principalId) } : {}),
  });
  if (failed) throw failed;
  expect(events, "the turn went to its end").not.toContain("error");
  expect(events.at(-1), "the turn went to its end").toBe("done");
  expect(became, "each file was asked for").toHaveLength(files.length);
  // The turn went through the branch of its own kind, for this person.
  const [taken, other] = website ? [tokens.website, tokens.chat] : [tokens.chat, tokens.website];
  expect(taken).toHaveBeenCalledWith(expect.objectContaining({ userId: actor.principalId, orgId: ORG }));
  expect(other).not.toHaveBeenCalled();
  return { files: became, uploaded: [...sent] };
}
/** Every statement that the product sends to the database on the connections of this process, one after another. `fail`
 *  says of each whether it fails, and `before` happens right before one is sent. The own connection of the test is left
 *  out. `begins` are the starts of transactions, `connections` the connections that the statements ran on. */
async function watchStatements<T>(
  run: () => Promise<T>,
  fail: (text: string, at: number) => boolean = () => false,
  before?: (text: string) => Promise<unknown> | undefined,
) {
  const texts: string[] = [];
  const begins: string[] = [];
  const connections = new Set<Client>();
  const real = Client.prototype.query as (this: Client, ...args: unknown[]) => unknown;
  const spy = vi.spyOn(Client.prototype, "query").mockImplementation(function (this: Client, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text;
    if (this === admin) return real.apply(this, args);
    if (/^\s*begin\b/i.test(text)) begins.push(text);
    if (/^\s*(begin|commit|rollback|set)\b/i.test(text)) return real.apply(this, args);
    texts.push(text);
    connections.add(this);
    const first = before?.(text);
    if (first) return first.then(() => real.apply(this, args));
    if (!fail(text, texts.length - 1)) return real.apply(this, args);
    const error = new Error(STATEMENT_FAILED);
    const callback = args.at(-1);
    return typeof callback === "function" ? void callback(error) : Promise.reject(error);
  } as never);
  try {
    return { result: await run(), texts, begins, connections };
  } finally {
    spy.mockRestore();
  }
}
const STATEMENT_FAILED = "this statement failed";
/** The message of an error and of what caused it. */
const whole = (error: unknown): string => (error instanceof Error ? `${error.message} ${whole(error.cause)}` : "");
/** A platform administrator who is no member of the organization. */
const administrator = (): ActorContext => ({ ...inTheChat(OUTSIDER), platformRole: "platform_admin", orgRole: undefined }) as ActorContext;
const setPlatformRole = (role: string | null) => admin.query(`UPDATE public."user" SET role = $2 WHERE id = $1`, [OUTSIDER, role]);

const TEAM = `team-${randomUUID()}`;
const joinTeam = (team: string, userId: string) =>
  admin.query(`INSERT INTO public."teamMember" (id, "teamId", "userId", "createdAt") VALUES ($1,$2,$3,now())`, [randomUUID(), team, userId]);
const leave = (team: string, userId: string) =>
  admin.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1 AND "userId" = $2`, [team, userId]);
const joinOrganization = (userId: string) =>
  admin.query(`INSERT INTO public."member" (id, "organizationId", "userId", "createdAt", role) VALUES ($1,$2,$3,now(),'member')`, [
    randomUUID(), ORG, userId,
  ]);
const leaveOrganization = (userId: string) =>
  admin.query(`DELETE FROM public."member" WHERE "organizationId" = $1 AND "userId" = $2`, [ORG, userId]);
const refusedAs = (...files: string[]) => ({ files, uploaded: [] });
const NOT_READABLE = "may not read it";
const NO_PERSON = "no person of the organization";

describeDb("the files of a message, opened with the rights of the person of the turn", () => {
  beforeAll(async () => {
    dataRoot = await mkdtemp(join(tmpdir(), "message-file-rights-"));
    process.env.CINATRA_ARTIFACT_DATA_ROOT = dataRoot;
    admin = new Client({ connectionString: DB_URL });
    await admin.connect();
    const { postgresSchema } = await import("@/lib/postgres-config");
    if (postgresSchema !== SCHEMA) throw new Error(`the product code uses the schema ${postgresSchema}, not this file's own`);
    await admin.query(`CREATE SCHEMA ${S}`);
    schemaMade = true;
    for (const [name, columns] of [
      ["user", `id text PRIMARY KEY, username text, name text NOT NULL, email text NOT NULL, "emailVerified" boolean NOT NULL, role text`],
      ["organization", `id text PRIMARY KEY, slug text NOT NULL, name text NOT NULL, "createdAt" timestamptz NOT NULL, "archivedAt" timestamptz, "archiveEpoch" int`],
      ["team", `id text PRIMARY KEY, "organizationId" text NOT NULL, name text NOT NULL, slug text NOT NULL, "createdAt" timestamptz NOT NULL`],
      ["teamMember", `id text PRIMARY KEY, "teamId" text NOT NULL, "userId" text NOT NULL, "createdAt" timestamptz NOT NULL, role text`],
      ["member", `id text PRIMARY KEY, "organizationId" text, "userId" text, "createdAt" timestamptz, role text`],
      ["oauthClient", `id text PRIMARY KEY, "clientId" text`],
    ]) {
      const { rows } = await admin.query("SELECT to_regclass($1) AS known", [`public."${name}"`]);
      if (rows[0].known) continue;
      await admin.query(`CREATE TABLE public."${name}" (${columns})`);
      madePublic.push(name);
    }
    const { buildCreateStoreSchemaQueries } = await import("@/lib/drizzle-store");
    await replayStoreSchema(admin, buildCreateStoreSchemaQueries(SCHEMA));
    await admin.query(`INSERT INTO public."organization" (id, slug, name, "createdAt") VALUES ($1,$1,'Files',now())`, [ORG]);
    for (const id of [PERSON, COLLEAGUE, OUTSIDER]) {
      await admin.query(`INSERT INTO public."user" (id, name, email, "emailVerified") VALUES ($1,'A person',$2,true)`, [id, `${id}@example.com`]);
      if (id !== OUTSIDER) await joinOrganization(id);
    }
    await admin.query(`INSERT INTO public."team" (id, "organizationId", name, slug, "createdAt") VALUES ($1,$2,'Files','files',now())`, [TEAM, ORG]);
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    objectTypeRegistry.register(
      {
        type: TYPE,
        category: "content",
        schema: z.record(z.string(), z.unknown()),
        lifecycle: { states: ["active"], initial: "active", transitions: {} },
        renderers: {},
        isArtifact: true,
      } as never,
      PACK,
    );
  }, 180_000);

  afterAll(async () => {
    delete process.env.CINATRA_ARTIFACT_DATA_ROOT;
    if (dataRoot) await rm(dataRoot, { recursive: true, force: true });
    if (!admin) return;
    if (schemaMade) {
      await admin.query(`DELETE FROM public."teamMember" WHERE "teamId" = $1`, [TEAM]);
      await admin.query(`DELETE FROM public."team" WHERE id = $1`, [TEAM]);
      await admin.query(`DELETE FROM public."member" WHERE "organizationId" = $1`, [ORG]);
      await admin.query(`DELETE FROM public."organization" WHERE id = $1`, [ORG]);
      await admin.query(`DELETE FROM public."user" WHERE id = ANY($1)`, [[PERSON, COLLEAGUE, OUTSIDER]]);
      await admin.query(`DROP SCHEMA ${S} CASCADE`);
    }
    for (const name of madePublic) await admin.query(`DROP TABLE public."${name}"`);
    await admin.end();
  });

  it("gives a person the own file", async () => {
    expect((await send(inTheChat(PERSON), await file("own"))).uploaded).toEqual(["own"]);
  });

  it("names to the model the files the person can read, and no other (cinatra#7756)", async () => {
    const own = await file("own, named");
    const foreign = await file("private of a colleague, not named", { level: "user", id: COLLEAGUE });
    await send(inTheChat(PERSON), [own, foreign]);
    expect(given, "names the own file").toContain(`- "A file": artifact id "${own.artifactId}"`);
    expect(given).not.toContain(foreign.artifactId);
    await send(onAWebsite(PERSON), own);
    expect(given, "the chat window on a website").not.toContain(own.artifactId);
  });

  it("names all files of a turn with one read of the files", async () => {
    way.reads = 0;
    await send(inTheChat(PERSON), [await file("one of three"), await file("two of three"), await file("three of three")]);
    expect(way.reads).toBe(1);
  });

  it("gives a person the own file in the chat window on a website", async () => {
    expect((await send(onAWebsite(PERSON), await file("own, on a website"))).uploaded).toEqual(["own, on a website"]);
  });

  it("gives nothing of a file the person may not read in the chat window on a website", async () => {
    expect(await send(onAWebsite(COLLEAGUE), await file("private, on a website"))).toEqual(refusedAs(NOT_READABLE));
  });

  it("gives everyone in the organization a file that is open to it", async () => {
    const open = await file("open", { level: "organization", id: ORG });
    expect((await send(inTheChat(COLLEAGUE), open)).uploaded).toEqual(["open"]);
  });

  it("gives nothing of a file the person may not read", async () => {
    expect(await send(inTheChat(COLLEAGUE), await file("private"))).toEqual(refusedAs(NOT_READABLE));
  });

  it("gives nothing of it from the cache of provider files", async () => {
    const own = await file("private, sent before");
    expect((await send(inTheChat(PERSON), own)).files).toEqual(["new"]);
    expect(await send(inTheChat(PERSON), own)).toEqual({ files: ["stored"], uploaded: [] });
    expect(await send(inTheChat(COLLEAGUE), own)).toEqual(refusedAs(NOT_READABLE));
  });

  it("gives nothing when the revision is not one of the named file", async () => {
    const first = await file("the first file");
    await send(inTheChat(PERSON), first);
    const second = await file("the second file", { level: "user", id: COLLEAGUE });
    expect(await send(inTheChat(COLLEAGUE), { ...first, artifactId: second.artifactId })).toEqual(refusedAs("not a revision of it"));
  });

  it("gives nothing any more to a person who has lost the right, from the next file of the same turn on", async () => {
    const owner: Owner = { level: "team", id: TEAM };
    const [first, second, stored] = [await file("one", owner), await file("two", owner), await file("three", owner)];
    const member = inTheChat(COLLEAGUE, [TEAM]);
    await joinTeam(TEAM, COLLEAGUE);
    expect((await send(member, [first, second])).uploaded).toEqual(["one", "two"]);
    expect((await send(member, stored)).uploaded).toEqual(["three"]);
    const [third, fourth] = [await file("four", owner), await file("five", owner)];
    // Taken out of the team while the first file is handed over: neither the stored nor a new file opens.
    expect(await send(member, [third, stored], () => leave(TEAM, COLLEAGUE))).toEqual({ files: ["new", NOT_READABLE], uploaded: ["four"] });
    await joinTeam(TEAM, COLLEAGUE);
    expect(await send(member, [first, fourth], () => leave(TEAM, COLLEAGUE))).toEqual({ files: ["stored", NOT_READABLE], uploaded: [] });
  });

  it("gives nothing by a team the person has left and a project that the team got only afterwards", async () => {
    const project = `project-${randomUUID()}`;
    const grant = (level: "user" | "team", id: string) =>
      admin.query(`INSERT INTO ${S}."project_access" (project_id, principal_level, principal_id, role, granted_by) VALUES ($1,$2,$3,'read',$4)`, [
        project, level, id, PERSON,
      ]);
    await admin.query(`INSERT INTO ${S}."projects" (id, name, slug, owner_level, owner_id, organization_id) VALUES ($1,'A project',$1,'user',$2,$3)`, [
      project, PERSON, ORG,
    ]);
    const [open, inProject] = [await file("open to all", { level: "organization", id: ORG }), await file("of the project")];
    await admin.query(`UPDATE ${S}."objects" SET project_id = $2 WHERE id = $1`, [inProject.artifactId, project]);
    await joinTeam(TEAM, COLLEAGUE);
    await grant("user", COLLEAGUE);
    const member = {
      ...inTheChat(COLLEAGUE, [TEAM]),
      projectGrants: [{ projectId: project, effectiveRole: "read", accessSource: "user" }],
      projectIds: [project],
    } as ActorContext;
    let isNext = false;
    try {
      expect((await send(member, inProject)).files).toEqual(["new"]);
      expect((await send(member, inProject)).files).toEqual(["stored"]);
      // The project is taken from the person after the first file. While the rights for the second one are read, between
      // the teams and the projects, the person leaves the team, and only then the team gets the project.
      const turn = () =>
        send(member, [open, inProject], async () => {
          await admin.query(`DELETE FROM ${S}."project_access" WHERE project_id = $1`, [project]);
          isNext = true;
        });
      const { result } = await watchStatements(turn, undefined, (text) => {
        if (!isNext || !text.includes('"project_access"')) return undefined;
        isNext = false;
        return leave(TEAM, COLLEAGUE).then(() => grant("team", TEAM));
      });
      expect(isNext, "the change came between two readings").toBe(false);
      expect(result).toEqual({ files: ["new", NOT_READABLE], uploaded: ["open to all"] });
    } finally {
      await leave(TEAM, COLLEAGUE);
    }
  });

  it.each([["the chat", inTheChat], ["the chat window on a website", onAWebsite]])(
    "gives nothing any more to a person who leaves the organization during a turn: %s",
    async (_where, as) => {
      const [first, second] = [await file("before"), await file("after")];
      const turn = send(as(PERSON), [first, second], () => leaveOrganization(PERSON));
      expect(await turn.finally(() => joinOrganization(PERSON))).toEqual({ files: ["new", NO_PERSON], uploaded: ["before"] });
    },
  );

  it.each([["the chat", inTheChat], ["the chat window on a website", onAWebsite]])(
    "gives nothing in the whole turn to a person who joins the organization during it: %s",
    async (_where, as) => {
      const open: Owner = { level: "organization", id: ORG };
      const refs = [await file("open, before", open), await file("open, after", open)];
      const turn = send(as(OUTSIDER), refs, () => joinOrganization(OUTSIDER));
      expect(await turn).toEqual(refusedAs(NO_PERSON, NO_PERSON));
      // The next turn begins as a member.
      expect((await send(as(OUTSIDER), refs).finally(() => leaveOrganization(OUTSIDER))).files).toEqual(["new", "new"]);
    },
  );

  it.each([["the chat", inTheChat], ["the chat window on a website", onAWebsite]])(
    "gives nothing to a person who joins the organization after the turn has begun and before its first file: %s",
    async (_where, as) => {
      const ref = await file("open, for later", { level: "organization", id: ORG });
      const turn = send(as(OUTSIDER), ref, undefined, () => joinOrganization(OUTSIDER));
      expect(await turn.finally(() => leaveOrganization(OUTSIDER))).toEqual(refusedAs(NO_PERSON));
    },
  );

  it("takes no failed reading of a right for a missing right, whichever reading it is", async () => {
    const { actorAsOfNow } = await import("@/lib/auth-session");
    await joinTeam(TEAM, OUTSIDER);
    await joinOrganization(OUTSIDER);
    await setPlatformRole("admin");
    try {
      const actor = { ...administrator(), orgRole: "member", teamIds: [TEAM], teamRoles: { [TEAM]: "member" } } as ActorContext;
      const { result, texts, begins, connections } = await watchStatements(() => actorAsOfNow(actor));
      // One transaction on one connection, which sees one state of the database.
      expect(connections.size).toBe(1);
      expect(begins).toEqual([expect.stringMatching(/^begin isolation level repeatable read/)]);
      expect(result).toMatchObject({ platformRole: "platform_admin", orgRole: "member", teamIds: [TEAM] });
      // The membership, the team role column, the teams, the projects and who may use them, the platform role.
      for (const table of ["member", "information_schema", "teamMember", "projects", "project_access", "project_co_owners", "user"]) {
        expect(texts.some((text) => new RegExp(`\\b${table}\\b`).test(text)), table).toBe(true);
      }
      for (const [at, text] of texts.entries()) {
        const outcome = await watchStatements(() => actorAsOfNow(actor).then(() => "an answer", whole), (_text, i) => i === at);
        expect(outcome.result, text).toContain(STATEMENT_FAILED);
      }
    } finally {
      await setPlatformRole(null);
      await leaveOrganization(OUTSIDER);
      await leave(TEAM, OUTSIDER);
    }
  });

  it("refuses the file when one reading of the platform role fails, once, and logs it", async () => {
    const open: Owner = { level: "organization", id: ORG };
    const [first, second] = [await file("for the administrator", open), await file("and one more", open)];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await setPlatformRole("admin");
    let broken = false;
    try {
      expect((await send(administrator(), first)).uploaded).toEqual(["for the administrator"]);
      const turn = () => send(administrator(), [first, second], async () => void (broken = true));
      const { result } = await watchStatements(() => turn().then(() => "an ordinary turn", whole), (text) => broken && /from "user"/.test(text) && !(broken = false));
      expect(result).toContain("no refusal: the file could not be opened");
      expect(broken).toBe(false); // The one failure has happened.
      expect(sent).toEqual([]);
      expect(told.split("\n").filter((line) => line.startsWith("- "))).toEqual([expect.stringMatching(/ — the file could not be opened$/)]);
      expect(told).not.toContain(STATEMENT_FAILED);
      const logged = log.mock.calls.filter(([line]) => String(line).includes(second.artifactId));
      expect(logged.map(([, error]) => whole(error))).toEqual([expect.stringContaining(STATEMENT_FAILED)]);
    } finally {
      log.mockRestore();
      await setPlatformRole(null);
    }
  });

  it.each([
    ["decision", COLLEAGUE, NOT_READABLE, "no refusal: the file could not be opened"],
    ["cache", PERSON, "stored", "the cache is broken"], // The product goes on with an upload, so the provider has the file.
    ["upload", PERSON, "new", "no refusal: the file could not be opened"],
  ])("does not take a broken %s for a refusal, and tells the model nothing of the failure", async (what, who, afterwards, seen) => {
    const own = await file(`own, with a broken ${what}`);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    way.broken = what;
    try {
      await expect(send(inTheChat(who), own)).rejects.toThrow(seen);
      expect(told).not.toContain("broken");
      if (what !== "cache") {
        expect(told).toContain(`${what === "upload" ? "provider upload failed: " : "NOT readable — "}the file could not be opened`);
        expect(log.mock.calls).toContainEqual([expect.stringContaining(own.artifactId), expect.objectContaining({ message: `the ${what} is broken` })]);
      }
    } finally {
      way.broken = "";
      log.mockRestore();
    }
    expect((await send(inTheChat(who), own)).files).toEqual([afterwards]);
  });

  it("keeps the narrow rights of the chat window on a website: a file of the person's team stays closed there", async () => {
    await joinTeam(TEAM, COLLEAGUE);
    const shared = await file("for the team", { level: "team", id: TEAM });
    expect(await send(onAWebsite(COLLEAGUE), shared)).toEqual(refusedAs(NOT_READABLE));
    expect((await send(inTheChat(COLLEAGUE, [TEAM]), shared)).uploaded).toEqual(["for the team"]);
    await leave(TEAM, COLLEAGUE);
  });
});
