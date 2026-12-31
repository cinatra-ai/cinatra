// @vitest-environment jsdom
/**
 * cinatra#5375: every step that rewrites the text before or after the markdown
 * parser, against the parts of a link. The address and the title pass each step
 * as they are written, and the label is drawn as markdown.
 */
import { describe, expect, it } from "vitest";

import { renderMarkdown } from "../markdown-render";

function draw(md: string) {
  const host = document.createElement("div");
  host.innerHTML = renderMarkdown(md, "github-light");
  return host;
}

// The steps, each with a text that it rewrites when it stands in prose.
const IN_AN_ADDRESS: [step: string, address: string][] = [
  ["display math", "/accounts/$$x$$"],
  ["display math, on a path of another name", "/things/$$x$$"],
  ["display math in nested brackets", "/things/(a(b(c(d$$x$$))))"],
  ["inline math", "/things/a,$x_1$"],
  ["emphasis", "/things/*a*/_b_/**c**"],
  ["strikethrough", "/things/~~a~~"],
  ["mentions", "/things/@name"],
  ["the bare address rule", "/things?next=https://example.com"],
  ["the mark of a formula", "/things/%%MATH0_BLOCK_0%%"],
  ["the mark of a kept part", "/things/%%KEEP0-0%%"],
];

const IN_A_TITLE: [step: string, title: string][] = [
  ["display math", "a $$x$$ b"],
  ["inline math", "a $x_1$ b"],
  ["the bullet split", "a • b"],
  ["the bullet at the start of a line", "a\n• b"],
  ["the bullet alone on a line", "a\n•\nb"],
  ["the number alone on a line", "a\n1.\nb"],
  ["emphasis", "*a* _b_"],
  ["the mark of a formula", "%%MATH0_BLOCK_0%%"],
];

const FORMULA = "\n\n$$y$$";

describe("the parts of a link and the steps of the renderer (cinatra#5375)", () => {
  it.each(IN_AN_ADDRESS)("an address passes %s as written", (_step, address) => {
    const host = draw(`See [the page](${address}) and more.${FORMULA}`);
    const links = host.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe(address);
    expect(links[0]!.textContent).toBe("the page");
    expect(host.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(host.textContent).not.toContain("%%");
  });

  it("two addresses with one $$ each stay two links", () => {
    const links = draw("[a](/things/$$1) and [b](/things/$$2)").querySelectorAll("a");
    expect(Array.from(links, (link) => link.getAttribute("href"))).toEqual(["/things/$$1", "/things/$$2"]);
  });

  it.each(IN_A_TITLE)("a title passes %s as written", (_step, title) => {
    const host = draw(`See ![the picture](/things/1.png "${title}") and more.${FORMULA}`);
    expect(host.querySelectorAll("img")).toHaveLength(1);
    expect(host.querySelector("img")!.getAttribute("title")).toBe(title);
    expect(host.querySelector("img")!.getAttribute("src")).toBe("/things/1.png");
  });

  it.each([
    ["with a separator row", "| Name | Page |\n| --- | --- |\n| a | CELL |\n| b | c |"],
    ["without a separator row", "Name | Page\na | CELL\nb | c"],
  ])("a table %s keeps an address with a pipe and a title with a bullet", (_kind, table) => {
    const host = draw(table.replace("CELL", '[page](/things/a|b) ![p](/things/1.png "c • d")'));
    expect(host.querySelectorAll("tbody td")).toHaveLength(4);
    expect(host.querySelector("tbody a")!.getAttribute("href")).toBe("/things/a|b");
    expect(host.querySelector("tbody img")!.getAttribute("title")).toBe("c • d");
  });

  it("a table's own header keeps an address with a pipe, and the text after the table stays", () => {
    const host = draw("| [page](/things/a|b) | Count |\n| --- | --- |\n| a | 1 |\n\nAfter");
    expect(host.querySelector("thead a")!.getAttribute("href")).toBe("/things/a|b");
    expect(host.querySelectorAll("tbody td")).toHaveLength(2);
    expect(host.lastElementChild!.textContent).toBe("After");
  });

  it.each([
    ["a reference", "See [the page][p].\n\n[p]: https://example.com/$$x$$"],
    ["a reference in a quote", "> See [the page][p].\n>\n> [p]: https://example.com/$$x$$"],
    ["an address in angle brackets", "See <https://example.com/$$x$$>."],
  ])("the address of %s passes display math as written", (_kind, md) => {
    expect(draw(md).querySelector("a")!.getAttribute("href")).toBe("https://example.com/$$x$$");
  });

  it("a label is drawn as markdown, with its formula", () => {
    const link = draw("[**big** $x_1$](/things/1)").querySelector("a")!;
    expect(link.querySelector("strong")!.textContent).toBe("big");
    expect(link.querySelector(".katex")).not.toBeNull();
  });

  it.each([
    ["inline code", "Write `f[a](/b|c \"d • e\")` here."],
    ["a code block", "```text\nf[a](/b|c \"d • e\")\n```"],
    ["an indented code block", "Text\n\n    f[a](/b|c \"d • e\")\n\nend"],
    ["a code block in a list", "- ```text\n  a\n\n  f[a](/b|c \"d • e\")\n  ```\n\nend"],
    ["a code block that is still open", "```text\nf[a](/b|c \"d • e\")"],
  ])("the shape of a link in %s stays as written", (_kind, md) => {
    expect(draw(md).querySelector("code")!.textContent).toContain('f[a](/b|c "d • e")');
  });

  it.each([
    ["a code block in a list", "- ```js\n  a\n\n  b\n  ```\n\nThen $$x$$"],
    ["one backtick in each of two list items", "- press the ` key, $$x$$\n- press the ` key"],
    ["an empty code block", "```\n```\n\n$$x$$"],
    ["a line that only looks like a reference", "[1]: the value is $$x$$ today"],
    ["a label at the start of a line", "The equation is:\n[1]: $$E=mc^2$$"],
    ["a label at the start of a line in a list", "- item\n  [1]: $$x$$"],
    ["a label and a word with a colon", "Text\n[1]: Energy: ($$x$$)"],
    ["a label and a number with a point", "Text\n[1]: .5$$x$$"],
    ["a word with a colon in angle brackets", "for a <b:$$x$$> c"],
    ["an address in a paragraph of its own", "[a](/b\n\n\"$$x$$\")"],
    ["a quote mark that is no title", "[a](/b \"c\n\n$$x$$\n\nd\")"],
    ["an address in angle brackets", "<https://example.com>$$x$$"],
  ])("a formula beside %s is drawn", (_what, md) => {
    expect(draw(md).querySelectorAll(".katex-display")).toHaveLength(1);
  });

  it("a formula that holds the shape of a link or of code is still a formula", () => {
    for (const md of ["$$f[x](y)$$", "$f[x](y_1)$"]) {
      const host = draw(md);
      expect(host.querySelectorAll(".katex")).toHaveLength(1);
      expect(host.querySelector("a")).toBeNull();
      expect(host.textContent).toMatch(/^f\[x\]\(y1?/);
    }
    expect(draw("It costs $5 [here](/things/1)$ today.").querySelector(".katex")).toBeNull();
  });

});
