"use client";

import { Separator } from "@/components/ui/separator";

/**
 * Etched paired-line section divider rendered beneath `<PageHeader>` when
 * `divider` is true. Extracted into its own `"use client"` file so PageHeader
 * itself stays a server component — `<Separator>` is `"use client"` and
 * inlining it would drag every PageHeader call site (~70 imports across
 * `src/app/`) onto a client boundary unnecessarily.
 *
 * The rule sits 14px below the header description in the default pack (the
 * components drawing gives it a 14px top margin). The retro pack keeps its
 * 24px: the retro pack rule (retro.css) sets --page-header-rule-gap. The
 * parent PageHeader's existing `mb-6` then keeps the visual rhythm to the
 * content area below.
 */
export function PageHeaderRule() {
  return <Separator data-major decorative className="divider-etched bg-transparent mt-[var(--page-header-rule-gap,calc(var(--spacing)*3.5))]" />;
}
