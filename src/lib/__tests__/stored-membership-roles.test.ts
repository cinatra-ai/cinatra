// A stored organization membership may name several roles in one text
// ("owner,admin"). The places that read this text themselves take it role by
// role: the organizations a person can create a team in, and the slug of a team.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  requireAuthSession: async () => ({
    user: { id: "user-1", role: "user" },
    session: { activeOrganizationId: "org-1" },
  }),
  isPlatformAdmin: () => false,
  resolveOrgRoleForUser: async () => undefined,
}));

import { renameTeamSlugAction } from "@/app/teams/[teamId]/settings/actions";
import { readTeamCreatableOrganizationsForUser } from "@/lib/better-auth-db";

/** The stored text, and whether it names an owner or an administrator. */
const STORED: Array<[string, boolean]> = [
  ["owner", true],
  ["admin", true],
  ["member", false],
  ["owner,admin", true],
  ["admin,owner", true],
  ["member, admin", true],
  ["member,guest", false],
  ["guest,admin", true],
  ["guest", false],
  ["org_owner,platform_admin", false],
  ["", false],
];

let stored = "";

/** The answers of the database, by statement, below the real query code. */
const pool = {
  query: async ({ text }: { text: string }) => {
    if (/SELECT m\.role\s+FROM public\.member/.test(text)) return { rows: [{ role: stored }] };
    if (/select .*"role" from "member" inner join/.test(text)) return { rows: [["org-1", "One", stored]] };
    if (text.includes('FROM public."teamMember"')) return { rows: [{ id: "membership-1" }] };
    if (text.includes('FROM public."team"')) {
      return { rows: [{ id: "team-1", slug: "old-slug", organizationId: "org-1" }] };
    }
    return { rows: [] };
  },
};

beforeEach(() => {
  globalThis.__cinatraBetterAuthPool = pool as never;
});

afterAll(() => {
  globalThis.__cinatraBetterAuthPool = undefined;
});

function form(entries: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

describe.each(STORED)("a membership stored as %j", (text, manages) => {
  beforeEach(() => {
    stored = text;
  });

  it("offers the organization for a new team to its owners and administrators", async () => {
    expect(await readTeamCreatableOrganizationsForUser("user-1")).toEqual(
      manages ? [{ id: "org-1", name: "One" }] : [],
    );
  });

  it("lets owners and administrators change the slug of a team", async () => {
    expect(await renameTeamSlugAction(form({ teamId: "team-1", newSlug: "new-slug" }))).toEqual(
      manages
        ? { ok: true, teamId: "team-1", oldSlug: "old-slug", newSlug: "new-slug" }
        : { ok: false, error: "forbidden" },
    );
  });
});
