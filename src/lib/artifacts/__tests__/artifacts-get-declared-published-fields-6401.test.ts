import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// cinatra#6401: the artifact read returns the published fields a TYPE declares.
//
// A publish run writes back onto the artifact it published, through
// `objects_update`, the record of where it published it (for example the page
// address). Which fields of a row that record is, is the declaration of the
// row's type: the keyword `x-cinatra-published` in the inline schema of the
// claim over the type its pack owns. The read (`artifacts_get`, `artifacts_list`,
// the run-scoped get, the MCP tool) returns exactly the declared fields, after
// every key it answers itself, and core names no field. A type that declares
// none gets none, whatever its row holds. Values pass only as non-empty strings
// up to the cap, an `address` only as an absolute http/https URL. Every type
// and field below is made up, except the blog post case, which copies the blog
// post type's declaration to show its answer is unchanged. Object store mocked
// (no DB), with the same mocks as connector-ref-source-url.test.ts.

const listObjectsByFilter = vi.fn();
const getObjectById = vi.fn();

vi.mock("@/lib/objects-store", () => ({
  listObjectsByFilter: (...a: unknown[]) => listObjectsByFilter(...a),
  getObjectById: (...a: unknown[]) => getObjectById(...a),
}));
vi.mock("../artifact-retention", () => ({
  tombstoneArtifact: vi.fn(),
}));
vi.mock("../artifact-creation", () => ({
  createSemanticArtifact: vi.fn(),
}));
vi.mock("../semantic-assertion-store", () => ({
  listEligibleAssertions: vi.fn().mockReturnValue([]),
  listEligibleAssertionsForArtifacts: vi.fn().mockReturnValue(new Map()),
  listArtifactIdsForExtension: vi.fn(),
  primaryExtensionFor: vi.fn().mockReturnValue("@cinatra-ai/default-artifact"),
  listActiveAssertions: vi.fn(),
  getAssertionByIdForReplay: vi.fn(),
}));
vi.mock("../representation-store", () => ({
  listRepresentations: vi.fn(),
  getLatestRepresentation: vi.fn(),
  getRepresentationByIdForReplay: vi.fn(),
}));
vi.mock("@/lib/objects/effective-identity", () => ({
  resolveArtifactEffectiveIdentities: vi.fn().mockReturnValue(new Map()),
  resolveArtifactEffectiveIdentity: vi.fn().mockReturnValue({
    identity: { kind: "default-artifact", selectable: false, assertionId: null },
    eligibleExtensions: [],
  }),
}));
// The live presentation resolver opens a Postgres session; this unit suite
// must never reach a database, so it is mocked like the effective identity.
vi.mock("@/lib/objects/presentation-identity", () => ({
  resolveArtifactPresentationIdentities: vi.fn().mockReturnValue(new Map()),
  resolveArtifactPresentationIdentity: vi.fn().mockReturnValue({
    identity: { kind: "default-artifact", selectable: false, assertionId: null },
    tier: "claim-backed",
    suggestions: [],
  }),
}));
vi.mock("@/lib/register-all-object-types", () => ({
  registerAllObjectTypes: vi.fn(),
}));
vi.mock("@/lib/authz/build-actor-context", () => ({
  buildActorContextFromPrimitive: () => ({
    principalType: "ServiceAccount",
    principalId: "svc",
  }),
}));
// The MCP tool reads its organization from the request scope.
vi.mock("@/lib/mcp-tool-scope", () => ({
  resolveScope: () => ({ orgId: "org1", userId: null, actor: undefined }),
}));

const PACK = "@fixture-scope/notice-artifact";
const NOTICE = `${PACK}:notice`;

const NOTICE_FIELDS = {
  noticePostedUrl: "https://notices.example.com/2026/12/the-lighthouse/",
  noticePostedId: "4711",
};
const NOTICE_KEYS = Object.keys(NOTICE_FIELDS);

function noticeSchema(declaration?: Record<string, string>) {
  return {
    type: "object",
    properties: {
      title: { type: "string" },
      noticePostedUrl: { type: "string" },
      noticePostedId: { type: "string" },
      objectType: { type: "string" },
    },
    additionalProperties: true,
    ...(declaration ? { "x-cinatra-published": declaration } : {}),
  };
}

