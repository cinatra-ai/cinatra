import "server-only";

import type {
  ExtensionCreationRequestKind,
  ExtensionCreationRequestRow,
  ExtensionCreationRequestStatus,
  ProposedFile,
} from "@/lib/extension-creation-request-store";
import type { ProposalFilesVerdict } from "@/lib/extension-creation-request-files";
import { buildListPage, decodeCursor } from "@/lib/mcp-pagination";
import semver from "semver";
import { z } from "zod";
import type { ToolMeta } from "./schemas";

// ---------------------------------------------------------------------------
// Proposal tools for artifact types and skill packages made in the chat
// (cinatra#6304), in the shape of the agent road's `agent_creation_request_*`
// tools: propose, edit a rejected proposal, list and get own proposals.
//
// Who may propose: any authenticated member of the organization, as on the
// agent road. list/get answer a member with their own rows and an
// administrator with all rows of the organization; edit is the author's, on a
// rejected row only.
//
// A proposal is a row of the isolated `extension_creation_request` store and
// nothing else: no live source tree, no registry, no publish. Unlike the agent
// road there is no instant grant for an administrator here: an approval is a
// separate step (the approval and install issues of the epic). The review of a
// proposal by reviewer agents is not run here either (the creation review
// issue of the epic); the stored report stays empty until then.
//
// Limits (cinatra#8895, src/lib/extension-submission-limits.ts): propose and
// edit each run one automatic check, the file check. Before it they reserve that
// check, which counts the submissions of every kind, agents included, and
// refuses by name; the write takes the reserved place.
// The list pages in the standard MCP list form (src/lib/mcp-pagination.ts):
// the answer carries `total` and, while rows remain, the next page's token.
// ---------------------------------------------------------------------------

const DEFAULT_PAGE_SIZE = 20;

// ---------------------------------------------------------------------------
// Input schemas and tool metadata (registered by ./registry.ts).
// ---------------------------------------------------------------------------
const ProposedFileSchema = z
  .object({
    path: z.string().describe("Package-relative POSIX path, e.g. `package.json` or `src/detail.tsx`."),
    content: z.string().describe("The file's full text (UTF-8)."),
  })
  .strict();

const FilesSchema = z
  .array(ProposedFileSchema)
  .describe(
    "EVERY file of the package: package.json (its `name`, `version` and `cinatra.kind` are read from it) and all other files. " +
      "Checked at propose time against the kind's manifest rules (the rules the install road runs); a refusal names the rule.",
  );

const ProposeInputSchema = z.object({ files: FilesSchema }).strict();
const EditInputSchema = z
  .object({ id: z.string().min(1).describe("The proposal's id."), files: FilesSchema })
  .strict();
const ListInputSchema = z
  .object({
    status: z.enum(["proposed", "approved", "rejected", "published", "all"]).optional(),
    authorId: z.string().optional().describe("Admin-only filter."),
    limit: z.number().int().min(1).max(100).optional().describe("Max results per page (default 20, max 100)."),
    cursor: z.string().optional().describe("Opaque cursor token from a previous response's nextCursor field. Omit to start from the first page."),
  })
  .strict();
const GetInputSchema = z.object({ id: z.string().min(1) }).strict();

const propose = (what: string) =>
  `Propose ${what} from the chat. Stores the proposal with every file of the package at status 'proposed' for an ` +
  "administrator's approval. A proposal never writes the live source tree or the registry; only an approval does.";
const edit = (what: string) =>
  `The author replaces the files of a REJECTED ${what} proposal; it goes back to 'proposed'. The files are checked as at propose time.`;
const list = (what: string) =>
  `List ${what} proposals, newest first. A member sees their own; an administrator sees all of the organization. ` +
  "Returns { items, total, nextCursor? }; while nextCursor is present, call again with cursor=<nextCursor> for the next page.";
const get = (what: string) => `Read one ${what} proposal with its files (its author or an administrator).`;

