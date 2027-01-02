import { beforeEach, expect, it, vi } from "vitest";

vi.mock("@/lib/register-host-connector-services", () => ({}));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({ user: { id: "person" } }),
  requireActorContext: async () => ({ principalId: "person", organizationId: "A" }),
}));
vi.mock("../auth-policy", () => ({ buildSkillResourceRef: vi.fn(), requireResourceAccess: vi.fn() }));
vi.mock("@/lib/agents-store", () => ({ getAssignedSkillIdsForAgent: async () => ["@x/guide:main", "@x/plain:main", "@x/other:main"] }));
vi.mock("@/lib/generated/agent-bindings", () => ({ GENERATED_FIELD_RENDERER_BINDINGS: [] }));
vi.mock("@/lib/authz/build-actor-context", () => ({ buildActorContextFromPrimitive: vi.fn() }));
vi.mock("../recommendation-interception", () => ({ getRunRecommendationsForReader: vi.fn() }));
vi.mock("../run-recommendation-core", () => ({ writeRunSkillSelectionForActor: vi.fn() }));
vi.mock("@cinatra-ai/skills", () => ({
  listInstalledSkills: async () => ["guide", "plain", "other"].map(name => ({ id: `@x/${name}:main`, name, description: "", content: `${name} shared` })),
  readSkillsCatalog: async () => ({ skillPackages: [] }),
  resolveEffectiveSkillAccessPolicy: () => null,
}));
// Organization A has its own version of the guide; the other skill is installed elsewhere only.
const queries = vi.hoisted(() => vi.fn());
vi.mock("@/lib/postgres-config", () => ({ getPostgresConnectionString: () => "", postgresSchema: "test" }));
vi.mock("@/lib/postgres-async", () => ({ runPostgresQueriesAsync: queries }));

import { getSkillsForAgentAction } from "../server-actions";

const row = (idx: number, organizationId: string, payload: object) => ({
  idx, id: `in-${organizationId}-${idx}`, status: "active", organizationId, ownerLevel: "organization", ownerId: organizationId,
  isDefault: true, source: { type: "verdaccio" }, payload, has_entries: true, shared_from_installation: false,
});

beforeEach(() => {
  queries.mockResolvedValue([{ rows: [
    row(1, "A", { content: "guide of A", name: "guide", description: "" }),
    row(3, "B", { content: "other of B", name: "other", description: "" }),
  ] }]);
});

// red-first-expect: expected
it("shows the skills of an agent as they are installed for the person's organization", async () => {
  const shown = await getSkillsForAgentAction("@x/agent");
  expect(shown.map(skill => skill.content)).toEqual(["guide of A", "plain shared"]);
});