/** The blog post type's claim schema, as its pack declares it (cinatra#6401). */
const BLOG_POST_PACK = "@fixture-scope/blog-post-artifact";
const BLOG_POST = `${BLOG_POST_PACK}:post`;
const BLOG_POST_ADDRESS = {
  wordpressPublishedUrl: "https://blog.example.com/2026/09/the-lighthouse/",
  wordpressPublishedExternalId: "4711",
  wordpressPublishedRevisionId: "rev-wp-2",
};
function blogPostSchema(declared: boolean) {
  return {
    type: "object",
    properties: {
      title: { type: "string" },
      bodyMarkdown: { type: "string" },
      createdByRunId: { type: "string" },
      wordpressPublishedUrl: { type: "string" },
      wordpressPublishedExternalId: { type: "string" },
      wordpressPublishedRevisionId: { type: "string" },
    },
    additionalProperties: true,
    ...(declared
      ? {
          "x-cinatra-published": {
            wordpressPublishedUrl: "address",
            wordpressPublishedExternalId: "text",
            wordpressPublishedRevisionId: "text",
          },
        }
      : {}),
  };
}

/** Register a made-up artifact type through the real artifact bridge, in the
 *  module graph the service under test reads. */
async function registerType(pack: string, type: string, schema: Record<string, unknown>) {
  const { registerParsedArtifactManifest } = await import(
    "@cinatra-ai/objects/register-artifact-extensions"
  );
  registerParsedArtifactManifest(
    {
      accepts: { file: { mimeTypes: ["text/markdown"] } },
      objectTypes: [
        {
          type,
          claim: "dedicated",
          dispositions: { projection: "artifact-safe", pinnable: true },
          schema,
        },
      ],
    },
    pack,
  );
}

function row(type: string, data: Record<string, unknown>, id = "row-1") {
  return {
    id,
    type,
    data: {
      artifactType: "file",
      title: "The lighthouse",
      mime: "text/markdown",
      size: 12,
      originKind: "agent_generated",
      ...data,
    },
    createdAt: "2026-09-01T00:00:00Z",
    updatedAt: "2026-09-02T00:00:00Z",
  };
}

beforeEach(() => {
  listObjectsByFilter.mockReset();
  getObjectById.mockReset();
});
afterEach(() => vi.resetModules());

