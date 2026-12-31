// @vitest-environment jsdom
/**
 * cinatra#5375: the steps that rewrite the text, against the address of a written
 * link, `[label](address)`: it passes each of them as it is written. And the
 * formulas, against every attribute the renderer writes: a formula is drawn in
 * text only, an attribute holds its source.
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
  ["the mark of a formula", "/things/%%MATH0_0_E%%"],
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
  ["the mark of a formula", "%%MATH0_0_E%%"],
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

  it("a table in a list item leaves the paragraphs after it as they are", () => {
    const html = renderMarkdown("- Results:\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n\n  First note.\n\n  Second note.", "github-light");
    expect(html).toMatch(/<p [^>]*>Second note\.<\/p>/);
  });

  it("two addresses with one $$ each stay two links", () => {
    const links = draw("[a](/things/$$1) and [b](/things/$$2)").querySelectorAll("a");
    expect(Array.from(links, (link) => link.getAttribute("href"))).toEqual(["/things/$$1", "/things/$$2"]);
  });

  it.each(IN_A_TITLE)("a picture's title passes %s as written", (_step, title) => {
    const host = draw(`See ![the picture](/things/1.png "${title}") and more.${FORMULA}`);
    expect(host.querySelectorAll("img")).toHaveLength(1);
    expect(host.querySelector("img")!.getAttribute("title")).toBe(title);
    expect(host.querySelector("img")!.getAttribute("src")).toBe("/things/1.png");
  });

  it.each([
    ["with a separator row", "| Name | Page |\n| --- | --- |\n| a | CELL |\n| b | c |"],
    ["without a separator row", "Name | Page\na | CELL\nb | c"],
  ])("a table %s keeps an address with a pipe and a picture's title with a bullet", (_kind, table) => {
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

// What a person can write into an attribute to close it or its tag, and a formula
// that holds the same characters.
const HOSTILE = `$$a<b>c"d'e$$ x>y "q" 'r' <i> $x_1>"0$`;
const attr = (md: string, selector: string, name: string) => draw(md).querySelector(selector)!.getAttribute(name);

type Attribute = [name: string, write: (value: string) => string, read: (md: string) => string | null, value: string];
// Every attribute that holds text of the message. The others (the ids and row
// numbers of a table, the theme of a code block, the classes) hold none.
const ATTRIBUTES: Attribute[] = [
  ["the address of a link", (v) => `[a](${v})`, (md) => attr(md, "a", "href"), `/things/$$a<b>c"d'e$$x>y"q"'r'`],
  ["the address of a reference", (v) => `[a][p]\n\n[p]: ${v}`, (md) => attr(md, "a", "href"), `/things/$$a<b>c"d'e$$x>y"q"'r'`],
  ["the address of a picture", (v) => `![a][p]\n\n[p]: ${v}`, (md) => attr(md, "img", "src"), `/things/$$a<b>c"d'e$$x>y"q"'r'`],
  ["the text of a picture", (v) => `![${v}](/things/1.png)`, (md) => attr(md, "img", "alt"), HOSTILE],
  ["the title of a picture", (v) => `![a][p]\n\n[p]: /things/1.png (${v})`, (md) => attr(md, "img", "title"), HOSTILE],
  ["the source of a code block", (v) => `\`\`\`text\n${v}\n\`\`\``, (md) => decodeURIComponent(attr(md, "[data-shiki-code]", "data-shiki-code")!), HOSTILE],
];

describe("formulas and the attributes the renderer writes (cinatra#5375)", () => {
  it.each(ATTRIBUTES)("%s holds a formula, quotes and brackets as written", (_name, write, read, value) => {
    expect(read(write(value))).toBe(value);
  });

  it.each(ATTRIBUTES)("no value of %s ends its tag early", (_name, write, _read, value) => {
    const html = renderMarkdown(write(value), "github-light");
    // Read as the renderer reads it, tag by tag: each value stands in double
    // quotes and holds no bracket and no quote, and the browser sees the same tags.
    const tags = html.match(/<[^<>]*>/g)!;
    for (const tag of tags) expect(tag).toMatch(/^<\/?[a-z][a-z0-9]*(?: [a-zA-Z-]+(?:="[^"<>]*")?)*\s*\/?>$/);
    const host = document.createElement("div");
    host.innerHTML = html;
    expect(host.querySelectorAll("*")).toHaveLength(tags.filter((tag) => !tag.startsWith("</")).length);
    expect(html).not.toContain("%%");
  });

  it.each(["MATH00E", "MATH05E"])("a typed text that becomes the name %s in an attribute stays that text", (name) => {
    const typed = `${name.slice(0, 2)} ${name.slice(2)}`;
    const host = draw(`$$x$$ [a](</${typed}>)\n\n\`\`\`${typed.replace(" ", ".")}\na\n\`\`\``);
    expect(host.querySelector("a")!.getAttribute("href")).toBe(`/${name}`);
    expect(host.querySelector("[data-shiki-code]")!.getAttribute("data-shiki-lang")).toBe(name);
  });

  it("half of a character pair in a formula in a code block stops nothing", () => {
    expect(attr("```text\n$$\ud800$$\n```", "[data-shiki-code]", "data-shiki-code")).toBe(encodeURIComponent("$$\ufffd$$"));
  });

  it("the language of a code block holds the letters of a formula, no placeholder", () => {
    expect(attr("```$$tex$$\na\n```", "[data-shiki-code]", "data-shiki-lang")).toBe("tex");
  });

  it("a formula as the text of a picture stands in the attribute only", () => {
    const host = draw("![$$x$$](/accounts/photo.png)");
    expect(host.querySelector("img")!.getAttribute("alt")).toBe("$$x$$");
    expect(host.querySelector(".katex")).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("a formula in the text beside a picture with the same formula is drawn once", () => {
    expect(draw("$$x$$ ![$$x$$](/things/1.png)").querySelectorAll(".katex-display")).toHaveLength(1);
  });

  it("a formula with brackets and quotes in it is drawn in the text and adds no element of its own", () => {
    const host = draw(`$$a<b>c"d'e$$`);
    expect(host.querySelectorAll(".katex")).toHaveLength(1);
    expect(host.querySelector("b")).toBeNull();
    expect(host.textContent).toContain("c");
  });

  it.each(["%%MATH0_0_E%%", "MATH00E", "%25%25MATH0_0_E%25%25", "%%KEEP0-0%%"])(
    "the name %s, typed by a person, stays as typed in text and in attributes",
    (name) => {
      const host = draw(`$$x$$ and ${name} ![${name}](/things/${name} "${name}") [a](/b)\n\n\`\`\`text\n${name}\n\`\`\``);
      const img = host.querySelector("img")!;
      expect(host.textContent).toContain(` and ${name} `);
      expect([img.getAttribute("alt"), img.getAttribute("title"), img.getAttribute("src")]).toEqual([name, name, `/things/${name}`]);
      expect(decodeURIComponent(host.querySelector("[data-shiki-code]")!.getAttribute("data-shiki-code")!)).toBe(name);
      expect(host.querySelectorAll(".katex-display")).toHaveLength(1);
    },
  );
});

// The rule for written links does not cover these forms. The expected HTML is the
// output of the renderer before cinatra#5375, without the classes.
describe("reference lines and addresses in angle brackets draw as before (cinatra#5375)", () => {
  const WEB = 'target="_blank" rel="noreferrer"';
  it.each([
    ["a reference with a title", 'See [the page][p].\n\n[p]: https://example.com/a "a • b"', `<p>See <a href="https://example.com/a" ${WEB}>the page</a>.</p>`],
    ["a short reference", "See [p].\n\n[p]: /things/1 'c'", '<p>See <a href="/things/1">p</a>.</p>'],
    ["a reference in a quote", "> [p][q]\n>\n> [q]: https://e.com/x", `<blockquote><a href="https://e.com/x" ${WEB}>p</a></blockquote>`],
    ["a web address", "See <https://example.com/a?b=c>.", `<p>See <a href="https://example.com/a?b=c" ${WEB}>https://example.com/a?b=c</a>.</p>`],
    ["a mail address", "See <mailto:a@b.co>.", '<p>See <a href="mailto:a@b.co">mailto:a@b.co</a>.</p>'],
  ])("%s", (_form, md, html) => {
    expect(renderMarkdown(md, "github-light").replace(/ class="[^"]*"/g, "")).toBe(html);
  });

  it("a web address with a pipe in a table cell is split at the pipe", () => {
    const cells = draw("| a | b |\n| - | - |\n| <https://e.com/a|b> | c |").querySelectorAll("tbody td");
    expect(Array.from(cells, (cell) => cell.textContent)).toEqual(["<https://e.com/a", "b>"]);
  });

  it.each(["Text\n[1]: $$x$$", "Text\n[1]: Energy: ($x_1$)", "Text\n[1]: https://a.com ($x_1$)"])("the labelled formula %j is drawn", (md) => {
    expect(draw(md).querySelectorAll(".katex")).toHaveLength(1);
  });
});
