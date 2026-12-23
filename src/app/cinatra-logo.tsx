import { CINATRA_LOGO } from "@/lib/cinatra-brand";

type CinatraLogoProps = {
  className?: string;
  /** The accessible name. Default: "Cinatra logo". */
  ariaLabel?: string;
  /** Hide the mark from assistive technology when text next to it names it. */
  decorative?: boolean;
};

/**
 * The Cinatra mark (a disc with the hat cut out), square. Ink only: it fills
 * with currentColor, so it takes the text colour of its place in every theme
 * and mode.
 */
export function CinatraLogo({ className, ariaLabel = "Cinatra logo", decorative = false }: CinatraLogoProps) {
  return (
    <svg
      viewBox={CINATRA_LOGO.viewBox}
      xmlns="http://www.w3.org/2000/svg"
      fill="currentColor"
      fillRule={CINATRA_LOGO.fillRule}
      {...(decorative ? { "aria-hidden": true } : { "aria-label": ariaLabel })}
      className={className}
    >
      <path d={CINATRA_LOGO.mark} />
    </svg>
  );
}
