"use client"

import * as React from "react"
import { CalendarIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { overlayCollisionPadding } from "@/lib/overlay-collision"
import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

// A composite of registry components (the list COMPOSITES of
// scripts/design/check-stock-components.mjs): the registry calendar in the
// registry popover, opened from the registry button. The registry holds no
// date picker; its documentation builds one in the same way.
//
// The value is a local calendar day as `YYYY-MM-DD`, never a `Date`: a form
// field and a stored value hold a day, not a moment in a timezone.

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const

function pad(n: number): string {
  return String(n).padStart(2, "0")
}

/** A local calendar day as `YYYY-MM-DD`. */
export function toDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The local `Date` of a `YYYY-MM-DD` day, or `null` when the text names no real day. */
export function fromDayKey(key: string | null | undefined): Date | null {
  if (typeof key !== "string") return null
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (m === null) return null
  const year = Number(m[1])
  const month = Number(m[2]) - 1
  const day = Number(m[3])
  const date = new Date(year, month, day)
  if (Number.isNaN(date.getTime())) return null
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day
  ) {
    return null
  }
  return date
}

/** The day, written the way a reader reads it. */
export function formatDayKey(key: string): string {
  const date = fromDayKey(key)
  if (date === null) return key
  return `${MONTH_NAMES[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`
}

export type DatePickerProps = {
  id?: string
  /** The selected day, `YYYY-MM-DD`. */
  value?: string | null
  onValueChange?: (day: string) => void
  placeholder?: string
  disabled?: boolean
  /** Today, injectable so a test can pin the day without pinning the clock. */
  today?: string
  className?: string
}

export function DatePicker({
  id,
  value,
  onValueChange,
  placeholder = "Pick a date",
  disabled,
  today,
  className,
}: DatePickerProps) {
  const [open, setOpen] = React.useState(false)
  const chosen = typeof value === "string" && value.length > 0 ? value : null
  const selected = fromDayKey(chosen) ?? undefined

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          id={id}
          variant="outline"
          disabled={disabled}
          data-slot="date-picker-trigger"
          className={cn(
            "w-full justify-between font-normal",
            chosen === null && "text-muted-foreground",
            className,
          )}
        >
          {chosen === null ? placeholder : formatDayKey(chosen)}
          <CalendarIcon aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        collisionPadding={overlayCollisionPadding()}
        align="start"
        className="w-auto p-0"
      >
        <Calendar
          mode="single"
          weekStartsOn={1}
          selected={selected}
          defaultMonth={selected}
          today={fromDayKey(today) ?? undefined}
          onSelect={(day) => {
            if (day === undefined) return
            onValueChange?.(toDayKey(day))
            setOpen(false)
          }}
        />
      </PopoverContent>
    </Popover>
  )
}
