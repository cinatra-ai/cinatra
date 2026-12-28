/**
 * UserConnectButton optional leading-icon slot (github-connector#43, item 7).
 *
 * A connector setup page needs the §II indigo-plug "Connect" glyph beside the
 * button label, but must NOT re-implement this button's connect-session
 * logic. The button therefore exposes a strictly-additive, purely-presentational
 * `leadingIcon?: ReactNode` slot: omitting it renders the button exactly as
 * before; passing it renders a decorative glyph before the label.
 *
 * This repo's sdk-ui component tests use source-text assertions because
 * @testing-library/react is not available (vitest env is "node" — no DOM
 * render). We assert the slot's contract at the source level: the prop is
 * declared, destructured, and rendered before the label, aria-hidden, and
 * suppressed while pending so it never sits beside the "Opening..." label.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

// Held in a variable and read inside each test, so that the file also loads
// where the module is not there, and each test then fails on the assertion
// that names it.
const MODULE = "../user-connect-button";

function moduleFile(): string {
  const file = fileURLToPath(new URL(`${MODULE}.tsx`, import.meta.url));
  expect(existsSync(file), "the connect button has its own file").toBe(true);
  return file;
}

const buttonSource = () => readFileSync(moduleFile(), "utf-8");

describe("UserConnectButton leading-icon slot (github-connector#43 item 7)", () => {
  it("still exports the connect surfaces (additive change)", async () => {
    moduleFile();
    const ButtonMod = await import(/* @vite-ignore */ MODULE);
    expect(typeof ButtonMod.UserConnectButton).toBe("function");
    expect(typeof ButtonMod.UserConnectCard).toBe("function");
  });

  it("declares an optional ReactNode leadingIcon prop", () => {
    expect(buttonSource()).toMatch(/leadingIcon\?: ReactNode;/);
  });

  it("destructures leadingIcon in the button component", () => {
    // Between the props destructure opening and the function body, leadingIcon
    // must be pulled off props (so it is not silently ignored).
    const source = buttonSource();
    const destructure = source.slice(
      source.indexOf("export function UserConnectButton({"),
      source.indexOf("}: UserConnectButtonProps)"),
    );
    expect(destructure).toMatch(/\bleadingIcon\b/);
  });

  it("renders the icon before the label, decorative, and only when not pending", () => {
    const BUTTON_SOURCE = buttonSource();
    expect(BUTTON_SOURCE).toMatch(
      /\{leadingIcon && !pending \? \([\s\S]*?aria-hidden="true"[\s\S]*?\{leadingIcon\}[\s\S]*?\) : null\}/,
    );
    // The label render must still follow the icon slot on the next line.
    expect(BUTTON_SOURCE).toMatch(
      /\{leadingIcon && !pending \?[\s\S]*?\) : null\}\s*\{pending \? "Opening\.\.\." : connected \? reconnectLabel : connectLabel\}/,
    );
  });

  it("keeps the slot optional — the default render path passes no icon", () => {
    // No default value is assigned to leadingIcon (undefined ⇒ slot omitted),
    // so existing call sites are unaffected.
    expect(buttonSource()).not.toMatch(/leadingIcon\s*=\s*[^,)]/);
  });
});
