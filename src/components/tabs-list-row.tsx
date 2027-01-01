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

  React.useEffect(() => {
    const row = scroller.current
    const list = row?.querySelector('[data-slot="tabs-list"]')
    if (!row || !list) return

    // The chosen tab the row placed last, and whether it stood inside the row
    // then. A person who moves the row away from it makes the second false, and
    // the row stays there until another tab is chosen or they move back to it.
    let placed: Element | null = null
    let inView = false
    // The widths the row and its list had when that was last looked at.
    let noted = ''

    const chosen = () => list.querySelector('[role="tab"][data-state="active"]')
    // One pixel of slack covers the rounding of fractional widths.
    const inside = (tab: Element, bounds: DOMRect) => {
      const box = tab.getBoundingClientRect()
      return box.left >= bounds.left - 1 && box.right <= bounds.right + 1
    }
    const widths = () => `${row.clientWidth} ${list.clientWidth}`
    const note = () => {
      const tab = chosen()
      inView = !!tab && inside(tab, row.getBoundingClientRect())
      noted = widths()
    }
    // A browser reports a scroll before the sizes of the same frame, so a scroll
    // can arrive after the row or its list changed width and before that is
    // reported. It is the row's own last move, not a person's: leave it to the
    // report of the size. A hidden row, which has no width, teaches nothing too.
    const moved = () => {
      if (widths() === noted) note()
    }
    const place = () => {
      const bounds = row.getBoundingClientRect()
      // A hidden row has no width and says nothing about what a person sees.
      if (!bounds.width) return
      const tab = chosen()
      if (tab && (tab !== placed || inView) && !inside(tab, bounds)) {
        const box = tab.getBoundingClientRect()
        row.scrollLeft += box.left - bounds.left + (box.width - bounds.width) / 2
      }
      placed = tab
      note()
    }

    place()
    row.addEventListener('scroll', moved, { passive: true })
    // Another tab is chosen, or a tab is added or taken away.
    const tabs = new MutationObserver(place)
    tabs.observe(list, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state'] })
    // A narrower window or side bar, a late font, a longer label, a hidden row that is shown.
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place)
    sizes?.observe(row)
    sizes?.observe(list)

    return () => {
      row.removeEventListener('scroll', moved)
      tabs.disconnect()
      sizes?.disconnect()
    }
  }, [])

  return (
    // The area that scrolls clips at its edges, and a focus ring stands outside
    // its tab. On the left the area reaches 4px outward. On the right it must
    // not, or a page with no side room gets wider than the window: an unseen
    // 4px after the list gives the last tab its room when the tabs overflow.
    <div ref={scroller} className="no-scrollbar -my-1 -ml-1 overflow-x-auto overflow-y-hidden py-1 pl-1">
      <div className='grid grid-cols-[auto_1fr] items-end'>
        <TabsList className={cn('border-b-0 relative after:absolute after:top-0 after:left-full after:h-px after:w-1', className)} {...props}>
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
