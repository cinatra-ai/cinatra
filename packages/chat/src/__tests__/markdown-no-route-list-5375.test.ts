// @vitest-environment jsdom
/**
 * cinatra#5375: the chat renderer keeps no list of route names. A line that holds
 * only a path is text, whatever the path is called, and a written markdown link is
 * a link.
 */
import { describe, expect, it } from "vitest";

import { renderMarkdown } from "../markdown-render";

function draw(md: string) {
  const host = document.createElement("div");
  host.innerHTML = renderMarkdown(md, "github-light");
  return host;
}

// The six names the list held, and one it did not hold.
const PATHS = [
  "/campaigns/1",
  "/content/1",
  "/sources/1",
  "/accounts/1",
  "/contacts/1",
  "/transcript-generators/1",
  "/things/1",
];

describe("app paths in chat text (cinatra#5375)", () => {
  it.each(PATHS)("%s alone on a line is plain text", (path) => {
    const host = draw(`Before\n\n${path}\n\nAfter`);
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).toContain(path);
  });

  it.each(PATHS)("a line of code that holds only %s stays as written", (path) => {
    const block = draw(`\`\`\`text\n${path}\n\`\`\``).querySelector("[data-shiki-code]");
    expect(decodeURIComponent(block!.getAttribute("data-shiki-code")!)).toBe(path);
    expect(block!.querySelector("code")!.textContent).toBe(path);
  });

  it.each(PATHS)("a markdown link to %s is a link with its label", (path) => {
    const link = draw(`See [the page](${path}).`).querySelector("a");
    expect(link!.getAttribute("href")).toBe(path);
    expect(link!.textContent).toBe("the page");
  });

  it("a link in the form #/path keeps its #, and markdown in a label is drawn", () => {
    const link = draw("See [the **big** page](#/campaigns/1).").querySelector("a");
    expect(link!.getAttribute("href")).toBe("#/campaigns/1");
    expect(link!.querySelector("strong")!.textContent).toBe("big");
  });
});
