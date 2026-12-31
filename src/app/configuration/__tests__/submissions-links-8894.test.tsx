/**
 * Four cards of the Configuration page lead to the submissions (cinatra#8894;
 * design: app-extensions, section IX). The links of the other cards stay.
 */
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
  const cards = renderToStaticMarkup(await ConfigurationPage()).split('data-slot="card"').slice(1);
  return Object.fromEntries(
    cards.map((card) => [
      card.match(/data-slot="card-title"[^>]*>([^<]+)</)![1],
      [...card.split('data-slot="card-content"')[1].matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(
        (m): [string, string] => [m[2].replace(/<svg.*?<\/svg>|<[^>]+>/g, ""), m[1]],
      ),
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
    expect(links.Skills.map(([label]) => label)).toEqual(["Packages", "Matches", "Submissions"]);
    expect(links.Skills.at(-1)).toEqual(["Submissions", `${SUBMISSIONS}?kind=skill`]);
    expect(links.Artifacts.map(([label]) => label)).toEqual([
      "Type definitions",
      "Stored objects",
      "Restore objects",
      "Review policy",
      "Submissions",
    ]);
    expect(links.Artifacts.at(-1)).toEqual(["Submissions", `${SUBMISSIONS}?kind=artifact`]);
  });

  it("stands in no other card, and Workflows keeps its own link Approvals", async () => {
    const links = await linksByCard();
    const withIt = Object.keys(links).filter((card) => links[card].some(([label]) => label === "Submissions"));
    expect(withIt.sort()).toEqual(["Agents", "Artifacts", "Extensions", "Skills"]);
    expect(links.Workflows).toEqual([["Approvals", "/notifications"]]);
  });
});
