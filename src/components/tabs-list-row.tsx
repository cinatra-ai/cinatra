"use client"

import * as React from 'react'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'
import { TabsList } from "@/components/ui/tabs"

// The tab row of a page: the tab list and the etched rule that runs from the
// last tab to the page edge. It is a composition of the application, so it
// lives here and holds in each pack. The component file `ui/tabs` is the stock
// shadcn file (cinatra#5902).
//
// design-system.html §Tabs — when tabs sit directly under a PageHeader,
// the etched paired-line rule begins to the right of the last tab and
// stretches to the page edge. Use TabsListRow in place of TabsList for
// that row; pair with `<PageHeader divider={false}>` so the rule does
// not stack with the header rule above (spec §Dividers).
//
// cinatra#3216 — "IMMEDIATELY to the right of the last tab" (spec
// §Dividers), so the grid carries NO column gap. It used to carry
// `gap-7` (28px), which punched a visible hole between the last tab and
// the start of the rule, so the row read as two separate marks instead
// of one continuous line. Neither §Dividers nor §Tabs allows a gap.
//
// cinatra#3228 — `trailingRule={false}` omits the rule. Spec §Toolbar: "The
// toolbar sits directly below the page header and replaces the section rule
// for that view — never stack a toolbar and the etched paired rule." A view
// that mounts a Toolbar directly beneath this row hands the rule's place to
// the toolbar; every other view keeps the rule (the default).
function TabsListRow({
  className,
  children,
  trailingRule = true,
  ...props
}: React.ComponentProps<typeof TabsList> & {
  /** Draw the trailing etched rule (default). Pass false when a Toolbar is
   *  mounted directly beneath the row and takes the rule's place. */
  trailingRule?: boolean
}) {
  const scroller = React.useRef<HTMLDivElement>(null)
  const previous = React.useRef<Element | null>(null)

  React.useEffect(() => {
    const row = scroller.current
    if (!row) return
    const active = row.querySelector('[data-slot="tabs-trigger"][data-state="active"]')
    if (active === previous.current) return
    previous.current = active
    if (!active) return

    const bounds = row.getBoundingClientRect()
    const tab = active.getBoundingClientRect()
    if (tab.left < bounds.left || tab.right > bounds.right) {
      row.scrollLeft += tab.left - bounds.left + (tab.width - bounds.width) / 2
    }
  })

  return (
    <div ref={scroller} className="no-scrollbar -my-1 overflow-x-auto overflow-y-hidden py-1">
      <div className='grid grid-cols-[auto_1fr] items-end'>
        <TabsList className={cn('border-b-0', className)} {...props}>
          {children}
        </TabsList>
        {/* cinatra#3106 — the rule this row carries REPLACES the plain list's
            own `border-b`, which paints on the list's bottom edge, so it has to
            sit on that same edge: end-aligned in the grid with NO bottom offset.
            The former `mb-[11px]` lifted it eleven pixels clear of the row
            baseline, so it read as a second horizontal mark floating above the
            active tab's underline instead of continuing it. Position only — the
            etched paired-line paint is unchanged. */}
        {trailingRule ? <Separator data-major decorative className='divider-etched bg-transparent self-end' /> : null}
      </div>
    </div>
  )
}

export { TabsListRow }
