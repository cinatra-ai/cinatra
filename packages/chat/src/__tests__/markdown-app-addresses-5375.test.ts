// cinatra#5375: the chat text renderer knows no route name of any extension.
// Which addresses a widget stands for is what the extensions' widget manifests
// declare (detectors); these cases use a made-up extension and made-up routes.
import { describe, expect, it } from "vitest";
import type { WidgetDefinition, WidgetManifest } from "@cinatra-ai/sdk-ui";
import { renderMarkdown } from "../renderer";
import { createChatWidgetRuntime } from "../widget-runtime";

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

  it("a line whose widget is not mounted from the whole message stays as written", () => {
    // An anchored detector: it finds the trimmed line alone, but nothing in the message, where the line is quoted.
    const anchored = createChatWidgetRuntime(widgets, [
      { ...manifest, detectors: [{ pattern: "^/notes/([a-f0-9-]{36})$", widgetId: "notes-connector.viewer", resourceIdGroups: 1 }] } as WidgetManifest,
    ]);
    const message = `Here it is.\n\n> /notes/${RES_ID}\n\nDone.`;
    expect(anchored.detectWidgets(`/notes/${RES_ID}`)).toHaveLength(1);
    expect(anchored.detectWidgets(message)).toHaveLength(0);
    expect(renderMarkdown(message, "github-light", anchored.detectWidgets)).toContain(RES_ID);
  });

  it.each([
    ["a fenced block", (a: string) => `\`\`\`\n${a}\n\`\`\``],
    ["a fenced block with tildes", (a: string) => `~~~text\n${a}\n~~~`],
    ["a quoted fenced block", (a: string) => `> \`\`\`\n> ${a}\n> \`\`\``],
    ["a fenced block that is never closed", (a: string) => `\`\`\`\n${a}`],
  ])("an address in %s stays as written", (_name, wrap) => {
    const html = render(`Before.\n\n${wrap(`/notes/${RES_ID}`)}`);
    expect(html).toContain(RES_ID);
  });

  it("an address after a fenced block still gives way to its widget", () => {
    const html = render(`\`\`\`\nls\n\`\`\`\n\n/notes/${RES_ID}\n\nDone.`);
    expect(html).not.toContain(RES_ID);
    expect(html).toContain("Done.");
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