describe("cinatra#6401: the artifact read returns the published fields a type declares", () => {
  it("getArtifact returns the declared fields of the row's type", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row(NOTICE, NOTICE_FIELDS));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" }) as Record<string, unknown> | null;
    expect(summary?.objectType).toBe(NOTICE);
    expect(summary?.noticePostedUrl).toBe(NOTICE_FIELDS.noticePostedUrl);
    expect(summary?.noticePostedId).toBe("4711");
  });

  it("a type that declares none gets none, whatever its row holds", async () => {
    await registerType(PACK, NOTICE, noticeSchema());
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row(NOTICE, { ...NOTICE_FIELDS, ...BLOG_POST_ADDRESS }));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary).not.toBeNull();
    for (const key of [...NOTICE_KEYS, ...Object.keys(BLOG_POST_ADDRESS)]) {
      expect(summary).not.toHaveProperty(key);
    }
  });

  it("returns only the fields the type declares, never another key of the row", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row(NOTICE, { ...NOTICE_FIELDS, secretToken: "not-a-published-value" }));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary).toHaveProperty("noticePostedId", "4711");
    expect(summary).not.toHaveProperty("noticePostedUrl");
    expect(summary).not.toHaveProperty("secretToken");
  });

  it("the run-scoped artifacts_get handler returns the declared fields", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { extensionArtifactGet } = await import("../extension-artifact-reads");
    getObjectById.mockReturnValue(row(NOTICE, NOTICE_FIELDS));
    const artifact = (await extensionArtifactGet(
      {
        admission: {
          packageName: "@fixture-scope/reader-agent",
          packageVersion: "1.0.0",
          admittedPackages: [PACK],
          admittedTypes: [NOTICE],
          declarationDigest: "0".repeat(64),
        },
        orgId: "org1",
        runId: "run-6401",
        audit: async () => {},
      },
      { artifactId: "row-1", objectType: NOTICE },
    )) as unknown as Record<string, unknown>;
    expect(artifact.objectType).toBe(NOTICE);
    expect(artifact.noticePostedUrl).toBe(NOTICE_FIELDS.noticePostedUrl);
    expect(artifact.noticePostedId).toBe("4711");
  });

  it("the MCP artifacts_get tool returns the declared fields in its result", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { createArtifactsModule } = await import("../mcp");
    const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
    const server = {
      registerTool: (name: string, _meta: unknown, handler: (input: unknown) => Promise<unknown>) =>
        handlers.set(name, handler),
    } as never;
    createArtifactsModule().registerCapabilities(server);
    getObjectById.mockReturnValue(row(NOTICE, NOTICE_FIELDS));
    const result = (await handlers.get("artifacts_get")!({ artifactId: "row-1" })) as {
      content: Array<{ type: string; text: string }>;
      structuredContent: { artifact: Record<string, unknown> };
    };
    for (const key of NOTICE_KEYS) {
      expect(result.structuredContent.artifact[key]).toBe(NOTICE_FIELDS[key as keyof typeof NOTICE_FIELDS]);
    }
    const text = JSON.parse(result.content[0]!.text) as { artifact: Record<string, unknown> };
    expect(text.artifact.noticePostedUrl).toBe(NOTICE_FIELDS.noticePostedUrl);
  });

  it("the listing returns the declared fields of each row", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { listArtifacts } = await import("../artifact-service");
    listObjectsByFilter.mockImplementation((filter: { type?: string }) =>
      filter?.type === NOTICE ? [row(NOTICE, NOTICE_FIELDS)] : [],
    );
    const rows = listArtifacts({ orgId: "org1" }) as unknown as Array<Record<string, unknown>>;
    const listed = rows.find((r) => r.artifactId === "row-1");
    expect(listed?.noticePostedUrl).toBe(NOTICE_FIELDS.noticePostedUrl);
    expect(listed?.noticePostedId).toBe("4711");
  });

  it("leaves out an address that is not an absolute http/https URL, and values that are not non-empty strings within the cap", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    const bad: Array<[unknown, unknown]> = [
      ["javascript:alert(1)", 4711],
      ["/2026/12/the-lighthouse/", ""],
      ["", null],
      [42, "x".repeat(2049)],
      [`https://notices.example.com/${"a".repeat(2048)}`, { id: "4711" }],
    ];
    for (const [noticePostedUrl, noticePostedId] of bad) {
      getObjectById.mockReturnValue(row(NOTICE, { noticePostedUrl, noticePostedId }));
      const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
      expect(summary).not.toBeNull();
      for (const key of NOTICE_KEYS) expect(summary).not.toHaveProperty(key);
    }
  });

  it("leaves out an address that carries a user name or a password", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    // The addresses are built here, so the source holds no address with a
    // credential in it: a user name and a password, a bare user name, a bare
    // password.
    const withUserInfo = (username: string, password: string) => {
      const u = new URL("https://notices.example.com/2026/12/the-lighthouse/");
      u.username = username;
      u.password = password;
      return u.href;
    };
    const credentialAddresses = [
      withUserInfo("editor", "placeholder-pw"),
      withUserInfo("editor", ""),
      withUserInfo("", "placeholder-pw"),
    ];
    for (const noticePostedUrl of credentialAddresses) {
      expect(new URL(noticePostedUrl).username + new URL(noticePostedUrl).password).not.toBe("");
      getObjectById.mockReturnValue(row(NOTICE, { noticePostedUrl, noticePostedId: "4711" }));
      const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
      expect(summary, noticePostedUrl).not.toHaveProperty("noticePostedUrl");
      expect(summary).toHaveProperty("noticePostedId", "4711");
    }
  });

  it("holds a descriptor registered without the manifest parse to the same bound", async () => {
    // A pack's own code may register its type directly. The read checks the
    // declared names and kinds again, so such a declaration reads no key core
    // writes, no property of every object, no path and no unknown kind.
    await registerType(PACK, NOTICE, noticeSchema());
    const { objectTypeRegistry } = await import("@cinatra-ai/objects/registry");
    const def = objectTypeRegistry.resolve(NOTICE)!;
    objectTypeRegistry.register(
      {
        ...def,
        publishedFields: [
          { field: "latestDigest", kind: "text" },
          { field: "viewerHint", kind: "text" },
          { field: "excerpt", kind: "text" },
          { field: "constructor", kind: "text" },
          { field: "toString", kind: "text" },
          { field: "notice.postedUrl", kind: "text" },
          { field: "noticePostedUrl", kind: "secret" },
          { field: "noticePostedId", kind: "text" },
        ] as never,
      },
      PACK,
    );
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(
      row(NOTICE, {
        ...NOTICE_FIELDS,
        latestDigest: "sha256-of-the-bytes",
        viewerHint: "mime",
        excerpt: "the first words",
        constructor: "x",
        toString: "y",
        "notice.postedUrl": "z",
      }),
    );
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" }) as Record<string, unknown>;
    for (const key of ["latestDigest", "viewerHint", "excerpt", "notice.postedUrl", "noticePostedUrl"]) {
      expect(summary, key).not.toHaveProperty(key);
    }
    expect(Object.hasOwn(summary, "constructor")).toBe(false);
    expect(Object.hasOwn(summary, "toString")).toBe(false);
    expect(summary).toHaveProperty("noticePostedId", "4711");
  });

  it("a declared field never replaces a key the read answers itself", async () => {
    // The bridge registers what the declaration states; the read still refuses
    // to let a declared field stand in for one of its own keys.
    await registerType(PACK, NOTICE, noticeSchema({ objectType: "text", noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row(NOTICE, { objectType: "@fixture-scope/other:thing", ...NOTICE_FIELDS }));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary?.objectType).toBe(NOTICE);
    expect(summary).toHaveProperty("noticePostedId", "4711");
  });

  it("a row without the declared fields keeps its summary's shape", async () => {
    await registerType(PACK, NOTICE, noticeSchema({ noticePostedUrl: "address", noticePostedId: "text" }));
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row(NOTICE, {}));
    const summary = getArtifact({ artifactId: "row-1", orgId: "org1" });
    expect(summary).not.toBeNull();
    for (const key of NOTICE_KEYS) expect(summary).not.toHaveProperty(key);
    expect(summary?.sourceUrl).toBeNull();
  });

  it("the blog post type's declaration gives the answer the fixed projection gave, byte for byte", async () => {
    // Before cinatra#6401 the read appended the three WordPress address keys,
    // in this order, after every other key. With the type's declaration the
    // answer is the same text.
    const { getArtifact } = await import("../artifact-service");
    await registerType(BLOG_POST_PACK, BLOG_POST, blogPostSchema(false));
    getObjectById.mockReturnValue(row(BLOG_POST, BLOG_POST_ADDRESS, "post-1"));
    const plain = getArtifact({ artifactId: "post-1", orgId: "org1" });
    await registerType(BLOG_POST_PACK, BLOG_POST, blogPostSchema(true));
    const declared = getArtifact({ artifactId: "post-1", orgId: "org1" });
    expect(JSON.stringify(declared)).toBe(JSON.stringify({ ...plain, ...BLOG_POST_ADDRESS }));
  });

  it("core's artifact service names no published field", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../artifact-service.ts", import.meta.url)),
      "utf8",
    );
    for (const key of [...NOTICE_KEYS, ...Object.keys(BLOG_POST_ADDRESS)]) {
      expect(source).not.toContain(key);
    }
  });
});

