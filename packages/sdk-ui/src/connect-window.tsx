"use client";

import { createContext, useContext, type ReactNode } from "react";

export type ConnectWindowInput = {
  settings?: Readonly<Record<string, string | undefined>>;
  onConnected(c: { providerConfigKey: string; connectionId: string }): void | Promise<void>;
  onError(message: string | undefined): void;
  onClosed(): void;
};

export type ConnectWindow = {
  setSessionToken(token: string): void;
  close(): void;
};

export type OpenConnectWindow = (input: ConnectWindowInput) => ConnectWindow | Promise<ConnectWindow>;

const ConnectWindowContext = createContext<OpenConnectWindow | null>(null);

export function ConnectWindowProvider({ open, children }: { open: OpenConnectWindow | null; children: ReactNode }) {
  return <ConnectWindowContext.Provider value={open}>{children}</ConnectWindowContext.Provider>;
}

export function useConnectWindow(): OpenConnectWindow | null {
  return useContext(ConnectWindowContext);
}
