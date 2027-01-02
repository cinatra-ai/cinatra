// THE SHARED RENDERER'S SHAPE FIXES, AND WHAT THEY MAY COST (cinatra#2934, W5c).
//
// The renderer draws text a model wrote, and a model's text is untrusted: the
// window replays whatever came back from a provider that a prompt injection may
// be steering. So the cost of drawing it has to depend on how LONG the text is
// and not on what it says — a shape fix that gets slower the more of one
// character it is handed is a way to stop the screen from a message.
//
// Two of them were:
//
//   · the simplified-table fix was a repetition nested inside a repetition —
//     one row's `[^\n]+` could take the pipe another row's iteration wanted, so
//     a run of table-looking lines could be divided between the iterations in a
//     great many ways, each of which the engine may try;
//   · the empty-paragraph strip let its attribute run cross a `<`, so an
//     opening `<p` with no `>` after it kept scanning through every later `<p`.
//     MEASURED on this head, before the repair, with `"<p".repeat(n)`:
//     4 000 characters 3 ms, 16 000 characters 52 ms, 64 000 characters 799 ms
//     — four times the text for sixteen times the work, which is the square.
//     After the repair the same 64 000 characters, and four times more again,
//     are under a millisecond.
//
// The budgets below are deliberately far above what the repaired code takes
// (single-digit milliseconds) and far below what the old shapes took, so the
// assertion is about the SHAPE of the cost and cannot fail on a slow runner.
import { describe, expect, it } from "vitest";

import { normalizeCoreMarkdown, stripEmptyParagraphs } from "../markdown-render-core";
import { renderRunWindowMarkdown } from "../run-window-markdown";

/** The wall-clock cost of one call, in milliseconds. */
function millis(work: () => void): number {
  const started = performance.now();
  work();
  return performance.now() - started;
}

describe("the shared renderer's shape fixes", () => {
  it("gives a model's separator-less pipe table the separator markdown needs", () => {
    const drawn = renderRunWindowMarkdown(
      "Here it is:\n\nField | Value\nIdea | A weekly publishing rhythm\nTone | Plain",
    );
    expect(drawn).toContain("<table");
    expect((drawn.match(/<th /g) ?? []).length).toBe(2);
    expect((drawn.match(/<td /g) ?? []).length).toBe(4);
    expect(drawn).toContain("A weekly publishing rhythm");
    // The prose before it is still prose.
    expect(drawn).toContain(">Here it is:</p>");
  });

  it("begins the line behind a table on its own line, and keeps an empty line there", () => {
    expect(normalizeCoreMarkdown("a | b\nc | d\ntext")).toBe("\n| a | b |\n| --- | --- |\n| c | d |\ntext");
    expect(normalizeCoreMarkdown("a | b\nc | d\n\ntext")).toBe("\n| a | b |\n| --- | --- |\n| c | d |\n\ntext");
    expect(renderRunWindowMarkdown("a | b\nc | d\n\nThe text.")).toMatch(/<\/table>.*<p [^>]*>The text\.<\/p>$/s);
  });

  it("gives each cell of a row longer than the header a column", () => {
    const drawn = renderRunWindowMarkdown("a | b\nc | d | e\nf | g");
    expect((drawn.match(/<th /g) ?? []).length).toBe(3);
    expect(drawn).toContain(">e</td>");
  });

  it("puts one separator into a table whose rows a line without a pipe parts", () => {
    const drawn = renderRunWindowMarkdown("a | b\nc | d\ntext\ne | f | g\nh | i");
    expect((drawn.match(/<table/g) ?? []).length).toBe(1);
    expect(drawn).not.toContain("---");
    expect(drawn).toContain(">g</td>");
  });

  it("gives a row longer than the header a column in a table with its separator too", () => {
    expect(normalizeCoreMarkdown("| a | b |\n| --- | --- |\n| c | d \\| e | f |")).toBe(
      "| a | b |  |\n| --- | --- | --- |\n| c | d \\| e | f |",
    );
    const fits = "| a | b |\n| :-- | --: |\n| c | d \\| e |\n| f |";
    expect(normalizeCoreMarkdown(fits)).toBe(fits);
  });

  it("finds the table behind a row that stands right above its header", () => {
    const drawn = renderRunWindowMarkdown("1. | one\n   two |  |\n   | --- | --- |\n   | c | d |\n   | e |  | f");
    expect(drawn).toContain(">f</td>");
  });

  it("leaves the rows in a fenced code block as they were written", () => {
    const text = "```\na | b\nc | d | e\n```\n\nThe text.";
    expect(normalizeCoreMarkdown(text)).toBe(text);
  });

  it("leaves a run of lines that is not a table exactly as it was written", () => {
    // The header holds one cell once the blanks are dropped, so the block is
    // not a table and not one character of it may be rewritten.
    const text = "a| |\nb|c";
    expect(normalizeCoreMarkdown(text)).toBe(text);
  });

  it("draws bold as bold rather than printing its asterisks", () => {
    const drawn = renderRunWindowMarkdown("Placed the **idea** in the field.");
    expect(drawn).toContain(">idea</strong>");
    expect(drawn).not.toContain("**");
  });

  it("costs the LENGTH of a pathological line of pipes, not its shape", () => {
    // One line of many pipes is the shape the nested repetition could divide
    // between its iterations in exponentially many ways.
    const pipes = `head|line\n${"cell|".repeat(20_000)}tail`;
    expect(millis(() => normalizeCoreMarkdown(pipes))).toBeLessThan(2_000);

    // A run of table-looking lines whose LAST line breaks the block, so the
    // shape fix reaches its rejection with the whole run in hand.
    const rejected = `${"a|b\n".repeat(20_000)}z| |`;
    expect(millis(() => normalizeCoreMarkdown(rejected))).toBeLessThan(2_000);
  });

  it("strips empty paragraphs out of a text of nothing but opening tags in linear time", () => {
    // The shape that measured 799 ms at 64 000 characters before the repair,
    // here at four times that length.
    const openings = "<p".repeat(128_000);
    expect(millis(() => stripEmptyParagraphs(openings))).toBeLessThan(2_000);
    // And it still strips what it is for.
    expect(stripEmptyParagraphs('before<p class="my-2">  </p>after')).toBe("beforeafter");
    expect(stripEmptyParagraphs("<p>kept</p>")).toBe("<p>kept</p>");
  });
});

