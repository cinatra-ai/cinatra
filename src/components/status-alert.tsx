import { CircleCheck, Info, OctagonXIcon, TriangleAlert } from "lucide-react";
import * as React from "react";

import { Alert } from "@/components/ui/alert";

export type StatusAlertTone = "default" | "destructive" | "warning" | "success" | "info";

const statusIcons = {
  default: Info,
  info: Info,
  success: CircleCheck,
  warning: TriangleAlert,
  destructive: OctagonXIcon,
};

/**
 * The stock alert with a status tone. The default theme tints no alert, so
 * the tone shows only in its icon and in `data-tone`; the retro stylesheet
 * reads `data-tone` and draws the tint of its own drawing (cinatra#6823).
 * The fallback icon lives here so the stock file stays identical to the registry.
 */
export function StatusAlert({
  tone = "default",
  children,
  ...props
}: Omit<React.ComponentProps<typeof Alert>, "variant"> & { tone?: StatusAlertTone }) {
  const Icon = statusIcons[tone];
  const status = tone === "default" || tone === "destructive"
    ? { variant: tone }
    : { "data-tone": tone };
  return (
    <Alert {...status} {...props}>
      <Icon data-slot="alert-icon" aria-hidden="true" className="size-4 has-[~svg]:hidden" />
      {children}
    </Alert>
  );
}

/** Extensions pass the tone as the alert variant. */
export function StatusVariantAlert({
  variant,
  ...props
}: Omit<React.ComponentProps<typeof Alert>, "variant"> & { variant?: StatusAlertTone | null }) {
  return <StatusAlert tone={variant ?? "default"} {...props} />;
}
