// The text rule of the markdown sanitizer: text inside inline HTML is escaped
// like every other text, and ordinary markdown keeps its output.
import { describe, expect, it } from "vitest";

import { renderSanitizedMarkdown } from "../markdown-sanitizer";

describe("the text of sanitized markdown", () => {
  it.each(["code", "kbd", "pre"])("is escaped inside inline HTML: <%s>", (tag) => {
    const html = renderSanitizedMarkdown(`before <${tag}>1 < 2 & <i x</${tag}> after <i y`);
    expect(html).toBe("<p>before 1 &lt; 2 &amp; &lt;i x after &lt;i y</p>\n");
  });

  it("is escaped in the paragraph after an inline tag without its end", () => {
    const html = renderSanitizedMarkdown("one <code>two\n\nthree & <i four");
    expect(html).toBe("<p>one two</p>\n<p>three &amp; &lt;i four</p>\n");
  });

  // The expected strings are what the renderer wrote before it had a text rule of its own.
  // red-first-pin: ordinary text, entities, code spans, links, lists and tables come out as before
  it("ordinary text, entities, code spans, links, lists and tables come out as before", () => {
    expect(
      renderSanitizedMarkdown(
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
    ).toMatchInlineSnapshot(`
      "<p>A &amp; B, &quot;c&quot; it&#39;s 1 &lt; 2 &amp; &copy; &lt;i&gt; <strong>b <em>c &amp; d</em> <code>x &lt; y &amp; z</code></strong></p>
      <p><a href="https://example.com/?a=1&amp;b=2" rel="noopener noreferrer nofollow" target="_blank">l &amp; <code>m</code></a> <a href="https://example.com/?a=1&amp;b=2" rel="noopener noreferrer nofollow" target="_blank">https://example.com/?a=1&amp;b=2</a></p>
      <ul>
      <li>one &amp; two</li>
      <li><input checked="" disabled="" type="checkbox"> done &amp; <em>more</em></li>
      </ul>
      <table>
      <thead>
      <tr>
      <th>h &amp; i</th>
      <th><code>j</code></th>
      </tr>
      </thead>
      <tbody><tr>
      <td>k &amp; l</td>
      <td>m &lt; n</td>
      </tr>
      </tbody></table>
      "
    `);
  });
});
