import { Button } from "./ui/index.ts";
export function WorkspaceSwitcher({ activeOnly, count, change }: { activeOnly: boolean; count: number; change: (active: boolean) => void }) {
  return (
    <fieldset className="navModes" aria-label="Navigation view">
      <Button
        variant="quiet"
        aria-pressed={!activeOnly}
        onClick={() => {
          change(false);
        }}
      >
        <span>Projects</span>
      </Button>
      <Button
        variant="quiet"
        aria-pressed={activeOnly}
        aria-label={"Active sessions, " + count}
        onClick={() => {
          change(true);
        }}
      >
        <span>
          Active<span className="wide"> sessions</span>
        </span>
        <span className="tally">{count}</span>
      </Button>
    </fieldset>
  );
}
