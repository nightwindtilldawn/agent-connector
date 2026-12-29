import type { ReactNode } from "react";
import type { RegistryAccountView, InstallationRecord } from "../../src/api-types.ts";
import { CHECK_LABELS, checkLine, FACT_LABELS, factLine, installationState } from "./registry-view.ts";
import { Button, CardHelp, ChevronRightIcon, GearIcon, Dialog, Disclosure, StatusItem, StatusList } from "./ui/index.ts";

export function IntegrationDetails({
  agent,
  open,
  show,
  title,
  status,
  accounts,
  installations,
  children,
  now,
}: {
  agent: string;
  open: boolean;
  show: (open: boolean) => void;
  title: string;
  status: ReactNode;
  accounts: RegistryAccountView[];
  installations: InstallationRecord[];
  children: ReactNode;
  now: number;
}) {
  return (
    <>
      {/* Keep editors, consent and session portals mounted when the native dialog closes. */}
      <Dialog open docked={false} suspended={!open} side="details" stepEscape className="agent-details" title={title + " details"} onClose={() => show(false)}>
        <section className="ui-stack">
          <h3>Connection</h3>
          {typeof status === "string" ? <CardHelp>{status}</CardHelp> : status}
        </section>
        {accounts.map((account) => {
          const checks = account.readError ? [] : account.checks.filter((c) => checkLine(c, now).tone === "success");
          return (
            <section className="ui-stack" key={account.agent + ":" + (account.label ?? "")}>
              <h3>Account</h3>
              {account.label && <strong>{account.label}</strong>}
              {account.readError ? (
                <CardHelp>Account information is unavailable. Check Diagnostics.</CardHelp>
              ) : (
                <StatusList wrap>
                  {account.facts.map((f) => (
                    <StatusItem key={f.field} label={FACT_LABELS[f.field]} {...factLine({ ...f, source: undefined }, now)} />
                  ))}
                </StatusList>
              )}
              {!!checks.length && (
                <>
                  <h3>Verified capabilities</h3>
                  <StatusList wrap>
                    {checks.map((c) => (
                      <StatusItem key={c.dimension} label={CHECK_LABELS[c.dimension]} {...checkLine({ ...c, source: undefined }, now)} />
                    ))}
                  </StatusList>
                </>
              )}
            </section>
          );
        })}
        <section className="ui-stack">
          <h3>Setup and controls</h3>
          {children}
        </section>
        {!!installations.length && (
          <Disclosure summary="Advanced installation details">
            {installations.map((i) => (
              <CardHelp key={i.slot}>
                {i.displayHarness ?? i.harness} · {i.version ?? "Version unavailable"} · {installationState(i, now)}
              </CardHelp>
            ))}
          </Disclosure>
        )}
      </Dialog>
      <Button
        id={agent + "-details"}
        className="settings-jump ui-row-link details-open"
        variant="quiet"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => show(true)}
      >
        <GearIcon />
        <span>Integration details</span>
        <ChevronRightIcon />
      </Button>
    </>
  );
}
