import type { BillingView } from "../../src/billing-types.ts";
import { dollars } from "./billing-draft.ts";
import { Actions, Button, CardHelp, SettingsGroup } from "./ui/index.ts";

// Sum only the ledger columns. The default is a separate policy per provider,
// not one shared API balance. Provider-managed charges remain external.
export function SpendingOverview({ view, stale }: { view: BillingView; stale: boolean }) {
  const sum = (key: "charged" | "reserved" | "pending") => view.providers.reduce((total, p) => total + p[key], 0);
  return (
    <SettingsGroup
      id="billing-overview"
      title={stale ? "Last known spending" : "Overview"}
      help={view.month + " · UTC · Budgeted charges only. Provider Managed charges are external."}
    >
      <Actions>
        {(
          [
            ["Default policy", "billing-default"],
            ["Provider rules", "billing-providers"],
            ["API budgets", "private-api-setup"],
          ] as const
        ).map(([label, id]) => (
          <Button
            size="sm"
            variant="quiet"
            key={id}
            disabled={id === "billing-providers" && !view.providers.length}
            onClick={() => {
              const heading = document.getElementById(id) ?? document.getElementById("billing-other");
              if (heading) {
                heading.tabIndex = -1;
                heading.focus({ preventScroll: true });
                heading.scrollIntoView({ block: "start" });
              }
            }}
          >
            {label}
          </Button>
        ))}
      </Actions>
      {view.providers.length ? (
        <div className="spending-totals">
          <div>
            Charged<strong>${dollars(sum("charged"))}</strong>
          </div>
          <div>
            Reserved<strong>${dollars(sum("reserved"))}</strong>
          </div>
          <div>
            Pending settlements<strong>{sum("pending")}</strong>
          </div>
        </div>
      ) : (
        <CardHelp>No budgeted providers reported.</CardHelp>
      )}
      {sum("pending") > 0 && <CardHelp>Reservations and pending settlements can carry over from earlier months.</CardHelp>}
    </SettingsGroup>
  );
}
