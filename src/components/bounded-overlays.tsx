"use client"

import * as React from "react"

import { DropdownMenuContent } from "@/components/ui/dropdown-menu"
import { PopoverContent } from "@/components/ui/popover"
import { overlayCollisionPadding } from "@/lib/overlay-collision"

/**
 * Overlay panels of the application that stay out of the app header.
 *
 * The app header is a band above the page, and an overlay panel paints above
 * it. A panel that has too little room under its trigger must not grow across
 * the header (cinatra#3105). The bound is geometry of the application, not a
 * look, so it holds in each pack and lives here: the component files under
 * `components/ui` are the stock shadcn files and do not know the header.
 *
 * Each panel takes the collision padding of the application unless a call
 * site states its own.
 */
function BoundedPopoverContent({
  collisionPadding,
  ...props
}: React.ComponentProps<typeof PopoverContent>) {
  return (
    <PopoverContent
      collisionPadding={collisionPadding ?? overlayCollisionPadding()}
      {...props}
    />
  )
}

function BoundedDropdownMenuContent({
  collisionPadding,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      collisionPadding={collisionPadding ?? overlayCollisionPadding()}
      {...props}
    />
  )
}

export { BoundedDropdownMenuContent, BoundedPopoverContent }
