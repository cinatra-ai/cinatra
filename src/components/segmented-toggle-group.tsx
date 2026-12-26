"use client"

import * as React from "react"

import { ToggleGroup } from "@/components/ui/toggle-group"

/**
 * The segmented control of the application: a toggle group whose segments
 * touch, with the arrow keys of one axis.
 *
 * `ToggleGroup` is the stock shadcn file. Two things of the segmented control
 * are behaviour of the application, not a look, so they hold in each pack and
 * live here:
 *
 * - The segments touch: `spacing` is 0 unless a call site states a value.
 * - The arrow keys follow the layout (cinatra#2436). The stock file writes the
 *   orientation as an attribute and does not hand it to Radix, so Radix moves
 *   the focus on the arrow keys of both axes. This component stops the keys of
 *   the cross axis before an item reads them: Left and Right move the focus in
 *   a horizontal group, Up and Down in a vertical group.
 */
const CROSS_AXIS_KEYS = {
  horizontal: ["ArrowUp", "ArrowDown"],
  vertical: ["ArrowLeft", "ArrowRight"],
} as const

function SegmentedToggleGroup({
  spacing = 0,
  orientation = "horizontal",
  onKeyDownCapture,
  ...props
}: React.ComponentProps<typeof ToggleGroup>) {
  const crossAxisKeys: readonly string[] = CROSS_AXIS_KEYS[orientation]
  return (
    <ToggleGroup
      spacing={spacing}
      orientation={orientation}
      onKeyDownCapture={(event) => {
        onKeyDownCapture?.(event)
        if (crossAxisKeys.includes(event.key)) event.stopPropagation()
      }}
      {...props}
    />
  )
}

export { SegmentedToggleGroup }
