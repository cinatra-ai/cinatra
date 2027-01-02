// @vitest-environment jsdom
//
// An app link and a formula are prepared before marked parses the text, and a
// marker stands for each of them. A marker becomes markup only where it stands
// in element content. In an attribute its plain text stands: the label of the
// link, the source of the formula.
import { afterEach, describe, expect, it, vi } from "vitest";

import { detectCharts, detectMermaidBlocks, renderMarkdown } from "../renderer";

function draw(text: string): HTMLElement {
  const box = document.createElement("div");
  box.innerHTML = renderMarkdown(text, "github-light", () => []);
  return box;
}

/** The attributes of the one element that `selector` names. */
function attributes(text: string, selector: string): Record<string, string> {
  const found = draw(text).querySelectorAll(selector);
  expect(found).toHaveLength(1);
  return Object.fromEntries([...found[0].attributes].map(({ name, value }) => [name, value]));
}

const PICTURE = "https://example.com/n.png";
const IMG = { src: PICTURE, class: "max-w-full rounded" };
const BLOCK = { formula: "$a_b$", link: "[Autumn](/campaigns/7)" };

afterEach(() => vi.restoreAllMocks());

describe("a prepared part of the text in an attribute", () => {
  it("is the address of an app link in the text of a picture", () => {
    expect(attributes(`![a\n/campaigns/title=probe/\nb](${PICTURE})`, "img")).toEqual({
      ...IMG,
      alt: "a\n/campaigns/title=probe/\nb",
    });
  });

  it("is the label of an app link in the title of a picture", () => {
    expect(attributes(`![a](${PICTURE} "see [Autumn & co](/campaigns/7) now")`, "img")).toEqual({
      ...IMG,
      alt: "a",
      title: "see Autumn & co now",
    });
  });

  it("is the source of a formula in the text and the title of a picture", () => {
    expect(attributes(`![a $a_b$ c](${PICTURE} "t $c_d$ u")`, "img")).toEqual({
      ...IMG,
      alt: "a $a_b$ c",
      title: "t $c_d$ u",
    });
  });

  it("is the source of a display formula in the text of a picture", () => {
    expect(attributes(`![a $$x + 1$$ c](${PICTURE})`, "img")).toEqual({ ...IMG, alt: "a $$x + 1$$ c" });
  });

  // red-first-pin: a prepared part of the text in an attribute is the source of a formula in the address of a link
  it("is the source of a formula in the address of a link", () => {
    expect(attributes("[l](<https://example.com/ $a_b$>)", "a").href).toBe("https://example.com/$a_b$");
  });

  // red-first-pin: a prepared part of the text in an attribute is checked as part of an address before the address is written
  it("is checked as part of an address before the address is written", () => {
    const box = draw("[l]([ftp://example.com/x](/campaigns/7))");
    expect(box.querySelectorAll("a")).toHaveLength(0);
    expect(box.textContent).toBe("l");
  });

  it.each(Object.entries(BLOCK))("is the text as it was written in the source of a code block: %s", (_name, part) => {
    const text = `x ${part} y`;
    const block = draw(`\`\`\`text\n${text}\n\`\`\``).querySelector("[data-shiki-code]");
    expect(decodeURIComponent(block?.getAttribute("data-shiki-code") ?? "")).toBe(text);
    expect(block?.querySelector("pre")?.textContent).toBe(text);
  });
});

