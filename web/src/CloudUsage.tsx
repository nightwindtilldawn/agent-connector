// An agent's runs on the provider's own computers, whose tokens the provider
// keeps (docs/cursor-cloud-usage.md): whether they are read, and what is missing.
import { useState } from "react";
import type { CloudUsageStatus } from "../../src/api-types.ts";
import { cloudMissing, cloudSummary } from "./agent-usage.ts";
import { Button, FieldMessage, Notice, SettingRow } from "./ui/index.ts";

export function CloudUsage({ status, provider }: { status: CloudUsageStatus; provider: string }) {
  const open = typeof window === "undefined" ? undefined : window.agentConnector?.openUsageKey;
  const [busy, work] = useState(false);
  const [refused, refuse] = useState(false);
  const action = status.state === "off" ? "Connect" : "Manage";
  const missing = cloudMissing(status, provider);
  async function manage() {
    if (!open) return;
    work(true);
    refuse(false);
    try {
      refuse(!(await open(status.id)));
    } catch {
      refuse(true);
    } finally {
      work(false);
    }
  }
  return (
    <>
      <SettingRow id={"cloud-usage-" + status.id} label="Cloud agents" help={cloudSummary(status)}>
        {open && (
          <Button size="sm" variant="quiet" aria-label={action + " cloud agent usage"} disabled={busy} onClick={manage}>
            {action}
          </Button>
        )}
      </SettingRow>
      {refused && <FieldMessage tone="danger">Couldn’t open the private key window.</FieldMessage>}
      {missing && (
        <Notice tone="warning" live={false}>
          {missing}
        </Notice>
      )}
    </>
  );
}
