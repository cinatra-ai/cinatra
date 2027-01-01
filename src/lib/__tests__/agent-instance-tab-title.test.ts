/**
 * THE TAB TITLE MIRRORS THE RESOLVED TRAIL (cinatra#2934, fix leg 9).
 *
 * The ratified drawing: "The browser-tab title mirrors the resolved trail under
 * the same rules: an id-bearing route never shows a raw id in the tab."
 *
 * The measured defect these tests close: on the run's own page the trail read
 * "Agents > Blog Pipeline Agent (1)" while the tab held the route file's static
 * literal. The title is now derived on the server from the same trail builder,
 * so this suite asserts the derivation itself — a resolved run name versus an
 * id — and the gate-repeating read that feeds it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  AGENT_INSTANCE_GENERIC_TAB_TITLE,
  agentInstancePathname,
  agentInstanceTabTitle,
  resolveAgentInstanceMetadata,
} from "../agent-instance-tab-title";
import { PAGE_NOT_FOUND_CRUMB_LABEL } from "../breadcrumb-trail";

const RUN_ID = "2494bd7d-c047-4d90-a8fc-b6ae154956fc";
const BASE = { vendor: "acme", packageName: "blog-pipeline", instanceId: RUN_ID };

const mocks = vi.hoisted(() => ({
  getAuthSession: vi.fn(),
  isPlatformAdmin: vi.fn(() => false),
  resolveOrgRoleForSession: vi.fn(async () => "member"),
  signInRedirectTarget: vi.fn(async () => "/sign-in"),
  readAgentTemplateBySlug: vi.fn(),
  readAgentRunById: vi.fn(),
  ensureRunTitle: vi.fn(),
  readAgentTemplateById: vi.fn(),
}));

vi.mock("@/lib/auth-session", () => ({
  getAuthSession: mocks.getAuthSession,
  isPlatformAdmin: mocks.isPlatformAdmin,
  resolveOrgRoleForSession: mocks.resolveOrgRoleForSession,
  // The agent is read with the reader's role in the active organization.
  resolveOrgRoleForUser: async () => "member" as const,
  resolveActorGrantsForUserInOrg: async () => ({ projectGrants: [], teamIds: [], orgRole: "member" as const }),
  signInRedirectTarget: mocks.signInRedirectTarget,
}));

vi.mock("@cinatra-ai/agents/store", () => ({
  readAgentTemplateBySlug: mocks.readAgentTemplateBySlug,
  readAgentRunById: mocks.readAgentRunById,
  ensureRunTitle: mocks.ensureRunTitle,
  readAgentTemplateById: mocks.readAgentTemplateById,
}));

const {
  getAuthSession,
  isPlatformAdmin,
  resolveOrgRoleForSession,
  readAgentTemplateBySlug,
  readAgentRunById,
  ensureRunTitle,
} = mocks;

const SESSION = {
  user: { id: "user-1" },
  session: { activeOrganizationId: "org-1" },
};

beforeEach(() => {
  vi.clearAllMocks();
  isPlatformAdmin.mockReturnValue(false);
  resolveOrgRoleForSession.mockResolvedValue("member");
});

describe("agentInstancePathname", () => {
  it("is the run's own path, and the sub-route path when a sub-route is given", () => {
    expect(agentInstancePathname(BASE)).toBe(
      `/agents/acme/blog-pipeline/${RUN_ID}`,
    );
    expect(agentInstancePathname({ ...BASE, subRoute: "trigger" })).toBe(
      `/agents/acme/blog-pipeline/${RUN_ID}/trigger`,
    );
  });
});

describe("agentInstanceTabTitle — the tab is the trail's resolved leaf", () => {
  it("is the RESOLVED run name on the run's own page (the measured defect)", () => {
    expect(
      agentInstanceTabTitle({
        ...BASE,
        resolvedInstanceLabel: "Blog Pipeline Agent (1)",
      }),
    ).toBe("Blog Pipeline Agent (1)");
  });

  it("never shows the raw id when nothing resolved — it names the kind, as the trail does", () => {
    const title = agentInstanceTabTitle(BASE);
    expect(title).toBe(AGENT_INSTANCE_GENERIC_TAB_TITLE);
    expect(title).not.toContain(RUN_ID);
    expect(title).not.toContain(RUN_ID.slice(0, 8));
  });

  it("rejects an identifying label — a truncated id is still an id", () => {
    const title = agentInstanceTabTitle({
      ...BASE,
      resolvedInstanceLabel: `${RUN_ID.slice(0, 8)}…`,
    });
    expect(title).toBe(AGENT_INSTANCE_GENERIC_TAB_TITLE);
    expect(title).not.toContain(RUN_ID.slice(0, 8));
  });

  // RE-PINNED BY THE FORWARD MERGE OF origin/main (2026-09-10). cinatra#3004
  // named the crumb at /trigger "Schedule"; cinatra#3223, merged on main, asked
  // the prior question and answered it differently — the schedule is a STEP of
  // the run, a reading inside the run's own route, so it draws no crumb at all
  // and the trail there ends on the RUN. The tab mirrors the resolved trail, so
  // the schedule step's tab is the run's name, exactly as the review's is. Every
  // sub-route that does draw a crumb of its own still reads its own word.
  it("is the sub-route's own word on a sub-route, matching the trail's leaf", () => {
    expect(agentInstanceTabTitle({ ...BASE, subRoute: "results" })).toBe("Results");
    expect(agentInstanceTabTitle({ ...BASE, subRoute: "skills" })).toBe("Skills");
  });

  it("is the RUN's own name on the schedule step, because that is the trail's leaf", () => {
    expect(
      agentInstanceTabTitle({
        ...BASE,
        subRoute: "trigger",
        resolvedInstanceLabel: "Blog Pipeline Agent (1)",
      }),
    ).toBe("Blog Pipeline Agent (1)");
    expect(agentInstanceTabTitle({ ...BASE, subRoute: "trigger" })).toBe(
      AGENT_INSTANCE_GENERIC_TAB_TITLE,
    );
  });

  // RE-PINNED (cinatra#2934, fix leg 10). The review is the one sub-route that
  // draws NO crumb of its own — the ratified drawing gives a review no trail
  // outside its run's route — so the trail's leaf there is the RUN, and the tab,
  // which mirrors the trail, is the run's name too.
  it("is the RUN's own name on the review, because that is the trail's leaf", () => {
    expect(
      agentInstanceTabTitle({
        ...BASE,
        subRoute: "review",
        resolvedInstanceLabel: "Blog Pipeline Agent (1)",
      }),
    ).toBe("Blog Pipeline Agent (1)");
    // and with nothing to name, the same fixed label the trail falls back to
    expect(agentInstanceTabTitle({ ...BASE, subRoute: "review" })).toBe(
      AGENT_INSTANCE_GENERIC_TAB_TITLE,
    );
  });
});

describe("resolveAgentInstanceMetadata — the gate-repeating read", () => {
  it("discloses the resolved run name to an authorized reader", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (1)",
      status: "armed",
      templateId: "tpl-1",
      runBy: "user-1",
    });
    ensureRunTitle.mockResolvedValue("Blog Pipeline Agent (1)");

    await expect(resolveAgentInstanceMetadata(BASE)).resolves.toEqual({
      title: "Blog Pipeline Agent (1)",
    });
    expect(readAgentRunById).toHaveBeenCalledWith(
      RUN_ID,
      expect.objectContaining({ userId: "user-1" }),
      expect.objectContaining({ actorOrganizationId: "org-1" }),
    );
  });

  it("falls back to the template name for a pre-run instance (no auto-name yet)", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: null,
      status: "pending_input",
      templateId: "tpl-1",
      runBy: "user-1",
    });

    await expect(resolveAgentInstanceMetadata(BASE)).resolves.toEqual({
      title: "Blog Pipeline Agent",
    });
    expect(ensureRunTitle).not.toHaveBeenCalled();
  });

  it("answers the generic title on a refusal, and names no id", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockRejectedValue(
      Object.assign(new Error("forbidden"), { statusCode: 403 }),
    );

    const meta = await resolveAgentInstanceMetadata(BASE);
    expect(meta).toEqual({ title: AGENT_INSTANCE_GENERIC_TAB_TITLE });
    expect(String(meta.title)).not.toContain(RUN_ID.slice(0, 8));
  });

  it("answers the generic title with no session, and reads no run", async () => {
    getAuthSession.mockResolvedValue(null);
    await expect(resolveAgentInstanceMetadata(BASE)).resolves.toEqual({
      title: AGENT_INSTANCE_GENERIC_TAB_TITLE,
    });
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  // RE-PINNED BY THE FORWARD MERGE OF origin/main (2026-09-10): the schedule
  // step draws no crumb of its own on the merged trail (cinatra#3223), so the
  // reading is measured on a sub-route that still does.
  it("reads no run data for a sub-route that draws its own crumb", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, subRoute: "results" }),
    ).resolves.toEqual({ title: "Results" });
    expect(getAuthSession).not.toHaveBeenCalled();
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  it("reads the run for the schedule step, whose leaf IS the run", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (1)",
      status: "armed",
      templateId: "tpl-1",
      runBy: "user-1",
    });
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, subRoute: "trigger" }),
    ).resolves.toEqual({ title: "Blog Pipeline Agent (1)" });
    expect(readAgentRunById).toHaveBeenCalled();
  });

  // RE-PINNED (cinatra#2934, fix leg 10): the review draws no crumb of its own,
  // so its trail — and its tab — end on the RUN, which has to be read for.
  it("reads the run for the review, whose leaf IS the run", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (1)",
      status: "armed",
      templateId: "tpl-1",
      runBy: "user-1",
    });
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, subRoute: "review" }),
    ).resolves.toEqual({ title: "Blog Pipeline Agent (1)" });
    expect(readAgentRunById).toHaveBeenCalled();
  });

  it("reads no run for the creation route", async () => {
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, instanceId: "new" }),
    ).resolves.toEqual({ title: AGENT_INSTANCE_GENERIC_TAB_TITLE });
    expect(readAgentRunById).not.toHaveBeenCalled();
  });
});

/**
 * A TAB READ NEVER WRITES (convergence round of fix leg 9).
 *
 * The first cut of this helper repeated the run screen's auto-naming call, and
 * that call PERSISTS a numbered name. Metadata runs on every request - including
 * one whose page then answers not-found, and concurrently with the page render
 * that does the naming itself - so a tab read could consume a numbered slot for
 * a page nobody ever saw, and two writers could race over one run's name. The
 * tab reads what is already there; the run screen remains the one place a run is
 * named.
 */
