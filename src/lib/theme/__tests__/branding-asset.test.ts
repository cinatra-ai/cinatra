/**
 * The pure rules of uploaded branding assets (cinatra#6666): the type comes
 * from the magic bytes, each field admits its own types under its own cap, an
 * unsafe SVG is refused, and the read road admits only the allowlisted
 * `<theme>/<file>` shape.
 *
 *   pnpm exec vitest run src/lib/theme/__tests__/branding-asset.test.ts
 */
import { describe, expect, it } from "vitest";

import {
  FAVICON_MAX_BYTES,
  LOGO_MAX_BYTES,
  brandingAssetAccept,
  brandingAssetInstancePath,
  checkBrandingAsset,
  parseThemeAssetPath,
  sniffBrandingAssetType,
  svgRefusal,
  themeAssetHeaders,
} from "../branding-asset";
import { THEME_PACKS } from "../operator-theme";
import { validateOperatorTheme } from "../validate-overrides";

const THEME = THEME_PACKS[0];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const ICO = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0]);
const utf8 = (text: string) => new TextEncoder().encode(text);
const SAFE_SVG = `<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">
  <defs><linearGradient id="g"><stop offset="0" stop-color="#000"/></linearGradient></defs>
  <rect width="10" height="10" fill="url(#g)" style="fill: url(#g)"/>
  <use href="#g"/><use xlink:href="#g"/>
</svg>`;

describe("sniffBrandingAssetType - the type comes from the bytes", () => {
  it("names PNG, WebP, ICO and SVG by their first bytes", () => {
    expect(sniffBrandingAssetType(PNG)).toBe("png");
    expect(sniffBrandingAssetType(WEBP)).toBe("webp");
    expect(sniffBrandingAssetType(ICO)).toBe("ico");
    expect(sniffBrandingAssetType(utf8(SAFE_SVG))).toBe("svg");
    expect(sniffBrandingAssetType(utf8(`\uFEFF  <svg xmlns="http://www.w3.org/2000/svg"/>`))).toBe("svg");
  });

  it("names nothing for other bytes, whatever the file is called", () => {
    expect(sniffBrandingAssetType(utf8("GIF89a"))).toBeNull();
    expect(sniffBrandingAssetType(utf8("<html><svg></svg></html>"))).toBeNull();
    expect(sniffBrandingAssetType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBeNull();
    expect(sniffBrandingAssetType(new Uint8Array([0, 0, 1, 0, 0, 0]))).toBeNull();
    expect(sniffBrandingAssetType(new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x20, 0xff, 0xfe]))).toBeNull();
  });
});

describe("svgRefusal - a refusal list, never a rewrite", () => {
  it("passes a plain SVG with links inside the file", () => {
    expect(svgRefusal(SAFE_SVG)).toBeNull();
  });

  it.each([
    ["script", `<svg><script>alert(1)</script></svg>`],
    ["prefixed script", `<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>1</s:script></svg>`],
    ["foreignObject", `<svg><foreignObject><div/></foreignObject></svg>`],
    ["onload", `<svg onload="alert(1)"></svg>`],
    ["slash onload", `<svg/onload=alert(1)></svg>`],
    ["onclick on a child", `<svg><rect onclick='x()'/></svg>`],
    ["external href", `<svg><image href="https://evil.example/x.png"/></svg>`],
    ["external xlink:href", `<svg><a xlink:href="javascript:alert(1)"><rect/></a></svg>`],
    ["unquoted href", `<svg><use href=#a /></svg>`],
    ["javascript address", `<svg><a href="#x" data-x="javascript:1"/></svg>`],
    ["doctype", `<!DOCTYPE svg [<!ENTITY x "y">]><svg>&x;</svg>`],
    ["entity", `<svg><!ENTITY x "y"></svg>`],
    ["external url()", `<svg><rect style="fill:url(https://evil.example/a)"/></svg>`],
    ["@import", `<svg><style>@import "https://evil.example/a.css";</style></svg>`],
    ["set", `<svg><set attributeName="href" to="javascript:1"/></svg>`],
    ["animated href", `<svg><animate attributeName="xlink:href" values="x"/></svg>`],
    ["iframe", `<svg><iframe src="x"/></svg>`],
  ])("refuses %s", (_label, text) => {
    expect(svgRefusal(text)).toEqual(expect.any(String));
  });
});

