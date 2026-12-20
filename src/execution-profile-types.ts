// Execution profile controls shared with Settings. Keep Node imports out of the web client.
export const coreCapabilities = ["create", "message", "cancel", "cleanup"] as const;
export const optionalCapabilities = ["collaboration", "gracefulRecovery", "crashRecovery"] as const;
export const executionCapabilities = [...coreCapabilities, ...optionalCapabilities, "billing"] as const;
export type ExecutionCapability = (typeof executionCapabilities)[number];
export type ExecutionOptions = Record<(typeof optionalCapabilities)[number], boolean>;
export type ExecutionProfileChange = { revision: string; accept: true; options: ExecutionOptions } | { revision: string; accept: false };

export interface ExecutionProfileView {
  id: string;
  provider: string;
  executionEnvironment: string;
  installation: string | null;
  configuration: string | null;
  harness: string;
  harnessVersion: string;
  build: string | null;
  destination: string;
  disclosure: string;
  consented: boolean;
  editable: boolean;
  revision: string | null;
  capabilities: Record<ExecutionCapability, { qualification: "confirmed" | "denied" | "unknown" | "stale" | "disputed"; enabled: boolean }>;
}
