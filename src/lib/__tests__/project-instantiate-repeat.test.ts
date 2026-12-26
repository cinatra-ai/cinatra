import { beforeEach, describe, expect, it, vi } from "vitest";

// What a repeat of `project_instantiate` does to work items that exist
// (cinatra#6780), read at the tool: the handler, the template materialization
// and a work store that keeps items in memory by the rule of
// `PmWorkStore.createWorkItem`. The run, the instance and the template are
// made up; no project tool and no provider is named.

const mocks = vi.hoisted(() => ({
  instantiateProject: vi.fn(),
  resolvePersistedPmWorkStore: vi.fn(),
  resolveInstalledProjectTemplate: vi.fn(),
}));

vi.mock("@cinatra-ai/agents", () => ({
  readAgentRunById: async (id: string) => ({ id, orgId: "org-1", templateId: "tpl-1", runBy: "user-1" }),
  readAgentTemplateById: async () => ({ packageName: "@made-up/seat-agent" }),
}));
vi.mock("@cinatra-ai/agents/project-instance-store", () => ({ readProjectInstance: vi.fn() }));
vi.mock("@cinatra-ai/agents/project-lease-store", () => ({ acquireProjectLease: vi.fn() }));
vi.mock("@/lib/project-instantiation", () => ({ instantiateProject: mocks.instantiateProject }));
vi.mock("@/lib/pm-work-store-selection", () => ({
  resolvePersistedPmWorkStore: mocks.resolvePersistedPmWorkStore,
}));
vi.mock("@/lib/project-template-resolve", () => ({
  resolveInstalledProjectTemplate: mocks.resolveInstalledProjectTemplate,
}));

import { mcpRequestContextStorage, type McpRuntimeToolServer } from "@cinatra-ai/mcp-server";
import type { PmWorkItem, PmWorkItemComment, PmWorkStore } from "@cinatra-ai/sdk-extensions";
import {
  PROJECT_TEMPLATE_FORMAT_VERSION,
  type ProjectTemplate,
} from "@cinatra-ai/sdk-extensions/project-template-contract";
import { registerProjectSeamPrimitives } from "@/lib/project-seam-mcp";

/** A work store in memory that follows the contract of `PmWorkStore`. */
function memoryWorkStore(): PmWorkStore {
  const items = new Map<string, PmWorkItem>();
  const comments = new Map<string, PmWorkItemComment[]>();
  const save = (item: PmWorkItem): PmWorkItem => {
    const next = { ...item, version: String(Number(item.version) + 1) };
    items.set(next.id, next);
    return { ...next };
  };
  const byKey = (naturalKey: string) => [...items.values()].find((item) => item.naturalKey === naturalKey);
  const store: PmWorkStore = {
    providerId: "memory",
    async createWorkItem({ item: draft }) {
      const found = byKey(draft.naturalKey);
      if (!found) return save({ assigneeIds: [], ...draft, id: `item-${items.size + 1}`, version: "0" });
      return save({
        ...found,
        title: draft.title,
        body: draft.body,
        startDate: draft.startDate,
        dueDate: draft.dueDate,
        dependsOn: draft.dependsOn,
      });
    },
    async getWorkItemByKey({ naturalKey }) {
      return byKey(naturalKey) ?? null;
    },
    async getWorkItem({ id }) {
      return items.get(id) ?? null;
    },
    async listWorkItems() {
      return [...items.values()];
    },
    async updateWorkItem({ id, patch }) {
      return save({ ...items.get(id)!, ...patch });
    },
    async closeWorkItem({ id, status = "done" }) {
      return store.updateWorkItem({ id, patch: { status } });
    },
    async addComment({ id, body }) {
      const comment = { id: `comment-${id}`, body, createdAt: "2026-07-01T00:00:00Z" };
      comments.set(id, [...(comments.get(id) ?? []), comment]);
      return comment;
    },
    async listComments({ id }) {
      return comments.get(id) ?? [];
    },
  };
  return store;
}