describe("checkBrandingAsset - per field: types, cap, SVG list", () => {
  it("takes PNG, WebP and SVG for a logo, refuses ICO", () => {
    expect(checkBrandingAsset("markUrl", PNG)).toEqual({ ok: true, type: "png" });
    expect(checkBrandingAsset("wordmarkUrl", WEBP)).toEqual({ ok: true, type: "webp" });
    expect(checkBrandingAsset("darkMarkUrl", utf8(SAFE_SVG))).toEqual({ ok: true, type: "svg" });
    const ico = checkBrandingAsset("darkWordmarkUrl", ICO);
    expect(ico.ok).toBe(false);
    expect(ico.ok ? "" : ico.message).toContain("PNG, WebP or SVG");
  });

  it("takes ICO, PNG and SVG for the favicon, refuses WebP", () => {
    expect(checkBrandingAsset("faviconUrl", ICO)).toEqual({ ok: true, type: "ico" });
    expect(checkBrandingAsset("faviconUrl", PNG)).toEqual({ ok: true, type: "png" });
    expect(checkBrandingAsset("faviconUrl", utf8(SAFE_SVG))).toEqual({ ok: true, type: "svg" });
    expect(checkBrandingAsset("faviconUrl", WEBP).ok).toBe(false);
  });

  it("refuses an empty file and a file over the field's cap", () => {
    expect(checkBrandingAsset("markUrl", new Uint8Array()).ok).toBe(false);
    const bigLogo = new Uint8Array(LOGO_MAX_BYTES + 1);
    bigLogo.set(PNG);
    expect(checkBrandingAsset("markUrl", bigLogo)).toEqual({ ok: false, message: "The file is larger than 512 KB." });
    const bigFavicon = new Uint8Array(FAVICON_MAX_BYTES + 1);
    bigFavicon.set(ICO);
    expect(checkBrandingAsset("faviconUrl", bigFavicon)).toEqual({ ok: false, message: "The file is larger than 128 KB." });
  });

  it("refuses an unsafe SVG with the reason", () => {
    const result = checkBrandingAsset("markUrl", utf8(`<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>`));
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.message).toMatch(/event-handler/);
  });
});

describe("parseThemeAssetPath - the read road's allowlist", () => {
  it("admits a shipped theme and a fixed branding name with a type its field takes", () => {
    expect(parseThemeAssetPath(THEME, "mark.svg")).toEqual({ theme: THEME, fileName: "mark.svg", type: "svg" });
    expect(parseThemeAssetPath(THEME, "favicon.ico")).toEqual({ theme: THEME, fileName: "favicon.ico", type: "ico" });
    expect(parseThemeAssetPath(THEME, "dark-wordmark.webp")?.type).toBe("webp");
  });

  it.each([
    [THEME, "../mark.svg"],
    [THEME, "..%2Fmark.svg"],
    [THEME, "mark.svg/"],
    [THEME, "Mark.svg"],
    [THEME, "logo.svg"],
    [THEME, "mark.ico"],
    [THEME, "favicon.webp"],
    [THEME, ".upload-1"],
    ["..", "mark.svg"],
    ["unknown-theme", "mark.svg"],
    ["", "mark.svg"],
    [THEME.toUpperCase(), "mark.svg"],
    [undefined, "mark.svg"],
    [THEME, undefined],
  ])("refuses %s / %s", (theme, file) => {
    expect(parseThemeAssetPath(theme, file)).toBeNull();
  });
});

describe("the instance path and the headers", () => {
  it("builds a path the branding validator keeps as it is", () => {
    const url = brandingAssetInstancePath(THEME, "mark.svg", "abc123");
    expect(url).toBe(`/api/theme-assets/${THEME}/mark.svg?v=abc123`);
    const result = validateOperatorTheme({ pack: THEME, overrides: {}, branding: { markUrl: url } });
    expect(result.ok).toBe(true);
    expect(result.ok ? result.value.branding.markUrl : null).toBe(url);
  });

  it("serves nosniff and a sandboxing CSP with the content type", () => {
    const headers = themeAssetHeaders("svg", 42);
    expect(headers["Content-Type"]).toBe("image/svg+xml");
    expect(headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(headers["Content-Security-Policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    expect(headers["Content-Length"]).toBe("42");
    expect(themeAssetHeaders("ico", 1)["Content-Type"]).toBe("image/x-icon");
  });

  it("gives each picker its own accept list", () => {
    expect(brandingAssetAccept("faviconUrl")).toBe(".ico,image/x-icon,.png,image/png,.svg,image/svg+xml");
    expect(brandingAssetAccept("markUrl")).toBe(".png,image/png,.webp,image/webp,.svg,image/svg+xml");
  });
});
