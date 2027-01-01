"use client";

// Temporary shim: the old names and the old settings prop of the connect button
// and card, kept for the connector pins that still import them. The core change
// that moves those pins to `./connect` deletes this file (cinatra#7254).

import type { ComponentProps } from "react";
import type { ConnectSettings } from "./connect-window";
import { UserConnectButton, UserConnectCard } from "./user-connect-button";

export type NangoFrontendConfig = ConnectSettings;

type NangoUserConnectButtonProps = Omit<ComponentProps<typeof UserConnectButton>, "connectSettings"> & {
  nangoFrontendConfig?: NangoFrontendConfig;
};

export function NangoUserConnectButton({ nangoFrontendConfig, ...props }: NangoUserConnectButtonProps) {
  return <UserConnectButton {...props} connectSettings={nangoFrontendConfig} />;
}

export function NangoUserConnectCard({
  nangoFrontendConfig,
  ...props
}: Omit<ComponentProps<typeof UserConnectCard>, "connectSettings"> &
  Pick<NangoUserConnectButtonProps, "nangoFrontendConfig">) {
  return <UserConnectCard {...props} connectSettings={nangoFrontendConfig} />;
}
