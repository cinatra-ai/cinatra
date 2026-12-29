// cinatra#5375: the chat text renderer knows no route name of any extension.
// Which addresses a widget stands for is what the extensions' widget manifests
// declare (detectors); these cases use a made-up extension and made-up routes.
import { describe, expect, it } from "vitest";
import type { WidgetDefinition, WidgetManifest } from "@cinatra-ai/sdk-ui";
import { renderMarkdown } from "../renderer";
import { createChatWidgetRuntime, detectorOfMountedWidgets } from "../widget-runtime";

const RES_ID = "0f5a3c2e-9d4b-4f6a-8b1c-2d3e4f5a6b7c";

const widgets: WidgetDefinition[] = [
  {
    id: "notes-connector.viewer",
    label: "View a note",
    component: (() => null) as unknown as WidgetDefinition["component"],
  },
];

const manifest = {
  id: "notes-connector",
  description: "Notes widgets.",
  detectors: [
    { pattern: "#?/notes/([a-f0-9-]{36})", widgetId: "notes-connector.viewer", resourceIdGroups: 1 },
  ],
} as WidgetManifest;

const { detectWidgets } = createChatWidgetRuntime(widgets, [manifest]);
const render = (md: string) => renderMarkdown(md, "github-light", detectWidgets);

const ADDRESS = `/notes/${RES_ID}`;
const SECOND = "/notes/1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

/** The blocks the HTML draws, each as `<tag> text`, in order. */
function blocks(md: string): string[] {
  return [...render(md).matchAll(/<(p|h2|h3|li|hr|blockquote|table|span)\b[^>]*>([^<]*)/g)]
    .map(([, tag, text]) => `${tag} ${text.trim()}`.trim())
    .filter((block) => !/^(?:span|table)(?: &bull;)?$/.test(block));
}

