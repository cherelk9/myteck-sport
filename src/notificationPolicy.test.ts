import { describe, expect, it } from "vitest";
import { isNotificationTombstoneReason, NOTIFICATION_TOMBSTONE_REASONS } from "./notificationPolicy";

describe("notification tombstone reason contract", () => {
  it("uses exactly the reasons accepted by the production schema", () => {
    expect(Object.values(NOTIFICATION_TOMBSTONE_REASONS).sort()).toEqual(["admin_delete", "ttl_expired", "user_delete"]);
  });

  it("rejects legacy spellings that previously caused Neon constraint failures", () => {
    expect(isNotificationTombstoneReason("user_delete")).toBe(true);
    expect(isNotificationTombstoneReason("ttl_expired")).toBe(true);
    expect(isNotificationTombstoneReason("user_deleted")).toBe(false);
    expect(isNotificationTombstoneReason("expired_72h")).toBe(false);
  });
});

 
describe("notification ID normalization", () => {
  it("drops blank IDs, trims values, deduplicates and sorts", async () => {
    const { normalizeNotificationIds } = await import("./notificationPolicy");
    expect(normalizeNotificationIds([" b ", "", null, "a", "b", undefined, "  "])).toEqual(["a", "b"]);
  });
});
