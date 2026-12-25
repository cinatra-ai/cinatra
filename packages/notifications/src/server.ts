import "server-only";

// ---------------------------------------------------------------------------
// @cinatra-ai/notifications/server — SERVER-ONLY barrel.
//
// Re-exports the server-only modules (service / realtime / recipient-policy /
// request-actor / agent-run-href). Each underlying module keeps its own
// `import "server-only"`.
//
// ERGONOMIC re-export ONLY: the
// setNotificationsHostAdapters setter + NotificationsHostAdapters type are
// re-exported here for the convenience of NON-boot callers (the
// adapter-mocking tests). The boot-reachable `src/lib/notifications-host.ts`
// MUST import the setter from the TRUE LEAF
// `@cinatra-ai/notifications/host-adapters`, NOT from here — importing it
// from this barrel would pull service/realtime/recipient-policy/request-actor
// onto the Next.js boot graph (the exact ESM/TDZ hazard the leaf split
// exists to prevent).
// ---------------------------------------------------------------------------

export {
  countUnreadForUser,
  createBackgroundProgressNotification,
  createNotificationForRecipient,
  // Append-only agent-creation progress emit plus its swallowing wrapper,
  // re-exported from the server barrel so callers import via the public
  // package surface instead of `./service` directly.
  emitAgentCreationProgress,
  safeEmitAgentCreationProgress,
  listNotificationsForUser,
  listNotificationsByDedupeKeyPrefixForUser,
  listNotificationsKeysetForUser,
  markAllNotificationsReadForUser,
  markNotificationsReadThroughForUser,
  markNotificationReadForUser,
  markNotificationUnreadForUser,
  markNotificationsReadByHrefPrefixForUser,
  deleteNotificationsByDedupeKeyForUser,
  // cinatra#2835 — the hold-scoped clear: same key, but additionally pinned to the
  // park id the row carries, so a hold can only ever delete its OWN row.
  deleteHoldNotificationForUser,
  // cinatra#2838 — the CTE a fenced insert's RETURNING is bound to. Part of the
  // fence contract: an `after` statement gates itself on it, so a follow-up never
  // records a row the insert did not write.
  NOTIFICATION_WRITE_CTE,
} from "./service";
export type { CreateNotificationOptions } from "./service";
// cinatra#2864 — the write-time precondition a caller fences an insert behind.
// cinatra#2838 — the statement shape a fenced `after` is expressed in.
export type { NotificationWriteFence, NotificationWriteStatement } from "./service";
export type { AgentCreationProgressMilestone } from "./service";
export type { NotificationsKeysetBefore } from "./service";

export {
  subscribeUserNotifications,
  __emitForTest,
  __disposeForTest,
} from "./realtime";

export {
  getRecipientForJob,
  resolveRecipientToUserIds,
  topicForRecipient,
} from "./recipient-policy";

export { resolveRequestActorContext } from "./request-actor";

export { resolveAgentRunHref, buildAgentInstancePath, launchScopeAnchorBaseCopy } from "./agent-run-href";

// cinatra#2882 — THE ASYNC SEAM. Same statements, same guards, over the host's
// async pooled adapter instead of the synchronous `Atomics.wait` bridge. For
// callers that already have an `await`; `./service`'s synchronous twins stay
// exported above, unchanged, for genuinely synchronous hosts.
export {
  deleteNotificationsByDedupeKeyForUserAsync,
  // cinatra#2838's hold-scoped clear, over the same seam: its one production
  // caller (`onClearRecommendationHold`) is async, and its boolean ack keeps
  // meaning "the statement committed".
  deleteHoldNotificationForUserAsync,
  deleteHoldNotificationByParkAsync,
  // cinatra#6834 — one entry per key: an unread one is brought up to date, a read one replaced.
  renewNotificationForUserAsync,
} from "./service";

// Ergonomic-only re-export for NON-boot callers (adapter-mocking tests).
export {
  setNotificationsHostAdapters,
  getNotificationsHostAdapters,
} from "./host-adapters";
export type {
  NotificationsHostAdapters,
  BetterAuthSessionLike,
} from "./host-adapters";
