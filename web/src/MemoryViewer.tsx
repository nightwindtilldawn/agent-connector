import { lazy, Suspense, useEffect, useState } from "react";
import { api } from "./api.ts";
import { BranchIcon, Dialog, NavRow, Spinner } from "./ui/index.ts";

const Explorer = lazy(() => import("./MemoryExplorer.tsx"));

export function MemoryEntry({ enrollment, root, changes }: { enrollment: string; root: string; changes: EventTarget }) {
  const [desktop, setDesktop] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    void api.desktopSession(ctrl.signal).then(
      (v) => {
        if (!ctrl.signal.aborted) setDesktop(v.via === "app");
      },
      () => {},
    );
    return () => ctrl.abort();
  }, []);
  if (!desktop) return null;
  return (
    <>
      <div className="ui-framed-groups">
        <NavRow
          opensDialog
          icon={<BranchIcon />}
          label="Memory viewer"
          summary="Read only · Explore records, evidence and history."
          onOpen={() => setOpen(true)}
        />
      </div>
      <Dialog panel open={open} title="Memory viewer" className="memory-explorer" stepEscape onClose={() => setOpen(false)}>
        <Suspense fallback={<Spinner />}>
          <Explorer close={() => setOpen(false)} enrollment={enrollment} root={root} changes={changes} />
        </Suspense>
      </Dialog>
    </>
  );
}
