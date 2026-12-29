import { CircleCheck, Info, OctagonXIcon, TriangleAlert } from "lucide-react";
import * as React from "react";

import { Alert } from "@/components/ui/alert";
import { cn } from "@/lib/utils";

/**
 * An alert in a status tone. The alert is the stock shadcn file
 * (cinatra#5902), which has two variants: default and destructive. The three
 * status tones of the application (warning, success, info) are host classes
 * on the stock alert: a tinted ground, a border and a text in the status
 * token, in each pack.
 *
 * Each tone brings its icon. An icon that the caller supplies takes its place.
 * The icon is added here so the stock file stays identical to the registry.
 */
export type StatusAlertTone = "default" | "destructive" | "warning" | "success" | "info";

/** The host classes of each status tone. */
export const STATUS_ALERT_TONE: Record<"warning" | "success" | "info", string> = {
  warning: "border-warning/30 bg-warning/10 text-warning *:data-[slot=alert-description]:text-warning/90",
  success: "border-success/30 bg-success/10 text-success *:data-[slot=alert-description]:text-success/90",
  info: "border-info/30 bg-info/10 text-info *:data-[slot=alert-description]:text-info/90",
};

const STATUS_ALERT_ICON = {
  default: Info,
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  destructive: OctagonXIcon,
};

export function StatusAlert({
  tone = "default",
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Alert>, "variant"> & { tone?: StatusAlertTone }) {
  const Icon = STATUS_ALERT_ICON[tone];
  const status =
    tone === "default" || tone === "destructive"
      ? { variant: tone, className }
      : { "data-tone": tone, className: cn(STATUS_ALERT_TONE[tone], className) };
  return (
    <Alert {...status} {...props}>
      <Icon data-slot="alert-icon" aria-hidden="true" className="size-4 has-[~svg]:hidden" />
      {children}
    </Alert>
  );
}

/**
 * The alert that the shared primitives contract serves to extensions. It is
 * the stock alert, and it also takes a status tone as its `variant`, as the
 * alert did before the stock file (cinatra#5902). An extension writes
 * `<Alert variant="warning">`.
 */
export function StatusVariantAlert({
  variant,
  ...props
}: Omit<React.ComponentProps<typeof Alert>, "variant"> & { variant?: StatusAlertTone | null }) {
  return <StatusAlert tone={variant ?? "default"} {...props} />;
}
