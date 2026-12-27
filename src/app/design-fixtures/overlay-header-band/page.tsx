import type { Metadata } from "next";

import { BoundedSelectContent } from "@/components/bounded-overlays";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  Select,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

export const metadata: Metadata = {
  title: "Design Fixtures — Overlay header band — Cinatra",
  description:
    "Internal route mounting a long select low in the viewport, beneath the app shell's own sticky header, so the overlay-header-band conformance gate can assert an open panel never occupies the header's band.",
};

/**
 * /design-fixtures/overlay-header-band.
 *
 * Internal, unlinked route. The geometry harness for cinatra#3105: an open
 * overlay panel must never OCCUPY the app-shell header's band, even though it
 * paints above it.
 *
 * The header this is measured against is the REAL one — every route renders
 * inside `AppShell` (src/app/layout.tsx), so the sticky 4rem `z-[140]` band
 * carrying the breadcrumb and the top-bar control is already above this page.
 * A copy of it here would only be measured instead of the thing that was
 * reported, so the fixture supplies just the other half: a select whose option
 * list is far taller than the room beneath its trigger, with the trigger pushed
 * low in the viewport — the exact shape observed on a connector setup page,
 * where the list grew upward across the header and hid both.
 *
 * The paired tests/e2e/design/conformance/overlay-header-band.spec.ts asserts
 * on the production-equivalent boot that the open panel's top edge is at or
 * below the real header's bottom edge, in the light theme and the dark theme,
 * and that every option is still reachable inside the bounded panel.
 *
 * The same page mounts a dialog, an alert dialog and a side panel, so
 * tests/e2e/design/conformance/overlay-beside-sidebar.spec.ts can measure that
 * the dim ground of each starts below that header and beside the real sidebar
 * (cinatra#7866).
 *
 * Kept OFF the pixel-diffed /design-fixtures index (same convention as the
 * header-rule fixture) so the committed pixel baselines stay untouched;
 * coverage here is geometry assertion, not snapshot.
 */
const CALENDARS = Array.from({ length: 40 }, (_, i) => ({
  value: `calendar-${i + 1}`,
  label: `Calendar ${i + 1}`,
}));

export default function OverlayHeaderBandFixturePage() {
  return (
    <main className="px-8 pb-[120vh]">
      {/* Push the trigger low in the viewport, so a list this long has to
          resolve upward — the case that used to cross the header. */}
      <div className="flex h-[70vh] items-start gap-2 pt-4">
        <Dialog>
          <DialogTrigger data-testid="fixture-dialog-trigger">Dialog</DialogTrigger>
          <DialogContent>
            <DialogTitle>Dialog</DialogTitle>
            <DialogDescription>A dialog of the fixture.</DialogDescription>
          </DialogContent>
        </Dialog>
        <AlertDialog>
          <AlertDialogTrigger data-testid="fixture-alert-dialog-trigger">Alert dialog</AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogTitle>Alert dialog</AlertDialogTitle>
            <AlertDialogDescription>An alert dialog of the fixture.</AlertDialogDescription>
            <AlertDialogCancel>Close</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
        <Sheet>
          <SheetTrigger data-testid="fixture-sheet-trigger">Side panel</SheetTrigger>
          <SheetContent>
            <SheetTitle>Side panel</SheetTitle>
            <SheetDescription>A side panel of the fixture.</SheetDescription>
          </SheetContent>
        </Sheet>
      </div>
      <div data-testid="fixture-select-field" className="max-w-sm">
        <Select>
          <SelectTrigger data-testid="fixture-select-trigger" className="w-full">
            <SelectValue placeholder="Choose a calendar" />
          </SelectTrigger>
          <BoundedSelectContent data-testid="fixture-select-panel">
            {CALENDARS.map((calendar) => (
              <SelectItem key={calendar.value} value={calendar.value}>
                {calendar.label}
              </SelectItem>
            ))}
          </BoundedSelectContent>
        </Select>
      </div>
    </main>
  );
}
