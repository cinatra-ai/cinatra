import { cn } from '@/lib/utils'

/**
 * The distance of a page from the sidebar and from the right edge: 20px, and
 * 32px from `sm` on, the same as the top bar. `Main` is the only part that puts
 * it on a page. PageHeader, PageContent and the strips between them add none,
 * so everything on a page starts at one line. The guard is
 * `src/components/__tests__/one-page-distance.test.ts`.
 */
export const PAGE_GUTTER = 'px-5 sm:px-8'

type MainProps = React.HTMLAttributes<HTMLElement> & {
  fixed?: boolean
  fluid?: boolean
  ref?: React.Ref<HTMLElement>
}

export function Main({ fixed, className, fluid, ...props }: MainProps) {
  return (
    <main
      data-layout={fixed ? 'fixed' : 'auto'}
      className={cn(
        PAGE_GUTTER,
        'py-6',
        fixed && 'flex grow flex-col overflow-hidden',
        !fluid &&
          '@7xl/content:mx-auto @7xl/content:w-full @7xl/content:max-w-7xl',
        className
      )}
      {...props}
    />
  )
}
