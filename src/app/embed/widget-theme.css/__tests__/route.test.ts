import { beforeEach, describe, expect, it, vi } from "vitest";

import { emptyOperatorTheme } from "@/lib/theme/operator-theme";

const readOperatorTheme = vi.fn();
vi.mock("@/lib/theme/operator-theme-store", () => ({ readOperatorTheme: () => readOperatorTheme() }));

import { GET } from "../route";

describe("GET /embed/widget-theme.css", () => {
  beforeEach(() => readOperatorTheme.mockReset());

  it("serves the widget theme as a style sheet that a shared cache can keep", async () => {
    readOperatorTheme.mockReturnValue(null);
    const response = GET(new Request("https://cinatra.example/embed/widget-theme.css"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    const body = await response.text();
    expect(body.startsWith("/* cinatra-widget-theme format=1 pack=neutral mode=light */\n:root{")).toBe(true);
  });

  it("follows the pack the instance stores", async () => {
    readOperatorTheme.mockReturnValue(emptyOperatorTheme("retro"));
    const body = await GET(new Request("https://cinatra.example/embed/widget-theme.css")).text();
    expect(body).toContain("pack=retro");
    expect(body).toContain("--cinatra-widget-surface:#f7f7f3");
  });

  it("serves format 2, with the dark values, only when the request asks for it", async () => {
    readOperatorTheme.mockReturnValue(null);
    const body = await GET(new Request("https://cinatra.example/embed/widget-theme.css?format=2")).text();
    expect(body.startsWith("/* cinatra-widget-theme format=2 pack=neutral mode=light,dark */\n:root{")).toBe(true);
    expect(body).toContain("@media (prefers-color-scheme: dark){:root{--cinatra-widget-surface:#171717;");
    expect(body).toContain(";--cinatra-widget-ring:#44657f;--cinatra-widget-ring-halo:#c7d1d9;--cinatra-widget-edge:#f3f3f3;--cinatra-widget-ring-halo-header:#c0cad2;--cinatra-widget-hover-header:#e7e7e7}\n@media");
    expect(body).toContain(";--cinatra-widget-ring:#8fb0cc;--cinatra-widget-ring-halo:#323c44;--cinatra-widget-edge:#222222;--cinatra-widget-ring-halo-header:#464f58;--cinatra-widget-hover-header:#2f2f2f}}\n");
  });

  it("serves the dark launcher edge of the outline Button in format 2 (the border over the page, not over the card)", async () => {
    readOperatorTheme.mockReturnValue(null);
    const f2 = await GET(new Request("https://cinatra.example/embed/widget-theme.css?format=2")).text();
    const [light, dark] = f2.split("@media (prefers-color-scheme: dark)");
    expect(light).toContain("--cinatra-widget-launcher-border:#e5e5e5;");
    expect(dark).toContain("--cinatra-widget-launcher-border:#232323;");
    expect(dark).toContain("--cinatra-widget-border:#2e2e2e;");
    expect(dark).not.toContain("--cinatra-widget-launcher-border:#2e2e2e");
    readOperatorTheme.mockReturnValue(emptyOperatorTheme("retro"));
    const retro = await GET(new Request("https://cinatra.example/embed/widget-theme.css?format=2")).text();
    expect(retro.split("@media (prefers-color-scheme: dark)")[1]).toContain("--cinatra-widget-launcher-border:#1b1f2f;");
  });

  it("keeps the ring role out of format 1", async () => {
    readOperatorTheme.mockReturnValue(null);
    const body = await GET(new Request("https://cinatra.example/embed/widget-theme.css")).text();
    expect(body).not.toContain("--cinatra-widget-ring");
  });

  it("serves format 1 for a format it does not know", async () => {
    readOperatorTheme.mockReturnValue(null);
    const body = await GET(new Request("https://cinatra.example/embed/widget-theme.css?format=abc")).text();
    expect(body.startsWith("/* cinatra-widget-theme format=1 pack=neutral mode=light */\n")).toBe(true);
  });

  it("reads only the format parameter: a cookie or a header does not change the body", async () => {
    readOperatorTheme.mockReturnValue(null);
    const plain = await GET(new Request("https://cinatra.example/embed/widget-theme.css?format=2")).text();
    const other = await GET(
      new Request("https://cinatra.example/embed/widget-theme.css?format=2", {
        headers: { Cookie: "a=b", "Accept-Language": "de", "Sec-CH-Prefers-Color-Scheme": "dark" },
      }),
    ).text();
    expect(other).toBe(plain);
  });
});
