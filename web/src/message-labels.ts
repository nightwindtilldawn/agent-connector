import type { MessageState } from "../../src/messaging/workbench-types.ts";
export const labels: Record<MessageState, string> = {
  held: "Needs approval",
  accepted: "Accepted",
  retrievable: "Waiting for pickup",
  retrieved: "Picked up",
  queued: "Queued",
  observed: "Delivered",
  failed: "Failed",
  uncertain: "Uncertain",
  denied: "Denied",
  expired: "Expired",
};
