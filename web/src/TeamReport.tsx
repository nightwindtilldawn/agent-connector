// The consolidated report (docs/team-report.md) on the Team page: what the project's runs did over the last hours,
// across its workstreams, read when the owner asks. It is the project's, so it is there whether or not a run is on:
// the morning after a night's run is when it is read.
import { useState } from "react";
import { api } from "./api.ts";
import { Markdown } from "./markdown.tsx";
import { Actions, Button, CardHelp, Dialog, Disclosure, Notice } from "./ui/index.ts";

type Report = Awaited<ReturnType<typeof api.teamReport>>;

const REPORT_HOURS = 12;

export function TeamReport({ project }: { project: string }) {
  const [report, setReport] = useState<Report>();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState("");
  const read = async () => {
    setReading(true);
    setError("");
    try {
      const next = await api.teamReport(project, REPORT_HOURS);
      // The project may have changed while it was read: another project's report is never shown here.
      if (next.project === project) setReport(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setReading(false);
    }
  };
  return (
    <div style={{ overflowWrap: "anywhere" }}>
      <Disclosure section summary="Report" meta={`Last ${REPORT_HOURS} hours`}>
        <CardHelp>
          What this project's team runs did, across its workstreams, with what waits for you first. Reading it changes nothing. It is put together from the
          runs' records. Names, goals and titles are as somebody supplied them, you or an agent. Everything else is the engine's wording.
        </CardHelp>
        <Actions>
          <Button busy={reading} size="sm" subject="report" onClick={read}>
            Read the report
          </Button>
        </Actions>
        {error && <Notice tone="danger">{error}</Notice>}
      </Disclosure>
      <Dialog open={report !== undefined} title={`The last ${REPORT_HOURS} hours`} wide onClose={() => setReport(undefined)}>
        {report && <Markdown text={report.text} />}
      </Dialog>
    </div>
  );
}
