import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { PAGE_GUTTER } from "@/components/layout/main";

/**
 * A page has ONE distance from the sidebar: `PAGE_GUTTER`, which `Main` puts on
 * it. Before, `Main` had 16px and the parts inside added their own, so a page
 * stood 36, 48 or 16px from the edge, and pages with a frame of their own 24px.
 */
const root = path.resolve(__dirname, "../../..");
const sources = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "src", "packages"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file.endsWith(".tsx") && !/__tests__|\.test\.|design-fixtures|\/ui\//.test(file));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

/** Pages that are not in the frame of the application, each with its reason. */
const OWN_MAIN: Record<string, string> = {
  "src/components/layout/main.tsx": "the part itself",
  "packages/sdk-ui/src/main.tsx": "the part itself, for extensions",
  "src/app/embed/assistant/page.tsx": "the chat window on another website: it fills its frame",
  "src/app/setup/layout.tsx": "the first setup: one centred column without a sidebar",
  "packages/chat/src/chat-page.tsx": "the start page of the chat: the message field is centred",
  "packages/extensions/src/screens/extension-settings-view.tsx": "one centred column of 576px",
};

describe("one distance between a page and the sidebar", () => {
  it("is the drawn one: 20px, and 32px from sm on", () => {
    expect(PAGE_GUTTER).toBe("px-5 sm:px-8");
  });

  it("is the same value for extensions", () => {
    expect(read("packages/sdk-ui/src/main.tsx")).toContain(`export const PAGE_GUTTER = "${PAGE_GUTTER}";`);
  });

  it("is written in no other place", () => {
    const written = sources.filter((file) => /(?<![\w-])sm:px-8(?![\w-])/.test(read(file).replace(/^\s*(\/\/|\*|\/\*).*$|\{\/\*[\s\S]*?\*\/\}/gm, "")));
    expect(written.sort()).toEqual(["packages/sdk-ui/src/main.tsx", "src/components/layout/main.tsx"]);
  });

  it("comes from Main: no page writes a <main> of its own", () => {
    const own = sources.filter((file) => /<main[\s>]/.test(read(file).replace(/^\s*(\/\/|\*|\/\*).*$/gm, "")));
    expect(own.sort()).toEqual(Object.keys(OWN_MAIN).sort());
  });

  it("is not added again by a part that stands inside Main", () => {
    for (const file of [
      "src/components/page-content.tsx",
      "src/components/page-header.tsx",
      "packages/sdk-ui/src/page-content.tsx",
      "packages/sdk-ui/src/page-header.tsx",
      "src/components/agents-tab-nav.tsx",
      "src/components/metric-api-nav.tsx",
      "src/components/marketplace-detail-header.tsx",
      "packages/agents/src/agent-page-layout.tsx",
    ]) {
      const frames = read(file).match(/["'`][^"'`]*\bmx-auto\b[^"'`]*["'`]/g) ?? [];
      expect(frames.length, file).toBeGreaterThan(0);
      for (const frame of frames) expect(frame, file).not.toMatch(/(?<![\w-])(?:[a-z0-9]+:)*(?:p|px|pl|pr)-/);
    }
  });
});
