import * as React from "react";

import { Alert } from "@/components/ui/alert";

export type StatusAlertTone = "default" | "destructive" | "warning" | "success" | "info";

/**
 * The stock alert with a status tone. The default theme tints no alert, so
 * the tone shows only in `data-tone`; the retro stylesheet reads it and draws
 * the tint of its own drawing (cinatra#6823).
 */
export function StatusAlert({
  tone = "default",
  ...props
}: Omit<React.ComponentProps<typeof Alert>, "variant"> & { tone?: StatusAlertTone }) {
  if (tone === "default" || tone === "destructive") {
    return <Alert variant={tone} {...props} />;
  }
  return <Alert data-tone={tone} {...props} />;
}

/** Extensions pass the tone as the alert variant. */
export function StatusVariantAlert({
  variant,
  ...props
}: Omit<React.ComponentProps<typeof Alert>, "variant"> & { variant?: StatusAlertTone | null }) {
  return <StatusAlert tone={variant ?? "default"} {...props} />;
}