const templateWith = (titlePrefix: string, extraTask = false): ProjectTemplate => ({
  formatVersion: PROJECT_TEMPLATE_FORMAT_VERSION,
  id: "made-up-plan",
  name: "Made-up plan",
  anchor: { id: "start" },
  tasks: [
    { id: "collect", title: `${titlePrefix} collect`, schedule: { startOffsetDays: 0, dueOffsetDays: 2 } },
    { id: "write", title: `${titlePrefix} write`, dependsOn: ["collect"] },
    { id: "check", title: `${titlePrefix} check`, dependsOn: ["write"] },
    ...(extraTask ? [{ id: "send", title: `${titlePrefix} send` }] : []),
  ],
});

type Tool = {
  config: { description: string };
  handler: (input: unknown) => Promise<{ structuredContent: Record<string, unknown> }>;
};

function instantiateTool(): Tool {
  const tools = new Map<string, Tool>();
  registerProjectSeamPrimitives({
    registerTool: (name: string, config: Tool["config"], handler: Tool["handler"]) => {
      tools.set(name, { config, handler });
    },
  } as unknown as McpRuntimeToolServer);
  return tools.get("project_instantiate")!;
}

async function instantiate(status: "instantiated" | "already_instantiated", anchorDate: string) {
  mocks.instantiateProject.mockResolvedValue({
    status,
    instance: {
      orgId: "org-1",
      projectRef: "proj",
      projectId: null,
      templatePackage: "@made-up/plan-agent",
      providerId: "memory",
    },
  });
  const result = await mcpRequestContextStorage.run(
    { runId: "run-1", orgId: "org-1", oboCeiling: [{ tier: "organization", id: "org-1" }] },
    () =>
      instantiateTool().handler({ projectRef: "proj", templatePackage: "@made-up/plan-agent", anchorDate }),
  );
  return result.structuredContent;
}

describe("project_instantiate, called again for a project that exists", () => {
  let store: PmWorkStore;
  const item = async (task: string) => (await store.getWorkItemByKey({ naturalKey: `proj/${task}` }))!;

  beforeEach(async () => {
    vi.clearAllMocks();
    store = memoryWorkStore();
    mocks.resolvePersistedPmWorkStore.mockReturnValue({ ok: true, store });
    mocks.resolveInstalledProjectTemplate.mockResolvedValue({ ok: true, template: templateWith("First"), manifest: {} });
    expect(await instantiate("instantiated", "2026-07-14")).toMatchObject({ status: "instantiated", materializedCount: 3 });
    expect((await store.listWorkItems()).map((i) => i.status)).toEqual(["backlog", "backlog", "backlog"]);
  });

  it("keeps the status, assignees and comments of the items", async () => {
    await store.closeWorkItem({ id: (await item("collect")).id });
    await store.updateWorkItem({
      id: (await item("write")).id,
      patch: { status: "in_progress", assigneeIds: ["person-1"] },
    });
    await store.addComment({ id: (await item("write")).id, body: "Half way." });

    expect(await instantiate("already_instantiated", "2026-07-14")).toMatchObject({ status: "already_instantiated" });

    expect(await store.listWorkItems()).toHaveLength(3);
    expect((await item("collect")).status).toBe("done");
    expect(await item("write")).toMatchObject({ status: "in_progress", assigneeIds: ["person-1"] });
    expect((await item("check")).status).toBe("backlog");
    expect((await store.listComments({ id: (await item("write")).id })).map((c) => c.body)).toEqual(["Half way."]);
  });

  it("writes title and dates again and adds a missing item in backlog", async () => {
    await store.closeWorkItem({ id: (await item("collect")).id });
    mocks.resolveInstalledProjectTemplate.mockResolvedValue({
      ok: true,
      template: templateWith("Second", true),
      manifest: {},
    });

    expect(await instantiate("already_instantiated", "2026-08-01")).toMatchObject({ materializedCount: 4 });

    expect(await item("collect")).toMatchObject({
      title: "Second collect",
      startDate: "2026-08-01",
      dueDate: "2026-08-03",
      status: "done",
    });
    expect(await item("send")).toMatchObject({ title: "Second send", status: "backlog" });
  });

  it("says in its description what a repeat writes and what it leaves", () => {
    const { description } = instantiateTool().config;
    expect(description).toContain("is not a no-op");
    expect(description).toMatch(/writes the template's title, body, dates .* and dependencies/);
    expect(description).toMatch(/leaves the status, assignees and comments of existing work items as they are/);
  });
});