describe("addresses in the app, in chat text", () => {
  it.each([`/notes/${RES_ID}`, `#/notes/${RES_ID}`, `> /notes/${RES_ID}`, `"/notes/${RES_ID}"`])(
    "a line that holds only an address a made-up extension declares gives way to its widget: %s",
    (line) => {
      const html = render(`Here it is.\n\n${line}\n\nDone.`);
      expect(html).toContain("Here it is.");
      expect(html).toContain("Done.");
      expect(html).not.toContain(RES_ID);
    },
  );

  it("a line whose widget the whole message does not mount stays as written, also drawn as a part of its own", () => {
    // An anchored detector: it finds the line alone, but nothing in the message, where text stands before it.
    const anchored = createChatWidgetRuntime(widgets, [
      { ...manifest, detectors: [{ pattern: "^/notes/([a-f0-9-]{36})$", widgetId: "notes-connector.viewer", resourceIdGroups: 1 }] } as WidgetManifest,
    ]);
    const drawn = (part: string, message: string) =>
      renderMarkdown(part, "github-light", detectorOfMountedWidgets(anchored.detectWidgets, anchored.detectWidgets(message)));
    expect(anchored.detectWidgets(ADDRESS)).toHaveLength(1);
    expect(anchored.detectWidgets(`Here it is.\n\n${ADDRESS}`)).toHaveLength(0);
    expect(drawn(`Here it is.\n\n${ADDRESS}`, `Here it is.\n\n${ADDRESS}`)).toContain(RES_ID);
    expect(drawn(ADDRESS, `Here it is.\n\n${ADDRESS}`)).toContain(RES_ID);
    expect(drawn(ADDRESS, ADDRESS)).not.toContain(RES_ID);
  });

  it.each([
    ["a fenced block", `\`\`\`\n${ADDRESS}\n\`\`\``],
    ["a fenced block with tildes", `~~~text\n${ADDRESS}\n~~~`],
    ["a fenced block with a longer closing fence", `\`\`\`\n${ADDRESS}\n\`\`\`\``],
    ["a fenced block that shows a shorter fence", `\`\`\`\`\n\`\`\`\n${ADDRESS}\n\`\`\`\n\`\`\`\``],
    ["a quoted fenced block", `> \`\`\`\n> ${ADDRESS}\n> \`\`\``],
    ["a fenced block in a list item", `- Run:\n  \`\`\`\n  ${ADDRESS}\n  \`\`\``],
    ["a fenced block that is never closed", `\`\`\`\n${ADDRESS}`],
    ["an indented code block", `    ${ADDRESS}`],
    ["a code span", `\`${ADDRESS}\``],
  ])("an address in %s stays as written", (_name, code) => {
    expect(render(`Before.\n\n${code}`)).toContain(RES_ID);
  });

  it.each([
    ["backticks", "```\nls\n```"],
    ["tildes", "~~~\nls\n~~~"],
    ["a longer closing fence", "```\nls\n````"],
  ])("an address after a fenced block with %s still gives way to its widget", (_name, fence) => {
    const html = render(`${fence}\n${ADDRESS}\n\nDone.`);
    expect(html).not.toContain(RES_ID);
    expect(html).toContain("<code>ls</code>");
    expect(html).toContain("Done.");
  });

  it.each([
    ["inside a paragraph of several lines", `One.\n${ADDRESS}\nTwo.`, ["p One.", "p Two."]],
    ["at the start of a paragraph", `${ADDRESS}\nTwo.`, ["p Two."]],
    ["at the end of a paragraph", `One\n**bold**.\n${ADDRESS}`, ["p One"]],
    ["beside another address", `One.\n\n${ADDRESS}\n${SECOND}\n\nTwo.`, ["p One.", "p Two."]],
    ["between hard line breaks", `One.  \n${ADDRESS}  \nTwo.`, ["p One.", "p Two."]],
    ["in a quote of its own", `One.\n\n> ${ADDRESS}\n\nTwo.`, ["p One.", "p Two."]],
    ["in a quote beside other text", `> One.\n> ${ADDRESS}`, ["blockquote One."]],
    ["after a list", `- One.\n\n${ADDRESS}\n\nTwo.`, ["span One.", "p Two."]],
    ["directly below a list item", `- One.\n${ADDRESS}`, ["span One."]],
    ["directly above a rule", `One.\n\n${ADDRESS}\n---\nTwo.`, ["p One.", "hr", "p Two."]],
    ["below a paragraph, directly above a rule", `One.\n${ADDRESS}\n---\nTwo.`, ["p One.", "hr", "p Two."]],
    ["above an underlined heading", `${ADDRESS}\nTitle\n---\nTwo.`, ["h2 Title", "p Two."]],
  ])("a line that holds only an address %s leaves no trace", (_name, md, expected) => {
    const html = render(md);
    expect(html).not.toContain("/notes/");
    expect(html).not.toMatch(/<br>\s*<\/p>|<p[^>]*>\s*<br>/);
    expect(blocks(md)).toEqual(expected);
  });

  it.each([
    ["written with its pipes", "| a | b |\n|---|---|\n| 1 | 2 |\n"],
    ["written without its delimiter line", "a | b\n1 | 2\n\n"],
  ])("an address below a table %s is no row of it", (_name, table) => {
    for (const below of ["", "\nMore.\nLast."]) {
      const html = render(`${table}${ADDRESS}${below}`);
      expect(html).not.toContain(RES_ID);
      expect(html.match(/data-chat-table-row=/g)).toHaveLength(1);
      expect(html.endsWith(below ? `>${below.trim()}</p>` : "</div>")).toBe(true);
    }
  });

  const renderWith = (pattern: string, md: string) =>
    renderMarkdown(md, "github-light", createChatWidgetRuntime(widgets, [
      { ...manifest, detectors: [{ pattern, widgetId: "notes-connector.viewer", resourceIdGroups: 1 }] } as WidgetManifest,
    ]).detectWidgets);

  it.each(["#?/notes/([a-f0-9-]{36})", "#?/notes/([a-f0-9-]{36})\\S*"])("a table row that begins with an address stays whole, for the detector %s", (pattern) => {
    const html = renderWith(pattern, `| Note | State |\n|---|---|\n${ADDRESS}|Approved\n| ${SECOND} | Open |`);
    for (const cell of [ADDRESS, "Approved", SECOND, "Open"]) expect(html).toContain(cell);
    expect(html.match(/data-chat-table-row=/g)).toHaveLength(2);
  });

  it.each([`/archive${ADDRESS}/export`, `/archive${ADDRESS}`, `${ADDRESS}/export`, `${ADDRESS}?tab=2`, `#${ADDRESS}/export`])(
    "an address that only holds a widget's address stays as written: %s",
    (line) => {
      const html = render(`Before.\n\n${line}\n\nAfter.`);
      expect(html).toContain(`>${line}</p>`);
    },
  );

  it("an address in the hash form gives way to a widget whose detector asks for the hash", () => {
    const pattern = "^#/notes/([a-f0-9-]{36})$";
    expect(renderWith(pattern, `#${ADDRESS}`)).not.toContain(RES_ID);
    expect(renderWith(pattern, ADDRESS)).toContain(RES_ID);
  });

  it("an address that is the first line of a list item stays, so no marker stands alone", () => {
    for (const item of [`- ${ADDRESS}`, `1. ${ADDRESS}\n   More.`, `- > ${ADDRESS}`]) expect(render(item), item).toContain(RES_ID);
  });

  it("an address with other text on its line stays", () => {
    for (const line of [`See ${ADDRESS}`, `${ADDRESS} **now**`, `**now** ${ADDRESS}`, `# ${ADDRESS}`]) expect(render(line), line).toContain(RES_ID);
  });

  it("text without such a line is drawn the same with and without widgets", () => {
    const text = "# T\n\nOne  \ntwo\n\n>\n\n> q\n\n- a\n  - b\n\n1. x\n\n   y\n- [ ] t\n\nS\n---\n| a | b |\n|---|---|\n| 1 | 2 |\n\n$x_1$ and `c`\n\n[l](/a/b)";
    expect(render(text)).toBe(renderMarkdown(text, "github-light", () => []));
    expect(render(text)).toContain("<blockquote");
  });

  it.each(["/notes/unknown", "/campaigns/123", "src/lib/file.ts"])(
    "a line that holds only an address no extension declares stays as written: %s",
    (line) => {
      const html = render(`Before.\n\n${line}\n\nAfter.`);
      expect(html).toContain(`>${line}</p>`);
    },
  );

  it("a link to the hash form of any address in the app opens the address", () => {
    const html = render(`[the note](#/notes/${RES_ID})`);
    expect(html).toContain(`href="/notes/${RES_ID}"`);
    expect(html).toContain(">the note</a>");
  });

  it("a link to a place on the page keeps its hash", () => {
    expect(render("[below](#summary)")).toContain('href="#summary"');
  });

  it.each(["#//evil.example/x", "#/\\evil.example/x", "#/\t/evil.example/x"])(
    "the hash form never becomes a link to another host: %j",
    (href) => {
      expect(render(`[x](${href})`)).not.toMatch(/href="[/\\]/);
    },
  );

  it("text in code that looks like such a link stays as written", () => {
    const html = render('`<a href="#/notes/1">`');
    expect(html).toContain("#/notes/1");
  });
});
