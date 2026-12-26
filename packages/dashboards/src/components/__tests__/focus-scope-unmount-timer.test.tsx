// @vitest-environment jsdom

import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

afterEach(cleanup);

function renderOpenDialog(onCloseAutoFocus: () => void) {
  render(
    <Dialog open>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle>Focus test</DialogTitle>
        <DialogDescription>Checks focus restoration on unmount.</DialogDescription>
      </DialogContent>
    </Dialog>,
  );
}

test("Dialog runs unmount autofocus before teardown with real timers", () => {
  const onUnmountAutoFocus = vi.fn();
  onTestFinished(() => {
    expect(onUnmountAutoFocus).toHaveBeenCalled();
  });

  renderOpenDialog(onUnmountAutoFocus);
  expect(onUnmountAutoFocus).not.toHaveBeenCalled();
});

test("Dialog runs unmount autofocus before teardown with fake timers", () => {
  vi.useFakeTimers();
  const onUnmountAutoFocus = vi.fn();
  onTestFinished(() => {
    vi.useRealTimers();
    expect(onUnmountAutoFocus).toHaveBeenCalled();
  });

  renderOpenDialog(onUnmountAutoFocus);
  expect(onUnmountAutoFocus).not.toHaveBeenCalled();
});
