"use client"

import * as React from "react"

import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination"
import { Table } from "@/components/ui/table"
import { cn } from "@/lib/utils"

const DEFAULT_TABLE_PAGE_SIZE = 25

type PaginatedTableProps = React.ComponentProps<typeof Table> & {
  pageSize?: number
  pagination?: boolean
}

function getTableBodyRows(frame: HTMLDivElement | null): HTMLTableRowElement[] {
  const table = frame?.querySelector("table")

  if (!table) {
    return []
  }

  return Array.from(table.tBodies).flatMap((body) => Array.from(body.rows))
}

function PaginatedTable({
  className,
  children,
  id,
  pageSize = DEFAULT_TABLE_PAGE_SIZE,
  pagination = true,
  ...props
}: PaginatedTableProps) {
  const generatedTableId = React.useId()
  const tableId = id ?? generatedTableId
  const frameRef = React.useRef<HTMLDivElement>(null)
  const [rowCount, setRowCount] = React.useState(0)
  const [pageIndex, setPageIndex] = React.useState(0)
  const [rowDrawsLine, setRowDrawsLine] = React.useState(false)
  const safePageSize = Number.isFinite(pageSize) && pageSize > 0
    ? pageSize
    : DEFAULT_TABLE_PAGE_SIZE
  const shouldPaginate = pagination && rowCount > safePageSize
  const pageCount = shouldPaginate ? Math.ceil(rowCount / safePageSize) : 1
  const safePageIndex = shouldPaginate
    ? Math.min(pageIndex, Math.max(0, pageCount - 1))
    : 0
  const firstRow = shouldPaginate ? safePageIndex * safePageSize + 1 : 1
  const lastRow = shouldPaginate
    ? Math.min(rowCount, (safePageIndex + 1) * safePageSize)
    : rowCount
  const isFirstPage = safePageIndex === 0
  const isLastPage = safePageIndex >= pageCount - 1

  const refreshRowCount = React.useCallback(() => {
    setRowCount(getTableBodyRows(frameRef.current).length)
  }, [])

  React.useEffect(() => {
    refreshRowCount()

    const frame = frameRef.current
    if (!frame || typeof MutationObserver === "undefined") {
      return
    }

    const observer = new MutationObserver(refreshRowCount)
    observer.observe(frame, { childList: true, subtree: true })

    return () => observer.disconnect()
  }, [children, refreshRowCount])

  React.useEffect(() => {
    setPageIndex((current) => Math.min(current, Math.max(0, pageCount - 1)))
  }, [pageCount])

  React.useEffect(() => {
    const frame = frameRef.current
    const rows = getTableBodyRows(frame)
    const firstVisibleRow = safePageIndex * safePageSize
    const lastVisibleRow = firstVisibleRow + safePageSize

    rows.forEach((row, index) => {
      row.hidden = shouldPaginate && (index < firstVisibleRow || index >= lastVisibleRow)
    })

    // A row draws a line under itself unless it ends its body. Where the last
    // row shown draws one, the line with the pages draws none of its own.
    const lastShownRow = rows[Math.min(rows.length, lastVisibleRow) - 1]
    setRowDrawsLine(
      shouldPaginate
        && !frame?.querySelector("tfoot")
        && Boolean(lastShownRow?.nextElementSibling),
    )

    return () => {
      getTableBodyRows(frame).forEach((row) => {
        row.hidden = false
      })
    }
  }, [children, rowCount, safePageIndex, safePageSize, shouldPaginate])

  const handlePrevious = React.useCallback((event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()

    if (!isFirstPage) {
      setPageIndex((current) => Math.max(0, current - 1))
    }
  }, [isFirstPage])

  const handleNext = React.useCallback((event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()

    if (!isLastPage) {
      setPageIndex((current) => Math.min(pageCount - 1, current + 1))
    }
  }, [isLastPage, pageCount])

  return (
    <div
      ref={frameRef}
      data-slot="table-frame"
      className="w-full overflow-hidden rounded-md border bg-background"
    >
      <Table
        id={tableId}
        className={className}
        {...props}
      >
        {children}
      </Table>
      {shouldPaginate ? (
        <div
          data-slot="table-pagination"
          className={cn(
            "flex items-center justify-center gap-3 px-3 py-2 text-xs whitespace-nowrap text-muted-foreground sm:justify-end",
            !rowDrawsLine && "border-t",
          )}
        >
          <span aria-live="polite" aria-atomic="true">
            {`${firstRow}–${lastRow} of ${rowCount}`}
          </span>
          <Pagination className="mx-0 w-auto justify-end">
            <PaginationContent>
              <PaginationItem>
                <PaginationPrevious
                  href={`#${tableId}`}
                  aria-disabled={isFirstPage}
                  tabIndex={isFirstPage ? -1 : undefined}
                  className={cn(isFirstPage && "pointer-events-none opacity-50")}
                  onClick={handlePrevious}
                />
              </PaginationItem>
              <PaginationItem>
                <PaginationNext
                  href={`#${tableId}`}
                  aria-disabled={isLastPage}
                  tabIndex={isLastPage ? -1 : undefined}
                  className={cn(isLastPage && "pointer-events-none opacity-50")}
                  onClick={handleNext}
                />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        </div>
      ) : null}
    </div>
  )
}

export { PaginatedTable }
