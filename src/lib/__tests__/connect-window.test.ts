// @vitest-environment jsdom

import { expect, it, vi } from "vitest";
import { openConnectWindow } from "../connect-window";
import { GENERATED_CONNECT_WINDOW } from "../generated/extensions.client";

it.runIf(GENERATED_CONNECT_WINDOW === null)("exposes no opener without a generated window", () => {
  expect(openConnectWindow).toBeNull();
});

it.runIf(GENERATED_CONNECT_WINDOW !== null)("opens the generated connect window at the configured origin and removes it on close", async () => {
  const baseURL = "https://connect.example";
  expect(openConnectWindow).toBeTypeOf("function");
  const handle = await openConnectWindow!({
    settings: { baseURL },
    onConnected: vi.fn(),
    onError: vi.fn(),
    onClosed: vi.fn(),
  });
  try {
    const frames = document.querySelectorAll("iframe");
    expect(frames).toHaveLength(1);
    expect(new URL(frames[0].src).origin).toBe(baseURL);
  } finally {
    handle.close();
  }
  expect(document.querySelectorAll("iframe")).toHaveLength(0);
});