describe("resolveAgentInstanceMetadata never names the run", () => {
  it("names a started but unnamed run by its template and writes nothing", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: null,
      status: "running",
      templateId: "tpl-1",
      runBy: "user-1",
    });
    ensureRunTitle.mockResolvedValue("Blog Pipeline Agent (7)");

    await expect(resolveAgentInstanceMetadata(BASE)).resolves.toEqual({
      title: "Blog Pipeline Agent",
    });
    expect(ensureRunTitle).not.toHaveBeenCalled();
  });

  it("prefers the run's persisted name over the template's, and still writes nothing", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (2)",
      status: "completed",
      templateId: "tpl-1",
      runBy: "user-1",
    });

    await expect(resolveAgentInstanceMetadata(BASE)).resolves.toEqual({
      title: "Blog Pipeline Agent (2)",
    });
    expect(ensureRunTitle).not.toHaveBeenCalled();
  });
});

/**
 * A PAGE THAT IS NOT FOUND HAS NO HIERARCHY — AND SO NO NAME FOR ITS TAB
 * (cinatra#2934, fix leg 11).
 *
 * The ratified drawing: "If a page is not found, then that page has no hierarchy
 * — and so no trail to draw. Its breadcrumb reads Page not found and nothing
 * else"; and the tab "mirrors the resolved trail under the same rules: an
 * id-bearing route never shows a raw id in the tab."
 *
 * The whole-window proof round measured the two apart on a typed address under
 * the agents area: the trail read "Page not found" while the tab read
 * "No Such Run | Cinatra" — the address's own last segment, title-cased. The tab
 * had no way to learn the reading was a not-found one: `notFound()` is thrown by
 * the page body, long after `generateMetadata` has already resolved a title, and
 * the label it resolved was the raw segment humanized.
 *
 * So the metadata repeats the route's OWN not-found determination — the same
 * screens dispatch its body guards on — and answers the one word the trail
 * draws. And the instance position never humanizes a raw address segment again:
 * an unresolved run is named by its KIND, never by the address that failed.
 */