describe("a prepared part of the text in element content", () => {
  // red-first-pin: a prepared part of the text in element content is the drawn link and the drawn formula
  it("is the drawn link and the drawn formula", () => {
    const box = draw("See [Autumn](/campaigns/7) with $a_b$ here.\n\n- $$x + 1$$\n\n| k |\n| --- |\n| [T](/content/3) |");
    expect([...box.querySelectorAll("a")].map((a) => [a.getAttribute("href"), a.textContent])).toEqual([
      ["/campaigns/7", "Autumn"],
      ["/content/3", "T"],
    ]);
    expect(box.querySelectorAll(".katex")).toHaveLength(2);
    expect(box.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(box.textContent).not.toContain("%%");
  });

  it("takes the address of a link from behind its label, also where the label holds brackets", () => {
    const link = draw("[Autumn (new)](/campaigns/7)").querySelector("a");
    expect([link?.getAttribute("href"), link?.textContent]).toEqual(["/campaigns/7", "Autumn (new)"]);
  });

  it("keeps a label with a dollar sign as it was written", () => {
    expect(draw("a [x $& y $' z](/campaigns/7) b").querySelector("a")?.textContent).toBe("x $& y $' z");
  });

  it("keeps an app link inside a formula and inside a label as text", () => {
    expect(draw("[a\n/campaigns/1\nb](/content/2)").querySelector("a")?.textContent).toBe("a\n/campaigns/1\nb");
    expect(draw("$$\n/campaigns/1\n$$").textContent).not.toContain("%%");
  });
});

/** The source of each code block, as the block keeps it for a copy and as it shows it. */
function code(text: string): { kept: string; shown: string | null | undefined }[] {
  return [...draw(text).querySelectorAll("[data-shiki-code]")].map((block) => ({
    kept: decodeURIComponent(block.getAttribute("data-shiki-code") ?? ""),
    shown: block.querySelector("pre")?.textContent,
  }));
}

/** The lines of a text, each behind `start`. An empty line has no start of spaces. */
const behind = (start: string, text: string) => text.split("\n").map((line) => (start + line).trimEnd()).join("\n");

describe("a prepared part over several lines", () => {
  const SQL = "```sql\nCREATE FUNCTION f() AS $$\n  BEGIN\n\n    RETURN 1;\n  END\n$$ LANGUAGE plpgsql;\n```";

  it.each([
    ["at top level", SQL],
    ["in a quote", behind("> ", `Run:\n\n${SQL}\n\nDone.`)],
    ["in a numbered list", `1. Run:\n\n${behind("   ", SQL)}\n2. Done.`],
    ["in a list in a quote", behind("> ", `- Run:\n\n${behind("  ", SQL)}\n- Done.`)],
  ])("leaves a code block %s as it was written", (_where, text) => {
    const plain = code(text.replaceAll("$$", "@@"));
    expect(plain).toHaveLength(1);
    expect(plain[0].kept).toContain("\n  BEGIN\n\n    RETURN 1;\n");
    expect(code(text).map(({ kept, shown }) => [kept, shown])).toEqual(
      plain.map(({ kept, shown }) => [kept.replaceAll("@@", "$$$$"), shown?.replaceAll("@@", "$$$$")]),
    );
  });

  it("leaves a link label over two lines in a code block as it was written", () => {
    expect(code("> ```text\n> a [b\n>   c](/campaigns/7) d\n> ```")[0]).toEqual({
      kept: "a [b\n  c](/campaigns/7) d",
      shown: "a [b\n  c](/campaigns/7) d",
    });
  });

  it.each([
    ["at top level", "```sh\n> echo $$\n\n> kill $$\n> > a $$\n>\n  \n> > b $$\n```"],
    ["in a quote", "> ```sh\n> > echo $$\n>\n> > kill $$\n> ```"],
    ["in a list", "- a\n\n  ```sh\n  > echo $$\n\n  > kill $$\n  ```\n- b"],
  ])("leaves a code block %s with lines that begin with a quote mark as it was written", (_where, text) => {
    const plain = code(text.replaceAll("$$", "@@"));
    expect(plain).toHaveLength(1);
    expect(code(text)).toEqual(
      plain.map(({ kept, shown }) => ({ kept: kept.replaceAll("@@", "$$$$"), shown: shown?.replaceAll("@@", "$$$$") })),
    );
  });

  it.each([
    ["a fence", "```sh\nls [a\n```\n\n```sh\nb](/campaigns/7)\n```", ["ls [a", "b](/campaigns/7)"]],
    ["a fence behind a list marker", "a $$ b\n\n- ```sh\n  echo $$\n  ```\n1. ```sh\n   kill $$\n   ```", ["echo $$", "kill $$"]],
  ])("does not reach over the line of %s", (_name, text, blocks) => {
    expect(code(text).map(({ kept }) => kept)).toEqual(blocks);
  });

  it("leaves two code blocks with `$$` two blocks", () => {
    const text = "```sh\necho $$\n```\n\nthen\n\n```sh\nkill $$\n```";
    expect(code(text).map(({ kept }) => kept)).toEqual(["echo $$", "kill $$"]);
  });

  it.each([
    // The block behind the empty line is running text here: the joined lines are one paragraph.
    ["an indented code block", "Run:\n\n    echo $$\n\nthen\n\n    kill $$", ["echo $$"], "Run:echo $$then\n    \n    kill $$"],
    ["an indented code block before a text", "    echo $$\n\nThe shell prints $$ here.", ["echo $$"], "echo $$The shell prints $$ here."],
    ["a quote with an open fence", "> ```sh\n> echo $$\n\nThe <i shell & $$ here.", ["echo $$"], "echo $$\nThe <i shell & $$ here."],
  ])("keeps the text behind %s", (_name, text, blocks, shown) => {
    const box = draw(text);
    expect(code(text).map(({ kept }) => kept)).toEqual(blocks);
    expect(box.querySelectorAll(".katex")).toHaveLength(0);
    expect(box.textContent).toBe(shown);
  });

  // red-first-pin: a prepared part over several lines draws a formula with an indented line in a heading once
  // red-first-pin: a prepared part over several lines draws a formula with an indented line in a table cell once
  // red-first-pin: a prepared part over several lines draws a formula with an indented line in a heading behind a space, with a tab once
  it.each([
    ["a heading", "## $$\n    x + 1\n$$", "h2"],
    ["a table cell", "| a |\n| --- |\n| $$\n    x + 1\n$$ |", "td"],
    ["a heading behind a space, with a tab", " ## $$\n\tx + 1\n$$", "h2"],
  ])("draws a formula with an indented line in %s once", (_name, text, place) => {
    const box = draw(text);
    expect(box.querySelectorAll(`${place} .katex-html`)).toHaveLength(1);
    expect(code(text)).toEqual([]);
    expect(box.textContent?.match(/x/g)).toHaveLength(1);
  });

  it("leaves the tabs in a code block as they were written", () => {
    const text = "```sh\n   a $$\n\tb\n  \t\tc\n \t\n   \td $$\n```";
    expect(code(text)[0]?.kept.replaceAll("$$", "@@")).toBe(code(text.replaceAll("$$", "@@"))[0]?.kept);
  });

  // red-first-pin: a prepared part over several lines finds and takes out a diagram and a chart in a message with LF
  it.each([
    ["LF", "\n"],
    ["CR LF", "\r\n"],
    ["CR", "\r"],
  ])("finds and takes out a diagram and a chart in a message with %s", (_name, end) => {
    const chart = '{"type":"bar","title":"T","data":[{"name":"a","value":1}]}';
    const text = ["One", "```mermaid", "graph TD", "A-->B", "```", "two", "```chart", chart, "```", "three"].join(end);
    expect(detectMermaidBlocks(text)).toEqual([{ source: "graph TD\nA-->B" }]);
    expect(detectCharts(text).map(({ raw }) => raw)).toEqual([`\`\`\`chart\n${chart}\n\`\`\``]);
    expect(draw(text).textContent).toBe("Onetwothree");
  });

  // red-first-pin: a prepared part over several lines reads a line that ends with CR LF or CR like one that ends with LF
  it("reads a line that ends with CR LF or CR like one that ends with LF", () => {
    const text = `1. Run:\n\n${behind("   ", SQL)}\n2. Done, $$a\n\nb$$.`;
    const drawn = draw(text).innerHTML;
    expect(code(text)).toHaveLength(1);
    expect(draw(text.replaceAll("\n", "\r\n")).innerHTML).toBe(drawn);
    expect(draw(text.replaceAll("\n", "\r")).innerHTML).toBe(drawn);
  });

  it("draws the link with a label over two lines in a quote without the quote mark", () => {
    const box = draw("> a [b\n> c](/campaigns/7) d");
    expect(box.querySelector("blockquote a")?.textContent).toBe("b\nc");
    expect(box.textContent).toBe("a b\nc d");
  });

  // red-first-pin: a prepared part over several lines draws one formula at top level, an empty line in it included
  // red-first-pin: a prepared part over several lines draws one formula in a list, an empty line in it included
  it.each([
    ["at top level", "$$\nx +\n\ny\n$$"],
    ["in a list", "- a\n  $$\n  x +\n\n  y\n  $$\n- b"],
    ["in a quote", "> a\n> $$\n> x +\n>\n> y\n> $$"],
  ])("draws one formula %s, an empty line in it included", (_where, text) => {
    const box = draw(text);
    expect([...box.querySelectorAll(".katex-html")].map((formula) => formula.textContent)).toEqual(["x+y"]);
    expect(box.textContent).not.toMatch(/[%$>]/);
  });
});

describe("a match with a pipe outside it, in a code block", () => {
  /** What the block shows and what its copy holds, with `@@` for `$$`. */
  const block = (text: string) => code(text).map((part) => JSON.stringify(part).replaceAll("$$", "@@"));

  it.each([
    ["a recipe", "```make\nstop:\n\tps aux | awk '{print $$1}' > pids\n\tkill $$(cat pids)\n```"],
    ["an indented block", "\tps | grep $$\n\tkill $$"],
    ["a quote", "> ```\n> \tps | grep $$\n> \t  kill $$\n> ```"],
    ["a list", "- ```\n    ps | grep $$\n     kill $$\n  ```"],
    ["lines that begin with a quote sign", "```\n> a | $$\n> b $$\n```"],
  ])("keeps the start of each line: %s", (_name, text) => {
    expect(block(text)).toHaveLength(1);
    expect(block(text)).toEqual(block(text.replaceAll("$$", "@@")));
  });

  it("keeps the start of each line in any block", () => {
    let seed = 7;
    const pick = (choices: string[]) => choices[(seed = (seed * 16807) % 2147483647) % choices.length];
    for (let i = 0; i < 300; i += 1) {
      const start = () => pick(["", "\t", "  ", " \t", "    ", "> ", ">\t", "\t\t"]);
      // Two lines with a pipe are read as a table, in a code block too, so one line has one.
      const line = () => start() + pick(["a", "$$", "x $$ y"]);
      const piped = () => start() + pick(["ps | b", "$$ | c", "d | $$"]);
      const text = ["```", ...[0, 1, 2, 3].map((at) => (at === i % 4 ? piped() : line())), "```"].join("\n");
      expect(block(text)).toEqual(block(text.replaceAll("$$", "@@")));
    }
  });
});

describe("the text behind a table without a separator line", () => {
  const ROWS = [
    ["a formula over two lines", "Name | Formula\nArea | $$a\nb$$ in metres", "in metres"],
    ["a link label over two lines", "Name | Link\nPlan | [Autumn\nplan](/campaigns/7) in metres", "in metres"],
    ["ordinary text on the next line", "Name | Size\nArea | 7\nin metres", "in metres"],
    ["ordinary text behind an empty line", "Name | Size\nArea | 7\n\nin metres", "in metres"],
  ];

  // red-first-pin: the text behind a table without a separator line is there once: a formula over two lines, LF
  // red-first-pin: the text behind a table without a separator line is there once: a formula over two lines, CR LF
  // red-first-pin: the text behind a table without a separator line is there once: a link label over two lines, LF
  // red-first-pin: the text behind a table without a separator line is there once: a link label over two lines, CR LF
  // red-first-pin: the text behind a table without a separator line is there once: ordinary text behind an empty line, LF
  // red-first-pin: the text behind a table without a separator line is there once: ordinary text behind an empty line, CR LF
  it.each(ROWS.flatMap(([name, text, words]) => [
    [`${name}, LF`, text, words],
    [`${name}, CR LF`, text.replaceAll("\n", "\r\n"), words],
  ]))("is there once: %s", (_name, text, words) => {
    const box = draw(text);
    expect(box.querySelectorAll("table")).toHaveLength(1);
    expect(box.textContent?.split(words)).toHaveLength(2);
  });

  // red-first-pin: the text behind a table without a separator line a row with a match over two lines stays whole: in the heading
  // red-first-pin: the text behind a table without a separator line a row with a match over two lines stays whole: in the first cell
  // red-first-pin: the text behind a table without a separator line a row with a match over two lines stays whole: in the last cell
  // red-first-pin: the text behind a table without a separator line a row with a match over two lines stays whole: in a table without a separator line
  // red-first-pin: the text behind a table without a separator line a row with a match over two lines stays whole: in a table in a list
  it.each([
    ["in the heading", (m: string) => `| a | ${m} |\n| --- | --- |\n| c | d |`],
    ["in the first cell", (m: string) => `| a | b |\n| --- | --- |\n| ${m} x | d |`],
    ["in the last cell", (m: string) => `| a | b |\n| --- | --- |\n| c | ${m} x |`],
    ["in a table without a separator line", (m: string) => `a | b | c\n${m} x | d | e\nf | ${m} | g\nh | i | ${m} x`],
    ["in a table in a list", (m: string) => `- | a | b |\n  | --- | --- |\n  | ${m.replaceAll("\n", "\n  ")} x | d |`],
  ])("a row with a match over two lines stays whole: %s", (_name, text) => {
    for (const match of ["$$x\ny$$", "[Autumn\nplan](/campaigns/7)"]) {
      const cells = (shown: string) =>
        [...draw(shown).querySelectorAll("th, td")].map((cell) => cell.textContent?.replace(/\s/g, ""));
      expect(cells(text(match)).length).toBeGreaterThan(0);
      expect(cells(text(match))).toEqual(cells(text(match.replace("\n", " "))));
    }
  });
});

describe("a formula with a character that markdown reads", () => {
  // red-first-pin: a formula with a character that markdown reads is drawn with a bar in a table cell
  // red-first-pin: a formula with a character that markdown reads is drawn with a line with an equals sign
  // red-first-pin: a formula with a character that markdown reads is drawn with a star inside emphasis
  // red-first-pin: a formula with a character that markdown reads is drawn with a line with a minus sign, begun inside a line
  // red-first-pin: a formula with a character that markdown reads is drawn with an empty line, with text before and behind
  // Each of these drawings is the one from before this rule.
  it.each([
    ["a bar in a table cell", "| a | b |\n| --- | --- |\n| $|x|_1$ | y |", "td:first-child", "∣x∣1"],
    ["a line with an equals sign", "where\n$$\nx\n=\ny\n$$\nend", "div", "x=y"],
    ["a star inside emphasis", "*x $a*b_c$ y*", "em", "a∗bc"],
    ["a line with a minus sign, begun inside a line", "where $$x\n- y$$ end", "div", "x−y"],
    ["an empty line, with text before and behind", "so $$\nx +\n\ny\n$$ end", "div", "x+y"],
  ])("is drawn with %s", (_name, text, place, formula) => {
    const box = draw(text);
    const found = box.querySelectorAll(`${place} .katex-html`);
    expect(box.querySelectorAll(".katex-html")).toHaveLength(1);
    expect(found).toHaveLength(1);
    expect(found[0].textContent?.replace(/\u200b/g, "")).toBe(formula);
    expect(box.querySelectorAll("h2, h3")).toHaveLength(0);
  });
});

describe("text that looks like a marker", () => {
  it("is ordinary text beside a link and a formula", () => {
    const typed = "%%APPLINK_0%% %%MATH_INLINE_0%% %%M0x0%%";
    const box = draw(`${typed} [Autumn](/campaigns/7) $a_b$`);
    expect(box.querySelectorAll("a")).toHaveLength(1);
    expect(box.querySelectorAll(".katex")).toHaveLength(1);
    expect(box.textContent).toContain(typed);
  });

  it("meets a new random name in each render", () => {
    const random = vi.spyOn(crypto, "getRandomValues");
    draw("[Autumn](/campaigns/7)");
    draw("[Autumn](/campaigns/7)");
    const names = random.mock.results.map(({ value }) => (value as Uint8Array).join());
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(random.mock.calls.every(([bytes]) => (bytes as Uint8Array).length === 16)).toBe(true);
  });
});
