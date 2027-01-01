import Link from "next/link";
import { TriangleAlert } from "lucide-react";

import type { DomainIcon } from "@/components/domain-icons";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

export type ConfigurationSection = {
  title: string;
  description: string;
  href: string;
  icon: DomainIcon;
  links: { label: string; href: string }[];
  /**
   * Optional value shown beside the title, for a card whose whole point is a
   * fact the reader should see WITHOUT navigating (the Version card's release
   * identifier). Rendered in the app's established version treatment — mono,
   * muted, small (same as the installed-extension card's version line).
   */
  value?: string;
  /** CTA label; every card defaults to "Manage" — override only where that verb is wrong. */
  ctaLabel?: string;
};

/** One card of the Configuration page and of the overview pages below it. */
export function ConfigurationSectionCard({
  section,
  attentionHref,
  conformanceId,
}: {
  section: ConfigurationSection;
  /** The link to this address carries the sign "Needs attention". */
  attentionHref?: string;
  conformanceId?: string;
}) {
  return (
    <Card className="border-line bg-surface backdrop-blur-none" data-conformance-id={conformanceId}>
      <CardHeader>
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-control border border-line bg-surface-strong text-foreground">
              <section.icon className="size-5" />
            </div>
            <CardTitle>{section.title}</CardTitle>
            {section.value ? (
              <span className="font-mono text-xs text-muted-foreground">{section.value}</span>
            ) : null}
          </div>
          <CardDescription className="leading-6">{section.description}</CardDescription>
        </div>
        <CardAction>
          <Button asChild variant="outline" size="sm">
            <Link href={section.href}>{section.ctaLabel ?? "Manage"}</Link>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <div className="flex flex-col gap-2">
          {section.links.map((link) => (
            <Link
              key={`${section.title}-${link.label}`}
              href={link.href}
              className="flex items-center gap-2 rounded-control px-2 py-1.5 text-sm font-medium text-primary transition hover:bg-surface-muted hover:text-primary"
            >
              {link.href === attentionHref ? (
                <TriangleAlert className="text-warning" aria-label="Needs attention" />
              ) : null}
              <span>{link.label}</span>
            </Link>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
