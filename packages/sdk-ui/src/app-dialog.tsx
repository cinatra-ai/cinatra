"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "./ui/dialog";
import { cn } from "./lib/utils";

interface AppDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
  title?: string;
  description?: string;
  /** Tailwind max-width class. Defaults to "max-w-lg". */
  maxWidth?: string;
  className?: string;
  /**
   * When false, clicking outside and pressing Escape do nothing.
   * Set to false for modals showing a stop/loading indicator (running process).
   * Defaults to true.
   */
  dismissible?: boolean;
  /** Show the X close button in the top-right corner. Defaults to true. */
  showCloseButton?: boolean;
}

export function AppDialog({
  open,
  onOpenChange,
  children,
  title,
  description,
  maxWidth = "max-w-lg",
  className,
  dismissible = true,
  showCloseButton = true,
}: AppDialogProps) {
  // Manual portal overlay with the slot of the stock overlay: the host stylesheet starts it
  // below the header and beside the sidebar, as it does for each dialog.
  // modal={false} keeps nav and sidebar interactive. Dismissible via onInteractOutside / onEscapeKeyDown.
  const [mounted, setMounted] = React.useState(false);
  React.useEffect(() => { setMounted(true); }, []);

  return (
    <>
      {mounted && open && createPortal(<div data-slot="dialog-overlay" data-state="open" className="fixed inset-0 z-[145] bg-black/50" />, document.body)}
      <Dialog open={open} onOpenChange={onOpenChange} modal={false}>
        <DialogContent
          // This dialog is not modal, so the stock overlay does not render:
          // the library draws the overlay of a modal dialog only. The scrim
          // above covers the content area.
          showCloseButton={showCloseButton}
          // The width from 640 px up is geometry of the application: the
          // stock dialog is narrower there, and each dialog of the application
          // keeps the width it had before the stock file (cinatra#5902).
          className={cn(maxWidth, "sm:max-w-lg", className)}
          onInteractOutside={(e) => {
            if (!dismissible) e.preventDefault();
          }}
          onEscapeKeyDown={(e) => {
            if (!dismissible) e.preventDefault();
          }}
        >
          {(title || description) && (
            <DialogHeader>
              {title && <DialogTitle>{title}</DialogTitle>}
              {description && <DialogDescription>{description}</DialogDescription>}
            </DialogHeader>
          )}
          {!title && <DialogTitle className="sr-only">Dialog</DialogTitle>}
          {children}
        </DialogContent>
      </Dialog>
    </>
  );
}
