// `@cinatra-ai/sdk-ui/nango` — host-pure Nango connect UI primitives. Connectors
// import these from the SDK.
// Temporary second path beside `./connect`: the connectors import this one until
// the core change that moves their pins to `./connect` deletes it (cinatra#7254).
export {
  NangoUserConnectButton,
  NangoUserConnectCard,
} from "./nango-user-connect-button";
export type { NangoFrontendConfig } from "./nango-user-connect-button";
export { NangoManagedApiCard } from "./nango-managed-api-card";
