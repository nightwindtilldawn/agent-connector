import { dollars } from "./billing-draft.ts";
import { CardHelp, ProgressBar } from "./ui/index.ts";

// The ledger supplies a single reconciled total across accounts. Neither
// token estimates nor the current project's statement should be added again.
type Budget = { budgetCents: number; reservedCents: number; stopCents: number; exhausted: boolean };

export function ApiBudgetTotal({ view, monthlyCents }: { view: Budget; monthlyCents: number }) {
  const counted = view.budgetCents + view.reservedCents;
  return (
    <>
      <ProgressBar
        label="Budget used and held against stop threshold"
        value={Math.min(counted, view.stopCents)}
        max={view.stopCents}
        tone={view.exhausted ? "warning" : "info"}
      />
      <CardHelp>
        <strong>${dollars(counted)} counted</strong> · Stop at ${dollars(view.stopCents)} · ${dollars(monthlyCents)} monthly budget
      </CardHelp>
      <CardHelp>
        This provider total includes holds and a 20% buffer on unreported estimates, rounded up to cents. Matching reports automatically replace the covered
        estimates and their buffer.
      </CardHelp>
    </>
  );
}
