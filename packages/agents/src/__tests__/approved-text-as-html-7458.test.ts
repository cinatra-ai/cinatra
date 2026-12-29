/**
 * cinatra#7458 — a publishing step may send the HTML that the agent wrote from the approved Markdown, although the card
 * draws no row for it. Core compares the two and sends nothing of its own.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../agent-run-serde", () => ({
  RunStepToolPolicyRefusal: class extends Error { constructor(readonly code: string) { super(code); } },
}));

type Args = { source: string; stepId: string; toolName: string; sent: unknown; declared: unknown; surfaced: object; contents: readonly string[] };
let reviewedStepArguments: (input: Args) => unknown;
beforeAll(async () => {
  ({ reviewedStepArguments } = await import("../run-action-decision-consumption") as unknown as { reviewedStepArguments: typeof reviewedStepArguments });
});

const NOT_SHOWN = "passthrough_step_argument_not_shown";
/** What the host sends as the step's `body` when the approved revision is `text`, or the refusal's code. */
function serve(text: string, body: string) {
  const source = JSON.stringify({ component_type: "Flow", $referenced_components: { w: { component_type: "ApiNode", id: "w",
    url: "{{CINATRA_BASE_URL}}/api/agents/passthrough", data: { tool: "t", input: { body: "{{ body }}" } } } } });
  try {
    return (reviewedStepArguments({ source, stepId: "w", toolName: "t", sent: { body }, declared: [],
      surfaced: { body }, contents: [text] }) as { body: unknown }).body;
  } catch (err) { return (err as { code?: string }).code; }
}

const POST = `# Why we *moved*

Our old office was **too small** for 12 people & a dog.
Read [the plan](https://example.com/plan "Plan").

> Ship small.

3. Write the test
4. Run \`npm test\`
   - check the output

![A red door](https://example.com/door.jpg)

\`\`\`js
if (a < b)
  alert("hi");
\`\`\`

---

| Name | Size |
| --- | ---: |
| ~~Door~~ | 2 |
`;
const HTML = `<h1>Why we <em>moved</em></h1>
<p>Our old office was <strong>too small</strong> for 12 people &amp; a dog.
Read <a href="https://example.com/plan" title="Plan">the plan</a>.</p>
<blockquote>
<p>Ship small.</p>
</blockquote>
<ol start="3">
<li>Write the test</li>
<li>Run <code>npm test</code>
<ul>
<li>check the output</li>
</ul>
</li>
</ol>
<p><img src="https://example.com/door.jpg" alt="A red door"></p>
<pre><code>if (a &lt; b)
  alert("hi");
</code></pre>
<hr>
<table><thead><tr><th>Name</th><th>Size</th></tr></thead>
<tbody><tr><td><del>Door</del></td><td>2</td></tr></tbody></table>`;