const registryMocks = vi.hoisted(() => ({
  resolveAgentScreensWithA2AFallback: vi.fn(),
}));

vi.mock("@/app/plugins-registry", () => ({
  resolveAgentScreensWithA2AFallback: registryMocks.resolveAgentScreensWithA2AFallback,
}));

const { resolveAgentScreensWithA2AFallback } = registryMocks;

describe("the tab on a reading that is not found", () => {
  beforeEach(() => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (1)",
      status: "armed",
      templateId: "tpl-1",
      runBy: "user-1",
    });
  });

  it("reads Page not found when the route's own screens do not resolve", async () => {
    resolveAgentScreensWithA2AFallback.mockResolvedValue(null);
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, screenSlot: "instanceSetup" }),
    ).resolves.toEqual({ title: PAGE_NOT_FOUND_CRUMB_LABEL });
    // A page nobody reached is not a run to read: the not-found determination
    // short-circuits before the gate-repeating identity read.
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  it("reads Page not found when the screen this route dispatches is absent", async () => {
    resolveAgentScreensWithA2AFallback.mockResolvedValue({ instanceResults: () => null });
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, screenSlot: "instanceSetup" }),
    ).resolves.toEqual({ title: PAGE_NOT_FOUND_CRUMB_LABEL });
  });

  it("still mirrors the run's name when the route does resolve", async () => {
    resolveAgentScreensWithA2AFallback.mockResolvedValue({ instanceSetup: () => null });
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, screenSlot: "instanceSetup" }),
    ).resolves.toEqual({ title: "Blog Pipeline Agent (1)" });
  });
});

