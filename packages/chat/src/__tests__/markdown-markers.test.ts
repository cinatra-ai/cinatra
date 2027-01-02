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
    expect(attributes("[l](<https://example.com/ $a_b$>)", "a").href).toBe("https://example.com/$a_b$");
  });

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

  it("keeps a label with a dollar sign as it was written", () => {
    expect(draw("a [x $& y $' z](/campaigns/7) b").querySelector("a")?.textContent).toBe("x $& y $' z");
  });

  it("keeps an app link inside a formula and inside a label as text", () => {
    expect(draw("[a\n/campaigns/1\nb](/content/2)").querySelector("a")?.textContent).toBe("a\n/campaigns/1\nb");
    expect(draw("$$\n/campaigns/1\n$$").textContent).not.toContain("%%");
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