describe("the HTML of the approved text", () => {
  it("is served as the agent wrote it", () => {
    // red-first-expect: the HTML of the approved text is served
    expect(serve(POST, HTML), "the HTML of the approved text is served").toBe(HTML);
  });

  it.each([
    ["a picture and a rule closed with a slash", "![a](./a.png)\n\n---", '<p><img alt="a" src="./a.png" /></p><hr/>'],
    ["a line break closed with a slash", "a  \nb", "<p>a<br />b</p>"],
    ["other line ends and white space between blocks", "one\ntwo\n\nthree", "\r\n<p>one\r\ntwo</p>\r\n\r\n  <p> three </p>\r\n"],
    ["a loose list with or without paragraphs", "- a\n\n- b", "<ul><li>a</li><li><p>b</p></li></ul>"],
    ["a tight list with paragraphs", "- a\n- b", "<ul><li><p>a</p></li><li><p>b</p></li></ul>"],
    ["a sign and a word that are no reference", "We fund R&D; it pays.", "<p>We fund R&amp;D; it pays.</p>"],
    ["a name that HTML does not have", "a &copyright; b &region; c &notit;", "<p>a &amp;copyright; b &amp;region; c &amp;notit;</p>"],
    ["a named reference as its character", "&copy; &hellip; &frac12; &AElig;", "<p>© … ½ Æ</p>"],
    ["a line end that opens a code block", "```\na\n```", "<pre>\n<code>a\n</code></pre>"],
    ["a paragraph in front of a list inside an item", "- a\n  - b", "<ul>\n<li><p>a</p>\n<ul><li>b</li></ul></li></ul>"],
    ["a tab and line ends inside a tag", "[a](/b)", '<p\n><a\thref="/b"\n>a</a\n></p>'],
    ["a list that starts at one", "1. a", '<ol start="1"><li>a</li></ol>'],
    ["a hard line break", "a  \nb", "<p>a<br>b</p>"],
    ["characters written as references", "“a” < b & c 'd' \"e\"", "<p>&#8220;a&#x201d; &lt; b &amp; c &#39;d&apos; &quot;e&quot;</p>"],
    ["a reference in the text", "a&nbsp;b &copy; &amp;copy;", "<p>a&#160;b &copy; &amp;copy;</p>"],
    ["an escaped character", "\\*a\\* \\<b>", "<p>*a* &lt;b&gt;</p>"],
    ["other letters and an emoji", "Grüße 你好 😀", "<p>Grüße 你好 😀</p>"],
    ["a bare address as text", "see https://example.com/a?b=1&c=2", "<p>see https://example.com/a?b=1&amp;c=2</p>"],
    ["a bare address as a link", "see https://example.com/a", '<p>see <a href="https://example.com/a">https://example.com/a</a></p>'],
    ["a mail address as a link", "<a@example.com>", '<p><a href="mailto:a@example.com">a@example.com</a></p>'],
    ["an address with other letters and an emoji", "[a](https://example.com/ü/😀)", '<p><a href="https://example.com/ü/😀">a</a></p>'],
    ["a relative address", "[a](/b) [c](#d) [e](../f)", '<p><a href="/b">a</a> <a href="#d">c</a> <a href="../f">e</a></p>'],
    ["the words of a link with an address that is not allowed", "[a](javascript:x) ![b](data:x) [c](//example.com) [d](e)", "<p>a b c d</p>"],
    ["a title with quotes", "[a](/b 'say \"c\" & d')", '<p><a href="/b" title="say &quot;c&quot; &amp; d">a</a></p>'],
    ["a task list as text", "- [ ] a\n- [x] b", "<ul><li>[ ] a</li><li>[x] b</li></ul>"],
    ["code that ends with an empty line", "```\na\n\n```", "<pre><code>a\n\n</code></pre>"],
    ["a picture as a link", "[![a](/b.png)](/c)", '<p><a href="/c"><img src="/b.png" alt="a"></a></p>'],
    ["a task list with a capital sign", "- [X] done", "<ul><li>[X] done</li></ul>"],
    ["a picture text with a sign and quotes", '![Tom & "Jerry"](/a.png)', '<p><img src="/a.png" alt="Tom &amp; &quot;Jerry&quot;"></p>'],
    ["a picture text with emphasis, code and a reference", "![a *b **c*** `d` &copy;](/a.png)", '<p><img src="/a.png" alt="a b c d &copy;"></p>'],
    ["an address without its scheme as a link", "www.example.com", '<p><a href="http://www.example.com">www.example.com</a></p>'],
    ["a mail address in the text as a link", "write to a@example.com", '<p>write to <a href="mailto:a@example.com">a@example.com</a></p>'],
    ["several addresses, each as a link or as text", "https://example.com/a and https://example.com/b, a@example.com", '<p>https://example.com/a and <a href="https://example.com/b">https://example.com/b</a>, a@example.com</p>'],
    ["an address as text before another link", "See https://example.com/a or [the plan](/plan).", '<p>See https://example.com/a or <a href="/plan">the plan</a>.</p>'],
    ["an address as a link before another link", "See https://example.com/a or [the plan](/plan).", '<p>See <a href="https://example.com/a">https://example.com/a</a> or <a href="/plan">the plan</a>.</p>'],
    ["two addresses, the last one as a link", "See https://example.com/a and https://example.com/b", '<p>See https://example.com/a and <a href="https://example.com/b">https://example.com/b</a></p>'],
    ["two addresses, the first one as a link", "See https://example.com/a and https://example.com/b", '<p>See <a href="https://example.com/a">https://example.com/a</a> and https://example.com/b</p>'],
    ["the same address twice, the last one as a link", "a https://example.com/a a https://example.com/a", '<p>a https://example.com/a a <a href="https://example.com/a">https://example.com/a</a></p>'],
    ["an address alone in a list and in strong words", "- https://example.com/a\n- **https://example.com/b**", '<ul><li>https://example.com/a</li><li><strong><a href="https://example.com/b">https://example.com/b</a></strong></li></ul>'],
  ])("is served for %s", (_name, text, html) => {
    expect(serve(text, html)).toBe(html);
  });

  it.each([
    ["one word changed", "<p>a b</p>", "<p>a c</p>"],
    ["a word added", "<p>a b</p>", "<p>a b c</p>"],
    ["a word removed", "<p>a b</p>", "<p>a</p>"],
    ["words in another order", "<p>a b</p>", "<p>b a</p>"],
    ["white space between words removed", "<p>a b</p>", "<p>ab</p>"],
    ["a block added", "<p>a b</p>", "<p>a b</p><p>c</p>"],
    ["another element", "<p>a b</p>", "<h2>a b</h2>"],
    ["emphasis added", "<p>a b</p>", "<p>a <em>b</em></p>"],
    ["a wrapper", "<p>a b</p>", "<div><p>a b</p></div>"],
    ["nothing", "<p>a b</p>", ""],
    ["an element that is not closed", "<p>a b</p>", "<p>a b"],
    ["an extra end tag", "<p>a b</p>", "<p>a b</p></p>"],
    ["a comment", "<p>a b</p>", "<p>a b</p><!-- c -->"],
    ["a block comment of the site", "<p>a b</p>", "<!-- wp:paragraph --><p>a b</p><!-- /wp:paragraph -->"],
    ["a script", "<p>a b</p>", "<p>a b</p><script></script>"],
    ["a script with an address", "<p>a b</p>", '<p>a b</p><script src="https://example.com/a.js"></script>'],
    ["a style", "<p>a b</p>", "<style></style><p>a b</p>"],
    ["a frame", "<p>a b</p>", '<p>a b</p><iframe src="https://example.com"></iframe>'],
    ["a form", "<p>a b</p>", '<form action="https://example.com"><p>a b</p></form>'],
    ["an event attribute", "<p>a b</p>", '<p onclick="c()">a b</p>'],
    ["a style attribute", "<p>a b</p>", '<p style="display:none">a b</p>'],
    ["a class", "<p>a b</p>", '<p class="c">a b</p>'],
    ["an attribute without quotes", "<p>a b</p>", "<p onclick=c()>a b</p>"],
    ["an attribute in single quotes", "<p>a b</p>", "<p onclick='c()'>a b</p>"],
    ["a tag in capitals", "<p>a b</p>", "<P>a b</P>"],
    ["an end tag with an attribute", "<p>a b</p>", '<p>a b</p class="c">'],
    ["a picture added", "<p>a b</p>", '<p>a b<img src="/c.png"></p>'],
    ["a link added", "<p>a b</p>", '<p><a href="/c">a b</a></p>'],
  ])("is refused with %s", (_name, right, wrong) => {
    expect(serve("a b", right)).toBe(right);
    expect(serve("a b", wrong)).toBe(NOT_SHOWN);
  });

  it.each([
    ["another link address", "[a](https://example.com/b)", '<p><a href="https://example.com/b">a</a></p>', '<p><a href="https://example.com/c">a</a></p>'],
    ["a link without its address", "[a](https://example.com/b)", '<p><a href="https://example.com/b">a</a></p>', "<p>a</p>"],
    ["a second address in one tag", "[a](/b)", '<p><a href="/b">a</a></p>', '<p><a href="/c" href="/b">a</a></p>'],
    ["another link title", "[a](/b 'c')", '<p><a href="/b" title="c">a</a></p>', '<p><a href="/b" title="d">a</a></p>'],
    ["an attribute added to a link", "[a](/b)", '<p><a href="/b">a</a></p>', '<p><a href="/b" target="_blank">a</a></p>'],
    ["words that name another address", "https://example.com/a", "<p>https://example.com/a</p>", '<p><a href="https://example.com/b">https://example.com/a</a></p>'],
    ["another picture address", "![a](/b.png)", '<p><img src="/b.png" alt="a"></p>', '<p><img src="/c.png" alt="a"></p>'],
    ["another picture text", "![a](/b.png)", '<p><img src="/b.png" alt="a"></p>', '<p><img src="/b.png" alt="c"></p>'],
    ["a picture without its text", "![a](/b.png)", '<p><img src="/b.png" alt="a"></p>', '<p><img src="/b.png"></p>'],
    ["an address that is not allowed", "[a](javascript:b)", "<p>a</p>", '<p><a href="javascript:b">a</a></p>'],
    ["an address that starts with two slashes", "[a](//example.com)", "<p>a</p>", '<p><a href="//example.com">a</a></p>'],
    ["another first number", "3. a", '<ol start="3"><li>a</li></ol>', "<ol><li>a</li></ol>"],
    ["white space changed in code", "```\na  b\n```", "<pre><code>a  b\n</code></pre>", "<pre><code>a b\n</code></pre>"],
    ["list items joined", "- a\n- b", "<ul><li>a</li><li>b</li></ul>", "<ul><li>a b</li></ul>"],
    ["a reference read as text", "&copy;", "<p>&copy;</p>", "<p>&amp;copy;</p>"],
    ["a sign that a browser reads as a reference", "a &copy b", "<p>a &amp;copy b</p>", "<p>a &copy b</p>"],
    ["a control character as a reference", "a \\&#1;b", "<p>a &amp;#1;b</p>", "<p>a &#1;b</p>"],
    ["an address with a backslash", "[a](https://example.com/b\\\\c)", "<p>a</p>", '<p><a href="https://example.com/b\\c">a</a></p>'],
    ["text read as a reference", "\\&copy;", "<p>&amp;copy;</p>", "<p>&copy;</p>"],
  ])("is refused with %s", (_name, text, right, wrong) => {
    expect(serve(text, right)).toBe(right);
    expect(serve(text, wrong)).toBe(NOT_SHOWN);
  });

  // One hostile text for each part of the Markdown: its signs are words, and no address but an allowed one is a link.
  const SCRIPT = '<script src="/a.js"></script>';
  const SHOWN = "&lt;script src=&quot;/a.js&quot;&gt;&lt;/script&gt;";
  const TYPED = SCRIPT.replaceAll("<", "\\<");
  const EVENT = 'a" onerror="b()';
  const QUOTED = "a&quot; onerror=&quot;b()";
  it.each([
    ["a script in a paragraph", TYPED, `<p>${SHOWN}</p>`, `<p>${SCRIPT}</p>`],
    ["a script written with references", "&lt;script&gt;b()&lt;/script&gt;", "<p>&lt;script&gt;b()&lt;/script&gt;</p>", "<p><script>b()</script></p>"],
    ["a script in a heading", `# ${TYPED}`, `<h1>${SHOWN}</h1>`, `<h1>${SCRIPT}</h1>`],
    ["a script in emphasis", `*${TYPED}*`, `<p><em>${SHOWN}</em></p>`, `<p><em>${SCRIPT}</em></p>`],
    ["a script in strong words", `**${TYPED}**`, `<p><strong>${SHOWN}</strong></p>`, `<p><strong>${SCRIPT}</strong></p>`],
    ["a script in deleted words", `~~${TYPED}~~`, `<p><del>${SHOWN}</del></p>`, `<p><del>${SCRIPT}</del></p>`],
    ["a script in a quote", `> ${TYPED}`, `<blockquote><p>${SHOWN}</p></blockquote>`, `<blockquote><p>${SCRIPT}</p></blockquote>`],
    ["a script in a list", `- ${TYPED}`, `<ul><li>${SHOWN}</li></ul>`, `<ul><li>${SCRIPT}</li></ul>`],
    ["a script in a task", `- [x] ${TYPED}`, `<ul><li>[x] ${SHOWN}</li></ul>`, `<ul><li>[x] ${SCRIPT}</li></ul>`],
    ["a script in a table", `| ${TYPED} |\n| --- |\n| ${TYPED} |`, `<table><thead><tr><th>${SHOWN}</th></tr></thead><tbody><tr><td>${SHOWN}</td></tr></tbody></table>`,
      `<table><thead><tr><th>${SHOWN}</th></tr></thead><tbody><tr><td>${SCRIPT}</td></tr></tbody></table>`],
    ["a script in code", `\`${SCRIPT}\``, `<p><code>${SHOWN}</code></p>`, `<p><code>${SCRIPT}</code></p>`],
    ["a script in a code block", `\`\`\`\n${SCRIPT}\n\`\`\``, `<pre><code>${SHOWN}\n</code></pre>`, `<pre><code>${SCRIPT}\n</code></pre>`],
    ["an event in the language of a code block", '```js"onclick="b()\na\n```', "<pre><code>a\n</code></pre>", '<pre><code class="language-js" onclick="b()">a\n</code></pre>'],
    ["a script in the words of a link", `[${TYPED}](/c)`, `<p><a href="/c">${SHOWN}</a></p>`, `<p><a href="/c">${SCRIPT}</a></p>`],
    ["an event in the title of a link", `[c](/c '${EVENT}')`, `<p><a href="/c" title="${QUOTED}">c</a></p>`, `<p><a href="/c" title="${EVENT}">c</a></p>`],
    ["an event in the address of a link", `[c](</${EVENT}>)`, `<p><a href="/${QUOTED}">c</a></p>`, `<p><a href="/${EVENT}">c</a></p>`],
    ["a script in the text of a picture", `![${SCRIPT}](/c.png)`, `<p><img src="/c.png" alt="${SHOWN}"></p>`, `<p><img src="/c.png" alt="">${SCRIPT}</p>`],
    ["a script in the text of a picture that is not drawn", `![${SCRIPT}](data:x)`, `<p>${SHOWN}</p>`, `<p>${SCRIPT}</p>`],
    ["an event in the text of a picture", `![${EVENT}](/c.png)`, `<p><img src="/c.png" alt="${QUOTED}"></p>`, `<p><img src="/c.png" alt="${EVENT}"></p>`],
    ["an event in the title of a picture", `![c](/c.png '${EVENT}')`, `<p><img src="/c.png" alt="c" title="${QUOTED}"></p>`, `<p><img src="/c.png" alt="c" title="${EVENT}"></p>`],
    ["an event in the address of a picture", `![c](</${EVENT}>)`, `<p><img src="/${QUOTED}" alt="c"></p>`, `<p><img src="/${EVENT}" alt="c"></p>`],
    ["words after a script in the text of a picture", "![<script>](data:x) a < b & c", "<p>&lt;script&gt; a &lt; b &amp; c</p>", "<p><script> a &lt; b &amp; c</p>"],
    ["a reference that was escaped in the text of a picture", "![\\&copy;](/c.png)", '<p><img src="/c.png" alt="&amp;copy;"></p>', '<p><img src="/c.png" alt="&copy;"></p>'],
    ["words that are a script address", "javascript:alert(1)", "<p>javascript:alert(1)</p>", '<p><a href="javascript:alert(1)">javascript:alert(1)</a></p>'],
    ["a script address written with a reference", "[a](java&#115;cript:b)", "<p>a</p>", '<p><a href="java&#115;cript:b">a</a></p>'],
    ["words that are a data address", "data:text/html,a", "<p>data:text/html,a</p>", '<p><a href="data:text/html,a">data:text/html,a</a></p>'],
    ["words that start with two slashes", "//example.com/a", "<p>//example.com/a</p>", '<p><a href="//example.com/a">//example.com/a</a></p>'],
    ["a plain word as a web address", "plan", "<p>plan</p>", '<p><a href="http://plan">plan</a></p>'],
    ["a plain word as a mail address", "plan", "<p>plan</p>", '<p><a href="mailto:plan">plan</a></p>'],
    ["a relative address as its own link", "/plan", "<p>/plan</p>", '<p><a href="/plan">/plan</a></p>'],
    ["a link inside a link", "[https://example.com/a](/b)", '<p><a href="/b">https://example.com/a</a></p>', '<p><a href="/b"><a href="https://example.com/a">https://example.com/a</a></a></p>'],
    ["a picture with a script address", "![a](javascript:b)", "<p>a</p>", '<p><img src="javascript:b" alt="a"></p>'],
    ["the first part of an address", "https://example.com/a", '<p><a href="https://example.com/a">https://example.com/a</a></p>', '<p><a href="https://example.co">https://example.co</a>m/a</p>'],
    ["the last part of an address", "https://example.com/?a=https://example.org", "<p>https://example.com/?a=https://example.org</p>", '<p>https://example.com/?a=<a href="https://example.org">https://example.org</a></p>'],
    ["the first part of a mail address", "a@example.com", '<p><a href="mailto:a@example.com">a@example.com</a></p>', '<p><a href="mailto:a@example.co">a@example.co</a>m</p>'],
    ["an address that is a part of a later one", "https://example.co https://example.com", '<p><a href="https://example.co">https://example.co</a> https://example.com</p>', '<p>https://example.co <a href="https://example.co">https://example.co</a>m</p>'],
    ["an address in code", "`https://example.com`", "<p><code>https://example.com</code></p>", '<p><code><a href="https://example.com">https://example.com</a></code></p>'],
  ])("is refused with %s made real", (_name, text, right, wrong) => {
    expect(serve(text, right)).toBe(right);
    expect(serve(text, wrong)).toBe(NOT_SHOWN);
  });

  // Only the white space of HTML parts a tag name from what follows: with any other sign a browser reads another name,
  // and the element stays open over words that the person did not approve for it.
  it.each(["\u00a0", "\u000b", "\u2003", "\u2028", "\ufeff"])("is refused with the sign %j inside a tag", (sign) => {
    expect(serve("[a](/b) other", `<p><a href="/b">a</a${sign}> other</p>`)).toBe(NOT_SHOWN);
    expect(serve("[a](/b) other", `<p><a${sign}href="/b">a</a> other</p>`)).toBe(NOT_SHOWN);
  });

  it.each([
    ["a paragraph that ends inside a word", "- **a**b", "<ul><li><p><strong>a</strong></p>b</li></ul>"],
    ["a paragraph that ends before more words", "- a *b*", "<ul><li><p>a </p><em>b</em></li></ul>"],
    ["elements that cross", "- a *b*", "<ul><li><p>a <em>b</p></em></li></ul>"],
    ["a list inside a paragraph", "- a\n  - b", "<ul><li><p>a<ul><li>b</li></ul></p></li></ul>"],
    ["an end tag of an element that has none", "a", "<p>a</br></p>"],
    ["end tags in the wrong order", "*a*", "<p><em>a</p></em>"],
    ["empty paragraphs at the start of a list item", "- a", "<ul><li><p></p><p></p><p>a</p></li></ul>"],
    ["a paragraph of white space at the start of a list item", "- a", "<ul><li><p> </p><p>a</p></li></ul>"],
    ["an empty paragraph as all of a list item", "-", "<ul><li><p></p></li></ul>"],
    ["a link in the words of a link", "[a [b](/c) d](/e)", '<p><a href="/e">a <a href="/c">b</a> d</a></p>'],
    ["an address in brackets in the words of a link", "[<https://x.example/>](/e)", '<p><a href="/e"><a href="https://x.example/">https://x.example/</a></a></p>'],
    ["such an address written as its words only", "[<https://x.example/>](/e)", '<p><a href="/e">https://x.example/</a></p>'],
    ["a slash at the end of a start tag", "a", "<p/>a</p>"],
    ["a slash at the end of an end tag", "a", "<p>a</p/>"],
    ["a slash at the start of an element that ends later", "*a*", "<p><em/>a</em></p>"],
    ["a slash in an end tag behind a space", "a", "<p>a</p />"],
  ])("is refused with %s", (_name, text, html) => {
    expect(serve(text, html)).toBe(NOT_SHOWN);
  });

  // A browser reads a name that HTML does not have as a sign and words, or takes the start of it for an old short form.
  it.each([
    ["a name that begins like a short form", "a &copyright; b", "<p>a &copyright; b</p>"],
    ["another such name", "&region;", "<p>&region;</p>"],
    ["a name HTML does not have, unescaped", "R&D;", "<p>R&D;</p>"],
    ["a form feed between words", "a b", "<p>a\u000cb</p>"],
    ["an empty line added at the end of a code block", "```\na\n```", "<pre><code>a\n</code>\n</pre>"],
    ["an empty line added before the code", "```\na\n```", "<pre>\n\n<code>a\n</code></pre>"],
  ])("is refused with %s", (_name, text, html) => {
    expect(serve(text, html)).toBe(NOT_SHOWN);
  });

  // The unreadable character stands in one part; the value is the one that leaves that part out or shows it as words.
  it.each([
    ["the address of a link", "[a](/b&#1;)", "<p>a</p>"],
    ["the address of a picture", "![a](/b&#1;.png)", "<p>a</p>"],
    ["the title of a link with an address that is not allowed", "[a](data:x 'c &#1;')", "<p>a</p>"],
    ["the title of a picture that is not drawn", "![a](data:x 'c &#1;')", "<p>a</p>"],
    ["code, as it is", "`a\u0001`", "<p><code>a\u0001</code></p>"],
    ["a code block, as it is", "```\na\u0007\n```", "<pre><code>a\u0007\n</code></pre>"],
    ["the words, as it is", "a\u0000b", "<p>a\ufffdb</p>"],
  ])("is refused for a character that no page can show in %s", (_name, text, html) => {
    expect(serve(text, html)).toBe(NOT_SHOWN);
  });

  it("is refused for a text with a character that no page can show, in any part", () => {
    for (const text of ["a &#1; b", "[a](/b 'c &#1;')", "![a &#1;](/b.png)"]) {
      for (const sign of ["&#1;", "&amp;#1;", ""]) {
        for (const html of [`<p>a ${sign} b</p>`, `<p><a href="/b" title="c ${sign}">a</a></p>`, `<p><img src="/b.png" alt="a ${sign}"></p>`]) {
          expect(serve(text, html)).toBe(NOT_SHOWN);
        }
      }
      for (const html of ["<p></p>", '<p><a href="/b" title="">a</a></p>', '<p><a href="/b">a</a></p>', '<p><img src="/b.png" alt=""></p>']) {
        expect(serve(text, html)).toBe(NOT_SHOWN);
      }
    }
  });

  it.each([
    ["a script", "a\n\n<script>b()</script>", "<p>a</p><p>&lt;script&gt;b()&lt;/script&gt;</p>"],
    ["a script that the value leaves out", "a\n\n<script>b()</script>", "<p>a</p>"],
    ["a comment", "a <!-- b -->", "<p>a &lt;!-- b --&gt;</p>"],
    ["a comment that the value leaves out", "a\n\n<!-- b -->", "<p>a</p>"],
    ["an element inside a line", "a <b>c</b>", "<p>a &lt;b&gt;c&lt;/b&gt;</p>"],
  ])("is refused for a text that has %s in it, which the card does not draw", (_name, text, html) => {
    expect(serve(text, html)).toBe(NOT_SHOWN);
  });

  // Eight times the length may cost about eight times the time. Work that grows with the square costs sixty-four times.
  const page = (n: number) => {
    const lines = Array.from({ length: n }, (_, i) => `word ${i} *and* https://example.com/${i} more`);
    return [lines.join("\n\n"), lines.map((line) => `<p>${line.replace("*and*", "<em>and</em>")}</p>`).join("\n")] as const;
  };
  it.each([
    ["white space in a tag", 25_000, false, (n: number) => ["a", "<p " + " ".repeat(n * 8)] as const],
    ["many attributes", 5_000, false, (n: number) => ["a", "<p" + ' a="b"'.repeat(n)] as const],
    ["many signs that open no tag", 25_000, false, (n: number) => ["a", "<".repeat(n * 8)] as const],
    ["many paragraphs", 1_000, true, (n: number) => ["a\n\n".repeat(n), "<p>a</p>".repeat(n)] as const],
    ["many blocks inside one another", 5_000, false, (n: number) =>
      ["a", "<blockquote>".repeat(n) + "<p>a</p>" + "</blockquote>".repeat(n)] as const],
    ["a long page with addresses as text", 500, true, page],
  ])("is read in time that grows with the length only: %s", (_name, size, shown, make) => {
    const time = (n: number) => {
      const [text, html] = make(n);
      return Math.min(...[0, 1, 2].map(() => {
        const start = performance.now();
        const answer = serve(text, html);
        const took = performance.now() - start;
        expect(answer === html).toBe(shown);
        expect(answer === html || answer === NOT_SHOWN).toBe(true);
        return took;
      }));
    };
    time(size);
    const small = Math.max(time(size), 2);
    expect(time(size * 8)).toBeLessThan(small * 24);
  }, 60_000);
});
