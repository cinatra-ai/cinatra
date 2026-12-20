// @vitest-environment jsdom
//
// The backdrop of the sdk-ui dialog and of AppDialog (cinatra#1500).
//
// The sdk-ui dialog is the stock shadcn file (cinatra#5902): a modal dialog
// draws its overlay inside the content portal, with no prop to remember.
//
// AppDialog is the one dialog that is not modal: it runs `modal={false}` and
// draws its own scrim over the content area only (left-64 keeps the sidebar
// live). The library draws the stock overlay for a modal dialog only, so
// AppDialog has one backdrop, not two.
import * as React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { AppDialog } from "../app-dialog";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";

afterEach(cleanup);

const overlays = () => document.querySelectorAll('[data-slot="dialog-overlay"]');
const scrims = () => [...document.body.querySelectorAll("div")].filter((el) => el.className.split(/\s+/).includes("bg-black/50"));

describe("sdk-ui DialogContent: backdrop by default (cinatra#1500)", () => {
  it("draws one overlay for a modal dialog", () => {
    render(
      <Dialog open>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Rename</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
    expect(overlays()).toHaveLength(1);
  });
});

describe("AppDialog: not modal, one backdrop (cinatra#1500)", () => {
  it("draws its own scrim over the content area and no stock overlay", () => {
    render(
      <AppDialog open onOpenChange={() => {}} title="Rename">
        <p>Body</p>
      </AppDialog>,
    );
    expect(document.querySelector('[data-slot="dialog-content"]')).not.toBeNull();
    expect(overlays()).toHaveLength(0);
    const own = scrims();
    expect(own).toHaveLength(1);
    expect(own[0].className).toContain("md:left-64");
    expect(own[0].className).toContain("top-16");
  });

  it("draws no scrim when it is closed", () => {
    render(
      <AppDialog open={false} onOpenChange={() => {}} title="Rename">
        <p>Body</p>
      </AppDialog>,
    );
    expect(scrims()).toHaveLength(0);
    expect(overlays()).toHaveLength(0);
  });
});
