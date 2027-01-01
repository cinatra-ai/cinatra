// @vitest-environment jsdom
/**
 * The header buttons of a skill page stand in the shared row of buttons
 * (cinatra#7880), and the page header gives that row the full width on a phone.
 * Every other header keeps its width. The page component is real; its reads and
 * children are doubled.
 *
 *   pnpm exec vitest run src/components/__tests__/skill-header-actions-7880.test.tsx
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ ownerUserId: "" }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("next/navigation", () => ({ notFound: vi.fn() }));
vi.mock("@/lib/auth-session", () => ({
  getAuthSession: vi.fn(async () => ({ user: { id: "user-1" } })),
  isPlatformAdmin: vi.fn(() => false),
  requireActorContext: vi.fn(async () => ({ principalId: "user-1" })),
}));
vi.mock("@/lib/better-auth-db", () => ({ readOrgsWithTeamsForUserActiveOnly: vi.fn(), readProjectsForUser: vi.fn() }));
vi.mock("@cinatra-ai/agents/auth-policy", () => ({ requireResourceAccess: vi.fn(), buildSkillResourceRef: vi.fn() }));
vi.mock("@/lib/agents-store", () => ({ readAgentsForSkillMatching: vi.fn(async () => []) }));
vi.mock("../../../packages/skills/src/actions", () => ({
  createSkillFromTemplateAction: vi.fn(),
  deletePersonalSkillAction: vi.fn(),
  savePersonalSkillAction: vi.fn(),
}));
vi.mock("../../../packages/skills/src/skills-toolbar", () => ({ SkillsToolbar: () => null }));
vi.mock("../../../packages/skills/src/skill-markdown-editor", () => ({ SkillMarkdownEditor: () => null }));
vi.mock("@/components/extension-permissions-client", () => ({ ExtensionPermissionsClient: () => null }));
vi.mock("@/components/data-safety/delete-item-form", () => ({ DeleteItemForm: () => null }));
vi.mock("@/components/page-header-title-sync", () => ({ PageHeaderTitleSync: () => null }));
vi.mock("../../../packages/skills/src/permissions-page-data", () => ({ loadSkillPermissionsContext: vi.fn(async () => null) }));
vi.mock("../../../packages/skills/src/skills-store", () => ({
  getCustomSkillById: vi.fn(),
  readSkillsCatalog: vi.fn(async () => ({ skillPackages: [] })),
  resolveEffectiveSkillAccessPolicy: vi.fn(),
}));
vi.mock("../../../packages/skills/src/skills-registry", () => ({
  getInstalledSkillById: vi.fn(async () => ({
    id: "s", name: "A skill", slug: "a-skill", packageName: "p", usedBy: [], content: "c",
    level: "personal", scope: page.ownerUserId, isCustomSkill: true, ownerUserId: page.ownerUserId,
  })),
  listInstalledSkills: vi.fn(),
}));
vi.mock("../../../packages/skills/src/skills-list-gate", () => ({ listAuthorizedInstalledSkills: vi.fn() }));

import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { SkillDetailPage } from "../../../packages/skills/src/plugin-pages";

afterEach(cleanup);

/** The actions slot of the page header: the block after the title block. */
const slotOf = (container: HTMLElement) => container.querySelector("header h1")!.parentElement!.nextElementSibling!;

/** The shared row in the header of the skill page, as its labels in the order of the document. */
async function headerRow(ownerUserId: string) {
  page.ownerUserId = ownerUserId;
  const { container } = render(await SkillDetailPage({ params: Promise.resolve({ skillId: "s" }) }));
  const row = slotOf(container).querySelector(':scope > [data-slot="form-actions"]');
  expect(row, "the header buttons do not stand in the shared row").not.toBeNull();
  return [...row!.querySelectorAll('[data-slot="button"]')].map((button) => button.textContent);
}

describe("the header of a skill page ends in the shared row", () => {
  it("of a skill of one's own: Edit, then Create new skill from this", async () => {
    expect(await headerRow("user-1")).toEqual(["Edit", "Create new skill from this"]);
  });

  it("of another skill: the one button", async () => {
    expect(await headerRow("someone-else")).toEqual(["Create new skill from this"]);
  });
});

describe("the page header and a row of buttons", () => {
  // The header knows the row by this mark; the skill page above draws the real one.
  const row = (
    <div data-slot="form-actions">
      <Button>Create</Button>
    </div>
  );

  it("takes the full width below 640px when its actions are that row, and for no other actions", () => {
    const first = render(<PageHeader title="T" actions={row} />);
    const classes = [...slotOf(first.container).classList];
    // The selector of the one conditional width rule, read from the class itself.
    const rule = classes.map((name) => /^max-sm:has-\[(.+)\]:w-full$/.exec(name)?.[1]).find(Boolean);
    expect(rule, "the slot has no width rule for a row of buttons").toBeDefined();
    const matches = (actions: React.ReactNode) => {
      cleanup();
      return slotOf(render(<PageHeader title="T" actions={actions} />).container).querySelector(`:scope${rule}`) !== null;
    };
    expect(matches(row)).toBe(true);
    expect(matches(<Button>Back</Button>)).toBe(false);
    expect(matches(<div><Button>Edit</Button><Button>New</Button></div>)).toBe(false);
    expect(matches(<div>{row}</div>)).toBe(false);
    // It is the only rule of the slot that sets a width for its own box.
    expect(classes.filter((name) => /(^|:)(min-|max-)?w-/.test(name))).toEqual([
      "max-sm:min-w-0",
      "max-sm:[&>[data-slot=button]]:max-w-full",
      "max-sm:has-[>[data-slot=form-actions]]:w-full",
    ]);
  });
});
