// @vitest-environment jsdom
//
// The mode hook (cinatra#4727): `useMode()` reads the resolved mode the
// document root declares as `data-mode`, follows a live change, and reads a
// root that declares nothing as light.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { MODE_ATTRIBUTE, THEME_ATTRIBUTE, modeOfRoot, useMode } from "../use-mode";

function Probe() {
  const mode = useMode();
  return <output data-testid="mode">{mode}</output>;
}

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute(MODE_ATTRIBUTE);
});

describe("modeOfRoot", () => {
  it("names the two attributes the root carries", () => {
    expect(MODE_ATTRIBUTE).toBe("data-mode");
    expect(THEME_ATTRIBUTE).toBe("data-theme");
  });

  it("reads dark only for data-mode=dark; everything else is light", () => {
    const root = document.createElement("div");
    expect(modeOfRoot(root)).toBe("light");
    root.setAttribute(MODE_ATTRIBUTE, "dark");
    expect(modeOfRoot(root)).toBe("dark");
    root.setAttribute(MODE_ATTRIBUTE, "light");
    expect(modeOfRoot(root)).toBe("light");
    root.setAttribute(MODE_ATTRIBUTE, "cinatra");
    expect(modeOfRoot(root)).toBe("light");
    expect(modeOfRoot(null)).toBe("light");
  });
});

describe("useMode", () => {
  it("reads the root's declared mode on the first render", () => {
    document.documentElement.setAttribute(MODE_ATTRIBUTE, "dark");
    const { getByTestId } = render(<Probe />);
    expect(getByTestId("mode").textContent).toBe("dark");
  });

  it("reads light when the root declares no mode", () => {
    const { getByTestId } = render(<Probe />);
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("follows a live change of the root attribute", async () => {
    const { getByTestId } = render(<Probe />);
    expect(getByTestId("mode").textContent).toBe("light");
    await act(async () => {
      document.documentElement.setAttribute(MODE_ATTRIBUTE, "dark");
      await Promise.resolve();
    });
    expect(getByTestId("mode").textContent).toBe("dark");
    await act(async () => {
      document.documentElement.setAttribute(MODE_ATTRIBUTE, "light");
      await Promise.resolve();
    });
    expect(getByTestId("mode").textContent).toBe("light");
  });

  it("ignores a change of another root attribute", async () => {
    document.documentElement.setAttribute(MODE_ATTRIBUTE, "dark");
    const { getByTestId } = render(<Probe />);
    await act(async () => {
      document.documentElement.setAttribute(THEME_ATTRIBUTE, "retro");
      document.documentElement.classList.add("unrelated");
      await Promise.resolve();
    });
    expect(getByTestId("mode").textContent).toBe("dark");
    document.documentElement.removeAttribute(THEME_ATTRIBUTE);
    document.documentElement.classList.remove("unrelated");
  });
});
