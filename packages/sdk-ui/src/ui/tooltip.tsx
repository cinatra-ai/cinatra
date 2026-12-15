"use client"

import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "../lib/utils"

// Tooltip: "ink ground · cream text · 200ms delay".
// Default delay is 200ms.
function TooltipProvider({
  delayDuration = 200,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  )
}

function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return <TooltipPrimitive.Root data-slot="tooltip" {...props} />
}

function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />
}

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        // cinatra#2546 — z-[210] is the TOP of the app's stacking band, above
        // every surface that can host a tooltip trigger: the sticky app-shell
        // header (z-[140]), dialog overlay/content (z-[145]/z-[150]),
        // popover/dropdown/select content (z-[160]) and the app-shell's own
        // z-[200] menus. At the old z-50 the tooltip lost to ALL of them —
        // most visibly the header, whose opaque 64px blurred band painted over
        // the top edge of every collapsed-sidebar tooltip pinned to the top of
        // the rail (Approvals, Configuration), since `sideOffset=0` leaves no
        // clearance. A tooltip is a transient hover overlay: it belongs on top
        // of the surface it is anchored to, never behind it.
        // The shadow is set per palette, and the corner and padding follow the
        // drawn example (specs/app-components.html, Tooltip / Popover: 6px
        // corner, 6px 10px padding, the navy shadow in the light palette and
        // the black one in the dark), the same recipe as the host's tooltip
        // (src/components/ui/tooltip.tsx) (cinatra#3189).
        className={cn(
          "z-[210] inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-[6px] bg-foreground px-2.5 py-1.5 text-xs text-background shadow-[0_4px_8px_-2px_rgba(21,33,58,0.3)] dark:shadow-[0_4px_8px_rgba(0,0,0,0.5)] has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-[open]:animate-in data-[open]:fade-in-0 data-[open]:zoom-in-95 data-[closed]:animate-out data-[closed]:fade-out-0 data-[closed]:zoom-out-95",
          className
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
