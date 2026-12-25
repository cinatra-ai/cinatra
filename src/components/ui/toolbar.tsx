"use client";

import * as React from "react";
import { Search } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

/**
 * Toolbar: the row of controls directly under a page header.
 *
 * A composite of stock parts (cinatra#5902). The registry has no toolbar, so
 * this file combines the stock button, separator, input group and badge:
 *
 *   <Toolbar>
 *     <ToolbarGroup>
 *       <ToolbarButton active>All</ToolbarButton>
 *     </ToolbarGroup>
 *     <ToolbarSeparator />
 *     <ToolbarSearchGroup>
 *       <ToolbarSearchInput aria-label="Search" placeholder="Search" />
 *     </ToolbarSearchGroup>
 *   </Toolbar>
 *   <ToolbarChild level={2} aria-label="Filters">…</ToolbarChild>
 *
 * Each part keeps its own slot name (`toolbar`, `toolbar-button`, …), so a
 * theme can draw the toolbar in its own shapes (the retro pack does).
 *
 * A child toolbar holds the controls of the selected item of the level above.
 * It is a sibling below its parent, not a menu. The type permits the levels 2
 * and 3 only. Give each child toolbar an `aria-label`.
 */
type ToolbarLevel = 1 | 2 | 3;

// The parts read the level, so a child toolbar draws smaller controls.
const ToolbarLevelContext = React.createContext<ToolbarLevel>(1);

function Toolbar({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <ToolbarLevelContext.Provider value={1}>
      <div
        data-slot="toolbar"
        role="toolbar"
        className={cn(
          // A full toolbar scrolls sideways on a narrow screen. The bar is the
          // toolbar of the components drawing: the 2xl radius, the toolbar
          // ground with no border (--toolbar is --surface-muted in the
          // neutral pack, the ground of bg-muted), 48px high with the 32px
          // controls (min-h-12, p-2).
          "flex min-h-12 w-full items-center overflow-x-auto rounded-2xl bg-muted p-2",
          className
        )}
        {...props}
      />
    </ToolbarLevelContext.Provider>
  );
}

type ToolbarChildProps = React.ComponentProps<"div"> & {
  /** The depth below the first toolbar: 2 or 3, not more. */
  level: 2 | 3;
};

function ToolbarChild({ className, level, ...props }: ToolbarChildProps) {
  return (
    <ToolbarLevelContext.Provider value={level}>
      <div
        data-slot="toolbar-child"
        data-level={level}
        role="toolbar"
        className={cn(
          "mt-1.5 flex min-h-9 items-center overflow-x-auto rounded-2xl border bg-background p-1",
          level === 2 ? "ml-5" : "ml-10",
          className
        )}
        {...props}
      />
    </ToolbarLevelContext.Provider>
  );
}

function ToolbarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="toolbar-group"
      className={cn("flex shrink-0 items-center gap-1", className)}
      {...props}
    />
  );
}

function ToolbarSeparator({ className }: { className?: string }) {
  return (
    <Separator
      data-slot="toolbar-separator"
      orientation="vertical"
      // The components drawing draws the separator in the foreground at 22%.
      className={cn("mx-2 bg-foreground/22 data-vertical:h-6 data-vertical:self-center", className)}
    />
  );
}

type ToolbarButtonProps = React.ComponentProps<"button"> & {
  /** The selected state: the stock secondary button. */
  active?: boolean;
  /** Draw the one child (a link, for example) as the button. */
  asChild?: boolean;
};

function ToolbarButton({ active, asChild, ...props }: ToolbarButtonProps) {
  const level = React.useContext(ToolbarLevelContext);
  return (
    <Button
      data-slot="toolbar-button"
      variant={active ? "secondary" : "ghost"}
      size={level === 1 ? "default" : "sm"}
      asChild={asChild}
      data-active={active ? "true" : undefined}
      aria-pressed={asChild ? undefined : active}
      {...props}
    />
  );
}

function ToolbarSearchGroup({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="toolbar-search-group"
      // The search field keeps a usable width; the toolbar scrolls in its place.
      className={cn("flex min-w-56 shrink-0 flex-1 items-center", className)}
      {...props}
    />
  );
}

// The name of the search field. The field shows an icon and no text label, and
// a placeholder is not a name. The type asks each caller for `aria-label` or
// `aria-labelledby`, so a call with neither does not compile (cinatra#4452).
// The type holds only that one of the two is there as a string in a typed call.
type ToolbarSearchInputName =
  | { "aria-label": string; "aria-labelledby"?: string }
  | { "aria-labelledby": string; "aria-label"?: string };

type ToolbarSearchInputProps = Omit<
  React.ComponentProps<"input">,
  "aria-label" | "aria-labelledby"
> &
  ToolbarSearchInputName;

function ToolbarSearchInput(props: ToolbarSearchInputProps) {
  const level = React.useContext(ToolbarLevelContext);
  return (
    // The wrapper draws no box. It names the search field of a toolbar, so a
    // theme can draw it apart from the other input groups.
    <div data-slot="toolbar-search" className="contents">
      {/* The components drawing: a 15px magnifier 10px inside the field,
          the text 8px after it. */}
      <InputGroup
        className={cn(
          "has-[>[data-align=inline-start]]:[&>input]:pl-2",
          level === 1 ? undefined : "h-7"
        )}
      >
        <InputGroupAddon className="pl-2.5">
          <Search aria-hidden className="size-[15px]" />
        </InputGroupAddon>
        <InputGroupInput type="search" {...props} />
      </InputGroup>
    </div>
  );
}

// The number after the label of a toolbar button.
function ToolbarCount({
  active,
  ...props
}: React.ComponentProps<"span"> & { active?: boolean }) {
  return (
    <Badge
      data-slot="toolbar-count"
      variant={active ? "default" : "secondary"}
      {...props}
    />
  );
}

export {
  Toolbar,
  ToolbarChild,
  ToolbarGroup,
  ToolbarSeparator,
  ToolbarButton,
  ToolbarSearchGroup,
  ToolbarSearchInput,
  ToolbarCount,
};
