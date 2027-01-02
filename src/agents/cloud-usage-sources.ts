import type { CloudUsageSource } from "../cloud-usage.ts";
import { cursorCloudUsage } from "./cursor-cloud-usage.ts";

/** Every provider whose cloud usage can be read. Another one is a source file and a line here. */
export const CLOUD_USAGE_SOURCES: readonly CloudUsageSource[] = [cursorCloudUsage];
