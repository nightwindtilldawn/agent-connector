import type { RegistryView } from "../../src/api-types.ts";
import { Card, CardHelp, Disclosure, Footnote, StatusItem, StatusList, CopyField } from "./ui/index.ts";

const labels: Record<string, string> = {
  "image-x64": "Windows image format",
  "stage-integrity": "Staged copy integrity",
  "isolated-version": "Isolated version",
  "quota-read": "Signed-out quota check",
  "account-status": "Signed-out account check",
};
const date = (ms: number) => new Date(ms).toLocaleString();
const name = (channel: string) => channel.replace(/\/(image|version)$/, " · $1").replaceAll("-", " ");
const version = (v?: string) => (v === "unreported" ? "Version unknown" : v);
const advice = {
  recorded: "Recorded on disk",
  pending: "Check in progress. Read again shortly.",
  retired: "No longer verified. Check the installation location and signature.",
  unknown: "Evidence unavailable. Check the installation and retry the offline check.",
};
const failed: Record<string, string> = {
  "image-x64": "Failed. Check that the selected file is a Windows x64 executable.",
  "stage-integrity": "Failed. Check the source file and available space for a clean copy.",
  "isolated-version": "Failed. Review the isolated command output before another check.",
  "account-status": "Failed. Review the signed-out status response.",
  "quota-read": "Failed. Review the signed-out quota response.",
};
const outcome = {
  passed: "Passed at last check",
  failed: "Failed. Check the file and contract before retrying.",
  expired: "Expired. A new offline check is needed.",
  unknown: "Inconsistent evidence. Review the source and repeat the check.",
};

export function ClientEvidence({ clients, now }: { clients: NonNullable<RegistryView["clients"]>; now: number }) {
  const { installations, checks } = clients;
  return (
    <Card title="Local compatibility">
      <CardHelp>Review the last recorded files and checks. These records cannot confirm what is running now.</CardHelp>
      {installations.length === 0 ? (
        <Footnote>No installation recorded yet. Check the client location if a scan was expected.</Footnote>
      ) : (
        <Disclosure summary="Installation identities" meta={String(installations.length)}>
          {installations.map((item) => (
            <Disclosure key={item.slot} summary={name(item.harness) + " · " + item.slot.slice(0, 8)} meta={version(item.version)}>
              <StatusList>
                <StatusItem label="Inventory" tone={item.state === "recorded" ? "neutral" : "warning"} value={advice[item.state]} />
              </StatusList>
              <Footnote>Recorded {date(item.at)}</Footnote>
              <CopyField label="Installation slot" value={item.slot} />
              {item.fingerprint && <CopyField label="Installation fingerprint" value={item.fingerprint} />}
              {item.build && <CopyField label="Build SHA-256" value={item.build} />}
            </Disclosure>
          ))}
        </Disclosure>
      )}
      {checks.length === 0 ? (
        <Footnote>No offline checks recorded.</Footnote>
      ) : (
        <Disclosure summary="Offline check history" meta={String(checks.length)}>
          <Footnote>Each result belongs to one exact check profile. A matching version alone cannot link it to an installation above.</Footnote>
          {checks.map((check) => {
            const state = check.expires !== null && check.expires <= now ? "expired" : check.state;
            return (
              <Disclosure
                key={check.subject}
                summary={name(check.harness) + " · " + (labels[check.operation] ?? check.operation)}
                meta={state === "passed" ? "Passed" : state === "failed" ? "Failed" : state === "expired" ? "Expired" : "Unknown"}
              >
                <StatusList>
                  <StatusItem
                    label="Result"
                    tone={state === "passed" ? "neutral" : "warning"}
                    value={state === "failed" ? (failed[check.operation] ?? outcome.failed) : outcome[state]}
                  />
                </StatusList>
                <Footnote>
                  {version(check.version)} · Checked {date(check.at)} · {check.expires === null ? "Expiry unknown" : "Expiry " + date(check.expires)}
                </Footnote>
                <CopyField label="Check profile" value={check.subject} />
              </Disclosure>
            );
          })}
        </Disclosure>
      )}
      <Footnote>Recent Registry history only. Opening these details never starts a check.</Footnote>
    </Card>
  );
}