// cinatra#7136: a published field may be a LIST OF RECORDS. The type names the
// field, the record keys and which key is an address.
describe("cinatra#7136: the artifact read returns a declared list of records", () => {
  const schema = {
    type: "object",
    properties: {
      postings: {
        type: "array",
        items: { type: "object", properties: { board: { type: "string" }, link: { type: "string" } } },
      },
    },
    additionalProperties: true,
    "x-cinatra-published": { postings: { board: "text", link: "address" } },
  };

  async function read(postings: unknown) {
    await registerType(PACK, NOTICE, schema);
    const { getArtifact } = await import("../artifact-service");
    getObjectById.mockReturnValue(row(NOTICE, { postings }));
    return getArtifact({ artifactId: "row-1", orgId: "org1" }) as Record<string, unknown> | null;
  }

  it("returns each record with its declared keys and a safe address only", async () => {
    const summary = await read([
      { board: "north", link: "https://boards.example.com/1", token: "not-published" },
      { board: "south", link: "javascript:alert(1)" },
      { board: "", link: "" },
      "no record",
    ]);
    expect(summary?.postings).toEqual([
      { board: "north", link: "https://boards.example.com/1" },
      { board: "south" },
    ]);
  });

  it("returns a list of fifty whole and leaves a longer one out, never cut", async () => {
    const list = (count: number) => Array.from({ length: count }, (_, i) => ({ board: `b${i}` }));
    expect(await read(list(50))).toHaveProperty("postings", list(50));
    vi.resetModules();
    const over = await read(list(51));
    expect(over).not.toBeNull();
    expect(over).not.toHaveProperty("postings");
  });
});
