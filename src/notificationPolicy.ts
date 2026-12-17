export const NOTIFICATION_TOMBSTONE_REASONS = {
  userDelete: "user_delete",
  ttlExpired: "ttl_expired",
  adminDelete: "admin_delete"
} as const;

export type NotificationTombstoneReason =
  typeof NOTIFICATION_TOMBSTONE_REASONS[keyof typeof NOTIFICATION_TOMBSTONE_REASONS];

export function isNotificationTombstoneReason(value: string): value is NotificationTombstoneReason {
  return Object.values(NOTIFICATION_TOMBSTONE_REASONS).includes(value as NotificationTombstoneReason);
}
