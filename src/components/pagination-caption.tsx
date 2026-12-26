import * as React from "react"

import { cn } from "@/lib/utils"

// The caption of a pagination ("Page 2 of 12"). It is a part of the
// application, not of the stock pagination component (cinatra#5902).
function PaginationCaption({
  className,
  ...props
}: React.ComponentProps<"p">) {
  return (
    <p
      data-slot="pagination-caption"
      className={cn(
        "font-mono text-micro leading-normal text-muted-foreground",
        className,
      )}
      {...props}
    />
  )
}

export { PaginationCaption }
