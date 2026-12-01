/** Load now and on engine changes. A slow read finishes before the next one
 * starts. Leaving the selection cancels the read and ignores any late result. */
export function watchQuery<T>(changes: EventTarget, read: (signal: AbortSignal) => Promise<T>, show: (result: T) => void, failed?: (error: unknown) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let busy = false;
  let again = false;
  async function refresh() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    do {
      again = false;
      try {
        const result = await read(signal);
        if (!signal.aborted) show(result);
      } catch (error) {
        if (!signal.aborted) failed?.(error);
      }
    } while (again && !signal.aborted);
    busy = false;
  }
  changes.addEventListener("change", refresh);
  refresh();
  return () => {
    changes.removeEventListener("change", refresh);
    controller.abort();
  };
}
