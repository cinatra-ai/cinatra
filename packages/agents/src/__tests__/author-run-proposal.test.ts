/**
 * cinatra#6322: the chat hands the drafting of a new agent to the author agent.
 *
 * The chat starts the agent that holds the `agent-author` role as a run. That
 * run drafts the agent and files its draft as a proposal through
 * `agent_creation_request_propose`; the review and the administrator's decision
 * stay as they are. This file pins the core half of that road:
 *
 *   - only a run of the package bound to the `agent-author` role may file, and
 *     the role is read when the call comes, not when a module loads;
 *   - the draft passes the strict typed-artifact gate, is an agent, and ships
 *     no skill (no skills inside agent packages);
 *   - the proposal carries the draft's flow and package file unchanged, files
 *     no SKILL.md, and never takes the administrator's instant grant (the
 *     proposal waits at `proposed` like every chat proposal).
 *
 *   pnpm exec vitest run packages/agents/src/__tests__/author-run-proposal.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  readAgentTemplateById: vi.fn(),
  requireAgentRole: vi.fn(),
  propose: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("../store", () => ({ readAgentTemplateById: h.readAgentTemplateById }));
vi.mock("../agent-roles", () => ({ requireAgentRole: h.requireAgentRole }));
vi.mock("../mcp/agent-creation-request-handlers", () => ({
  handleAgentCreationRequestPropose: h.propose,
}));

// Loaded inside each test, so a missing module is that test's failure (the module is new with cinatra#6322).
async function fileAuthorRunProposal(
  ...args: Parameters<typeof import("../author-run-proposal").fileAuthorRunProposal>
): ReturnType<typeof import("../author-run-proposal").fileAuthorRunProposal> {
  const mod = await import("../author-run-proposal");
  return mod.fileAuthorRunProposal(...args);
}

const AUTHOR_PACKAGE = "@example-org/drafting-agent";

const OAS = {
  agentspec_version: "26.1.0",
  component_type: "Flow",
  id: "summarise-url-agent",
  name: "Summarise URL",
  metadata: { cinatra: { type: "node", packageName: "@example-org/summarise-url-agent" } },
};

const PACKAGE_JSON = {
  name: "@example-org/summarise-url-agent",
  version: "0.1.0",
  description: "Summarise one web page.",
  license: "Apache-2.0",
  cinatra: {
    apiVersion: "cinatra.ai/v1",
    kind: "agent",
    dependencies: [
      {
        packageName: "@example-org/summary-style-skill",
        edgeType: "runtime",
        versionConstraint: { kind: "semver-range", range: "*" },
        requirement: "required",
        kind: "skill",
      },
    ],
  },
};

function draft(overrides: Record<string, unknown> = {}) {
  return { package: PACKAGE_JSON, oas: OAS, skills: [], ...overrides };
}

const RUN = { id: "run-6322", templateId: "tpl-author", runBy: "user-1" };
const ACTOR = {
  actorType: "human",
  source: "a2a",
  userId: "user-1",
  orgId: "org-1",
  platformRole: "platform_admin",
};

beforeEach(() => {
  h.readAgentTemplateById.mockReset().mockResolvedValue({ id: "tpl-author", packageName: AUTHOR_PACKAGE });
  h.requireAgentRole.mockReset().mockReturnValue(AUTHOR_PACKAGE);
  h.propose.mockReset().mockResolvedValue({
    structuredContent: { request: { id: "req-1", status: "proposed", packageName: PACKAGE_JSON.name } },
  });
});

describe("cinatra#6322: an author run files its draft as a proposal", () => {
  it("files the author's flow and package file as the proposal, with no SKILL.md and no instant grant", async () => {
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: JSON.stringify(draft()), actor: ACTOR });

    expect(outcome).toEqual({
      ok: true,
      result: { requestId: "req-1", status: "proposed", packageName: PACKAGE_JSON.name },
    });
    expect(h.requireAgentRole).toHaveBeenCalledWith("agent-author");
    expect(h.readAgentTemplateById).toHaveBeenCalledWith("tpl-author");
    expect(h.propose).toHaveBeenCalledTimes(1);
    const req = h.propose.mock.calls[0]![0] as {
      primitiveName: string;
      input: Record<string, unknown>;
      actor: Record<string, unknown>;
    };
    expect(req.primitiveName).toBe("agent_creation_request_propose");
    expect(req.input).toEqual({
      packageSlug: "summarise-url-agent",
      packageName: "@example-org/summarise-url-agent",
      packageVersion: "0.1.0",
      oas: OAS,
      // The whole package file as the author wrote it — its skill edge included.
      packageJson: PACKAGE_JSON,
      skillMd: null,
    });
    // The run's owner files it, and never through the administrator's instant grant.
    expect(req.actor).toMatchObject({ userId: "user-1", orgId: "org-1", delegatedRestricted: true });
    // cinatra#6472: the registry gets the package only with the administrator's approval.
    expect(h.propose.mock.calls[0]![1]).toEqual({ publishAtApproval: true });
  });

  it("accepts the draft as an object and as the whole {draft} envelope", async () => {
    await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR });
    await fileAuthorRunProposal({ run: RUN, draft: JSON.stringify({ draft: draft() }), actor: ACTOR });
    expect(h.propose).toHaveBeenCalledTimes(2);
  });

  it("refuses a run of any other agent, and files nothing", async () => {
    h.readAgentTemplateById.mockResolvedValue({ id: "tpl-other", packageName: "@example-org/other-agent" });
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR });
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "not_the_author_agent" });
    expect(h.propose).not.toHaveBeenCalled();
  });

  it("refuses a run whose template cannot be read", async () => {
    h.readAgentTemplateById.mockRejectedValue(new Error("db down"));
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR });
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "not_the_author_agent" });
    expect(h.propose).not.toHaveBeenCalled();
  });

  it("refuses a run with no owner", async () => {
    const outcome = await fileAuthorRunProposal({ run: { ...RUN, runBy: null }, draft: draft(), actor: ACTOR });
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "author_run_has_no_owner" });
    expect(h.propose).not.toHaveBeenCalled();
  });

  it("refuses prose: the draft must pass the typed-artifact gate", async () => {
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: "Here is your agent: ...", actor: ACTOR });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: "draft_not_typed" });
    expect(h.propose).not.toHaveBeenCalled();
  });

  it("refuses a draft of another kind", async () => {
    const outcome = await fileAuthorRunProposal({
      run: RUN,
      draft: draft({ package: { ...PACKAGE_JSON, cinatra: { apiVersion: "cinatra.ai/v1", kind: "skill" } } }),
      actor: ACTOR,
    });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: "draft_not_an_agent" });
    expect(h.propose).not.toHaveBeenCalled();
  });

  it("refuses a draft that ships a skill inside the agent package", async () => {
    const outcome = await fileAuthorRunProposal({
      run: RUN,
      draft: draft({ skills: [{ relPath: "skills/summary/SKILL.md", contents: "# Summary" }] }),
      actor: ACTOR,
    });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: "agent_package_ships_a_skill" });
    expect(h.propose).not.toHaveBeenCalled();
  });

  it("answers the proposal tool's own refusal as a refusal", async () => {
    h.propose.mockResolvedValue({ error: "authenticated user required" });
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: "proposal_refused" });
  });

  // red-first-expect: nothingSaved
  it("cinatra#6472: names a refusal that saved nothing, and never one beside a filed row", async () => {
    h.propose.mockResolvedValue({ error: "the limit is reached" });
    expect(await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR })).toMatchObject({ ok: false, nothingSaved: true });
    expect(await fileAuthorRunProposal({ run: RUN, draft: "prose", actor: ACTOR })).toMatchObject({ ok: false, nothingSaved: true });
    h.propose.mockResolvedValue({ structuredContent: { request: { id: "req-9", status: "proposed" }, buildError: {} } });
    expect(await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR })).not.toHaveProperty("nothingSaved");
  });

  // cinatra#6400 — the proposal was filed but its package was not built: the run fails with the build's own refusal.
  it("answers a build error beside the filed row as a failure, with the build's code and text", async () => {
    h.propose.mockResolvedValue({
      structuredContent: {
        request: { id: "req-7", status: "proposed", packageName: PACKAGE_JSON.name },
        buildError: { code: "proposal_license_refused", error: "package.json#license must name one permissive license (for example MIT)." },
      },
    });
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR });
    expect(outcome).toEqual({
      ok: false,
      status: 422,
      code: "proposal_license_refused",
      error: "package.json#license must name one permissive license (for example MIT).",
    });
  });

  it("a build error with no code or text still fails the run", async () => {
    h.propose.mockResolvedValue({
      structuredContent: { request: { id: "req-8", status: "proposed" }, buildError: {} },
    });
    const outcome = await fileAuthorRunProposal({ run: RUN, draft: draft(), actor: ACTOR });
    expect(outcome).toMatchObject({ ok: false, status: 422, code: "proposal_build_failed" });
  });
});
