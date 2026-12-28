"use client";

import { createContext, useContext, type ReactNode } from "react";

/** The addresses of the connection service a connect window is opened against. */
export type ConnectSettings = {
  apiURL?: string;
  baseURL?: string;
};

// A connect window's "error" event carries the provider's raw OAuth error. The
// most common actionable class is a redirect_uri mismatch: the provider rejects
// the callback because it is not in the app's registered redirect-URL
// allow-list. Detect that class and APPEND actionable guidance while PRESERVING
// the raw provider message (which usually names the exact redirect_uri that was
// sent). We do NOT reconstruct the URI here: a connector's configured base
// address is the connect window's origin, not the OAuth callback server, so
// deriving it would echo the wrong value (#761). The connector setup page is the
// canonical place to read the exact "Authorized redirect URI" to register. Any
// other error passes through unchanged (falling back to a generic message when
// empty). It sits in this module so it adds no node to the route-import graph
// the dev-perf ratchet tracks.
export function describeConnectError(rawMessage: string | undefined | null): string {
  const message = rawMessage?.trim() || "Authorization failed.";
  // Accept redirect/callback × uri/url (and _, space, - separators): providers
  // word this as redirect_uri (OAuth spec), "redirect URL", or "callback URL".
  const mentionsRedirectUri = /(redirect|callback)[\s_-]?ur[il]/i.test(message);
  const looksLikeMismatch = /match|registered|allow|whitelist|invalid/i.test(message);
  if (!mentionsRedirectUri || !looksLikeMismatch) return message;
  return `${message} — the OAuth redirect URI sent to the provider is not in its registered allow-list. Copy the “Authorized redirect URI” shown on this connector's setup page and add it to the provider app's OAuth redirect-URL settings exactly (no trailing slash), then reconnect.`;
}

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
