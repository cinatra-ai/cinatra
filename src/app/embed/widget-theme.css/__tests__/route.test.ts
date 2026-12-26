import { beforeEach, describe, expect, it, vi } from "vitest";

import { emptyOperatorTheme } from "@/lib/theme/operator-theme";

const readOperatorTheme = vi.fn();
vi.mock("@/lib/theme/operator-theme-store", () => ({ readOperatorTheme: () => readOperatorTheme() }));

import { GET } from "../route";

describe("GET /embed/widget-theme.css", () => {
  beforeEach(() => readOperatorTheme.mockReset());

  it("serves the widget theme as a style sheet that a shared cache can keep", async () => {
    readOperatorTheme.mockReturnValue(null);
    const response = GET();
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
    const body = await GET().text();
    expect(body).toContain("pack=retro");
    expect(body).toContain("--cinatra-widget-surface:#f7f7f3");
  });

  it("takes no request: the body cannot differ by caller", () => {
    expect(GET.length).toBe(0);
  });
});
