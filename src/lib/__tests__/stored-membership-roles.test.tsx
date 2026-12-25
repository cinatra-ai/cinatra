// A stored organization membership may name several roles in one text
// ("owner,admin"). The places that read this text themselves take it role by
// role: the organizations a person can create a team in, a new project of an
// organization, and the slug of a team.

import { isValidElement, type ReactNode } from "react";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const enforceResourceAccess = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({
    user: { id: "user-1", role: "user" },
    session: { activeOrganizationId: "org-1" },
  }),
  isPlatformAdmin: () => false,
  resolveOrgRoleForUser: async () => undefined,
}));
vi.mock("@/lib/authz/enforce-resource-access", () => ({ enforceResourceAccess }));
vi.mock("@/lib/projects-store", () => ({
  projects: {},
  projectsDb: { insert: () => ({ values: async () => undefined }) },
}));
vi.mock("@/app/projects/new/new-project-form", () => ({ NewProjectForm: () => null }));

import NewProjectPage from "@/app/projects/new/page";
import { NewProjectForm } from "@/app/projects/new/new-project-form";
import { renameTeamSlugAction } from "@/app/teams/[teamId]/settings/actions";
import { readTeamCreatableOrganizationsForUser } from "@/lib/better-auth-db";

const STORED: Array<[string, "owner" | "admin" | "member"]> = [
  ["owner", "owner"],
  ["admin", "admin"],
  ["member", "member"],
  ["owner,admin", "owner"],
  ["admin,owner", "owner"],
  ["member, admin", "admin"],
  ["member,guest", "member"],
];

let stored = "";

/** The answers of the database, by statement, below the real query code. */
const pool = {
  query: async ({ text }: { text: string }) => {
    if (/SELECT (m\.)?role\s+FROM public\.member/.test(text)) return { rows: [{ role: stored }] };
    if (/select .*"role" from "member" inner join/.test(text)) return { rows: [["org-1", "One", stored]] };
    if (text.includes('FROM public."teamMember"')) return { rows: [{ id: "membership-1" }] };
    if (text.includes('FROM public."team"')) {
      return { rows: [{ id: "team-1", slug: "old-slug", organizationId: "org-1" }] };
    }
    return { rows: [] };
  },
};

beforeEach(() => {
  enforceResourceAccess.mockReset();
  globalThis.__cinatraBetterAuthPool = pool as never;
});

afterAll(() => {
  globalThis.__cinatraBetterAuthPool = undefined;
});

/** The server action that the page hands to its form. */
function formAction(node: ReactNode): ((form: FormData) => Promise<void>) | undefined {
  if (Array.isArray(node)) return node.map(formAction).find(Boolean);
  if (!isValidElement<{ action?: never; children?: ReactNode }>(node)) return undefined;
  return node.type === NewProjectForm ? node.props.action : formAction(node.props.children);
}

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

describe.each(STORED)("a membership stored as %j", (role, highest) => {
  const manages = highest !== "member";
  beforeEach(() => {
    stored = role;
  });

  it("offers the organization for a new team to its owners and administrators", async () => {
    expect(await readTeamCreatableOrganizationsForUser("user-1")).toEqual(
      manages ? [{ id: "org-1", name: "One" }] : [],
    );
  });

  it("counts with its highest role for a new project of the organization", async () => {
    const action = formAction(await NewProjectPage({}));
    await expect(
      action!(form({ name: "Plan", ownerLevel: "organization", organizationId: "org-1" })),
    ).rejects.toThrow("redirect /projects/");
    const [, actor, , hints] = enforceResourceAccess.mock.calls[0];
    expect(actor.roles).toContain(highest);
    expect(hints).toEqual({
      orgRole: { owner: "org_owner", admin: "org_admin", member: "member" }[highest],
      actorOrganizationId: "org-1",
    });
  });

  it("lets owners and administrators change the slug of a team", async () => {
    expect(await renameTeamSlugAction(form({ teamId: "team-1", newSlug: "new-slug" }))).toEqual(
      manages
        ? { ok: true, teamId: "team-1", oldSlug: "old-slug", newSlug: "new-slug" }
        : { ok: false, error: "forbidden" },
    );
  });
});
