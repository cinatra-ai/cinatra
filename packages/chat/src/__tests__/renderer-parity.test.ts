// Zero-visual-regression guard for the #1219 (S3) renderer extraction.
//
// The content renderer is exposed as a reusable embed entry (`./renderer`) that
// the Cinatra-served conversation-view (S5's iframe target) mounts. `/chat`
// keeps importing the content-renderer modules directly by their deep paths
// (`./markdown-render`, `./mermaid-block`, `./syntax-highlight`, and the
// host-owned chart payload contract at
// `@cinatra-ai/agent-ui-protocol/renderable-views/chart` — the `chart` view
// COMPONENT itself migrated to @cinatra-ai/chart-artifact, cinatra#1626) —
// routing `/chat` through the barrel would add a module to
// its locked route-graph budget for no runtime benefit. Because the extraction
// is a PURE re-export boundary, the embed entry and `/chat` render identically
// by construction, and this must hold for EVERY input:
//
//   1. Reference identity — the symbol re-exported from `./renderer` is the SAME
//      function/component instance the deep module exports — the instance `/chat`
//      imports directly. The embed entry therefore runs byte-for-byte the code
//      `/chat` runs; the barrel adds no wrapper, no behavior.
//   2. Byte identity — rendering a rich fixture conversation through the public
//      entry yields output identical to the direct (`/chat`) path.
//
// If a future edit turns the barrel into anything other than a pure re-export
// (a wrapper, a transform, a divergent copy), this goes red — locking the
// "renders identically after extraction" acceptance criterion permanently.
import { describe, expect, it } from "vitest";

import * as barrel from "../renderer";
import { renderMarkdown as directRenderMarkdown, detectCharts as directDetectCharts, detectMermaidBlocks as directDetectMermaid } from "../markdown-render";
import { validateChart as directValidateChart } from "@cinatra-ai/agent-ui-protocol/renderable-views/chart";
import { MermaidBlock as directMermaidBlock } from "../mermaid-block";
import { getHighlightedSync as directGetHighlightedSync, highlightCodeAsync as directHighlightCodeAsync } from "../syntax-highlight";

describe("renderer extraction parity (#1219 S3 — zero regression)", () => {
  it("re-exports the SAME instance for every content-renderer symbol", () => {
    // Reference identity == the embed entry runs the identical code /chat imports directly.
    expect(barrel.renderMarkdown).toBe(directRenderMarkdown);
    expect(barrel.detectCharts).toBe(directDetectCharts);
    expect(barrel.detectMermaidBlocks).toBe(directDetectMermaid);
    expect(barrel.validateChart).toBe(directValidateChart);
    expect(barrel.MermaidBlock).toBe(directMermaidBlock);
    expect(barrel.getHighlightedSync).toBe(directGetHighlightedSync);
    expect(barrel.highlightCodeAsync).toBe(directHighlightCodeAsync);
  });

  it("renders a rich fixture conversation byte-identically through the public entry", () => {
    // Exercises the render-parity checklist content items: headings, paragraphs,
    // nested lists, GFM table, inline + fenced code (language), links (external /
    // internal app-route / unsafe-dropped), image (unsafe-dropped), blockquote,
    // strikethrough, hr, KaTeX inline + display, raw HTML (escaped), broken fence.
    const fixture = [
      "# Quarterly report",
      "",
      "A **paragraph** with _emphasis_, `inline code`, ~~strikethrough~~, and a",
      "[safe external link](https://example.com) plus an [app link](/campaigns/42)",
      "and an [unsafe one](javascript:alert(1)).",
      "",
      "## Nested list",
      "",
      "- Top item",
      "  - Nested item with `code`",
      "  - Another nested",
      "- Second top",
      "",
      "1. First",
      "2. Second",
      "",
      "| Region | Revenue |",
      "| --- | --- |",
      "| EMEA | 1200 |",
      "| APAC | 980 |",
      "",
      "> A blockquote with a [link](https://example.org).",
      "",
      "```ts",
      "const x: number = 1;",
      "console.log(x);",
      "```",
      "",
      "Inline math $E = mc^2$ and display math:",
      "",
      "$$\\int_0^1 x^2 \\, dx = \\tfrac{1}{3}$$",
      "",
      "![unsafe image](javascript:alert(2))",
      "",
      "<script>alert('raw html')</script>",
      "",
      "```", // broken fence mid-stream
    ].join("\n");

    const viaPublic = barrel.renderMarkdown(fixture, "github-light");
    const viaDirect = directRenderMarkdown(fixture, "github-light");

    expect(viaPublic).toBe(viaDirect);
    // And the same across the dark code theme (shiki theme threads through).
    expect(barrel.renderMarkdown(fixture, "github-dark")).toBe(
      directRenderMarkdown(fixture, "github-dark"),
    );

    // Embed detection (rendered beside the HTML) is identical through the entry.
    const chartSrc = '[chart:{"version":1,"type":"bar","title":"T","x":["a","b"],"series":[{"name":"s","data":[1,2]}]}]';
    expect(JSON.stringify(barrel.detectCharts(chartSrc))).toBe(JSON.stringify(directDetectCharts(chartSrc)));
    const mermaidSrc = "```mermaid\ngraph TD; A-->B;\n```";
    expect(JSON.stringify(barrel.detectMermaidBlocks(mermaidSrc))).toBe(JSON.stringify(directDetectMermaid(mermaidSrc)));
  });

  it("both entries draw a link to an app page as it is written (#5375)", () => {
    for (const draw of [barrel.renderMarkdown, directRenderMarkdown]) {
      const html = draw("[the **big** page](#/campaigns/42)", "github-light");
      expect(html).toContain('href="#/campaigns/42"');
      expect(html).toContain("<strong");
    }
  });
});