// Each registration states `outward: "none"` (cinatra#6423): a proposal is a row
// in core's own table and nothing else (no instant grant, no publish, no message);
// list and get only read. The SDK contract's second state ("it changes only the
// instance's own records").
//
// Each also declares the five markings of the MCP standard: list and get only
// read; propose adds a row; edit replaces the files of the author's rejected row,
// which overwrites them. All stay inside this instance (`openWorldHint: false`).
const reads = (title: string) =>
  ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const adds = (title: string) =>
  ({ title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
const replaces = (title: string) =>
  ({ title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });

export const EXTENSION_CREATION_REQUEST_TOOL_META: Record<string, ToolMeta> = {
  "artifact_creation_request_propose": {
    description: propose("an artifact type (package.json with `cinatra.kind: \"artifact\"`, its display component and other files)"),
    inputSchema: ProposeInputSchema,
    outward: "none",
    annotations: adds("Propose an artifact type"),
  },
  "artifact_creation_request_edit": {
    description: edit("artifact type"),
    inputSchema: EditInputSchema,
    outward: "none",
    annotations: replaces("Edit a rejected artifact type proposal"),
  },
  "artifact_creation_request_list": {
    description: list("artifact type"),
    inputSchema: ListInputSchema,
    outward: "none",
    annotations: reads("List artifact type proposals"),
  },
  "artifact_creation_request_get": {
    description: get("artifact type"),
    inputSchema: GetInputSchema,
    outward: "none",
    annotations: reads("Read one artifact type proposal"),
  },
  "skill_creation_request_propose": {
    description: propose("a skill package (package.json with `cinatra.kind: \"skill\"`, its skills/<name>/SKILL.md, its scripts and other files)"),
    inputSchema: ProposeInputSchema,
    outward: "none",
    annotations: adds("Propose a skill package"),
  },
  "skill_creation_request_edit": {
    description: edit("skill package"),
    inputSchema: EditInputSchema,
    outward: "none",
    annotations: replaces("Edit a rejected skill package proposal"),
  },
  "skill_creation_request_list": {
    description: list("skill package"),
    inputSchema: ListInputSchema,
    outward: "none",
    annotations: reads("List skill package proposals"),
  },
  "skill_creation_request_get": {
    description: get("skill package"),
    inputSchema: GetInputSchema,
    outward: "none",
    annotations: reads("Read one skill package proposal"),
  },
};

type ActorEnvelope = {
  userId?: string;
  platformRole?: string;
  orgId?: string | null;
  organizationId?: string | null;
};
type PrimitiveReq = { primitiveName: string; input: unknown; actor: ActorEnvelope; mode: string };
type Handler = (req: PrimitiveReq) => Promise<unknown>;

/** The storage the handlers use; the default is the Postgres store. */
export type ExtensionCreationRequestStore = {
  create(input: {
    orgId: string;
    authorId: string;
    kind: ExtensionCreationRequestKind;
    packageName: string;
    packageVersion: string;
    files: ProposedFile[];
    placeId: string;
  }): Promise<ExtensionCreationRequestRow | null>;
  readById(id: string, orgId: string, kind: ExtensionCreationRequestKind): Promise<ExtensionCreationRequestRow | null>;
  list(input: {
    orgId: string;
    kind: ExtensionCreationRequestKind;
    status?: ExtensionCreationRequestStatus | "all";
    authorId?: string;
    limit: number;
    offset: number;
  }): Promise<{ rows: ExtensionCreationRequestRow[]; total: number }>;
  editRejected(input: {
    id: string;
    orgId: string;
    kind: ExtensionCreationRequestKind;
    authorId: string;
    packageName: string;
    packageVersion: string;
    files: ProposedFile[];
    placeId: string;
  }): Promise<ExtensionCreationRequestRow | null>;
};

export type ExtensionCreationRequestDeps = {
  store?: ExtensionCreationRequestStore;
  checkFiles?: (kind: ExtensionCreationRequestKind, files: ProposedFile[]) => Promise<ProposalFilesVerdict>;
};

async function defaultStore(): Promise<ExtensionCreationRequestStore> {
  const s = await import("@/lib/extension-creation-request-store");
  return {
    create: s.createExtensionCreationRequest,
    readById: s.readExtensionCreationRequestById,
    list: s.listExtensionCreationRequests,
    editRejected: s.editRejectedExtensionCreationRequest,
  };
}

async function defaultCheckFiles(kind: ExtensionCreationRequestKind, files: ProposedFile[]): Promise<ProposalFilesVerdict> {
  const { checkProposedFiles } = await import("@/lib/extension-creation-request-files");
  // The agent road's version rule (`proposalVersionRefusal`): an exact semantic version in its canonical form.
  return checkProposedFiles(kind, files, { isExactVersion: (v) => semver.valid(v) === v });
}

function identity(actor: ActorEnvelope): { userId: string; orgId: string; admin: boolean } | { error: string } {
  if (!actor?.userId) return { error: "authenticated user required" };
  const orgId = actor.orgId ?? actor.organizationId ?? null;
  if (!orgId) return { error: "active organization required" };
  return { userId: actor.userId, orgId, admin: actor.platformRole === "platform_admin" };
}

// The handlers answer with the plain payload; the tool registry wraps it once
// into the MCP result (`content` text and `structuredContent`), as for the
// other agents tools.

const refused = (kind: ExtensionCreationRequestKind, verdict: Extract<ProposalFilesVerdict, { ok: false }>) => ({
  error:
    `The proposed ${kind} package is refused: ` +
    verdict.refusals.map((r) => `[${r.rule}]${r.file ? ` ${r.file}:` : ""} ${r.detail}`).join("; "),
  code: "proposal_refused",
  refusals: verdict.refusals,
});

/** A list row names its files without their text; `get` returns the text. */
const summary = ({ files, ...rest }: ExtensionCreationRequestRow) => ({ ...rest, filePaths: files.map((f) => f.path) });

type KindHandlers = { propose: Handler; edit: Handler; list: Handler; get: Handler };

function handlersFor(kind: ExtensionCreationRequestKind, deps: ExtensionCreationRequestDeps): KindHandlers {
  const store = async () => deps.store ?? (await defaultStore());
  const checkFiles = deps.checkFiles ?? defaultCheckFiles;
  // The file check, counted before it runs. Without a package to write the place is given back.
  const countedCheck = async (
    kind: ExtensionCreationRequestKind,
    who: { userId: string; orgId: string },
    files: ProposedFile[],
    save: (verdict: Extract<ProposalFilesVerdict, { ok: true }>, placeId: string) => Promise<unknown>,
  ): Promise<unknown> => {
    const { reserveSubmissionCheck, endSubmissionPlace } = await import("@/lib/extension-submission-limits");
    const reserved = await reserveSubmissionCheck({ orgId: who.orgId, authorId: who.userId, kind });
    if ("code" in reserved) return reserved;
    let answered = false;
    try {
      const verdict = await checkFiles(kind, files);
      if (!verdict.ok) return refused(kind, verdict);
      const answer = await save(verdict, reserved.placeId);
      answered = true;
      return answer;
    } finally {
      if (!answered) await endSubmissionPlace(reserved.placeId);
    }
  };
  const notFound = (id: string) => ({ error: `${kind}_creation_request '${id}' not found` });

  return {
    propose: async (req) => {
      const input = ProposeInputSchema.parse(req.input);
      const who = identity(req.actor);
      if ("error" in who) return who;
      const s = await store();
      return countedCheck(kind, who, input.files, async (verdict, placeId) => {
        const row = await s.create({
          orgId: who.orgId,
          authorId: who.userId,
          kind,
          packageName: verdict.packageName,
          packageVersion: verdict.packageVersion,
          files: input.files,
          placeId,
        });
        if (!row) return (await import("@/lib/extension-submission-limits")).SUBMISSION_CHECK_TOO_LONG;
        return { request: row };
      });
    },
    edit: async (req) => {
      const input = EditInputSchema.parse(req.input);
      const who = identity(req.actor);
      if ("error" in who) return who;
      const s = await store();
      const cur = await s.readById(input.id, who.orgId, kind);
      if (!cur) return notFound(input.id);
      if (cur.authorId !== who.userId) return { error: "only the original author may edit a rejected request" };
      if (cur.status !== "rejected") return { error: `only a rejected request can be edited; this one is '${cur.status}'` };
      // The edit reopens the proposal, so it takes a place too.
      return countedCheck(kind, who, input.files, async (verdict, placeId) => {
        const row = await s.editRejected({
          id: input.id,
          orgId: who.orgId,
          kind,
          authorId: who.userId,
          packageName: verdict.packageName,
          packageVersion: verdict.packageVersion,
          files: input.files,
          placeId,
        });
        if (row) return { request: row };
        return { error: "Nothing was saved: the request changed meanwhile, or its automatic check took too long. Read it again, then send it again." };
      });
    },
    list: async (req) => {
      const input = ListInputSchema.parse(req.input ?? {});
      const who = identity(req.actor);
      if ("error" in who) return who;
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      const offset = decodeCursor(input.cursor);
      const page = await (await store()).list({
        orgId: who.orgId,
        kind,
        status: input.status,
        authorId: who.admin ? input.authorId : who.userId,
        limit,
        offset,
      });
      return buildListPage(page.rows.map(summary), page.total, offset, limit);
    },
    get: async (req) => {
      const input = GetInputSchema.parse(req.input);
      const who = identity(req.actor);
      if ("error" in who) return who;
      const row = await (await store()).readById(input.id, who.orgId, kind);
      if (!row) return notFound(input.id);
      if (!who.admin && row.authorId !== who.userId) return { error: "forbidden — not your request" };
      return { request: row };
    },
  };
}

/** The eight proposal tools: four for artifact types, four for skill packages. */
export function createExtensionCreationRequestHandlers(deps: ExtensionCreationRequestDeps = {}): Record<string, Handler> {
  const a = handlersFor("artifact", deps);
  const s = handlersFor("skill", deps);
  // Each tool name written out, as in the other handler maps.
  return {
    artifact_creation_request_propose: (req) => a.propose(req),
    artifact_creation_request_edit: (req) => a.edit(req),
    artifact_creation_request_list: (req) => a.list(req),
    artifact_creation_request_get: (req) => a.get(req),
    skill_creation_request_propose: (req) => s.propose(req),
    skill_creation_request_edit: (req) => s.edit(req),
    skill_creation_request_list: (req) => s.list(req),
    skill_creation_request_get: (req) => s.get(req),
  };
}