describe("the instance position never shows the typed address", () => {
  it("names the kind, not the address's last segment title-cased", async () => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    readAgentRunById.mockResolvedValue(null);
    resolveAgentScreensWithA2AFallback.mockResolvedValue({ instanceSetup: () => null });

    const meta = await resolveAgentInstanceMetadata({
      ...BASE,
      instanceId: "no-such-run",
      screenSlot: "instanceSetup",
    });
    expect(meta).toEqual({ title: AGENT_INSTANCE_GENERIC_TAB_TITLE });
    expect(String(meta.title)).not.toBe("No Such Run");
    expect(String(meta.title)).not.toMatch(/no.?such.?run/i);
  });

  it("is the same reading for a bare segment with no run behind it", () => {
    expect(agentInstanceTabTitle({ ...BASE, instanceId: "no-such-run" })).toBe(
      AGENT_INSTANCE_GENERIC_TAB_TITLE,
    );
  });
});

/**
 * THE RUN'S OWN ABSENCE IS A NOT-FOUND READING TOO (fix leg 11 convergence
 * round).
 *
 * The screens dispatch resolves for a REAL agent, so the guard above passes and
 * the address the proof round typed - a real agent, a run that is not there -
 * still resolved a name for its tab while its screen answered `notFound()`.
 * The screens of the run's own page, /trigger and /permissions all guard the
 * run the same way: `if (!template) notFound(); ... if (!run) notFound();`, with
 * every refusal of the run folded into that answer (cinatra#3697). Those three
 * routes ask for the determination; the data route redirects and does not.
 */
