"use client";

// The one state of a connector's setup page: whether the connector is
// connected. The box "Connection status" and the buttons both read it, so they
// can never say different things (cinatra#8417).

import { createContext, useContext, useState } from "react";

/**
 * How long the setup page waits for a named action or a check before it stops
 * waiting. An action says so. Set ABOVE the host dispatch's own bound, so the server's own
 * give-up normally comes first and this is only the backstop for a request
 * that never comes back at all (a dropped connection, a wedged server). Before
 * this bound existed, a press on an action whose handler stopped left the
 * button greyed out forever with no spinner, no message and no way to tell
 * whether anything had happened.
 */
export const ACTION_RESPONSE_TIMEOUT_MS = 45_000;

/** One reading of the connection. The host's own has the shape of `resolveConnectorBadgeState`. */
export type ConnectorReadinessReading = {
  connected: boolean;
  connectedLabel?: string;
  /** Nobody could read it. It says nothing about the connection. */
  unknown?: true;
};

const UNKNOWN: ConnectorReadinessReading = { connected: false, unknown: true };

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
    /** Runs a check. One that fails, does not answer in time, or whose answer is unknown, leaves the state as it was. */
    runCheck: async (read: () => Promise<ConnectorReadinessReading>) => {
      const check = {};
      setState((s) => ({ ...s, check }));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = await Promise.race([
        read().catch(() => UNKNOWN),
        new Promise<ConnectorReadinessReading>((resolve) => {
          timer = setTimeout(() => resolve(UNKNOWN), ACTION_RESPONSE_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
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
