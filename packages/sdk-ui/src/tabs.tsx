"use client"

// The portable tabs of the connector setup pages.
//
// A connector extension with its own React cannot import the host file
// `@/components/ui/tabs`, so it takes the tabs from this subpath:
// `import { Tabs } from "@cinatra-ai/sdk-ui/tabs"`. The four tab components
// are the stock shadcn components of `./ui/tabs` (cinatra#5902); a theme
// reaches them through the stock classes and the slot names.
//
// `TabsListRow` is a composition of the application: the tab list and the
// etched rule that runs from the last tab to the page edge (design spec
// §Tabs and §Dividers). The rule starts immediately right of the last tab,
// so the grid has no column gap (cinatra#3216). `trailingRule={false}` omits
// the rule for a view that mounts a toolbar under the row (cinatra#3228).
// The host has the same composition in `src/components/tabs-list-row.tsx`.

import * as React from "react"

import { cn } from "./lib/utils"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs"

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
  return (
    <div className="grid grid-cols-[auto_1fr] items-end">
      <TabsList className={cn("border-b-0", className)} {...props}>
        {children}
      </TabsList>
      {trailingRule ? (
        <div
          role="none"
          aria-hidden
          data-slot="separator"
          data-major
          className="divider-etched self-end bg-transparent"
        />
      ) : null}
    </div>
  )
}

export { Tabs, TabsList, TabsListRow, TabsTrigger, TabsContent }
