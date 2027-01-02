// @vitest-environment jsdom
//
// An app link and a formula are prepared before marked parses the text, and a
// marker stands for each of them. A marker becomes markup only where it stands
// in element content. In an attribute its plain text stands: the label of the
// link, the source of the formula.
import { afterEach, describe, expect, it, vi } from "vitest";

import { renderMarkdown } from "../renderer";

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

  it("is the source of a formula in the address of a link", () => {
    expect(attributes("[l](https://example.com/?q=$$x$$&r=1)", "a").href).toBe("https://example.com/?q=$$x$$&r=1");
  });

  it("is the source of a formula in the address of a picture", () => {
    expect(attributes("![a](https://example.com/?q=$$x$$&r=1)", "img").src).toBe("https://example.com/?q=$$x$$&r=1");
  });

  it("is the source of a formula in the language of a code block", () => {
    const block = draw("```sh $a_b$\nls\n```").querySelector("[data-shiki-code]");
    expect(block?.getAttribute("data-shiki-lang")).toBe("shab");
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
    expect(draw("$$\n/campaigns/1\n$$").querySelector(".katex-html")?.textContent).toBe("/campaigns/1");
  });

  it("keeps a path alone on its line inside the address of an app link as text", () => {
    expect(attributes("[a](/campaigns/7?next=\n/content/2\n&r=1)", "a").href).toBe("/campaigns/7?next=/content/2&r=1");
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

  it("leaves the tabs in a code block as they were written", () => {
    const text = "```sh\n   a $$\n\tb\n  \t\tc\n \t\n   \td $$\n```";
    expect(code(text)[0]?.kept.replaceAll("$$", "@@")).toBe(code(text.replaceAll("$$", "@@"))[0]?.kept);
  });

  it("gives a block with a match on one line its own text beside a block that differs in the indent only", () => {
    const text = "> ```\n> GET\n> /campaigns/1\n> ```\n\n```yaml\na:\nb: $x_1$\n```\n\n```yaml\na:\n  b: $x_1$\n```";
    // One block more in front and one less behind: the number of blocks is the same, their places are not.
    const joined = "\n\n```sh\necho $$\n```\n\n```sh\nkill $$\n```";
    for (const message of [text, text + joined]) {
      expect(code(message).slice(2, 4).map(({ kept }) => kept)).toEqual(["a:\nb: $x_1$", "a:\n  b: $x_1$"]);
    }
  });

  it("gives a block with a match over lines its own text where the written text has another number of blocks", () => {
    const quoted = (line: string) => `> \`\`\`sh\n> echo $$\n> ${line}\n> \`\`\``;
    const text = `> \`\`\`\n> GET\n> /campaigns/1\n> \`\`\`\n\n${quoted("kill $$")}\n\n${quoted("  kill $$")}`;
    expect(code(text).slice(-2).map(({ kept }) => kept)).toEqual(["echo $$\n> kill $$", "echo $$\n>   kill $$"]);
  });

  // red-first-pin: a prepared part over several lines keeps the text behind a code block whose match reaches over the fence
  it("keeps the text behind a code block whose match reaches over the fence", () => {
    const box = draw("```sh\necho $$\n```\n\nThen:\n\n$$\nx\n$$\n\nThe end.");
    expect(box.textContent).toContain("Then:");
    expect(box.textContent).toContain("The end.");
  });

  it("leaves a code block in a message with CR LF as it was written", () => {
    const text = `1. Run:\n\n${behind("   ", SQL)}\n2. Done.`;
    const [block] = code(text.replaceAll("\n", "\r\n"));
    expect(block.kept).toContain("AS $$\n  BEGIN\n\n    RETURN 1;\n  END\n$$ LANGUAGE");
    expect(block).toEqual(code(text)[0]);
  });
});

describe("the start of each line in a code block with matches over several lines", () => {
  /** What the block shows and what its copy holds, with `@@` for `$$`. */
  const block = (text: string) => code(text).map((part) => JSON.stringify(part).replaceAll("$$", "@@"));

  it.each([
    ["a recipe", "```make\nstop:\n\tps aux | awk '{print $$1}' > pids\n\tkill $$(cat pids)\n```"],
    ["an indented block", "\tps | grep $$\n\tkill $$"],
    ["a quote", "> ```\n> \tps | grep $$\n> \t  kill $$\n> ```"],
    ["a list", "- ```\n    ps | grep $$\n     kill $$\n  ```"],
    ["lines that begin with a quote sign", "```\n> a | $$\n> b $$\n```"],
    ["a match that begins where another one ends", "```sh\nif true; then echo $$\n  kill $$; echo $$\n  wait $$\nfi\n```"],
    ["a line with a tab in a list", "- ```sh\n  echo $$\n\tkill $$\n  ```"],
    ["a quote with uneven spaces", "> ```sh\n> echo $$\n>kill $$\n> ```"],
    ["a list with a bullet sign", "• Run:\n\n    ```sh\n    echo $$\n      kill $$\n    ```"],
    ["an indented block on the line of its list marker", "-     echo $$\n      kill $$"],
  ])("is as it was written: %s", (_name, text) => {
    expect(block(text)).toHaveLength(1);
    expect(block(text)).toEqual(block(text.replaceAll("$$", "@@")));
  });

  it.each([
    ["at top level", "", ["", ""]],
    ["in a quote", "> ", ["> ", ">"]],
    ["in a list", "- ", ["  ", "  "]],
  ])("is as it was written in generated blocks %s", (_where, lead, starts) => {
    let seed = 7;
    const pick = (choices: string[]) => choices[(seed = (seed * 16807) % 2147483647) % choices.length];
    for (let i = 0; i < 300; i += 1) {
      const start = () => pick(["", "\t", "  ", " \t", "    ", "> ", ">\t", "\t\t"]);
      // Two lines with a pipe are read as a table, in a code block too, so one line has one.
      const line = () => start() + pick(["a", "$$", "x $$ y", "$$ a $$", "$$ a $$; b $$"]);
      const piped = () => start() + pick(["ps | b", "$$ | c", "d | $$"]);
      const text = [`${lead}\`\`\``, ...[0, 1, 2, 3].map((at) => pick(starts) + (at === i % 4 ? piped() : line())), `${starts[0]}\`\`\``].join("\n");
      expect(block(text)).toEqual(block(text.replaceAll("$$", "@@")));
    }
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