describe("the tab on a route whose screen guards the run", () => {
  const GUARDED = { ...BASE, instanceId: "no-such-run", screenSlot: "instanceSetup", notFoundWhenRunMissing: true };

  beforeEach(() => {
    getAuthSession.mockResolvedValue(SESSION);
    readAgentTemplateBySlug.mockResolvedValue({ name: "Blog Pipeline Agent" });
    resolveAgentScreensWithA2AFallback.mockResolvedValue({
      instanceSetup: () => null,
      instanceTrigger: () => null,
      instancePermissions: () => null,
    });
  });

  it("reads Page not found for a run that is not there", async () => {
    readAgentRunById.mockResolvedValue(null);
    await expect(resolveAgentInstanceMetadata(GUARDED)).resolves.toEqual({
      title: PAGE_NOT_FOUND_CRUMB_LABEL,
    });
  });

  it("reads Page not found when no template resolves for this actor", async () => {
    readAgentTemplateBySlug.mockResolvedValue(null);
    await expect(resolveAgentInstanceMetadata(GUARDED)).resolves.toEqual({
      title: PAGE_NOT_FOUND_CRUMB_LABEL,
    });
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  it("reads Page not found for a refusal that HID the run (404)", async () => {
    readAgentRunById.mockRejectedValue(Object.assign(new Error("denied"), { statusCode: 404 }));
    await expect(resolveAgentInstanceMetadata(GUARDED)).resolves.toEqual({
      title: PAGE_NOT_FOUND_CRUMB_LABEL,
    });
  });

  it("reads Page not found for a refused run (403), as the screen answers it", async () => {
    readAgentRunById.mockRejectedValue(Object.assign(new Error("forbidden"), { statusCode: 403 }));
    // red-first-expect: expected { title: 'Agent run' } to deeply equal { title: 'Page not found' }
    await expect(resolveAgentInstanceMetadata(GUARDED)).resolves.toEqual({
      title: PAGE_NOT_FOUND_CRUMB_LABEL,
    });
  });

  it("does NOT read Page not found when the store simply fell over", async () => {
    readAgentRunById.mockRejectedValue(new Error("connection lost"));
    await expect(resolveAgentInstanceMetadata(GUARDED)).resolves.toEqual({
      title: AGENT_INSTANCE_GENERIC_TAB_TITLE,
    });
  });

  it("never answers not-found for the creation route, which has no run yet", async () => {
    await expect(
      resolveAgentInstanceMetadata({ ...GUARDED, instanceId: "new" }),
    ).resolves.toEqual({ title: AGENT_INSTANCE_GENERIC_TAB_TITLE });
    expect(readAgentRunById).not.toHaveBeenCalled();
  });

  // RE-PINNED BY THE FORWARD MERGE OF origin/main (2026-09-10): the schedule
  // step draws no crumb on the merged trail (cinatra#3223), so its resolved
  // reading is the RUN's name; the not-found determination in front of it is
  // unchanged, which is what this reading is for.
  it("makes the determination on the schedule step, before any name is read", async () => {
    readAgentRunById.mockResolvedValue(null);
    await expect(
      resolveAgentInstanceMetadata({
        ...GUARDED,
        subRoute: "trigger",
        screenSlot: "instanceTrigger",
      }),
    ).resolves.toEqual({ title: PAGE_NOT_FOUND_CRUMB_LABEL });

    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (1)",
      status: "armed",
      templateId: "tpl-1",
      runBy: "user-1",
    });
    await expect(
      resolveAgentInstanceMetadata({
        ...GUARDED,
        instanceId: RUN_ID,
        subRoute: "trigger",
        screenSlot: "instanceTrigger",
      }),
    ).resolves.toEqual({ title: "Blog Pipeline Agent (1)" });
  });

  it("still mirrors the run's name once the run is there", async () => {
    readAgentRunById.mockResolvedValue({
      id: RUN_ID,
      title: "Blog Pipeline Agent (1)",
      status: "armed",
      templateId: "tpl-1",
      runBy: "user-1",
    });
    await expect(
      resolveAgentInstanceMetadata({ ...GUARDED, instanceId: RUN_ID }),
    ).resolves.toEqual({ title: "Blog Pipeline Agent (1)" });
  });

  it("leaves a route that does not ask for the determination unchanged", async () => {
    readAgentRunById.mockResolvedValue(null);
    await expect(
      resolveAgentInstanceMetadata({ ...BASE, instanceId: "no-such-run", screenSlot: "instanceSetup" }),
    ).resolves.toEqual({ title: AGENT_INSTANCE_GENERIC_TAB_TITLE });
  });
});