describe("the text of the shared renderer", () => {
  it.each(["code", "kbd", "pre"])("is escaped inside inline HTML: <%s>", (tag) => {
    const drawn = renderRunWindowMarkdown(`before <${tag}>1 < 2 & <i x</${tag}> after <i y`);
    expect(drawn).toContain(`before &lt;${tag}&gt;1 &lt; 2 &amp; &lt;i x&lt;/${tag}&gt; after &lt;i y</p>`);
  });

  it("is escaped in the paragraph after an inline tag without its end", () => {
    expect(renderRunWindowMarkdown("one <code>two\n\nthree & <i four")).toContain(">three &amp; &lt;i four</p>");
  });

  // The expected strings are what the renderer wrote before it had a text rule of its own.
  // red-first-pin: ordinary text, entities, code spans, links, lists and tables come out as before
  it("ordinary text, entities, code spans, links, lists and tables come out as before", () => {
    expect(
      renderRunWindowMarkdown(
        [
          "A & B, \"c\" it's 1 < 2 &amp; &copy; \\<i\\> **b *c & d* `x < y & z`**",
          "",
          "[l & `m`](https://example.com/?a=1&b=2) <https://example.com/?a=1&b=2>",
          "",
          "- one & two",
          "- [x] done & *more*",
          "",
          "| h & i | `j` |",
          "| --- | --- |",
          "| k & l | m < n |",
        ].join("\n"),
      ),
    ).toMatchInlineSnapshot(`"<p class="my-2 leading-relaxed text-foreground">A &amp; B, &quot;c&quot; it&#39;s 1 &lt; 2 &amp; &copy; &lt;i&gt; <strong class="font-semibold text-foreground">b <em class="italic text-foreground">c &amp; d</em> <code class="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-mono text-foreground">x &lt; y &amp; z</code></strong></p><p class="my-2 leading-relaxed text-foreground"><a href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noreferrer" class="text-muted-foreground underline underline-offset-4 hover:text-foreground">l &amp; <code class="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-mono text-foreground">m</code></a> <a href="https://example.com/?a=1&amp;b=2" target="_blank" rel="noreferrer" class="text-muted-foreground underline underline-offset-4 hover:text-foreground">https://example.com/?a=1&amp;b=2</a></p><div class="flex gap-2 my-0.5"><span class="text-muted-foreground shrink-0">&bull;</span><span class="min-w-0">one &amp; two</span></div><div class="flex gap-2 my-0.5"><span class="text-muted-foreground shrink-0">&bull;</span><span class="min-w-0"><input checked="" disabled="" type="checkbox"> done &amp; <em class="italic text-foreground">more</em></span></div><div class="my-3 overflow-hidden rounded-lg border border-line bg-card" data-chat-table-frame><div class="overflow-x-auto"><table id="chat-table-0" class="min-w-full caption-bottom text-sm"><thead><tr><th class="border-b border-line bg-surface px-4 py-3 text-left text-xs font-semibold uppercase tracking-widest text-muted-foreground">h &amp; i</th><th class="border-b border-line bg-surface px-4 py-3 text-left text-xs font-semibold uppercase tracking-widest text-muted-foreground"><code class="rounded bg-surface-muted px-1.5 py-0.5 text-xs font-mono text-foreground">j</code></th></tr></thead><tbody><tr data-chat-table-row="0" class=""><td class="border-b border-line px-4 py-3 text-sm text-foreground">k &amp; l</td><td class="border-b border-line px-4 py-3 text-sm text-foreground">m &lt; n</td></tr></tbody></table></div></div>"`);
  });
});
