import type { ReactNode } from "react";
import Link from "next/link";

/** A link to a text outside the app: a license, the vendor's terms or privacy policy. */
export function VendorTextLink({
  href,
  label,
  children,
}: {
  href: string;
  /** Accessible name, when the visible words do not say what the link opens. */
  label?: string;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      className="link-text"
    >
      {children}
    </Link>
  );
}
