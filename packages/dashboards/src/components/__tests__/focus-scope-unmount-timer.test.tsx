// @vitest-environment jsdom

import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { FocusScope } from "@radix-ui/react-focus-scope";

afterEach(cleanup);

test("FocusScope runs unmount autofocus before teardown with real timers", () => {
  const onUnmountAutoFocus = vi.fn();
  onTestFinished(() => {
    expect(onUnmountAutoFocus).toHaveBeenCalled();
  });

  render(<FocusScope onUnmountAutoFocus={onUnmountAutoFocus} />);
});

test("FocusScope runs unmount autofocus before teardown with fake timers", () => {
  vi.useFakeTimers();
  const onUnmountAutoFocus = vi.fn();
  onTestFinished(() => {
    vi.useRealTimers();
    expect(onUnmountAutoFocus).toHaveBeenCalled();
  });

  render(<FocusScope onUnmountAutoFocus={onUnmountAutoFocus} />);
});
