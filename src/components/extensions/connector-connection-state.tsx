"use client";

// The one state of a connector's setup page: whether the connector is
// connected. The box "Connection status" and the buttons both read it, so they
// can never say different things (cinatra#8417).

import { createContext, useContext, useState } from "react";

/** One reading of the connection. The host's own has the shape of `resolveConnectorBadgeState`. */
export type ConnectorReadinessReading = {
  connected: boolean;
  connectedLabel?: string;
  /** Nobody could read it. It says nothing about the connection. */
  unknown?: true;
};

type State = {
  /** The last reading of the server that this state has taken in. */
  reading: ConnectorReadinessReading | undefined;
  connected: boolean;
  connectedLabel?: string;
  /** The check that runs. Whatever is newer than its start clears it, and its answer does not count then. */
  check: object | null;
};

function takeIn(state: State, reading: ConnectorReadinessReading): State {
  const { connected, connectedLabel, unknown } = reading;
  return unknown ? { ...state, check: null } : { ...state, connected, connectedLabel, check: null };
}

/**
 * `reading` is the server's reading at the last load or refresh. Every new
 * object counts, also with the values of the one before; an absent one never
 * does (the host has no reading for this connector).
 */
export function useConnectorConnectionState(reading: ConnectorReadinessReading | undefined) {
  const [state, setState] = useState<State>({
    reading,
    connected: reading?.connected ?? false,
    connectedLabel: reading?.connectedLabel,
    check: null,
  });
  if (reading && reading !== state.reading) {
    // An unknown reading leaves a check that runs alone: the check can still answer.
    setState({ ...(reading.unknown ? state : takeIn(state, reading)), reading });
  }

  return {
    connected: state.connected,
    connectedLabel: state.connectedLabel,
    checking: state.check !== null,
    hasReading: state.reading !== undefined,
    /** An action has connected or disconnected. A count stays only while the connector stays connected. */
    setConnected: (connected: boolean) =>
      setState((s) => takeIn(s, { connected, connectedLabel: s.connected && connected ? s.connectedLabel : undefined })),
    /** Runs a check. One that fails, or whose answer is unknown, leaves the state as it was. */
    runCheck: async (read: () => Promise<ConnectorReadinessReading>) => {
      const check = {};
      setState((s) => ({ ...s, check }));
      const answer = await read().catch(() => ({ connected: false, unknown: true as const }));
      setState((s) => (s.check === check ? takeIn(s, answer) : s));
    },
  };
}

export type ConnectorConnection = ReturnType<typeof useConnectorConnectionState>;

/** Provided by the setup form around everything it draws, the box in its right column included. */
export const ConnectorConnectionContext = createContext<ConnectorConnection | null>(null);

export function useConnectorConnection(): ConnectorConnection {
  const connection = useContext(ConnectorConnectionContext);
  if (!connection) throw new Error("The connection of a setup page is read inside its form only.");
  return connection;
}
