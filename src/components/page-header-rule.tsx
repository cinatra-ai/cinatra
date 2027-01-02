"use client";

import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

/**
 * The line under the title of a page: a part of the retro theme only. In the
 * default theme no line stands there (`hidden`); `retro.css` shows it.
 *
 * It has its own `"use client"` file so that PageHeader stays a server
 * component: `<Separator>` is `"use client"`, and inlining it would drag every
 * PageHeader call site (~70 imports across `src/app/`) onto a client boundary.
 *
 * `mt-6` (24px) separates the line from the description above it. The `mb-6`
 * of PageHeader then holds the distance to the content, in both themes.
 */
export function PageHeaderRule({ className }: { className?: string }) {
  return (
    <div data-slot="page-header-rule" className="hidden">
      <Separator data-major decorative className={cn("divider-etched bg-transparent mt-6", className)} />
    </div>
  );
}
