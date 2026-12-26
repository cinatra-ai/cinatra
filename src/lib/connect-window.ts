import type { OpenConnectWindow } from "@cinatra-ai/sdk-ui/connect-window";
import { GENERATED_CONNECT_WINDOW } from "./generated/extensions.client";

const entry = GENERATED_CONNECT_WINDOW;

export const openConnectWindow: OpenConnectWindow | null = entry
  ? async (input) => (await entry.load()).openConnectWindow(input)
  : null;
