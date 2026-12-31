/**
 * Four cards of the Configuration page lead to the submissions (cinatra#8894;
 * design: app-extensions, section IX). The links of the other cards stay.
 */
import { JSDOM } from "jsdom";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-session", () => ({ requireAdminSession: async () => ({}) }));
vi.mock("@/lib/instance-identity-store", () => ({ readInstanceIdentity: () => null }));
vi.mock("@/components/page-header-title-sync", () => ({ PageHeaderTitleSync: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: ComponentProps<"a">) => createElement("a", { href, ...rest }, children),
}));

const SUBMISSIONS = "/configuration/extensions/submissions";

async function linksByCard(): Promise<Record<string, [string, string][]>> {
  const { default: ConfigurationPage } = await import("../page");
  const cards = new JSDOM(renderToStaticMarkup(await ConfigurationPage())).window.document.querySelectorAll('[data-slot="card"]');
  return Object.fromEntries(
    [...cards].map((card) => [
      card.querySelector('[data-slot="card-title"]')!.textContent,
      [...card.querySelectorAll('[data-slot="card-content"] a')].map((a): [string, string] => [a.textContent, a.getAttribute("href")!]),
    ]),
  );
}

describe("the link Submissions on the Configuration page", () => {
  it("stands in the cards Extensions, Agents, Skills and Artifacts, for one kind or for all", async () => {
    const links = await linksByCard();
    expect(links.Extensions).toEqual([
      ["Installations", "/configuration/extensions/installations"],
      ["Archived", "/configuration/extensions/installations?tab=archived"],
      ["Upload", "/configuration/extensions/upload"],
      ["Submissions", SUBMISSIONS],
    ]);
    expect(links.Agents).toEqual([
      ["Submissions", `${SUBMISSIONS}?kind=agent`],
      ["A2A servers", "/connectors/a2a-server"],
    ]);
    expect(links.Skills).toEqual([
      ["Packages", "/configuration/skills"],
      ["Matches", "/configuration/skills?tab=matches"],
      ["Submissions", `${SUBMISSIONS}?kind=skill`],
    ]);
    expect(links.Artifacts).toEqual([
      ["Type definitions", "/configuration/artifacts"],
      ["Stored objects", "/configuration/artifacts?tab=objects"],
      ["Restore objects", "/configuration/artifacts?tab=restore"],
      ["Review policy", "/configuration/artifacts?tab=review-policy"],
      ["Submissions", `${SUBMISSIONS}?kind=artifact`],
    ]);
  });

  it("stands in no other card, and Workflows keeps its own link Approvals", async () => {
    const links = await linksByCard();
    const withIt = Object.keys(links).filter((card) => links[card].some(([label]) => label === "Submissions"));
    expect(withIt.sort()).toEqual(["Agents", "Artifacts", "Extensions", "Skills"]);
    expect(links.Workflows).toEqual([["Approvals", "/notifications"]]);
  });
});
