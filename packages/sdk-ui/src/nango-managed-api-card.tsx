"use client";

// Temporary shim: the old name and the old settings prop of the managed-API
// card. Removed together with `./nango` (cinatra#7254).

import type { ComponentProps } from "react";
import type { ConnectSettings } from "./connect-window";
import { ManagedApiCard } from "./managed-api-card";

type NangoManagedApiCardProps = Omit<ComponentProps<typeof ManagedApiCard>, "connectSettings"> & {
  nangoFrontendConfig?: ConnectSettings;
};

export function NangoManagedApiCard({ nangoFrontendConfig, ...props }: NangoManagedApiCardProps) {
  return <ManagedApiCard {...props} connectSettings={nangoFrontendConfig} />;
}
