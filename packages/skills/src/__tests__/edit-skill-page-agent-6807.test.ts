/**
 * The autosave stores a skill under the agent's full package name; the edit form
 * of the skills page lists agents by their slug and still shows that agent
 * (cinatra#6807). The page component is real; its reads and children are doubled.
 */
import { describe, expect, it, vi } from "vitest";

const FULL = "@example-org/note-agent";
const SAME_SLUG = "@other-org/note-agent";

const page = vi.hoisted(() => ({
  agents: [] as Array<{ id: string; packageId: string; humanReadableName: string }>,
  savedUnder: "",
}));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(),
  requireActorContext: vi.fn(async () => ({ principalId: "user-1" })),
}));
vi.mock("@/lib/better-auth-db", () => ({ readOrgsWithTeamsForUserActiveOnly: vi.fn(), readProjectsForUser: vi.fn() }));
vi.mock("@cinatra-ai/agents/auth-policy", () => ({ requireResourceAccess: vi.fn(), buildSkillResourceRef: vi.fn() }));
vi.mock("@/lib/agents-store", () => ({ readAgentsForSkillMatching: vi.fn(async () => page.agents) }));
vi.mock("../actions", () => ({
  createSkillFromTemplateAction: vi.fn(),
  deletePersonalSkillAction: vi.fn(),
  savePersonalSkillAction: vi.fn(),
}));
vi.mock("../skills-toolbar", () => ({ SkillsToolbar: () => null }));
vi.mock("../skill-markdown-editor", () => ({ SkillMarkdownEditor: () => null }));
vi.mock("@/components/extension-permissions-client", () => ({ ExtensionPermissionsClient: () => null }));
vi.mock("@/components/data-safety/delete-item-form", () => ({ DeleteItemForm: () => null }));
vi.mock("../permissions-page-data", () => ({ loadSkillPermissionsContext: vi.fn() }));
vi.mock("../skills-store", () => ({
  getCustomSkillById: vi.fn(async () => ({ id: "s", name: "n", content: "c", agentId: page.savedUnder })),
  readSkillsCatalog: vi.fn(),
  resolveEffectiveSkillAccessPolicy: vi.fn(),
}));
vi.mock("../skills-registry", () => ({ getInstalledSkillById: vi.fn(), listInstalledSkills: vi.fn() }));
vi.mock("../skills-list-gate", () => ({ listAuthorizedInstalledSkills: vi.fn() }));

import { EditSkillPage } from "../plugin-pages";

type Node = { props?: Record<string, unknown> } | Node[] | null | undefined;

function agentSelect(node: Node): Record<string, unknown> | undefined {
  if (Array.isArray(node)) return node.map(agentSelect).find(Boolean);
  if (!node || typeof node !== "object" || !node.props) return undefined;
  return node.props.name === "agentId" ? node.props : agentSelect(node.props.children as Node);
}

/** The agent the form shows, and whether it asks the person to choose one. */
async function shown(savedUnder: string, ...packages: string[]) {
  page.savedUnder = savedUnder;
  page.agents = packages.map((packageId) => ({
    id: packageId.split("/")[1]!, packageId, humanReadableName: packageId,
  }));
  const select = agentSelect((await EditSkillPage({ params: Promise.resolve({ skillId: "s" }) })) as Node)!;
  const asks = (select.children as unknown[])
    .flat()
    .some((child) => (child as { props?: { disabled?: boolean } } | null)?.props?.disabled === true);
  return { agent: select.defaultValue, asks };
}

describe("the agent in the edit form of a personal skill", () => {
  it("is the agent of an autosaved skill", async () => {
    expect(await shown(FULL, "@example-org/other-agent", FULL)).toEqual({ agent: "note-agent", asks: false });
  });
  it("is the agent of a skill made on the page", async () => {
    expect(await shown("note-agent", FULL)).toEqual({ agent: "note-agent", asks: false });
  });
  it("is not another vendor's package with the same slug", async () => {
    expect(await shown(FULL, SAME_SLUG)).toEqual({ agent: "", asks: true });
  });
  it("is left open while two entries carry the slug", async () => {
    expect(await shown(FULL, FULL, SAME_SLUG)).toEqual({ agent: "", asks: true });
  });
  it("is left open for a skill saved under the slug two entries carry", async () => {
    expect(await shown("note-agent", FULL, SAME_SLUG)).toEqual({ agent: "", asks: true });
  });
});
